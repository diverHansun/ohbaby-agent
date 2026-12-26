import { t } from "../../i18n/index.js";
import type { ConnectionState, WebSseEvent } from "./wire.js";
import { parseFilesSseEvent, requestDirectoryHeaders } from "ohbaby-sdk";

export interface DaemonEventStreamOptions {
  readonly baseUrl: string;
  readonly clientId: string;
  readonly directory?: string;
  readonly fetch?: typeof fetch;
  readonly token: string;
}

export interface DaemonEventStreamCallbacks {
  readonly onConnectionState?: (state: ConnectionState) => void;
  readonly onError?: (error: Error) => void;
  readonly onEvent?: (event: {
    readonly id?: number;
    readonly payload: WebSseEvent;
  }) => void | Promise<void>;
}

export interface DaemonEventStream {
  close(): Promise<void>;
  setLastEventId(seqNum: number): void;
  start(callbacks: DaemonEventStreamCallbacks): Promise<void>;
}

interface ParsedSseFrame {
  readonly data?: string;
  readonly id?: string;
}

const INITIAL_RECONNECT_DELAY_MS = 250;
const MAX_RECONNECT_DELAY_MS = 5_000;
const MISSED_HEARTBEAT_LIMIT = 3;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** One attempt may take this long to open and say hello before it is retried. */
export const EVENT_STREAM_ATTEMPT_TIMEOUT_MS = 10_000;
/** A backlog is worked off in slices this long, so the page can paint between. */
const MAX_BUSY_MS = 50;

/** Lets the page paint and handle input. A timer would be slowed in hidden tabs. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = (): void => {
      port1.close();
      resolve();
    };
    port2.postMessage(undefined);
  });
}

/**
 * The daemon refused this page outright: its token (401) or its client
 * registration (409) belongs to an earlier daemon run. Retrying cannot help;
 * only a reload picks up the new ones.
 */
export class DaemonEventsRejectedError extends Error {
  constructor(readonly status: 401 | 409) {
    super(`Daemon SSE failed with HTTP ${String(status)}`);
    this.name = "DaemonEventsRejectedError";
  }
}

/** The foreground command closed Web access. Retrying or reloading cannot reopen it. */
class WebAccessClosedError extends Error {
  constructor() {
    super(t("client.webClosed"));
  }
}

function requestUrl(baseUrl: string, path: string): string {
  if (baseUrl.length === 0) {
    return path;
  }
  return new URL(path, baseUrl).toString();
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timeout = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timeout);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function parseFrame(frame: string): ParsedSseFrame {
  const data: string[] = [];
  let id: string | undefined;
  for (const line of frame.split("\n")) {
    if (line.startsWith("id:")) {
      id = line.slice("id:".length).trim();
    } else if (line.startsWith("data:")) {
      data.push(line.slice("data:".length).trimStart());
    }
  }
  return {
    ...(data.length === 0 ? {} : { data: data.join("\n") }),
    ...(id === undefined ? {} : { id }),
  };
}

function parseEventData(data: string): WebSseEvent {
  const value = JSON.parse(data) as unknown;
  if (
    typeof value !== "object" ||
    value === null ||
    !("type" in value) ||
    typeof value.type !== "string"
  ) {
    throw new TypeError("Daemon SSE payload must include a type");
  }
  if (value.type === "files.changed" || value.type === "files.scope-changed") {
    const fileEvent = parseFilesSseEvent(value);
    if (!fileEvent) {
      throw new TypeError(`Invalid daemon SSE ${value.type} payload`);
    }
    return fileEvent;
  }
  return value as WebSseEvent;
}

export class FetchDaemonEventStream implements DaemonEventStream {
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly directory: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly token: string;
  private abortController: AbortController | undefined;
  private lastEventId: string | undefined;
  private loopPromise: Promise<void> | undefined;
  private wakeLoop: ((refreshLive?: boolean) => void) | undefined;

  constructor(options: DaemonEventStreamOptions) {
    this.baseUrl = options.baseUrl;
    this.clientId = options.clientId;
    this.directory = options.directory;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.token = options.token;
  }

  setLastEventId(seqNum: number): void {
    this.lastEventId = String(seqNum);
  }

  async start(callbacks: DaemonEventStreamCallbacks): Promise<void> {
    if (this.loopPromise) {
      return this.loopPromise;
    }
    const controller = new AbortController();
    this.abortController = controller;

    let ready = false;
    let resolveReady: () => void = () => undefined;
    let rejectReady: (error: unknown) => void = () => undefined;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    this.loopPromise = this.runLoop(callbacks, controller.signal, {
      reject(error): void {
        if (!ready) {
          ready = true;
          rejectReady(error);
        }
      },
      resolve(): void {
        if (!ready) {
          ready = true;
          resolveReady();
        }
      },
    }).finally(() => {
      // Closing while the first request is still opening must also settle
      // start(); otherwise a caller waiting for connect() can hang forever.
      resolveReady();
      if (this.abortController === controller) {
        this.abortController = undefined;
      }
      this.loopPromise = undefined;
    });

    await readyPromise;
  }

  /** Tries again now instead of waiting out the backoff; no second stream. */
  wake(): void {
    this.wakeLoop?.();
  }

  /** Ask for a new hello even if the stream still looks live. */
  refreshBinding(): void {
    this.wakeLoop?.(true);
  }

  async close(): Promise<void> {
    const pending = this.loopPromise;
    this.abortController?.abort();
    this.abortController = undefined;
    await pending?.catch(() => undefined);
  }

  private async runLoop(
    callbacks: DaemonEventStreamCallbacks,
    signal: AbortSignal,
    ready: {
      reject(error: unknown): void;
      resolve(): void;
    },
  ): Promise<void> {
    let firstAttempt = true;
    let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    const isClosed = (): boolean => signal.aborted;
    while (!isClosed()) {
      callbacks.onConnectionState?.(
        firstAttempt ? "connecting" : "reconnecting",
      );
      // Bound the open and hello wait separately from live stream inactivity.
      const attempt = new AbortController();
      const stop = (): void => {
        attempt.abort();
      };
      signal.addEventListener("abort", stop, { once: true });
      const outcome = { woken: false };
      const deadline = setTimeout(() => {
        attempt.abort(new Error("Daemon SSE did not respond in time"));
      }, EVENT_STREAM_ATTEMPT_TIMEOUT_MS);
      let live = false;
      const onHello = (): void => {
        clearTimeout(deadline);
        live = true;
      };
      this.wakeLoop = (refreshLive): void => {
        if (live && !refreshLive) return;
        if (live) firstAttempt = false;
        outcome.woken = true;
        attempt.abort();
      };
      try {
        await this.openOnce(callbacks, attempt, ready, onHello);
        if (signal.aborted) return;
        attempt.signal.throwIfAborted();
        callbacks.onConnectionState?.("reconnecting");
        reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof WebAccessClosedError) {
          callbacks.onConnectionState?.("disconnected");
          ready.reject(error);
          return;
        }
        if (outcome.woken) continue;
        const cause: unknown = attempt.signal.aborted
          ? attempt.signal.reason
          : error;
        const normalized =
          cause instanceof Error ? cause : new Error(String(cause));
        callbacks.onError?.(normalized);
        if (firstAttempt) {
          ready.reject(normalized);
        }
        if (normalized instanceof DaemonEventsRejectedError) return;
        reconnectDelayMs = Math.min(
          reconnectDelayMs * 2,
          MAX_RECONNECT_DELAY_MS,
        );
      } finally {
        clearTimeout(deadline);
        signal.removeEventListener("abort", stop);
        this.wakeLoop = undefined;
      }
      firstAttempt = false;
      const pause = new AbortController();
      const endPause = (): void => {
        pause.abort();
      };
      signal.addEventListener("abort", endPause, { once: true });
      this.wakeLoop = endPause;
      await delay(reconnectDelayMs, pause.signal);
      signal.removeEventListener("abort", endPause);
      this.wakeLoop = undefined;
    }
  }

  private async openOnce(
    callbacks: DaemonEventStreamCallbacks,
    attempt: AbortController,
    ready: { resolve(): void },
    onHello: () => void,
  ): Promise<void> {
    const { signal } = attempt;
    const headers: Record<string, string> = {
      accept: "text/event-stream",
      authorization: `Bearer ${this.token}`,
      ...requestDirectoryHeaders(this.directory),
      "x-ohbaby-client-id": this.clientId,
    };
    if (this.lastEventId !== undefined) {
      headers["last-event-id"] = this.lastEventId;
    }
    const response = await this.fetchImpl(
      requestUrl(this.baseUrl, "/v1/events"),
      {
        headers,
        signal,
      },
    );
    if (response.status === 403) throw new WebAccessClosedError();
    if (response.status === 401 || response.status === 409) {
      throw new DaemonEventsRejectedError(response.status);
    }
    if (!response.ok) {
      throw new Error(`Daemon SSE failed with HTTP ${String(response.status)}`);
    }
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Daemon SSE response body is missing");
    }

    // Fetch implementations may not propagate signal abort to a Response reader.
    // Cancel explicitly so a silent SSE cannot keep close() waiting forever.
    const cancel = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    let helloSeen = false;
    let idleDeadline: ReturnType<typeof setTimeout> | undefined;
    let lastFrameAt = 0;
    const onFrame = (event?: WebSseEvent): void => {
      lastFrameAt = performance.now();
      if (event?.type !== "hello" || helloSeen) return;
      helloSeen = true;
      onHello();

      // Older daemons may stay quiet indefinitely. Only arm this when the
      // server advertises how often it will send a heartbeat.
      const interval = event.heartbeatIntervalMs;
      if (
        typeof interval !== "number" ||
        !Number.isInteger(interval) ||
        interval <= 0
      )
        return;
      const idleLimit = interval * MISSED_HEARTBEAT_LIMIT;
      if (idleLimit > MAX_TIMER_DELAY_MS) return;
      const checkIdle = (): void => {
        const remaining = idleLimit - (performance.now() - lastFrameAt);
        if (remaining > 0) {
          idleDeadline = setTimeout(checkIdle, Math.ceil(remaining));
        } else {
          attempt.abort(new Error("Daemon SSE heartbeat timed out"));
        }
      };
      idleDeadline = setTimeout(checkIdle, idleLimit);
    };

    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      await this.readFrames(reader, callbacks, signal, ready, onFrame);
    } finally {
      clearTimeout(idleDeadline);
      signal.removeEventListener("abort", cancel);
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  private async readFrames(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    callbacks: DaemonEventStreamCallbacks,
    signal: AbortSignal,
    ready: { resolve(): void },
    onFrame: (event?: WebSseEvent) => void,
  ): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    let yieldedAt = performance.now();
    for (;;) {
      if (signal.aborted) {
        return;
      }
      const read = await reader.read();
      if (read.done) {
        return;
      }
      buffer += decoder.decode(read.value, { stream: true });
      for (;;) {
        signal.throwIfAborted();
        const boundary = buffer.indexOf("\n\n");
        if (boundary < 0) {
          break;
        }
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        await this.handleFrame(frame, callbacks, ready, onFrame);
        if (performance.now() - yieldedAt > MAX_BUSY_MS) {
          await nextTask();
          yieldedAt = performance.now();
        }
      }
    }
  }

  private async handleFrame(
    rawFrame: string,
    callbacks: DaemonEventStreamCallbacks,
    ready: { resolve(): void },
    onFrame: (event?: WebSseEvent) => void,
  ): Promise<void> {
    if (rawFrame === ": ohbaby-disconnect") throw new WebAccessClosedError();
    if (rawFrame === ": heartbeat") {
      onFrame();
      return;
    }
    const frame = parseFrame(rawFrame);
    if (!frame.data) {
      return;
    }
    const event = parseEventData(frame.data);
    onFrame(event);
    if (event.type === "hello") {
      callbacks.onConnectionState?.("live");
      ready.resolve();
    }
    const id = frame.id?.trim();
    const parsedId =
      id === undefined || id.length === 0 ? undefined : Number(id);
    await callbacks.onEvent?.({
      ...(parsedId === undefined ||
      !Number.isSafeInteger(parsedId) ||
      parsedId < 0
        ? {}
        : { id: parsedId }),
      payload: event,
    });
  }
}
