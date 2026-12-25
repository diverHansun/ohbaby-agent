import {
  TERMINAL_MAX_INPUT_BYTES,
  TERMINAL_PROTOCOL,
  TERMINAL_SSH_PREFIX,
  TERMINAL_TOKEN_PREFIX,
  type TerminalCreateRequest,
  type TerminalInfo,
  type TerminalOwner,
} from "ohbaby-sdk";
import { createDaemonHttpClient, type DaemonHttpClient } from "./http.js";
import type { OhbabyBootstrapConfig } from "./wire.js";

/** base64url of the UTF-8 bytes, as the server decodes the token subprotocol. */
export function encodeTokenProtocol(token: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(token))
    binary += String.fromCharCode(byte);
  return `${TERMINAL_TOKEN_PREFIX}${btoa(binary)
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "")}`;
}

/** The attach URL on the daemon's origin; the token never goes into it. */
export function terminalSocketUrl(
  baseUrl: string,
  id: string,
  origin?: string,
  owner?: TerminalOwner,
  clientId?: string,
): string {
  const url = new URL(
    `/v1/terminals/${encodeURIComponent(id)}/attach`,
    baseUrl.length > 0 ? baseUrl : (origin ?? globalThis.location.origin),
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.search = ownerQuery(owner);
  if (clientId) url.searchParams.set("clientId", clientId);
  return url.toString();
}

function ownerQuery(owner?: TerminalOwner, force = false): string {
  const query = new URLSearchParams();
  if (owner?.sessionId) query.set("sessionId", owner.sessionId);
  if (owner?.draftId) query.set("draftId", owner.draftId);
  if (force) query.set("force", "1");
  return query.size ? "?" + query.toString() : "";
}

/**
 * Splits input so each complete `{ type: "input", data }` frame stays within
 * the server's limit in UTF-8 bytes, without splitting a character. Typed keys
 * pass through as one chunk.
 */
export function chunkTerminalInput(
  data: string,
  limit = TERMINAL_MAX_INPUT_BYTES,
): string[] {
  const encoder = new TextEncoder();
  const bytes = (text: string): number => encoder.encode(text).length;
  const envelope = bytes(JSON.stringify({ type: "input", data: "" }));
  if (envelope + bytes(JSON.stringify(data)) - 2 <= limit) return [data];
  const chunks: string[] = [];
  let current = "";
  let used = envelope;
  for (const character of data) {
    // JSON escapes are per character, so frame sizes add up exactly.
    const cost = bytes(JSON.stringify(character)) - 2;
    if (current.length > 0 && used + cost > limit) {
      chunks.push(current);
      current = "";
      used = envelope;
    }
    current += character;
    used += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** What the right panel needs from the daemon's terminals. */
export interface TerminalApi {
  list(owner?: TerminalOwner): Promise<readonly TerminalInfo[]>;
  listDrafts?(): Promise<readonly TerminalInfo[]>;
  create(
    input: TerminalCreateRequest & { readonly directory: string | null },
  ): Promise<TerminalInfo>;
  close(id: string, force: boolean, owner?: TerminalOwner): Promise<void>;
  connect(id: string, owner?: TerminalOwner): WebSocket;
}

/**
 * Terminals belong to the daemon, not to a workspace instance, so this sits
 * beside `UiBackendClient` instead of inside it (architecture §2).
 */
export class TerminalClient implements TerminalApi {
  constructor(
    private readonly config: OhbabyBootstrapConfig,
    private readonly fetchImpl?: typeof fetch,
    private readonly getClientId: () => string | undefined = () =>
      config.clientId,
  ) {}

  private http(directory?: string): DaemonHttpClient {
    return createDaemonHttpClient(
      { ...this.config, directory, clientId: this.getClientId() ?? "" },
      this.fetchImpl,
    );
  }

  list(owner?: TerminalOwner): Promise<readonly TerminalInfo[]> {
    return this.fetchList(ownerQuery(owner));
  }

  listDrafts(): Promise<readonly TerminalInfo[]> {
    return this.fetchList("?drafts=1");
  }

  private async fetchList(query: string): Promise<readonly TerminalInfo[]> {
    const response = await this.http().request<{
      readonly terminals: readonly TerminalInfo[];
    }>("/v1/terminals" + query, { manageSsh: true });
    return response.terminals;
  }

  /**
   * `directory` null opens in the home directory (D3). A `sessionId` wins
   * over it: the daemon opens the chat's own folder, creating `scratch/`
   * when the chat has no project.
   */
  async create(
    input: TerminalCreateRequest & { readonly directory: string | null },
  ): Promise<TerminalInfo> {
    const http = this.http(
      input.draft || input.sessionId
        ? undefined
        : (input.directory ?? undefined),
    );
    const response = await http.request<{ readonly terminal: TerminalInfo }>(
      "/v1/terminals",
      {
        body: {
          cols: input.cols,
          rows: input.rows,
          draft: input.draft,
          draftId: input.draftId,
          ...(input.sessionId === undefined
            ? {}
            : { sessionId: input.sessionId }),
        },
        method: "POST",
        manageSsh: true,
      },
    );
    return response.terminal;
  }

  async close(
    id: string,
    force: boolean,
    owner?: TerminalOwner,
  ): Promise<void> {
    await this.http().request(
      `/v1/terminals/${encodeURIComponent(id)}${ownerQuery(owner, force)}`,
      { method: "DELETE", manageSsh: true },
    );
  }

  connect(id: string, owner?: TerminalOwner): WebSocket {
    const token = this.config.sshManagementToken;
    return new WebSocket(
      terminalSocketUrl(
        this.config.baseUrl,
        id,
        undefined,
        owner,
        this.getClientId(),
      ),
      [
        TERMINAL_PROTOCOL,
        encodeTokenProtocol(this.config.token),
        ...(token ? [TERMINAL_SSH_PREFIX + token] : []),
      ],
    );
  }
}
