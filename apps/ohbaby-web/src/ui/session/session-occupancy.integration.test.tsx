// @vitest-environment jsdom
import { transferableAbortController } from "node:util";
import {
  SESSION_OCCUPIED_MESSAGE,
  type UiCurrentModelConfig,
} from "ohbaby-sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMockRuntime } from "../../dev/mock-runtime.js";
import {
  DEFAULT,
  fakeDaemon,
  session,
} from "../../runtime/fake-daemon.test-support.js";
import {
  createOhbabyWebRuntime,
  type OhbabyWebRuntime,
} from "../../runtime/index.js";
import { AUTO_LIMITS } from "../../runtime/model-limits.test-support.js";
import { OhbabyWebApp } from "../App.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const MODEL: UiCurrentModelConfig = {
  id: "model",
  source: "default",
  provider: "mock",
  model: "mock-model",
  baseUrl: "",
  interfaceProvider: "openai-compatible",
  ...AUTO_LIMITS,
};

let root: Root | undefined;
let runtime: OhbabyWebRuntime | undefined;

beforeEach(() => {
  // The fake daemon reads Node's Request, whose signal must come from Node too.
  const controller = transferableAbortController();
  vi.stubGlobal("AbortController", controller.constructor);
  vi.stubGlobal("AbortSignal", controller.signal.constructor);
  sessionStorage.clear();
  history.replaceState(null, "", "/");
});
afterEach(async () => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  await runtime?.dispose();
  runtime = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function waitFor(check: () => void): Promise<void> {
  await vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    check();
  });
}

async function render(target: OhbabyWebRuntime): Promise<void> {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<OhbabyWebApp runtime={target} />);
    await Promise.resolve();
  });
}

/** `mine` open in the whole app, on the real daemon client. */
async function openChat(
  daemon: ReturnType<typeof fakeDaemon>,
): Promise<OhbabyWebRuntime> {
  const opened = createOhbabyWebRuntime(
    { baseUrl: "http://daemon.test", clientId: "web", token: "token" },
    {
      // Without a model, sending opens Settings instead.
      fetch: (input, init) =>
        new URL(input as string).pathname === "/v1/model"
          ? Promise.resolve(Response.json({ ok: true, model: MODEL }))
          : daemon.fetch(input, init),
    },
  );
  runtime = opened;
  await opened.ready;
  await opened.openSession("mine");
  await render(opened);
  await waitFor(() => {
    const snapshot = opened.store.getSnapshot();
    expect(snapshot.sessionSync.status).toBe("ready");
    expect(snapshot.sessionControl?.sessionId).toBe("mine");
  });
  return opened;
}

function twoChats(): ReturnType<typeof fakeDaemon> {
  return fakeDaemon([
    session("mine", null, DEFAULT),
    session("other", null, DEFAULT),
  ]);
}

function occupancy(sessionId: string, occupied: boolean): unknown {
  return { type: "session.occupancy.updated", sessionId, occupied };
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (element) => element.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}

function input(): HTMLTextAreaElement {
  const element = document.querySelector<HTMLTextAreaElement>(
    ".ohb-root-composer textarea",
  );
  if (!element) throw new Error("Missing composer");
  return element;
}

function type(text: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  );
  act(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- React only sees an edit made through the native setter.
    const setValue = descriptor?.set;
    if (!setValue) throw new Error("Missing textarea setter");
    Reflect.apply(setValue, input(), [text]);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function press(key: string, init: KeyboardEventInit = {}): void {
  act(() => {
    input().dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key, ...init }),
    );
  });
}

const strip = (): Element | null =>
  document.querySelector(".ohb-occupied-strip");
const alert = (): Element | null =>
  document.querySelector(".ohb-banner-stack [role='alert']");
const prompts = (daemon: ReturnType<typeof fakeDaemon>): number =>
  daemon.requests.filter((request) => request.path === "/v1/prompts").length;

it("keeps the draft editable while another window runs the chat, and hands it back without sending (D9)", async () => {
  const daemon = twoChats();
  await openChat(daemon);
  expect(strip()).toBeNull();

  daemon.emit(DEFAULT, occupancy("mine", true));
  await waitFor(() => {
    expect(strip()?.textContent).toBe(SESSION_OCCUPIED_MESSAGE);
  });
  type("my draft");
  expect(input().value).toBe("my draft");
  expect(input().disabled).toBe(false);
  expect(button("Send message").disabled).toBe(true);
  press("Enter");
  expect(strip()?.querySelector(".is-nudged")).not.toBeNull();
  expect(input().value).toBe("my draft");

  daemon.emit(DEFAULT, occupancy("mine", false));
  await waitFor(() => {
    expect(strip()).toBeNull();
    expect(button("Send message").disabled).toBe(false);
  });
  expect(input().value).toBe("my draft");
  expect(prompts(daemon)).toBe(0);

  press("Enter");
  await waitFor(() => {
    expect(prompts(daemon)).toBe(1);
  });
});

it("leaves this chat alone while another one is occupied (D9)", async () => {
  const daemon = twoChats();
  const opened = await openChat(daemon);
  daemon.emit(DEFAULT, occupancy("other", true));
  await waitFor(() => {
    expect(opened.store.getSnapshot().occupiedSessionIds).toEqual(["other"]);
  });
  type("mine goes on");
  expect(strip()).toBeNull();
  expect(button("Send message").disabled).toBe(false);

  await act(async () => {
    await opened.openSession("other");
  });
  await waitFor(() => {
    expect(strip()).not.toBeNull();
  });
  await act(async () => {
    await opened.openSession("mine");
  });
  await waitFor(() => {
    expect(strip()).toBeNull();
    expect(input().value).toBe("mine goes on");
  });
});

it("gives a refused send back once, then lets the strip say it (D9)", async () => {
  const daemon = twoChats();
  const opened = await openChat(daemon);
  // The other window won the race; this one has not heard of it yet.
  daemon.occupied.add("mine");
  type("both pressed Enter");
  press("Enter");
  await waitFor(() => {
    expect(input().value).toBe("both pressed Enter");
    expect(alert()?.textContent).toContain(SESSION_OCCUPIED_MESSAGE);
  });
  expect(prompts(daemon)).toBe(1);
  // A definite refusal: no receipt to look up, and the next send is free.
  expect(opened.store.getSnapshot().unknownPromptRequests).toEqual([]);

  daemon.emit(DEFAULT, occupancy("mine", true));
  await waitFor(() => {
    expect(strip()).not.toBeNull();
    expect(alert()).toBeNull();
  });
  daemon.occupied.delete("mine");
  daemon.emit(DEFAULT, occupancy("mine", false));
  await waitFor(() => {
    expect(strip()).toBeNull();
  });
  expect(input().value).toBe("both pressed Enter");
  expect(prompts(daemon)).toBe(1);
});

it("offers no approval, Stop or settings for a chat another window runs, until it lets go (D10)", async () => {
  const mock = createMockRuntime("occupied");
  await render(mock);
  expect(strip()).not.toBeNull();
  expect(document.querySelector(".ohb-approval-panel")).toBeNull();
  expect(
    document.querySelector(".ohb-root-composer")?.hasAttribute("inert"),
  ).toBe(false);
  expect(document.querySelector(".ohb-stop-button")).toBeNull();
  expect(button("Send message").disabled).toBe(true);
  for (const selector of [
    ".ohb-permission-button",
    ".ohb-model-button",
    "button.ohb-workspace-picker",
  ])
    expect(
      document.querySelector<HTMLButtonElement>(selector)?.disabled,
      selector,
    ).toBe(true);

  // The request outlives the window that asked; this one may answer it now.
  act(() => {
    mock.store.setSessionOccupied("session_1", false);
  });
  expect(strip()).toBeNull();
  expect(document.querySelector(".ohb-approval-panel")).not.toBeNull();
});

it("disables the queue and the goal of a chat another window runs", async () => {
  await render(createMockRuntime("occupied-goal"));
  const actions = [
    ...document.querySelectorAll<HTMLButtonElement>(
      ".ohb-prompt-queue-item button, .ohb-goal-strip button",
    ),
  ];
  expect(actions.length).toBeGreaterThan(0);
  expect(actions.every((element) => element.disabled)).toBe(true);
});
