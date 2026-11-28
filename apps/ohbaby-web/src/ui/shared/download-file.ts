/** Saves text through the browser's own download flow (the daemon API needs a bearer token, so no direct link). */
export function downloadTextFile(file: {
  readonly filename: string;
  readonly mimeType: string;
  readonly content: string;
}): void {
  downloadBlob(
    new Blob([file.content], { type: file.mimeType }),
    file.filename,
  );
}

/** Saves a blob the page already holds under `filename`. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Revoke after the click has been dispatched; some browsers read the URL asynchronously.
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 0);
  }
}
