import { useI18n } from "../../i18n/index.js";
import type { UiMessage, UiMessagePart } from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  type ImageCardModel,
  PreviewableImageCards,
} from "../shared/ImageCards.js";
import { ConversationPresentation } from "./ConversationPresentation.js";

type ImagePart = Extract<UiMessagePart, { readonly type: "image" }>;
type Entry = { readonly url: string } | { readonly failed: true };

export function messageImageParts(
  message: Pick<UiMessage, "parts">,
): readonly ImagePart[] {
  return message.parts.filter(
    (part): part is ImagePart => part.type === "image",
  );
}

/**
 * A sent message's images as square cards. Each is read on demand through the
 * conversation's `loadPromptImage` and shown from a blob URL this component
 * owns and revokes. A failed read retries on click, and again by itself when
 * the loader changes (a new session binding).
 */
export function MessageImages(props: {
  readonly messageId: string;
  readonly parts: readonly ImagePart[];
}): ReactElement | null {
  const { t } = useI18n();
  const load = useContext(ConversationPresentation).loadPromptImage;
  const [entries, setEntries] = useState<ReadonlyMap<string, Entry>>(
    () => new Map(),
  );
  const inflight = useRef(new Map<string, AbortController>());
  const owned = useRef(new Set<string>());

  useEffect(
    () => (): void => {
      for (const controller of inflight.current.values()) controller.abort();
      inflight.current.clear();
      if (typeof URL.revokeObjectURL === "function")
        for (const url of owned.current) URL.revokeObjectURL(url);
      owned.current.clear();
      // StrictMode remounts: revoked URLs must not be shown again.
      setEntries(new Map());
    },
    [],
  );

  // A new loader means a new binding: what failed under the old one retries.
  useEffect(() => {
    setEntries((current) => {
      if (![...current.values()].some((entry) => "failed" in entry))
        return current;
      return new Map([...current].filter(([, entry]) => !("failed" in entry)));
    });
  }, [load]);

  useEffect(() => {
    if (!load) return;
    for (const part of props.parts) {
      const id = part.imageId;
      if (entries.has(id) || inflight.current.has(id)) continue;
      const controller = new AbortController();
      inflight.current.set(id, controller);
      const settle = (entry: Entry): void => {
        if (inflight.current.get(id) === controller)
          inflight.current.delete(id);
        if (controller.signal.aborted) {
          if ("url" in entry && typeof URL.revokeObjectURL === "function")
            URL.revokeObjectURL(entry.url);
          return;
        }
        if ("url" in entry) owned.current.add(entry.url);
        setEntries((current) => new Map(current).set(id, entry));
      };
      load(props.messageId, id, controller.signal).then(
        (blob) => {
          settle(
            blob === undefined || typeof URL.createObjectURL !== "function"
              ? { failed: true }
              : { url: URL.createObjectURL(blob) },
          );
        },
        () => {
          settle({ failed: true });
        },
      );
    }
  }, [entries, load, props.messageId, props.parts]);

  const images = useMemo(
    (): readonly ImageCardModel[] =>
      props.parts.map((part) => {
        const entry = entries.get(part.imageId);
        return {
          key: part.imageId,
          name: part.name,
          ...(entry === undefined
            ? { status: load ? "loading" : "unavailable" }
            : "url" in entry
              ? { url: entry.url }
              : { status: "failed" }),
        } satisfies ImageCardModel;
      }),
    [entries, load, props.parts],
  );
  return (
    <PreviewableImageCards
      className="ohb-message-images"
      images={images}
      label={t("conversation.images")}
      onRetry={(image) => {
        setEntries((current) => {
          const next = new Map(current);
          next.delete(image.key);
          return next;
        });
      }}
    />
  );
}
