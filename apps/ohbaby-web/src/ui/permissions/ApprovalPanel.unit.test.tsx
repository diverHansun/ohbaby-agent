// @vitest-environment jsdom
import {
  initializeLanguage,
  LanguageProvider,
  useI18n,
} from "../../i18n/index.js";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { UiPermissionRequest } from "ohbaby-sdk";
import { ApprovalPanel } from "./ApprovalPanel.js";
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const request: UiPermissionRequest = {
  id: "one",
  title: "Allow first task?",
  description: "Read file",
  sessionId: "root",
  rootSessionId: "root",
  runId: "run",
  callId: "call",
  messageId: "message",
  createdAt: 1,
  choices: [{ id: "allow", intent: "allow", label: "Allow once" }],
};
it("focuses each request title, blocks duplicate responses through the next snapshot, and replaces action identity", async () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  let finish: (success: boolean) => void = () => undefined;
  const onRespond = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const render = (permissions: readonly UiPermissionRequest[]): void => {
    act(() => {
      root.render(
        <ApprovalPanel
          disabled={false}
          syncing={false}
          permissions={permissions}
          onRetry={() => undefined}
          onRespond={onRespond}
        />,
      );
    });
  };
  try {
    render([request]);
    expect(document.activeElement).toBe(element.querySelector("h2"));
    const first = element.querySelector<HTMLButtonElement>(
      ".ohb-permission-actions button",
    );
    act(() => {
      first?.click();
      first?.click();
    });
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(first?.disabled).toBe(true);
    await act(async () => {
      finish(true);
      await Promise.resolve();
    });
    expect(first?.disabled).toBe(true);
    render([{ ...request, id: "two", title: "Allow second task?" }]);
    const second = element.querySelector<HTMLButtonElement>(
      ".ohb-permission-actions button",
    );
    expect(second).not.toBe(first);
    expect(document.activeElement).toBe(element.querySelector("h2"));
    expect(second?.disabled).toBe(false);
    act(() => {
      second?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, detail: 2 }),
      );
    });
    expect(onRespond).toHaveBeenCalledTimes(1);
  } finally {
    act(() => {
      root.unmount();
    });
    element.remove();
  }
});
it("allows an explicit retry after response failure", async () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const onRespond = vi.fn().mockResolvedValue(false);
  try {
    act(() => {
      root.render(
        <ApprovalPanel
          disabled={false}
          syncing={false}
          permissions={[request]}
          onRetry={() => undefined}
          onRespond={onRespond}
        />,
      );
    });
    const button = element.querySelector<HTMLButtonElement>(
      ".ohb-permission-actions button",
    );
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    expect(button?.disabled).toBe(false);
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    expect(onRespond).toHaveBeenCalledTimes(2);
  } finally {
    act(() => {
      root.unmount();
    });
    element.remove();
  }
});

it("pages between requests and shows the backend's choices in their order", () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const onRespond = vi.fn(() => new Promise<boolean>(() => undefined));
  const choices = [
    { id: "allow_once", intent: "allow", label: "Allow once" },
    { id: "allow_always", intent: "allow", label: "Always allow" },
    { id: "reject", intent: "deny", label: "Reject" },
  ] as const;
  const first = { ...request, choices };
  const labels = (): string[] =>
    [
      ...element.querySelectorAll<HTMLButtonElement>(
        ".ohb-permission-actions button",
      ),
    ].map((button) => button.firstChild?.textContent ?? "");
  const render = (permissions: readonly UiPermissionRequest[]): void => {
    act(() => {
      root.render(
        <ApprovalPanel
          disabled={false}
          syncing={false}
          permissions={permissions}
          onRetry={() => undefined}
          onRespond={onRespond}
        />,
      );
    });
  };
  try {
    render([first, { ...first, id: "two" }]);
    expect(element.textContent).toContain("1 / 2");
    expect(labels()).toEqual(["Allow once", "Always allow", "Reject"]);
    expect(element.querySelector('[role="menu"]')).toBeNull();
    act(() => {
      element
        .querySelectorAll<HTMLButtonElement>(
          ".ohb-permission-actions button",
        )[1]
        .click();
    });
    expect(onRespond).toHaveBeenLastCalledWith(first, choices[1]);
    // A once-only request never gains an Always allow the backend did not send.
    render([{ ...request, id: "three", choices: [choices[0], choices[2]] }]);
    expect(labels()).toEqual(["Allow once", "Reject"]);
    expect(element.textContent).not.toContain("Always allow");
  } finally {
    act(() => {
      root.unmount();
    });
    element.remove();
  }
});

it.each([
  ["stays in another chat's input", false],
  ["moves from the composer the card replaces", true],
])("focus %s", (_name, hiddenComposer) => {
  const element = document.createElement("div");
  const wrapper = document.createElement("div");
  const textarea = document.createElement("textarea");
  wrapper.append(textarea);
  document.body.append(wrapper, element);
  const root = createRoot(element);
  try {
    textarea.value = "wait, use the staging bucket";
    textarea.focus();
    if (hiddenComposer) wrapper.setAttribute("inert", "");
    act(() => {
      root.render(
        <ApprovalPanel
          disabled={false}
          syncing={false}
          permissions={[request]}
          onRetry={() => undefined}
          onRespond={() => Promise.resolve(true)}
        />,
      );
    });
    expect(document.activeElement).toBe(
      hiddenComposer ? element.querySelector("h2") : textarea,
    );
  } finally {
    act(() => {
      root.unmount();
    });
    element.remove();
    wrapper.remove();
  }
});

it("collapses to its title row and expands back without losing the request", () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    act(() => {
      root.render(
        <ApprovalPanel
          disabled={false}
          syncing={false}
          permissions={[request, { ...request, id: "two" }]}
          onRetry={() => undefined}
          onRespond={() => Promise.resolve(true)}
        />,
      );
    });
    const dialog = element.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("aria-modal")).toBe("false");
    // A click on the card's text keeps focus inside, so its shortcuts still work.
    expect(dialog?.getAttribute("tabindex")).toBe("-1");
    expect(element.textContent).toContain("1 / 2");
    act(() => {
      element
        .querySelector<HTMLButtonElement>('[aria-label="Collapse approval"]')
        ?.click();
    });
    expect(element.querySelector(".ohb-permission-actions")).toBeNull();
    expect(element.querySelector("h2")?.textContent).toBe("Allow first task?");
    act(() => {
      element
        .querySelector<HTMLButtonElement>('[aria-label="Expand approval"]')
        ?.click();
    });
    expect(
      element.querySelector(".ohb-permission-actions button"),
    ).not.toBeNull();
  } finally {
    act(() => {
      root.unmount();
    });
    element.remove();
  }
});

it("asks about a shell command, shows it verbatim, and answers from the keyboard", () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const onRespond = vi.fn(() => new Promise<boolean>(() => undefined));
  const shell: UiPermissionRequest = {
    ...request,
    title: "Shell commands need your approval unless Full access is on.",
    description: "bash(git status)",
    command: "git status",
    choices: [
      { id: "allow_once", intent: "allow", label: "Allow once" },
      { id: "reject", intent: "deny", label: "Reject" },
    ],
  };
  const render = (permissions: readonly UiPermissionRequest[]): void => {
    act(() => {
      root.render(
        <ApprovalPanel
          disabled={false}
          syncing={false}
          permissions={permissions}
          onRetry={() => undefined}
          onRespond={onRespond}
        />,
      );
    });
  };
  const press = (init: KeyboardEventInit): void => {
    act(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, ...init }),
      );
    });
  };
  try {
    render([{ ...shell, commandDescription: "Show working tree status" }]);
    expect(element.querySelector("h2")?.textContent).toBe(
      "Show working tree status",
    );
    render([shell]);
    expect(element.querySelector("h2")?.textContent).toBe("Run this command?");
    // The policy reason is for the log, not the card.
    expect(element.textContent).not.toContain(shell.title);
    expect(
      element.querySelector(".ohb-approval-command code")?.textContent,
    ).toBe("git status");
    expect(element.textContent).not.toContain("bash(");
    // Plain Enter on the focused title must not approve.
    press({ key: "Enter" });
    // Neither must a key that is still held from the previous request.
    press({ key: "Escape", repeat: true });
    press({ key: "Enter", metaKey: true, repeat: true });
    expect(onRespond).not.toHaveBeenCalled();
    press({ key: "Escape" });
    expect(onRespond).toHaveBeenLastCalledWith(shell, shell.choices[1]);
    render([{ ...shell, id: "two" }]);
    press({ key: "Enter", ctrlKey: true });
    expect(onRespond).toHaveBeenLastCalledWith(
      { ...shell, id: "two" },
      shell.choices[0],
    );
  } finally {
    act(() => {
      root.unmount();
    });
    element.remove();
  }
});

it("names only whether the main agent or a subagent asks", () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const render = (permission: UiPermissionRequest): string => {
    act(() => {
      root.render(
        <ApprovalPanel
          disabled={false}
          syncing={false}
          permissions={[permission]}
          onRetry={() => undefined}
          onRespond={() => Promise.resolve(true)}
        />,
      );
    });
    return element.querySelector(".ohb-approval-kicker")?.textContent ?? "";
  };
  try {
    expect(render(request)).toBe("Permission · Main agent");
    expect(
      render({
        ...request,
        sessionId: "child",
        sourceLabel: "Explorer",
        command: "ls",
      }),
    ).toBe("Terminal · Sub agent");
  } finally {
    act(() => {
      root.unmount();
    });
    element.remove();
  }
});

it("shows the backend's target summary under a command, without repeating it", () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const push = (branch: string): UiPermissionRequest => ({
    ...request,
    id: branch,
    description: `git push\n/work/app https://github.com/acme/app.git refs/heads/${branch}`,
    command: "git push",
  });
  const render = (permission: UiPermissionRequest): string[] => {
    act(() => {
      root.render(
        <ApprovalPanel
          disabled={false}
          syncing={false}
          permissions={[permission]}
          onRetry={() => undefined}
          onRespond={() => Promise.resolve(true)}
        />,
      );
    });
    return Array.from(
      element.querySelectorAll(".ohb-approval-command"),
      (node) => node.textContent,
    );
  };
  try {
    expect(render(push("main"))).toEqual([
      "git push",
      "/work/app https://github.com/acme/app.git refs/heads/main",
    ]);
    expect(render(push("dev"))).toEqual([
      "git push",
      "/work/app https://github.com/acme/app.git refs/heads/dev",
    ]);
    const command = "cd app &&\npnpm test";
    const scope =
      "Workspace w1 (lab) /work\nwrite /work/report\nAlways allow covers this project task for this session, even if its script changes.";
    expect(
      render({ ...request, command, description: command + "\n" + scope }),
    ).toEqual([command, scope]);
    // A summary that only repeats the command adds nothing.
    expect(render({ ...push("main"), description: "git push" })).toEqual([
      "git push",
    ]);
  } finally {
    act(() => {
      root.unmount();
    });
    element.remove();
  }
});

it("scopes Always allow to the whole session, whichever agent asks", () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const render = (sessionId: string): string | null => {
    act(() => {
      root.render(
        <ApprovalPanel
          disabled={false}
          syncing={false}
          permissions={[
            {
              ...request,
              sessionId,
              choices: [
                { id: "allow_once", intent: "allow", label: "Allow once" },
                { id: "allow_always", intent: "allow", label: "Always allow" },
              ],
            },
          ]}
          onRetry={() => undefined}
          onRespond={() => Promise.resolve(true)}
        />,
      );
    });
    return (
      element
        .querySelectorAll<HTMLButtonElement>(".ohb-permission-actions button")
        .item(1)
        .getAttribute("title") ?? null
    );
  };
  try {
    const scope =
      "Don't ask again for matching requests in this session (including subagents)";
    expect(render("root")).toBe(scope);
    expect(render("child")).toBe(scope);
  } finally {
    act(() => {
      root.unmount();
    });
    element.remove();
  }
});

it("stops the whole turn from its header, apart from answering, even collapsed", () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const onStop = vi.fn();
  const onRespond = vi.fn(() => Promise.resolve(true));
  const render = (label?: string): void => {
    act(() => {
      root.render(
        <ApprovalPanel
          disabled={false}
          syncing={false}
          permissions={[request]}
          onRetry={() => undefined}
          onRespond={onRespond}
          stop={{ canStop: true, label, onStop }}
        />,
      );
    });
  };
  try {
    render();
    act(() => {
      element
        .querySelector<HTMLButtonElement>('[aria-label="Collapse approval"]')
        ?.click();
    });
    const stop = element.querySelector<HTMLButtonElement>(
      '[aria-label="Stop run"]',
    );
    act(() => {
      stop?.click();
    });
    expect(onStop).toHaveBeenCalledOnce();
    expect(onRespond).not.toHaveBeenCalled();
    render("Stopping…");
    const stopping = element.querySelector<HTMLButtonElement>(
      '[aria-label="Stopping…"]',
    );
    expect(stopping?.disabled).toBe(true);
    expect(stopping?.getAttribute("aria-busy")).toBe("true");
  } finally {
    act(() => {
      root.unmount();
    });
    element.remove();
  }
});

it("switches action labels without rewriting a pending request or its response", async () => {
  const pending: UiPermissionRequest = {
    ...request,
    choices: [
      { id: "allow_once", intent: "allow", label: "Allow once" },
      { id: "custom", intent: "allow", label: "Provider action" },
    ],
  };
  function SwitchLanguage(): ReactElement {
    const { setPreference } = useI18n();
    return (
      <button
        id="switch"
        onClick={() => {
          setPreference("zh-Hans");
        }}
      >
        中文
      </button>
    );
  }
  const element = document.createElement("div");
  const root = createRoot(element);
  const onRespond = vi.fn().mockResolvedValue(true);
  try {
    act(() => {
      root.render(
        <LanguageProvider>
          <SwitchLanguage />
          <ApprovalPanel
            disabled={false}
            syncing={false}
            permissions={[pending]}
            onRetry={() => undefined}
            onRespond={onRespond}
          />
        </LanguageProvider>,
      );
    });
    const primary = element.querySelector<HTMLButtonElement>(".ohb-perm-allow");
    expect(primary?.textContent).toContain("Allow once");
    act(() => element.querySelector<HTMLButtonElement>("#switch")?.click());
    expect(primary?.textContent).toContain("仅允许一次");
    expect(element.textContent).toContain(pending.title);
    expect(element.textContent).toContain("Provider action");
    await act(async () => {
      primary?.click();
      await Promise.resolve();
    });
    expect(onRespond).toHaveBeenCalledWith(pending, pending.choices[0]);
    expect(pending.choices[0].label).toBe("Allow once");
  } finally {
    act(() => {
      root.unmount();
    });
    localStorage.removeItem("ohbaby.language");
    initializeLanguage();
  }
});
