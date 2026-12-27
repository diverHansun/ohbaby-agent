import { exactGrantKey } from "./matcher.js";
import { localPaths } from "../utils/path-canonicalize.js";
import { analyzeShellCommand } from "../shell/analysis/index.js";
import { describe, expect, it } from "vitest";
import { createBus } from "../bus/index.js";
import {
  createPermissionManager,
  generatePermissionPattern,
  inferPermissionType,
  matchPermissionPattern,
  PermissionEvent,
  PermissionRejectedError,
  PermissionRejectedWithSuggestionError,
  createPermissionState,
} from "./index.js";
import type { PermissionAskInput, PermissionInfo } from "./index.js";

function baseAskInput(
  overrides: Partial<PermissionAskInput> = {},
): PermissionAskInput {
  return {
    grantKey: overrides.params
      ? JSON.stringify(overrides.params.file_path ?? overrides.params.command)
      : JSON.stringify("src/components/Button.tsx"),
    runId: "run_1",
    signal: new AbortController().signal,
    source: {
      rootSessionId: overrides.sessionId ?? "session_1",
      ancestorSessionIds: [],
    },
    callId: "call_1",
    category: "write",
    messageId: "message_1",
    params: { file_path: "src/components/Button.tsx" },
    reason: "write requires approval",
    sessionId: "session_1",
    toolName: "edit",
    ...overrides,
  };
}

describe("PermissionManager", () => {
  it("publishes the first ask and keeps the promise pending until once response", async () => {
    const bus = createBus();
    const permission = createPermissionManager({
      bus,
      generateId: () => "permission_1",
      now: () => 100,
    });
    const updated: PermissionInfo[] = [];
    const replied: unknown[] = [];

    bus.subscribe(PermissionEvent.Updated, (event) => {
      updated.push(event.info);
    });
    bus.subscribe(PermissionEvent.Replied, (event) => {
      replied.push(event);
    });

    const askPromise = permission.ask(baseAskInput());
    let settled = false;
    void askPromise.then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(updated).toEqual([
      expect.objectContaining({
        callId: "call_1",
        id: "permission_1",
        messageId: "message_1",
        name: "edit",
        pattern: "edit(src/components/Button.tsx)",
        sessionId: "session_1",
        type: "tool",
      }),
    ]);

    permission.respond("session_1", "permission_1", { type: "once" });

    await expect(askPromise).resolves.toBe("once");
    expect(replied).toMatchObject([
      {
        callId: "call_1",
        permissionId: "permission_1",
        response: { type: "once" },
        sessionId: "session_1",
      },
    ]);
  });

  it("preserves callId in permission updates and replies", async () => {
    const bus = createBus();
    const permission = createPermissionManager({
      bus,
      generateId: () => "permission_1",
    });
    const updated: PermissionInfo[] = [];
    const replied: unknown[] = [];

    bus.subscribe(PermissionEvent.Updated, (event) => {
      updated.push(event.info);
    });
    bus.subscribe(PermissionEvent.Replied, (event) => {
      replied.push(event);
    });

    const askPromise = permission.ask(baseAskInput({ callId: "call_1" }));

    expect(updated.at(-1)?.callId).toBe("call_1");

    permission.respond("session_1", "permission_1", { type: "once" });

    await expect(askPromise).resolves.toBe("once");
    expect(replied).toMatchObject([
      {
        callId: "call_1",
        permissionId: "permission_1",
        response: { type: "once" },
        sessionId: "session_1",
      },
    ]);
  });

  it("uses the requested skill name when asking for skill permissions", async () => {
    const bus = createBus();
    const permission = createPermissionManager({
      bus,
      generateId: () => "permission_skill",
      now: () => 100,
    });
    const updated: PermissionInfo[] = [];

    bus.subscribe(PermissionEvent.Updated, (event) => {
      updated.push(event.info);
    });

    void permission.ask(
      baseAskInput({
        category: "skill",
        params: { name: "code-review" },
        reason: "Skill requires confirmation: code-review",
        toolName: "skill",
      }),
    );
    await Promise.resolve();

    expect(updated).toEqual([
      expect.objectContaining({
        name: "code-review",
        pattern: "skill(code-review)",
        title: "Skill requires confirmation: code-review",
        type: "skill",
      }),
    ]);
  });

  it("uses per-skill permission patterns for skill-category resource tools", async () => {
    const bus = createBus();
    const permission = createPermissionManager({
      bus,
      generateId: () => "permission_skill_resource",
      now: () => 100,
    });
    const updated: PermissionInfo[] = [];

    bus.subscribe(PermissionEvent.Updated, (event) => {
      updated.push(event.info);
    });

    void permission.ask(
      baseAskInput({
        category: "skill",
        params: { name: "docs", path: "references/guide.md" },
        reason: "Skill requires confirmation: docs",
        toolName: "skill_resource",
      }),
    );
    await Promise.resolve();

    expect(updated).toEqual([
      expect.objectContaining({
        name: "docs",
        pattern: "skill(docs)",
        title: "Skill requires confirmation: docs",
        type: "skill",
      }),
    ]);
  });

  it("records always skill approvals privately without changing mode or level", async () => {
    const bus = createBus();
    const state = createPermissionState({ bus });
    const permission = createPermissionManager({
      bus,
      generateId: () => "permission_skill",
      state,
    });
    const rules: unknown[] = [];
    bus.subscribe(PermissionEvent.RuleAdded, (event) => {
      rules.push(event);
    });

    const askPromise = permission.ask(
      baseAskInput({
        category: "skill",
        params: { name: "code-review" },
        reason: "Skill requires confirmation: code-review",
        toolName: "skill",
      }),
    );
    await Promise.resolve();

    permission.respond("session_1", "permission_skill", { type: "always" });

    await expect(askPromise).resolves.toBe("always");
    expect(state.getMode()).toBe("auto");
    expect(state.getLevel()).toBe("default");
    expect(state.getSessionRules("session_1")).toEqual([]);
    expect(rules).toEqual([]);
    await expect(
      permission.ask(
        baseAskInput({
          category: "skill",
          messageId: "message_2",
          params: { name: "code-review" },
          reason: "Skill requires confirmation: code-review",
          toolName: "skill",
        }),
      ),
    ).resolves.toBe("always");
  });

  it("publishes every ask immediately and permits independent answers", async () => {
    const bus = createBus();
    let nextId = 1;
    const permission = createPermissionManager({
      bus,
      generateId: () => `permission_${String(nextId++)}`,
    });
    const updated: PermissionInfo[] = [];

    bus.subscribe(PermissionEvent.Updated, (event) => {
      updated.push(event.info);
    });

    const first = permission.ask(baseAskInput());
    const second = permission.ask(
      baseAskInput({
        callId: "call_2",
        messageId: "message_2",
        params: { file_path: "src/components/Card.tsx" },
      }),
    );

    await Promise.resolve();
    expect(updated.map((info) => info.id)).toEqual([
      "permission_1",
      "permission_2",
    ]);

    permission.respond("session_1", "permission_1", { type: "once" });
    await expect(first).resolves.toBe("once");

    expect(updated.map((info) => info.id)).toEqual([
      "permission_1",
      "permission_2",
    ]);

    permission.respond("session_1", "permission_2", { type: "once" });
    await expect(second).resolves.toBe("once");
  });

  it("rejects with structured errors for reject, suggest, and cancel", async () => {
    let nextId = 1;
    const permission = createPermissionManager({
      bus: createBus(),
      generateId: () => `permission_${String(nextId++)}`,
    });

    const rejected = permission.ask(baseAskInput());
    permission.respond("session_1", "permission_1", { type: "reject" });
    await expect(rejected).rejects.toBeInstanceOf(PermissionRejectedError);

    const suggested = permission.ask(baseAskInput());
    permission.respond("session_1", "permission_2", {
      suggestion: "Use read first",
      type: "suggest",
    });
    await expect(suggested).rejects.toMatchObject({
      name: "PermissionRejectedWithSuggestionError",
      suggestion: "Use read first",
    } satisfies Partial<PermissionRejectedWithSuggestionError>);

    const cancelled = permission.ask(baseAskInput());
    expect(() =>
      permission.respond("session_1", "permission_3", { type: "cancel" }),
    ).toThrow("INVALID_PERMISSION_CHOICE");
    permission.revoke("permission_3", "cancelled");
    await expect(cancelled).resolves.toBe("cancel");
  });

  it("records precise grants and drains matching queued requests", async () => {
    const bus = createBus();
    const state = createPermissionState({ bus });
    let nextId = 1;
    const permission = createPermissionManager({
      bus,
      generateId: () => `permission_${String(nextId++)}`,
      state,
    });
    const replied: unknown[] = [];
    const rules: unknown[] = [];

    bus.subscribe(PermissionEvent.Replied, (event) => {
      replied.push(event);
    });
    bus.subscribe(PermissionEvent.RuleAdded, (event) => {
      rules.push(event);
    });

    const first = permission.ask(baseAskInput());
    const second = permission.ask(
      baseAskInput({
        callId: "call_2",
        messageId: "message_2",
        params: { file_path: "src/components/Button.tsx" },
      }),
    );

    permission.respond("session_1", "permission_1", { type: "always" });

    await expect(first).resolves.toBe("always");
    await expect(second).resolves.toBe("always");
    expect(replied).toMatchObject([
      {
        callId: "call_1",
        permissionId: "permission_1",
        response: {
          pattern: "edit(src/components/Button.tsx)",
          type: "always",
        },
        sessionId: "session_1",
      },
      {
        callId: "call_2",
        permissionId: "permission_2",
        response: {
          pattern: "edit(src/components/Button.tsx)",
          type: "auto_approved",
        },
        sessionId: "session_1",
      },
    ]);
    expect(state.getSessionRules("session_1")).toEqual([]);
    expect(rules).toHaveLength(0);

    await expect(
      permission.ask(
        baseAskInput({
          callId: "call_3",
          messageId: "message_3",
          params: { file_path: "src/components/Button.tsx" },
        }),
      ),
    ).resolves.toBe("always");
  });

  it("does not remember non-rememberable confirmations or drain matching queued requests", async () => {
    const bus = createBus();
    const state = createPermissionState({ bus });
    let nextId = 1;
    const permission = createPermissionManager({
      bus,
      generateId: () => `permission_${String(nextId++)}`,
      state,
    });
    const replied: unknown[] = [];
    const updated: PermissionInfo[] = [];

    bus.subscribe(PermissionEvent.Updated, (event) => {
      updated.push(event.info);
    });
    bus.subscribe(PermissionEvent.Replied, (event) => {
      replied.push(event);
    });

    const first = permission.ask(baseAskInput({ rememberable: false }));
    const second = permission.ask(
      baseAskInput({
        callId: "call_2",
        messageId: "message_2",
        rememberable: false,
      }),
    );

    expect(() =>
      permission.respond("session_1", "permission_1", { type: "always" }),
    ).toThrow("INVALID_PERMISSION_CHOICE");
    permission.respond("session_1", "permission_1", { type: "once" });

    await expect(first).resolves.toBe("once");
    expect(state.getSessionRules("session_1")).toEqual([]);
    expect(updated.map((info) => info.id)).toEqual([
      "permission_1",
      "permission_2",
    ]);

    permission.respond("session_1", "permission_2", { type: "once" });
    await expect(second).resolves.toBe("once");
    expect(replied).toMatchObject([
      {
        callId: "call_1",
        permissionId: "permission_1",
        response: { type: "once" },
        sessionId: "session_1",
      },
      {
        callId: "call_2",
        permissionId: "permission_2",
        response: { type: "once" },
        sessionId: "session_1",
      },
    ]);
  });

  it("S4 neither wakes a mkdir request nor reuses an earlier file grant for it", async () => {
    const bus = createBus();
    const permission = createPermissionManager({ bus });
    const file_path = "/fixture/parent/note";
    const ask = (
      callId: string,
      missingParents: string[],
    ): ReturnType<typeof permission.ask> => {
      const grantKey = exactGrantKey(
        "write",
        {
          fsId: "local",
          cwd: "/fixture/project",
          complete: true,
          git: [],
          operations: [
            {
              fsId: "local",
              cwd: "/fixture/project",
              type: "missing",
              operation: "write",
              original: file_path,
              lexical: file_path,
              realpath: file_path,
              missingParents,
              roots: [],
              sensitive: [],
              restrictions: [],
            },
          ],
        },
        localPaths,
      );
      return permission.ask(
        baseAskInput({
          callId,
          grantKey,
          toolName: "write",
          params: { file_path },
        }),
      );
    };
    const file = ask("save", []);
    const queued = ask("queued", ["/fixture/parent"]);
    const respond = (type: "always" | "once"): void => {
      const [info] = permission.listPending();
      expect(info.metadata.rememberable).toBe(type === "always");
      permission.respond(info.sessionId, info.id, { type });
    };
    respond("always");
    await expect(file).resolves.toBe("always");
    respond("once");
    await expect(queued).resolves.toBe("once");
    await expect(ask("existing", [])).resolves.toBe("always");
    const later = ask("again", ["/fixture/parent"]);
    respond("once");
    await expect(later).resolves.toBe("once");
    permission.dispose();
  });

  it("does not auto-approve queued requests marked as non-rememberable", async () => {
    const bus = createBus();
    const state = createPermissionState({ bus });
    let nextId = 1;
    const permission = createPermissionManager({
      bus,
      generateId: () => `permission_${String(nextId++)}`,
      state,
    });
    const replied: unknown[] = [];
    const updated: PermissionInfo[] = [];

    bus.subscribe(PermissionEvent.Updated, (event) => {
      updated.push(event.info);
    });
    bus.subscribe(PermissionEvent.Replied, (event) => {
      replied.push(event);
    });

    const first = permission.ask(baseAskInput());
    const second = permission.ask(
      baseAskInput({
        callId: "call_2",
        messageId: "message_2",
        rememberable: false,
      }),
    );

    permission.respond("session_1", "permission_1", { type: "always" });

    await expect(first).resolves.toBe("always");
    expect(updated.map((info) => info.id)).toEqual([
      "permission_1",
      "permission_2",
    ]);

    permission.respond("session_1", "permission_2", { type: "once" });
    await expect(second).resolves.toBe("once");
    expect(replied).toMatchObject([
      {
        callId: "call_1",
        permissionId: "permission_1",
        response: {
          pattern: "edit(src/components/Button.tsx)",
          type: "always",
        },
        sessionId: "session_1",
      },
      {
        callId: "call_2",
        permissionId: "permission_2",
        response: { type: "once" },
        sessionId: "session_1",
      },
    ]);
  });

  it("auto-approves queued matching requests after a plan-mode always approval", async () => {
    const bus = createBus();
    const state = createPermissionState({ bus });
    let nextId = 1;
    const permission = createPermissionManager({
      bus,
      generateId: () => `permission_${String(nextId++)}`,
      state,
    });
    const updated: PermissionInfo[] = [];
    const replied: unknown[] = [];

    bus.subscribe(PermissionEvent.Updated, (event) => {
      updated.push(event.info);
    });
    bus.subscribe(PermissionEvent.Replied, (event) => {
      replied.push(event);
    });

    const first = permission.ask(baseAskInput());
    const second = permission.ask(
      baseAskInput({
        callId: "call_2",
        messageId: "message_2",
      }),
    );
    state.setMode("plan");

    permission.respond("session_1", "permission_1", { type: "always" });

    await expect(first).resolves.toBe("always");
    await expect(second).resolves.toBe("always");
    expect(updated.map((info) => info.id)).toEqual([
      "permission_1",
      "permission_2",
    ]);
    expect(replied).toMatchObject([
      {
        callId: "call_1",
        permissionId: "permission_1",
        response: {
          pattern: "edit(src/components/Button.tsx)",
          type: "always",
        },
        sessionId: "session_1",
      },
      {
        callId: "call_2",
        permissionId: "permission_2",
        response: {
          pattern: "edit(src/components/Button.tsx)",
          type: "auto_approved",
        },
        sessionId: "session_1",
      },
    ]);
  });

  it("keeps approvals and cleanup scoped by session", async () => {
    const bus = createBus();
    const state = createPermissionState({ bus });
    let nextId = 1;
    const permission = createPermissionManager({
      bus,
      generateId: () => `permission_${String(nextId++)}`,
      state,
    });
    const updated: PermissionInfo[] = [];

    bus.subscribe(PermissionEvent.Updated, (event) => {
      updated.push(event.info);
    });

    const sessionA = permission.ask(baseAskInput({ sessionId: "session_a" }));
    permission.respond("session_a", "permission_1", { type: "always" });
    await expect(sessionA).resolves.toBe("always");

    const sessionB = permission.ask(
      baseAskInput({ callId: "call_2", sessionId: "session_b" }),
    );
    await Promise.resolve();
    expect(updated.at(-1)?.sessionId).toBe("session_b");
    permission.respond("session_b", "permission_2", { type: "once" });
    await expect(sessionB).resolves.toBe("once");

    permission.clearSession("session_a");

    const afterClear = permission.ask(
      baseAskInput({ callId: "call_3", sessionId: "session_a" }),
    );
    await Promise.resolve();
    expect(updated.at(-1)?.sessionId).toBe("session_a");
    permission.respond("session_a", "permission_3", { type: "once" });
    await expect(afterClear).resolves.toBe("once");
  });

  it("rejects always responses for write tools without a scoped path", async () => {
    const bus = createBus();
    let nextId = 1;
    const permission = createPermissionManager({
      bus,
      generateId: () => `permission_${String(nextId++)}`,
    });
    const updated: PermissionInfo[] = [];
    const replied: unknown[] = [];

    bus.subscribe(PermissionEvent.Updated, (event) => {
      updated.push(event.info);
    });
    bus.subscribe(PermissionEvent.Replied, (event) => {
      replied.push(event);
    });

    const first = permission.ask(baseAskInput({ params: {} }));
    expect(() =>
      permission.respond("session_1", "permission_1", { type: "always" }),
    ).toThrow("INVALID_PERMISSION_CHOICE");
    permission.respond("session_1", "permission_1", { type: "once" });

    await expect(first).resolves.toBe("once");
    expect(replied).toMatchObject([
      {
        callId: "call_1",
        permissionId: "permission_1",
        response: { type: "once" },
        sessionId: "session_1",
      },
    ]);

    const second = permission.ask(
      baseAskInput({ messageId: "message_2", params: {} }),
    );

    expect(updated.map((info) => info.id)).toEqual([
      "permission_1",
      "permission_2",
    ]);

    permission.respond("session_1", "permission_2", { type: "once" });
    await expect(second).resolves.toBe("once");
  });

  it("publishes cancel replies when clearing a session", async () => {
    const bus = createBus();
    let nextId = 1;
    const permission = createPermissionManager({
      bus,
      generateId: () => `permission_${String(nextId++)}`,
    });
    const replied: unknown[] = [];

    bus.subscribe(PermissionEvent.Replied, (event) => {
      replied.push(event);
    });

    const current = permission.ask(baseAskInput({ callId: "call_1" }));
    const queued = permission.ask(
      baseAskInput({ callId: "call_2", messageId: "message_2" }),
    );

    permission.clearSession("session_1");

    await expect(current).resolves.toBe("cancel");
    await expect(queued).resolves.toBe("cancel");
    expect(replied).toMatchObject([
      {
        callId: "call_1",
        permissionId: "permission_1",
        response: { type: "cancel" },
        sessionId: "session_1",
      },
      {
        callId: "call_2",
        permissionId: "permission_2",
        response: { type: "cancel" },
        sessionId: "session_1",
      },
    ]);
  });

  it("can cancel only pending asks while preserving session approvals", async () => {
    const bus = createBus();
    const state = createPermissionState({ bus });
    let nextId = 1;
    const permission = createPermissionManager({
      bus,
      generateId: () => `permission_${String(nextId++)}`,
      state,
    });

    const approved = permission.ask(baseAskInput());
    permission.respond("session_1", "permission_1", { type: "always" });
    await expect(approved).resolves.toBe("always");

    const pending = permission.ask(
      baseAskInput({
        callId: "call_2",
        messageId: "message_2",
        params: { file_path: "docs/blocked.txt" },
      }),
    );
    permission.revokeBySession("session_1", "deleted");
    await expect(pending).resolves.toBe("cancel");

    await expect(
      permission.ask(
        baseAskInput({
          callId: "call_3",
          messageId: "message_3",
          params: { file_path: "src/components/Button.tsx" },
        }),
      ),
    ).resolves.toBe("always");
  });
});

describe("permission patterns", () => {
  it("generates patterns for tool, bash, skill, and fallback requests", async () => {
    expect(
      generatePermissionPattern({
        name: "edit",
        params: { file_path: "src/components/Button.tsx" },
        type: "tool",
      }),
    ).toBe("edit(src/components/Button.tsx)");
    expect(
      generatePermissionPattern({
        name: "git",
        params: { command: "git push origin main" },
        shellAnalysis: await analyzeShellCommand(
          "git push origin main",
          "bash",
        ),
        type: "bash",
      }),
    ).toBe("bash(git push *)");
    expect(
      generatePermissionPattern({
        name: "code-review",
        params: {},
        type: "skill",
      }),
    ).toBe("skill(code-review)");
    expect(
      generatePermissionPattern({
        name: "outside",
        params: {},
        type: "external_directory",
      }),
    ).toBe("external_directory(outside)");
    expect(
      generatePermissionPattern({
        name: "sensitive_path",
        params: { pattern: "D:/Repo/.env" },
        type: "sensitive_path",
      }),
    ).toBe("sensitive_path(d:/repo/.env)");
  });

  it("does not infer bash permission type from a non-bash tool command parameter", () => {
    expect(inferPermissionType("custom_tool", { command: "deploy prod" })).toBe(
      "tool",
    );
  });

  it("does not let an always git add approval auto-approve git push", async () => {
    const bus = createBus();
    const state = createPermissionState({ bus });
    const permission = createPermissionManager({
      bus,
      generateId: (() => {
        let nextId = 1;
        return (): string => `permission_${String(nextId++)}`;
      })(),
      state,
    });
    const updated: PermissionInfo[] = [];
    bus.subscribe(PermissionEvent.Updated, (event) => {
      updated.push(event.info);
    });

    const first = permission.ask(
      baseAskInput({
        category: "dangerous",
        params: { command: "git add --dry-run README.md" },
        shellAnalysis: await analyzeShellCommand(
          "git add --dry-run README.md",
          "bash",
        ),
        toolName: "bash",
      }),
    );
    permission.respond("session_1", "permission_1", { type: "always" });
    await expect(first).resolves.toBe("always");
    expect(state.getSessionRules("session_1")).toEqual([]);

    const second = permission.ask(
      baseAskInput({
        callId: "call_2",
        category: "dangerous",
        messageId: "message_2",
        params: { command: "git push origin main" },
        shellAnalysis: await analyzeShellCommand(
          "git push origin main",
          "bash",
        ),
        toolName: "bash",
      }),
    );
    let settled = false;
    void second.then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(updated.at(-1)).toMatchObject({
      id: "permission_2",
      pattern: "bash(git push *)",
      type: "bash",
    });

    permission.respond("session_1", "permission_2", { type: "once" });
    await expect(second).resolves.toBe("once");
  });

  it("does not let structured bash approvals auto-approve appended shell segments", async () => {
    const bus = createBus();
    const state = createPermissionState({ bus });
    const permission = createPermissionManager({
      bus,
      generateId: (() => {
        let nextId = 1;
        return (): string => `permission_${String(nextId++)}`;
      })(),
      state,
    });

    const gitAdd = permission.ask(
      baseAskInput({
        category: "dangerous",
        params: { command: "git add --dry-run README.md" },
        shellAnalysis: await analyzeShellCommand(
          "git add --dry-run README.md",
          "bash",
        ),
        toolName: "bash",
      }),
    );
    permission.respond("session_1", "permission_1", { type: "always" });
    await expect(gitAdd).resolves.toBe("always");

    const appendedGit = permission.ask(
      baseAskInput({
        callId: "call_2",
        category: "dangerous",
        messageId: "message_2",
        params: { command: "git add --dry-run README.md && rm -rf build" },
        shellAnalysis: await analyzeShellCommand(
          "git add --dry-run README.md && rm -rf build",
          "bash",
        ),
        toolName: "bash",
      }),
    );
    let appendedGitSettled = false;
    void appendedGit.then(() => {
      appendedGitSettled = true;
    });
    await Promise.resolve();
    expect(appendedGitSettled).toBe(false);
    permission.respond("session_1", "permission_2", { type: "once" });
    await expect(appendedGit).resolves.toBe("once");

    const dockerPs = permission.ask(
      baseAskInput({
        callId: "call_3",
        category: "dangerous",
        messageId: "message_3",
        params: { command: "docker ps" },
        shellAnalysis: await analyzeShellCommand("docker ps", "bash"),
        toolName: "bash",
      }),
    );
    permission.respond("session_1", "permission_3", { type: "always" });
    await expect(dockerPs).resolves.toBe("always");

    const appendedDocker = permission.ask(
      baseAskInput({
        callId: "call_4",
        category: "dangerous",
        messageId: "message_4",
        params: { command: "docker ps && rm -rf build" },
        shellAnalysis: await analyzeShellCommand(
          "docker ps && rm -rf build",
          "bash",
        ),
        toolName: "bash",
      }),
    );
    let appendedDockerSettled = false;
    void appendedDocker.then(() => {
      appendedDockerSettled = true;
    });
    await Promise.resolve();
    expect(appendedDockerSettled).toBe(false);
    permission.respond("session_1", "permission_4", { type: "once" });
    await expect(appendedDocker).resolves.toBe("once");
  });

  it("uses root-relative arity for wrapped git command approvals", async () => {
    expect(
      generatePermissionPattern({
        name: "bash",
        params: { command: "sudo git status" },
        shellAnalysis: await analyzeShellCommand("sudo git status", "bash"),
        type: "bash",
      }),
    ).toBe("bash(git status *)");
    expect(
      generatePermissionPattern({
        name: "bash",
        params: { command: "env FOO=bar git status" },
        shellAnalysis: await analyzeShellCommand(
          "env FOO=bar git status",
          "bash",
        ),
        type: "bash",
      }),
    ).toBe("bash(git status *)");
    expect(
      generatePermissionPattern({
        name: "bash",
        params: { command: "command git status" },
        shellAnalysis: await analyzeShellCommand("command git status", "bash"),
        type: "bash",
      }),
    ).toBe("bash(git status *)");

    const bus = createBus();
    const state = createPermissionState({ bus });
    const permission = createPermissionManager({
      bus,
      generateId: (() => {
        let nextId = 1;
        return (): string => `permission_${String(nextId++)}`;
      })(),
      state,
    });

    const first = permission.ask(
      baseAskInput({
        category: "dangerous",
        params: { command: "sudo git status" },
        shellAnalysis: await analyzeShellCommand("sudo git status", "bash"),
        toolName: "bash",
      }),
    );
    permission.respond("session_1", "permission_1", { type: "always" });
    await expect(first).resolves.toBe("always");
    expect(state.getSessionRules("session_1")).toEqual([]);

    const sudoRm = permission.ask(
      baseAskInput({
        callId: "call_2",
        category: "dangerous",
        messageId: "message_2",
        params: { command: "sudo rm -rf /" },
        shellAnalysis: await analyzeShellCommand("sudo rm -rf /", "bash"),
        toolName: "bash",
      }),
    );
    let sudoRmSettled = false;
    void sudoRm.then(() => {
      sudoRmSettled = true;
    });
    await Promise.resolve();
    expect(sudoRmSettled).toBe(false);
    permission.respond("session_1", "permission_2", { type: "once" });
    await expect(sudoRm).resolves.toBe("once");

    const wrappedPush = permission.ask(
      baseAskInput({
        callId: "call_3",
        category: "dangerous",
        messageId: "message_3",
        params: { command: "env FOO=bar git push origin main" },
        shellAnalysis: await analyzeShellCommand(
          "env FOO=bar git push origin main",
          "bash",
        ),
        toolName: "bash",
      }),
    );
    let wrappedPushSettled = false;
    void wrappedPush.then(() => {
      wrappedPushSettled = true;
    });
    await Promise.resolve();
    expect(wrappedPushSettled).toBe(false);
    permission.respond("session_1", "permission_3", { type: "once" });
    await expect(wrappedPush).resolves.toBe("once");
  });

  it("matches exact, wildcard, and parent directory approval patterns", async () => {
    expect(
      matchPermissionPattern(
        "edit(src/components/Button.tsx)",
        new Set(["edit(src/components/Button.tsx)"]),
      ),
    ).toBe(true);
    expect(
      matchPermissionPattern("bash(git status)", new Set(["bash(git *)"])),
    ).toBe(true);
    expect(
      matchPermissionPattern(
        "edit(src/components/button.tsx)",
        new Set(["edit(src/**)"]),
      ),
    ).toBe(true);
    expect(
      matchPermissionPattern(
        "edit(tests/button.tsx)",
        new Set(["edit(src/**)"]),
      ),
    ).toBe(false);
    expect(
      matchPermissionPattern(
        generatePermissionPattern({
          name: "rm",
          params: { command: "rm -rf /" },
          shellAnalysis: await analyzeShellCommand("rm -rf /", "bash"),
          type: "bash",
        }),
        new Set([
          generatePermissionPattern({
            name: "rm",
            params: { command: "rm -rf ./tmp" },
            shellAnalysis: await analyzeShellCommand("rm -rf ./tmp", "bash"),
            type: "bash",
          }),
        ]),
      ),
    ).toBe(false);
  });
});
