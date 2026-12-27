import { createTestEnvironment } from "../../../../packages/ohbaby-agent/src/execution/testing.js";
import { createTaskTool } from "../../../../packages/ohbaby-agent/src/tools/task.js";
import { createTestUiRuntimeComposition as createUiRuntimeComposition } from "../../../fixtures/runtime-model-fixtures.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createBus } from "../../../../packages/ohbaby-agent/src/bus/index.js";
import { InMemorySubagentExecutionStore } from "../../../../packages/ohbaby-agent/src/agents/subagents/execution-store.js";
import type { LLMClientInstance } from "ohbaby-llm";
import {
  createInMemoryMessageStore,
  createMessageManager,
} from "../../../../packages/ohbaby-agent/src/core/message/index.js";
import type {
  ToolCallRequest,
  ToolExecutionOwner,
} from "../../../../packages/ohbaby-agent/src/core/tool-scheduler/types.js";
import { createPermissionState } from "../../../../packages/ohbaby-agent/src/permission/index.js";
import { createInMemorySessionManager } from "../../../../packages/ohbaby-agent/src/services/session/index.js";
import { SkillRegistry } from "../../../../packages/ohbaby-agent/src/skill/index.js";

import { createHostLocalSandboxManager } from "../../../../packages/ohbaby-agent/src/adapters/ui-runtime/host-local-environment.js";

function unusedLlmClient(): LLMClientInstance {
  return {
    config: {
      baseUrl: "https://example.invalid/v1",
      maxTokens: 128,
      model: "no-model-request",
      provider: "fake",
      temperature: 0,
      apiKeyEnv: "UNUSED",
      interfaceProvider: "openai-compatible",
      modelProfiles: [
        {
          model: "no-model-request",
          contextWindowTokens: 128000,
          reasoningCapabilities: {
            mode: "none",
            wire: "none",
            supportsDisabled: true,
          },
        },
      ],
    },
    provider: {
      client: {},
      id: "fake",
      kind: "openai-compatible",
      isAbortError: () => false,
      streamResponse: () =>
        Promise.reject(
          new Error("This integration test must not call the model"),
        ),
    },
  };
}

import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { createBashFixture as createBashTool } from "../../../../packages/ohbaby-agent/src/execution/process.test-utils.js";
import { TestShellJobRegistry as ShellJobRegistry } from "../../../../packages/ohbaby-agent/src/execution/process.test-utils.js";

class Child extends EventEmitter {
  readonly pid = 424242;
  readonly stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  readonly stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  readonly stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  stopped = false;
  finish(): void {
    this.stopped = true;
    this.emit("exit", 0, null);
    this.emit("close", 0, null);
  }
}

describe("composition Bash cleanup ownership", () => {
  it("isolates actual child execution ownership from the original primary run on a reused instance", async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "root-job-ownership-")),
    );
    const bus = createBus();
    const messages = createMessageManager({
      bus,
      store: createInMemoryMessageStore(),
    });
    const sessions = createInMemorySessionManager({
      bus,
      messageCleaner: messages,
    });
    await sessions.create(root, { id: "primary", agentName: "build" });
    await sessions.create(root, {
      id: "child",
      parentId: "primary",
      agentName: "build",
    });
    const executions = new InMemorySubagentExecutionStore();
    for (const name of ["A", "B", "wrong-root"]) {
      const executionId = `execution-${name}`;
      await executions.accept({
        executionId,
        rootRunId: `root-${name}`,
        rootSessionId: name === "wrong-root" ? "other-primary" : "primary",
        requestId: `request-${name}`,
        requesterRunId: `root-${name}`,
        requesterScopeId: "primary",
        parentSessionId: "primary",
        subagentId: "reused-instance",
        mode: "background",
        prompt: name,
        createdAt: 1,
      });
      const lookup = { executionId, parentSessionId: "primary" };
      await executions.bindChild(
        lookup,
        { sessionId: "child", contextScopeId: "reused-instance" },
        2,
      );
      await executions.start(lookup, `child-${name}`, 3);
    }
    const sandbox = createHostLocalSandboxManager(root);
    const childLease = await sandbox.prepare({
      sessionId: "child",
      contextScopeId: "reused-instance",
    });
    const primaryLease = await sandbox.prepare("primary");
    const composition = await createUiRuntimeComposition({
      bus,
      messageManager: messages,
      sessionManager: sessions,
      subagentExecutionStore: executions,
      sandboxManager: sandbox,
      workdir: root,
      llmClient: unusedLlmClient(),
      permissionState: createPermissionState({
        bus,
        initialLevel: "full-access",
      }),
      permission: { ask: () => Promise.resolve("reject") },
      mcpManager: { getAllTools: () => Promise.resolve([]) },
      goalExecutionControl: {
        interruptGoalExecution: () => Promise.resolve(),
      },
      skillRegistry: new SkillRegistry({
        loader: {
          loadContent: (): Promise<never> =>
            Promise.reject(new Error("No skills loaded")),
          scan: (): Promise<Map<string, never>> =>
            Promise.resolve(new Map<string, never>()),
        },
      }),
    });
    const owners: ToolExecutionOwner[] = [];
    const children: Child[] = [];
    const killTree = vi.fn(() => new Promise<void>(() => undefined));
    const registry = new ShellJobRegistry({
      killTree,
      probeTree: (child): "stopped" | "running" =>
        (child as unknown as Child).stopped ? "stopped" : "running",
    });
    const bash = createBashTool({
      registry,
      shell: { acceptable: () => "/bin/sh", killTree },
      preflight: () => Promise.resolve({ cdTargets: [], resolvedPaths: [] }),
      spawn: () => {
        const child = new Child();
        children.push(child);
        return child as unknown as ChildProcess;
      },
    });
    const execute = bash.execute.bind(bash);
    bash.execute = (params, context): ReturnType<typeof execute> => {
      if (context.owner) owners.push(context.owner);
      return execute(params, context);
    };
    composition.toolScheduler.register(bash);
    composition.toolScheduler.register(createTaskTool(registry));
    const request = (callId: string, runId?: string): ToolCallRequest => ({
      callId,
      runId,
      sessionId: "child",
      contextScopeId: "reused-instance",
      messageId: "message",
      toolName: "bash",
      environment: createTestEnvironment(childLease),
      params: { command: "echo fixture", run_in_background: true },
    });
    let foreground:
      | ReturnType<typeof composition.toolScheduler.execute>
      | undefined;
    try {
      const a = await composition.toolScheduler.execute(
        request("background-A", "child-A"),
      );
      const b = await composition.toolScheduler.execute(
        request("background-B", "child-B"),
      );
      expect(a.error).toBeUndefined();
      expect(a.status).toBe("success");
      expect(b.status).toBe("success");
      foreground = composition.toolScheduler.execute({
        ...request("foreground-primary", "root-A"),
        sessionId: "primary",
        contextScopeId: undefined,
        environment: createTestEnvironment(primaryLease),
        params: { command: "echo foreground" },
      });
      await expect.poll(() => owners.length).toBe(3);
      expect(owners).toMatchObject([
        { runId: "child-A", rootRunId: "child-A", executionId: "execution-A" },
        { runId: "child-B", rootRunId: "child-B", executionId: "execution-B" },
        { runId: "root-A", rootRunId: "root-A" },
      ]);
      expect(owners[2].executionId).toBeUndefined();
      for (const runId of [undefined, "unknown", "child-wrong-root"]) {
        const denied = await composition.toolScheduler.execute(
          request(`denied-${String(runId)}`, runId),
        );
        expect(denied.status).toBe("error");
        expect(denied.error?.message).toContain("execution ownership");
      }
      expect(children).toHaveLength(3);
      registry.markRootRunStopped("root-A", "owner-ended");
      await vi.waitFor(() => {
        expect(killTree).toHaveBeenCalledTimes(1);
      });
      expect(await foreground).toMatchObject({
        executionOutcome: "cancelled",
        metadata: { status: "cancelled" },
      });
      expect(
        registry.get(String(a.metadata?.jobId), "child", "reused-instance")
          .status,
      ).toBe("running");
      expect(
        registry.get(String(b.metadata?.jobId), "child", "reused-instance")
          .status,
      ).toBe("running");
      registry.markRootRunStopped("root-A", "owner-ended");
      expect(killTree).toHaveBeenCalledTimes(1);
      registry.markRootRunStopped("child-A", "owner-ended");
      await vi.waitFor(() => {
        expect(killTree).toHaveBeenCalledTimes(2);
      });
      expect(registry.hasActiveWork("root-A")).toBe(true);
      children[0].finish();
      children[2].finish();
      await vi.waitFor(() => {
        expect(registry.hasActiveWork("root-A")).toBe(false);
      });
      expect(registry.hasActiveWork("child-B")).toBe(true);
    } finally {
      children.forEach((child) => {
        child.finish();
      });
      await foreground;
      await registry.dispose();

      await composition.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it.each(["full-access", "session-rule"] as const)(
    "resolves %s child ancestry across runs and keeps cleanup independent of discarded boundaries",
    async (approvalMode) => {
      const fixture = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), "c3-composition-")),
      );
      const root = path.join(fixture, "work");
      await fs.mkdir(root);
      const output = "../receipt.txt";
      const bus = createBus();
      const messageManager = createMessageManager({
        bus,
        store: createInMemoryMessageStore(),
      });
      const sessions = createInMemorySessionManager({
        bus,
        messageCleaner: messageManager,
      });
      const primary = await sessions.create(root, {
        id: "primary",
        agentName: "build",
      });
      const other = await sessions.create(root, {
        id: "other",
        agentName: "build",
      });
      const childSession = await sessions.create(root, {
        id: "child",
        parentId: primary.id,
        agentName: "build",
      });
      const sandbox = createHostLocalSandboxManager(root);
      const permissionState = createPermissionState({
        bus,
        initialLevel:
          approvalMode === "full-access" ? "full-access" : "default",
      });
      if (approvalMode === "session-rule") {
        for (const sessionId of [
          primary.id,
          other.id,
          childSession.id,
          "new-child",
        ]) {
          permissionState.addSessionRule(sessionId, {
            tool: "external_directory_shell",
            pattern: output,
            decision: "allow",
            scope: "session",
          });
        }
      }
      const ask = vi.fn(() => Promise.resolve("reject" as const));
      const executions = new InMemorySubagentExecutionStore();
      const bindExecution = async (
        childSessionId: string,
        runId: string,
      ): Promise<void> => {
        const executionId = `${childSessionId}-${runId}`;
        await executions.accept({
          executionId,
          rootRunId: `root-${runId}`,
          rootSessionId: primary.id,
          requestId: executionId,
          requesterRunId: `root-${runId}`,
          requesterScopeId: "primary",
          parentSessionId: primary.id,
          subagentId: "child-scope",
          mode: "background",
          prompt: executionId,
          createdAt: 1,
        });
        const lookup = { executionId, parentSessionId: primary.id };
        await executions.bindChild(
          lookup,
          { sessionId: childSessionId, contextScopeId: "child-scope" },
          2,
        );
        await executions.start(lookup, runId, 3);
      };
      await bindExecution(childSession.id, "old-run");
      const composition = await createUiRuntimeComposition({
        bus,
        messageManager,
        sessionManager: sessions,
        subagentExecutionStore: executions,
        sandboxManager: sandbox,
        workdir: root,
        llmClient: unusedLlmClient(),
        permissionState,
        permission: { ask },
        mcpManager: { getAllTools: () => Promise.resolve([]) },
        goalExecutionControl: {
          interruptGoalExecution: () => Promise.resolve(),
        },
        skillRegistry: new SkillRegistry({
          loader: {
            loadContent: (): Promise<never> =>
              Promise.reject(new Error("No skills loaded")),
            scan: (): Promise<Map<string, never>> =>
              Promise.resolve(new Map<string, never>()),
          },
        }),
      });
      const lease = await sandbox.prepare({
        sessionId: childSession.id,
        contextScopeId: "child-scope",
      });
      const otherLease = await sandbox.prepare(other.id);
      const children: Child[] = [];
      const killTree = vi.fn(() =>
        Promise.reject(new Error("injected termination failure")),
      );
      const registry = new ShellJobRegistry({
        killTree,
        probeTree: (child): "stopped" | "running" =>
          (child as unknown as Child).stopped ? "stopped" : "running",
      });
      const owners: ToolExecutionOwner[] = [];
      const bash = createBashTool({
        registry,
        shell: { acceptable: () => "/bin/sh", killTree },
        preflight: () => Promise.resolve({ cdTargets: [], resolvedPaths: [] }),
        spawn: () => {
          const child = new Child();
          children.push(child);
          return child as unknown as ChildProcess;
        },
      });
      const execute = bash.execute.bind(bash);
      vi.spyOn(bash, "execute").mockImplementation((params, context) => {
        if (context.owner) owners.push(context.owner);
        return execute(params, context);
      });
      composition.toolScheduler.register(bash);
      composition.toolScheduler.register(createTaskTool(registry));
      const request = (
        callId: string,
        overrides: Partial<ToolCallRequest> = {},
      ): ToolCallRequest => ({
        callId,
        sessionId: childSession.id,
        contextScopeId: "child-scope",
        runId: "old-run",
        messageId: "message",
        toolName: "bash",
        environment: createTestEnvironment(lease),
        params: { command: "echo fixture > " + output },
        ...overrides,
      });
      if (approvalMode === "session-rule") {
        const unrelated = await composition.toolScheduler.execute(
          request("unrelated", {
            params: { command: "echo fixture > ../other.txt" },
          }),
        );
        expect(unrelated.status).toBe("rejected");
        expect(ask).toHaveBeenCalledOnce();
        ask.mockClear();
      }
      const controller = new AbortController();
      const running = composition.toolScheduler.execute(
        request("old-child", { signal: controller.signal }),
      );
      let destroying: Promise<void> | undefined;
      try {
        await expect.poll(() => children.length).toBe(1);
        expect(owners[0]).toMatchObject({
          sessionId: childSession.id,
          rootSessionId: primary.id,
          runId: "old-run",
          rootRunId: "old-run",
          executionId: "child-old-run",
          contextScopeId: "child-scope",
          scopeKey: lease.scopeKey,
        });
        controller.abort();
        expect((await running).status).toBe("cancelled");
        let destroyed = false;
        destroying = sandbox
          .destroyContext({
            sessionId: childSession.id,
            contextScopeId: "child-scope",
          })
          .then(() => {
            destroyed = true;
          });
        const independent = await composition.toolScheduler.execute(
          request("other-root", {
            sessionId: other.id,
            contextScopeId: undefined,
            environment: createTestEnvironment(otherLease),
            params: {
              command: "echo other > " + output,
              run_in_background: true,
            },
          }),
        );
        expect(independent.status).toBe("success");
        expect(destroyed).toBe(true);
        const newChild = await sessions.create(root, {
          id: "new-child",
          parentId: primary.id,
          agentName: "build",
        });
        await bindExecution(childSession.id, "new-run");
        await bindExecution(newChild.id, "new-run");
        for (const sessionId of [primary.id, childSession.id, newChild.id]) {
          const rejected = await composition.toolScheduler.execute(
            request(`blocked-${sessionId}`, {
              sessionId,
              runId: "new-run",
              environment: await sandbox.prepare({
                sessionId: childSession.id,
                contextScopeId: "child-scope",
              }),
            }),
          );
          expect(rejected.error?.message).toContain(
            sessionId === primary.id
              ? "ownership does not match"
              : "unconfirmed",
          );
        }
        expect(children).toHaveLength(2);
        expect(killTree).toHaveBeenCalledTimes(1);
        children[0].finish();
        await destroying;
        expect(destroyed).toBe(true);
        const rootLease = await sandbox.prepare(primary.id);
        const resumed = await composition.toolScheduler.execute(
          request("resumed", {
            sessionId: primary.id,
            contextScopeId: undefined,
            environment: createTestEnvironment(rootLease),
            runId: "new-run",
            params: {
              command: "echo resumed > " + output,
              run_in_background: true,
            },
          }),
        );
        expect(resumed.status).toBe("success");
        expect(children).toHaveLength(3);
        expect(ask).not.toHaveBeenCalled();
      } finally {
        children.forEach((child) => {
          child.finish();
        });
        await running;
        await registry.dispose();

        await destroying;
        await composition.dispose();
        vi.restoreAllMocks();
        await fs.rm(fixture, { recursive: true, force: true });
      }
    },
  );
});
