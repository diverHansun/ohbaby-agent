import { Box, Text, useInput } from "ink";
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  automaticTokenLimitText,
  connectUrlPathWarning,
} from "ohbaby-sdk";
import type {
  CoreAPI,
  UiCurrentModelConfig,
  UiConnectModelInput,
  UiConnectModelInterfaceProvider,
  UiRunStatus,
  UiEventHandler,
  UiUnsubscribe,
} from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useContext, useEffect, useRef, useState } from "react";
import { OverlayBodyRowsContext } from "./overlay-card.js";
import { useTheme } from "../../theme/index.js";

type ConnectFieldKey =
  | "provider"
  | "baseUrl"
  | "apiKeyEnv"
  | "apiKey"
  | "model"
  | "contextWindowTokens"
  | "maxOutputTokens"
  | "interfaceProvider";

interface ConnectField {
  readonly key: ConnectFieldKey;
  readonly label: string;
  readonly optional?: boolean;
  readonly secret?: boolean;
}

interface ConnectDraft {
  readonly interfaceProvider: UiConnectModelInterfaceProvider | "";
  readonly provider: string;
  readonly baseUrl: string;
  readonly apiKeyEnv: string;
  readonly apiKey: string;
  readonly model: string;
  readonly contextWindowTokens: string;
  readonly maxOutputTokens: string;
}

interface PendingSave {
  readonly input: UiConnectModelInput;
  readonly key: string;
  readonly secret?: string;
}

type SaveState =
  | { readonly kind: "idle" }
  | { readonly kind: "saving" }
  | { readonly kind: "saved"; readonly warning?: string }
  | { readonly kind: "error"; readonly message: string };

const CONNECT_FIELDS: readonly ConnectField[] = [
  { key: "provider", label: "Provider" },
  { key: "baseUrl", label: "Base URL" },
  { key: "apiKeyEnv", label: "API key env", optional: true },
  { key: "apiKey", label: "API key value", optional: true, secret: true },
  { key: "model", label: "Model name" },
  { key: "contextWindowTokens", label: "Context window", optional: true },
  { key: "maxOutputTokens", label: "Max output tokens", optional: true },
  { key: "interfaceProvider", label: "Protocol" },
];

const PROTOCOLS: readonly UiConnectModelInterfaceProvider[] = [
  "openai-compatible",
  "openai-responses",
  "anthropic",
];

const EMPTY_DRAFT: ConnectDraft = {
  interfaceProvider: "",
  apiKey: "",
  apiKeyEnv: "",
  baseUrl: "",
  contextWindowTokens: "",
  maxOutputTokens: "",
  model: "",
  provider: "",
};

export interface ConnectPanelProps {
  readonly client: CoreAPI;
  readonly subscribeEvents?: (handler: UiEventHandler) => UiUnsubscribe;
  readonly onClose: () => void;
  readonly runtime: UiRunStatus;
}

export function ConnectPanel({
  client,
  subscribeEvents,
  onClose,
}: ConnectPanelProps): ReactElement {
  const theme = useTheme();
  const bodyRows = useContext(OverlayBodyRowsContext);
  const [currentModel, setCurrentModel] = useState<UiCurrentModelConfig | null>(
    null,
  );
  const clearedOverridesRef = useRef(
    new Set<"contextWindowTokens" | "maxOutputTokens">(),
  );
  const [draft, setDraft] = useState<ConnectDraft>(EMPTY_DRAFT);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [editingField, setEditingField] = useState<ConnectFieldKey | null>(
    null,
  );
  const [editValue, setEditValue] = useState("");
  const [saveState, setSaveState] = useState<SaveState>({ kind: "idle" });
  const draftRef = useRef<ConnectDraft>(EMPTY_DRAFT);
  const selectedIndexRef = useRef(0);
  const editingFieldRef = useRef<ConnectFieldKey | null>(null);
  const hasLocalEditRef = useRef(false);
  const editValueRef = useRef("");
  const lastSavedPayloadKeyRef = useRef<string | null>(null);
  const inFlightSaveKeyRef = useRef<string | null>(null);
  const latestSaveKeyRef = useRef<string | null>(null);
  const pendingSaveRef = useRef<PendingSave | null>(null);
  const lastSavedWarningRef = useRef<string | undefined>(undefined);

  const visibleUrl = editingField === "baseUrl" ? editValue : draft.baseUrl;
  const visibleModel = editingField === "model" ? editValue : draft.model;
  const visibleProtocol =
    editingField === "interfaceProvider"
      ? PROTOCOLS.find((protocol) => protocol === editValue)
      : draft.interfaceProvider || inferInterfaceProvider(visibleUrl);
  const urlPathWarning =
    visibleProtocol === undefined
      ? undefined
      : connectUrlPathWarning(visibleUrl, visibleProtocol, visibleModel);

  const replaceEditValue = (nextValue: string): void => {
    editValueRef.current = nextValue;
    setEditValue(nextValue);
  };

  const replaceEditingField = (nextField: ConnectFieldKey | null): void => {
    editingFieldRef.current = nextField;
    setEditingField(nextField);
  };

  const replaceDraft = (nextDraft: ConnectDraft): void => {
    draftRef.current = nextDraft;
    setDraft(nextDraft);
  };

  const replaceSelectedIndex = (nextIndex: number): void => {
    selectedIndexRef.current = nextIndex;
    setSelectedIndex(nextIndex);
  };

  useEffect(() => {
    let active = true;
    let generation = 0;
    let initialized = false;
    const refresh = (): void => {
      const request = ++generation;
      void client
        .getCurrentModel()
        .then((current) => {
          if (!active || request !== generation) return;
          setCurrentModel(current);
          if (!initialized && current !== null && !hasLocalEditRef.current) {
            replaceDraft(draftFromCurrentModel(current));
          }
          initialized = true;
        })
        .catch(() => undefined);
    };
    const unsubscribe = subscribeEvents?.((event) => {
      if (event.type === "model.invalidated") refresh();
    });
    refresh();
    return (): void => {
      active = false;
      generation++;
      unsubscribe?.();
    };
  }, [client, subscribeEvents]);

  const startSave = (save: PendingSave): void => {
    inFlightSaveKeyRef.current = save.key;
    setSaveState({ kind: "saving" });
    void client
      .connectModel(save.input)
      .then((result) => {
        lastSavedPayloadKeyRef.current = save.key;
        lastSavedWarningRef.current = readConnectWarning(result);
        if (pendingSaveRef.current === null) {
          setSaveState(
            latestSaveKeyRef.current === save.key
              ? savedState(lastSavedWarningRef.current)
              : { kind: "idle" },
          );
        }
      })
      .catch((caught: unknown) => {
        if (
          pendingSaveRef.current === null &&
          latestSaveKeyRef.current === save.key
        ) {
          setSaveState({
            kind: "error",
            message: sanitizeError(caught, save.secret),
          });
        }
      })
      .finally(() => {
        if (inFlightSaveKeyRef.current === save.key) {
          inFlightSaveKeyRef.current = null;
        }
        const pending = pendingSaveRef.current;
        if (pending !== null) {
          pendingSaveRef.current = null;
          if (pending.key === lastSavedPayloadKeyRef.current) {
            setSaveState(savedState(lastSavedWarningRef.current));
            return;
          }
          startSave(pending);
        }
      });
  };

  const maybeSave = (nextDraft: ConnectDraft): void => {
    const payload = buildPayload(nextDraft, clearedOverridesRef.current);
    if (payload.kind === "incomplete") {
      latestSaveKeyRef.current = null;
      pendingSaveRef.current = null;
      if (inFlightSaveKeyRef.current === null) {
        setSaveState({ kind: "idle" });
      }
      return;
    }
    if (payload.kind === "error") {
      latestSaveKeyRef.current = null;
      pendingSaveRef.current = null;
      setSaveState({ kind: "error", message: payload.message });
      return;
    }

    const payloadKey = JSON.stringify(payload.input);
    latestSaveKeyRef.current = payloadKey;
    if (payloadKey === lastSavedPayloadKeyRef.current) {
      pendingSaveRef.current = null;
      setSaveState(savedState(lastSavedWarningRef.current));
      return;
    }

    const save = {
      input: payload.input,
      key: payloadKey,
      ...(payload.input.apiKey === undefined
        ? {}
        : { secret: payload.input.apiKey }),
    };
    if (inFlightSaveKeyRef.current !== null) {
      pendingSaveRef.current =
        payloadKey === inFlightSaveKeyRef.current ? null : save;
      setSaveState({ kind: "saving" });
      return;
    }
    startSave(save);
  };

  useInput(
    (value, key) => {
      if (key.shift && (key.pageUp || key.pageDown || key.home || key.end))
        return;
      const isReturn = key.return || value === "\r" || value === "\n";
      const activeEditingField = editingFieldRef.current;
      if (activeEditingField !== null) {
        if (key.escape) {
          replaceEditingField(null);
          replaceEditValue("");
          return;
        }
        if (isReturn) {
          const nextDraft = updateDraft(
            draftRef.current,
            activeEditingField,
            editValueRef.current,
          );
          const changed =
            nextDraft[activeEditingField] !==
            draftRef.current[activeEditingField];
          if (
            changed &&
            (activeEditingField === "contextWindowTokens" ||
              activeEditingField === "maxOutputTokens")
          ) {
            if (nextDraft[activeEditingField] === "")
              clearedOverridesRef.current.add(activeEditingField);
            else clearedOverridesRef.current.delete(activeEditingField);
          }
          hasLocalEditRef.current = true;
          replaceDraft(nextDraft);
          replaceEditingField(null);
          replaceEditValue("");
          if (changed) maybeSave(nextDraft);
          return;
        }
        if (activeEditingField === "interfaceProvider") {
          if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) {
            const index = PROTOCOLS.indexOf(
              editValueRef.current as UiConnectModelInterfaceProvider,
            );
            const direction = key.downArrow || key.pageDown ? 1 : -1;
            replaceEditValue(
              PROTOCOLS[
                (index + direction + PROTOCOLS.length) % PROTOCOLS.length
              ],
            );
          }
          return;
        }
        if (key.backspace || key.delete || isBackspaceInput(value)) {
          hasLocalEditRef.current = true;
          replaceEditValue(editValueRef.current.slice(0, -1));
          return;
        }
        if (isPrintableInput(value) && !key.ctrl && !key.meta) {
          hasLocalEditRef.current = true;
          replaceEditValue(editValueRef.current + value);
        }
        return;
      }

      if (key.escape) {
        onClose();
        return;
      }
      if (key.downArrow || key.pageDown) {
        replaceSelectedIndex(
          (selectedIndexRef.current + 1) % CONNECT_FIELDS.length,
        );
        return;
      }
      if (key.upArrow || key.pageUp) {
        replaceSelectedIndex(
          (selectedIndexRef.current - 1 + CONNECT_FIELDS.length) %
            CONNECT_FIELDS.length,
        );
        return;
      }
      if (isReturn) {
        const selectedField = CONNECT_FIELDS[selectedIndexRef.current];
        replaceEditingField(selectedField.key);
        replaceEditValue(
          selectedField.key === "interfaceProvider"
            ? draftRef.current.interfaceProvider ||
                inferInterfaceProvider(draftRef.current.baseUrl)
            : draftRef.current[selectedField.key],
        );
      }
    },
    { isActive: true },
  );

  const fieldRows =
    bodyRows === undefined
      ? CONNECT_FIELDS.length
      : Math.max(
          1,
          bodyRows -
            2 -
            (editingField === "interfaceProvider" ? PROTOCOLS.length : 0) -
            (urlPathWarning ? 1 : 0) -
            (currentModel?.reasoningNotice ? 1 : 0),
        );
  const fieldStart = Math.max(0, selectedIndex - fieldRows + 1);
  const normalizedDraftUrl = /[?#]/u.test(draft.baseUrl)
    ? draft.baseUrl
    : draft.baseUrl.replace(/\/+$/u, "");
  const contextModel =
    currentModel?.model === draft.model &&
    currentModel.provider === draft.provider &&
    (currentModel.baseUrl === draft.baseUrl ||
      currentModel.baseUrl === normalizedDraftUrl) &&
    currentModel.interfaceProvider ===
      (draft.interfaceProvider || inferInterfaceProvider(draft.baseUrl))
      ? currentModel
      : undefined;
  return (
    <Box flexDirection="column">
      <Box flexDirection="column" marginTop={bodyRows === undefined ? 1 : 0}>
        {CONNECT_FIELDS.slice(fieldStart, fieldStart + fieldRows).map(
          (field, index) => (
            <ConnectFieldRow
              draft={draft}
              contextModel={contextModel}
              editValue={editValue}
              editingField={editingField}
              field={field}
              isSelected={fieldStart + index === selectedIndex}
              key={field.key}
            />
          ),
        )}
      </Box>
      {editingField === "interfaceProvider" ? (
        <Box flexDirection="column" marginLeft={2}>
          {PROTOCOLS.map((protocol) => (
            <Text
              key={protocol}
              bold={protocol === editValue}
              color={protocol === editValue ? theme.editing : undefined}
            >
              {protocol === editValue ? "> " : "  "}
              {protocol}
            </Text>
          ))}
        </Box>
      ) : null}
      {urlPathWarning ? (
        <Text
          wrap={bodyRows === undefined ? "wrap" : "truncate-end"}
          color={theme.status.warning}
        >
          {urlPathWarning}
        </Text>
      ) : null}
      {currentModel?.reasoningNotice ===
      "unsupported-anthropic-effort-cleared" ? (
        <Text
          color={theme.status.warning}
          wrap={bodyRows === undefined ? "wrap" : "truncate-end"}
        >
          Reasoning Effort: unsupported Anthropic preference cleared.
        </Text>
      ) : null}
      {bodyRows !== undefined ? (
        <Text dimColor wrap="truncate-end">
          ↑↓ fields · Enter edit · Esc back · {fieldStart + 1}–
          {Math.min(CONNECT_FIELDS.length, fieldStart + fieldRows)}/
          {CONNECT_FIELDS.length}
        </Text>
      ) : null}
      <Box
        marginTop={bodyRows === undefined ? 1 : 0}
        height={bodyRows === undefined ? undefined : 1}
        overflow="hidden"
      >
        <ConnectStatusLine saveState={saveState} />
      </Box>
    </Box>
  );
}

function ConnectFieldRow({
  draft,
  contextModel,
  editValue,
  editingField,
  field,
  isSelected,
}: {
  readonly draft: ConnectDraft;
  readonly contextModel?: UiCurrentModelConfig;
  readonly editValue: string;
  readonly editingField: ConnectFieldKey | null;
  readonly field: ConnectField;
  readonly isSelected: boolean;
}): ReactElement {
  const theme = useTheme();
  const compact = useContext(OverlayBodyRowsContext) !== undefined;
  const isEditing = editingField === field.key;
  const rawValue = isEditing
    ? editValue
    : field.key === "interfaceProvider"
      ? draft.interfaceProvider || inferInterfaceProvider(draft.baseUrl)
      : draft[field.key];
  const displayValue = field.secret ? maskSecret(rawValue) : rawValue;
  // An empty token field shows what it falls back to, like a placeholder.
  let automatic: string | undefined;
  if (!isEditing && rawValue === "") {
    if (field.key === "contextWindowTokens") {
      automatic = automaticTokenLimitText(field.key, contextModel);
    } else if (field.key === "maxOutputTokens") {
      const context = parseOptionalPositiveInteger(
        editingField === "contextWindowTokens"
          ? editValue
          : draft.contextWindowTokens,
        "Context window",
      );
      automatic = automaticTokenLimitText(field.key, {
        effectiveContextWindowTokens:
          (context.kind === "ok" ? context.value : undefined) ??
          contextModel?.detectedContextWindowTokens ??
          DEFAULT_CONTEXT_WINDOW_TOKENS,
      });
    }
  }
  const prefix = isSelected ? "> " : "  ";
  const label = field.label.padEnd(18, " ");

  return (
    <Text
      wrap={compact ? "truncate-middle" : "wrap"}
      color={
        isEditing ? theme.editing : isSelected ? theme.text.strong : undefined
      }
    >
      {prefix}
      <Text bold>{label}</Text>
      {automatic !== undefined ? (
        <Text dimColor>{automatic}</Text>
      ) : (
        <>
          {field.optional ? <Text dimColor>optional </Text> : null}
          {displayValue}
        </>
      )}
      {isEditing ? <Text>▏ [editing]</Text> : null}
      {isEditing && field.key === "interfaceProvider" ? (
        <Text dimColor> ↑/↓ choose · Enter commit · Esc cancel</Text>
      ) : null}
    </Text>
  );
}

function ConnectStatusLine({
  saveState,
}: {
  readonly saveState: SaveState;
}): ReactElement {
  const theme = useTheme();

  switch (saveState.kind) {
    case "saving":
      return <Text color={theme.status.running}>saving</Text>;
    case "saved":
      return saveState.warning === undefined ? (
        <Text color={theme.status.success}>saved</Text>
      ) : (
        <Text color={theme.status.warning}>saved - {saveState.warning}</Text>
      );
    case "error":
      return <Text color={theme.status.error}>{saveState.message}</Text>;
    case "idle":
      return <Text> </Text>;
  }
}

function savedState(warning: string | undefined): SaveState {
  return warning === undefined ? { kind: "saved" } : { kind: "saved", warning };
}

function readConnectWarning(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return undefined;
  }
  const warning = (result as Record<string, unknown>).warning;
  return typeof warning === "string" && warning.trim() !== ""
    ? warning
    : undefined;
}

type PayloadBuildResult =
  | { readonly kind: "incomplete" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly input: UiConnectModelInput };

function draftFromCurrentModel(current: UiCurrentModelConfig): ConnectDraft {
  return {
    interfaceProvider: current.interfaceProvider,
    apiKey: "",
    apiKeyEnv: current.apiKeyEnv ?? "",
    baseUrl: current.baseUrl,
    contextWindowTokens:
      current.contextWindowTokens === undefined
        ? ""
        : String(current.contextWindowTokens),
    maxOutputTokens:
      current.maxOutputTokens === undefined
        ? ""
        : String(current.maxOutputTokens),
    model: current.model,
    provider: current.provider,
  };
}

function buildPayload(
  draft: ConnectDraft,
  clearedOverrides: ReadonlySet<"contextWindowTokens" | "maxOutputTokens">,
): PayloadBuildResult {
  const provider = draft.provider.trim();
  const baseUrl = draft.baseUrl.trim();
  const interfaceProvider =
    draft.interfaceProvider || inferInterfaceProvider(baseUrl);
  const apiKeyEnv = draft.apiKeyEnv.trim();
  const apiKey = draft.apiKey.trim();
  const model = draft.model.trim();

  if (!provider || !baseUrl || !model) {
    return { kind: "incomplete" };
  }

  const contextWindowTokens = parseOptionalPositiveInteger(
    draft.contextWindowTokens,
    "Context window",
  );
  if (contextWindowTokens.kind === "error") {
    return contextWindowTokens;
  }
  const maxOutputTokens = parseOptionalPositiveInteger(
    draft.maxOutputTokens,
    "Max output tokens",
  );
  if (maxOutputTokens.kind === "error") {
    return maxOutputTokens;
  }

  return {
    input: {
      ...(apiKey === "" ? {} : { apiKey }),
      ...(apiKeyEnv === "" ? {} : { apiKeyEnv }),
      baseUrl,
      ...(contextWindowTokens.value !== undefined
        ? { contextWindowTokens: contextWindowTokens.value }
        : clearedOverrides.has("contextWindowTokens")
          ? { contextWindowTokens: null }
          : {}),
      interfaceProvider,
      ...(maxOutputTokens.value !== undefined
        ? { maxOutputTokens: maxOutputTokens.value }
        : clearedOverrides.has("maxOutputTokens")
          ? { maxOutputTokens: null }
          : {}),
      model,
      provider,
    },
    kind: "ready",
  };
}

function parseOptionalPositiveInteger(
  value: string,
  label: string,
):
  | { readonly kind: "ok"; readonly value?: number }
  | { readonly kind: "error"; readonly message: string } {
  const trimmed = value.trim();
  if (!trimmed) {
    return { kind: "ok" };
  }
  if (!/^\d+$/u.test(trimmed)) {
    return { kind: "error", message: `${label} must be a positive integer` };
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? { kind: "ok", value: parsed }
    : { kind: "error", message: `${label} must be a positive integer` };
}

function updateDraft(
  draft: ConnectDraft,
  field: ConnectFieldKey,
  value: string,
): ConnectDraft {
  const trimmedValue = value.trim();
  if (field === "baseUrl") {
    return {
      ...draft,
      baseUrl: trimmedValue,
      interfaceProvider:
        draft.interfaceProvider ||
        (trimmedValue ? inferInterfaceProvider(trimmedValue) : ""),
    };
  }
  return {
    ...draft,
    [field]: trimmedValue,
  };
}

function inferInterfaceProvider(
  baseUrl: string,
): UiConnectModelInterfaceProvider {
  const lower = baseUrl.toLowerCase();
  return lower.includes("anthropic") ||
    lower.includes("/api/anthropic") ||
    lower.endsWith("/anthropic") ||
    lower.includes("/v1/messages")
    ? "anthropic"
    : "openai-compatible";
}

function maskSecret(value: string): string {
  return "*".repeat(value.length);
}

function isBackspaceInput(value: string): boolean {
  return value === "\b" || value === "\u007F";
}

function isPrintableInput(value: string): boolean {
  if (value === "") {
    return false;
  }
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 31 || code === 127) {
      return false;
    }
  }
  return true;
}

function sanitizeError(error: unknown, secret?: string): string {
  const message =
    error instanceof Error ? error.message : "Model connection failed";
  const withoutExactSecret =
    secret && secret.trim() !== ""
      ? message.split(secret).join("[redacted]")
      : message;
  return withoutExactSecret
    .replace(/https?:\/\/[^\s)]*/giu, "[redacted-url]")
    .replace(
      /((?:api[_-]?key|access[_-]?token|auth[_-]?token|token)=)[^&\s)]+/giu,
      "$1[redacted]",
    )
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, "sk-[redacted]");
}
