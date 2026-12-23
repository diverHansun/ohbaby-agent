const { isIP } = require("node:net");

function httpUrl(value) {
  if (typeof value !== "string" || value.length > 16384) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url
      : null;
  } catch {
    return null;
  }
}

// A different hostname can still resolve to loopback. Reserve the daemon's
// port even on redirects, subresource requests and WebSocket connections.
function networkPort(url) {
  if (url.port) return url.port;
  if (["https:", "wss:"].includes(url.protocol)) return "443";
  if (["http:", "ws:"].includes(url.protocol)) return "80";
  return null;
}

function isRuntimePort(url, runtime) {
  return networkPort(url) === networkPort(runtime);
}

function allowedUrl(value, runtime) {
  const url = httpUrl(value);
  return url && !isRuntimePort(url, runtime) ? url.href : null;
}

function address(value, runtime) {
  if (typeof value !== "string") return null;
  const input = value.trim();
  if (!input || /[\x00-\x1f\\]/.test(input) || input.startsWith("//"))
    return null;
  if (/^https?:\/\//i.test(input)) return allowedUrl(input, runtime);
  const url = httpUrl("https://" + input);
  if (
    !url ||
    input.includes("://") ||
    /^(file|javascript|data|blob|about|chrome|mailto):/i.test(input)
  )
    return null;
  const host = url.hostname;
  if (
    isIP(host.replace(/^\[|\]$/g, "")) ||
    host === "localhost" ||
    host.endsWith(".localhost")
  ) {
    return allowedUrl("http://" + input, runtime);
  }
  return allowedUrl(url.href, runtime);
}

function viewBounds(rect, zoom, [width, height]) {
  if (
    !rect ||
    ![rect.x, rect.y, rect.width, rect.height, zoom].every(Number.isFinite)
  )
    return null;
  const x = Math.max(0, Math.round(rect.x * zoom));
  const y = Math.max(0, Math.round(rect.y * zoom));
  const right = Math.min(width, Math.round((rect.x + rect.width) * zoom));
  const bottom = Math.min(height, Math.round((rect.y + rect.height) * zoom));
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

module.exports = { address, allowedUrl, isRuntimePort, viewBounds };
