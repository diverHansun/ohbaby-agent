import { unwatchFile, watchFile, type Stats } from "node:fs";
import {
  disposeSilentModelMetadataRefreshes,
  refreshStaleModelMetadata,
} from "../config/llm/metadata-refresh.js";
import { getModelJsonPath } from "../config/llm/loaders.js";
import type { UiCommandRecorder } from "./command-record.js";
import type { CoreAPI, SDKAPI } from "ohbaby-sdk";
import {
  closePersistentUiBackendDatabase,
  createPersistentUiBackendClient,
} from "../adapters/ui-persistent.js";
import { McpManager } from "../mcp/index.js";
import { createUiCommandGateway } from "./ui-command-gateway.js";
import type { Logger } from "../observability/index.js";
import {
  beginDatabaseShutdown,
  DatabaseNotInitializedError,
} from "../services/database/index.js";
import {
  collectCleanup,
  createShutdownOptions,
  type ShutdownOptions,
} from "../runtime/shutdown.js";

export interface CoreApiFactoryOptions {
  readonly commandRecorder?: UiCommandRecorder | false;
  readonly continue?: boolean;
  readonly inProcess?: boolean;
  readonly watchModelConfig?: boolean;
  readonly mode?: "plan" | "auto";
  readonly permission?: "default" | "auto-review" | "full-access";
  readonly resume?: string;
  readonly logger?: Logger;
  readonly diagnosticsFilePath?: string;
}

const NOOP_COMMAND_RECORDER: UiCommandRecorder = {
  record(): void {
    return;
  },
};

function commandRecorderFromOptions(
  options: CoreApiFactoryOptions,
): UiCommandRecorder {
  return options.commandRecorder === undefined ||
    options.commandRecorder === false
    ? NOOP_COMMAND_RECORDER
    : options.commandRecorder;
}

export interface CoreApiHost {
  readonly core: CoreAPI;
  readonly callbacks: SDKAPI;
  readonly closeAdmission: () => void;
  readonly dispose: (options?: ShutdownOptions) => Promise<void>;
}

function assertStartupOptions(options: CoreApiFactoryOptions): void {
  if (options.resume !== undefined && options.continue === true) {
    throw new Error("--resume and --continue cannot be used together");
  }
}

function createCoreAPIHost(options: CoreApiFactoryOptions): CoreApiHost {
  assertStartupOptions(options);

  const modelPath =
    options.watchModelConfig === true ? getModelJsonPath() : undefined;
  const modelRefreshController = modelPath ? new AbortController() : undefined;
  const rawClient = createPersistentUiBackendClient({
    ...(modelRefreshController
      ? {
          silentModelMetadataRefresh: {
            modelJsonPath: modelPath,
            signal: modelRefreshController.signal,
          },
        }
      : {}),
    ...(options.mode || options.permission
      ? {
          startupPermission: {
            ...(options.mode ? { mode: options.mode } : {}),
            ...(options.permission ? { level: options.permission } : {}),
          },
        }
      : {}),
    ...(options.continue === true
      ? { startupSessionMode: { type: "continue" as const } }
      : {}),
    ...(options.resume === undefined
      ? {}
      : { resumeSessionId: options.resume }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.diagnosticsFilePath === undefined
      ? {}
      : { diagnosticsFilePath: options.diagnosticsFilePath }),
  });
  const client = createUiCommandGateway(rawClient, {
    entryPoint: "agent-host",
    recorder: commandRecorderFromOptions(options),
  });
  // A standalone TUI has its own event bus. Observe the file by path so
  // atomic replacement, deletion and later recreation all invalidate its views.
  const onModelChange = (current: Stats, previous: Stats): void => {
    if (
      current.ino === previous.ino &&
      current.mtimeMs === previous.mtimeMs &&
      current.size === previous.size
    )
      return;
    void rawClient.notifySettingsChanged(["model"]);
  };
  if (modelPath) {
    watchFile(modelPath, { persistent: false, interval: 250 }, onModelChange);
    void refreshStaleModelMetadata({
      modelJsonPath: modelPath,
      selectedOnly: true,
      signal: modelRefreshController?.signal,
    });
  }
  let disposePromise: Promise<void> | undefined;
  const admission: { closeAdmission?(): void } = rawClient;
  const closeAdmission = (): void => {
    admission.closeAdmission?.();
  };

  return {
    callbacks: {
      subscribeEvents(handler): ReturnType<SDKAPI["subscribeEvents"]> {
        return rawClient.subscribeEvents(handler);
      },
    },
    core: client,
    closeAdmission,
    dispose(options = createShutdownOptions()): Promise<void> {
      if (disposePromise) return disposePromise;
      if (modelPath) {
        modelRefreshController?.abort();
        disposeSilentModelMetadataRefreshes(modelPath);
        unwatchFile(modelPath, onModelChange);
      }
      closeAdmission();
      try {
        beginDatabaseShutdown(options.deadlineAt);
      } catch (error) {
        if (!(error instanceof DatabaseNotInitializedError)) throw error;
      }
      disposePromise = collectCleanup(options, {
        backend: () => rawClient.dispose(options),
        mcp: () => McpManager.disposeAll(),
      })
        .then((result) => {
          if (result.status === "unconfirmed")
            throw new Error(result.errors.join("; "));
        })
        .finally(() => {
          closePersistentUiBackendDatabase();
        });
      return disposePromise;
    },
  };
}

export function buildCoreAPIImpl(
  options: CoreApiFactoryOptions = {},
): Promise<CoreApiHost> {
  return Promise.resolve().then(() => createCoreAPIHost(options));
}
