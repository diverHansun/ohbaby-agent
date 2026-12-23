import { t } from "../../i18n/index.js";
/**
 * Post-render image enhancement for `MarkdownBlock` (A6, A7).
 *
 * Rendered Markdown contains only `<span class="ohb-md-image" data-file-src>`
 * placeholders — never live `<img>` tags — so nothing loads until one of these
 * passes decides it may. `enhanceImages` turns remote placeholders into
 * click-to-open links showing the host, and loads local images through the
 * host-provided `loadImage` function, owning and revoking every returned blob
 * ObjectURL on update or unmount. Agent answers in the conversation also run
 * `enhanceRemoteImages`, which shows `http(s)` images in place.
 */

export type MarkdownImageLoader = (
  src: string,
  signal: AbortSignal,
) => Promise<string | undefined>;

const REMOTE_IMAGE = /^https?:\/\//iu;
const BLOCKED_IMAGE_SCHEME = /^(?:data|file):/iu;

function parseRemoteUrl(raw: string): URL | undefined {
  if (!REMOTE_IMAGE.test(raw)) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function revokeUrl(url: string): void {
  if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
}

/**
 * A remote image left as text: alt and host, and outside a link a click or
 * Enter opens it in a new tab. Returns the undo.
 */
function showRemotePlaceholder(node: HTMLElement, remote: URL): () => void {
  const undo: (() => void)[] = [];
  node.dataset.imageKind = "remote";
  undo.push(() => {
    delete node.dataset.imageKind;
  });
  if (remote.hostname && !node.textContent.includes(remote.hostname)) {
    const host = document.createElement("span");
    host.className = "ohb-md-image-host";
    host.textContent = remote.hostname;
    node.append(host);
    undo.push(() => {
      host.remove();
    });
  }
  if (!node.closest("a")) {
    const open = (event: Event): void => {
      event.preventDefault();
      window.open(remote.href, "_blank", "noopener,noreferrer");
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Enter") open(event);
    };
    node.setAttribute("role", "link");
    node.setAttribute("tabindex", "0");
    node.setAttribute("title", remote.href);
    node.addEventListener("click", open);
    node.addEventListener("keydown", onKeyDown);
    undo.push(() => {
      node.removeEventListener("click", open);
      node.removeEventListener("keydown", onKeyDown);
      node.removeAttribute("role");
      node.removeAttribute("tabindex");
      node.removeAttribute("title");
    });
  }
  return () => {
    for (const step of undo) step();
  };
}

/**
 * Shows `http(s)` placeholders under `root` as images, without a referrer.
 * One that fails to load goes back to the remote placeholder. `cancel()`
 * restores every placeholder, so a re-run starts from the same DOM.
 */
export function enhanceRemoteImages(root: HTMLElement): { cancel: () => void } {
  const cleanups: (() => void)[] = [];
  for (const node of root.querySelectorAll<HTMLElement>("[data-file-src]")) {
    const remote = parseRemoteUrl(node.dataset.fileSrc ?? "");
    if (!remote) continue;
    const img = document.createElement("img");
    let undoPlaceholder: (() => void) | undefined;
    const onError = (): void => {
      img.replaceWith(node);
      undoPlaceholder = showRemotePlaceholder(node, remote);
    };
    // Attributes and the listener go on first: setting `src` starts the load.
    img.setAttribute("referrerpolicy", "no-referrer");
    img.setAttribute("loading", "lazy");
    img.setAttribute("decoding", "async");
    img.alt = node.textContent;
    img.addEventListener("error", onError, { once: true });
    img.src = remote.href;
    node.replaceWith(img);
    cleanups.push(() => {
      img.removeEventListener("error", onError);
      // After a failure the image is already gone and this does nothing.
      img.replaceWith(node);
      undoPlaceholder?.();
    });
  }
  return {
    cancel: (): void => {
      for (const cleanup of cleanups) cleanup();
      cleanups.length = 0;
    },
  };
}

/**
 * Enhances `[data-file-src]` placeholders under `root`; with `skipRemote` the
 * remote ones belong to `enhanceRemoteImages`.
 * Returns `cancel()`, which aborts in-flight loads, removes listeners, restores
 * placeholders (so StrictMode double-effects stay idempotent), and revokes all
 * blob ObjectURLs owned by this pass.
 */
export function enhanceImages(
  root: HTMLElement,
  loadImage?: MarkdownImageLoader,
  { skipRemote = false }: { readonly skipRemote?: boolean } = {},
): { cancel: () => void } {
  const placeholders = [
    ...root.querySelectorAll<HTMLElement>("[data-file-src]"),
  ];
  if (placeholders.length === 0) return { cancel: () => undefined };

  const controller = new AbortController();
  const ownedUrls: string[] = [];
  const cleanups: (() => void)[] = [];
  const localGroups = new Map<string, HTMLElement[]>();

  for (const node of placeholders) {
    const rawSrc = node.dataset.fileSrc ?? "";
    const alt = node.textContent;

    const remote = parseRemoteUrl(rawSrc);
    if (remote) {
      if (!skipRemote) cleanups.push(showRemotePlaceholder(node, remote));
      continue;
    }

    if (!rawSrc || !loadImage || BLOCKED_IMAGE_SCHEME.test(rawSrc)) {
      node.dataset.imageKind = "fallback";
      cleanups.push(() => {
        delete node.dataset.imageKind;
      });
      continue;
    }

    const group = localGroups.get(rawSrc);
    if (group) group.push(node);
    else localGroups.set(rawSrc, [node]);
    // Keep original alt accessible even if replaced and restored later.
    node.dataset.imageAlt = alt;
  }

  if (loadImage) {
    for (const [src, group] of localGroups) {
      let pending: Promise<string | undefined>;
      try {
        pending = Promise.resolve(loadImage(src, controller.signal));
      } catch (error: unknown) {
        pending = Promise.reject(
          error instanceof Error ? error : new Error(t("shared.imageFailed")),
        );
      }
      pending.then(
        (url) => {
          if (!url?.startsWith("blob:")) {
            if (!controller.signal.aborted) {
              for (const node of group) {
                node.dataset.imageKind = "fallback";
                cleanups.push(() => {
                  delete node.dataset.imageKind;
                });
              }
            }
            return;
          }
          if (controller.signal.aborted) {
            revokeUrl(url);
            return;
          }
          ownedUrls.push(url);
          for (const node of group) {
            const img = document.createElement("img");
            img.src = url;
            img.alt = node.dataset.imageAlt ?? node.textContent;
            node.replaceWith(img);
            cleanups.push(() => {
              img.replaceWith(node);
              delete node.dataset.imageKind;
            });
          }
        },
        () => {
          if (!controller.signal.aborted) {
            for (const node of group) {
              node.dataset.imageKind = "fallback";
              cleanups.push(() => {
                delete node.dataset.imageKind;
              });
            }
          }
        },
      );
    }
  }

  return {
    cancel: (): void => {
      controller.abort();
      for (const cleanup of cleanups) cleanup();
      cleanups.length = 0;
      for (const url of ownedUrls) revokeUrl(url);
      ownedUrls.length = 0;
    },
  };
}
