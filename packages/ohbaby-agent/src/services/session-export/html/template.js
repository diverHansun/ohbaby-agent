(() => {
  "use strict";

  function escapeHtml(value) {
    return String(value).replace(
      /[&<>"']/g,
      (character) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[character],
    );
  }

  // Decode entities once, then escape the accepted URL again for its attribute.
  // Otherwise entities such as &#x61; or &colon; can hide executable schemes.
  const parser = new DOMParser();

  // DOMParser yields an inert document: nothing in it runs or loads, and its
  // nodes are only adopted after every value was escaped by this viewer.
  function setHtml(target, html) {
    const parsed = parser.parseFromString(`<body>${html}`, "text/html");
    target.replaceChildren(...parsed.body.childNodes);
  }

  function safeLink(value) {
    const escaped = value.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const url = (
      parser.parseFromString(escaped, "text/html").body.textContent ?? ""
    )
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
      .trim();
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url);
    if (scheme && !/^(https?|mailto)$/i.test(scheme[1])) return undefined;
    return url.replace(/ /g, "%20");
  }

  /** What the export drew for the answer being rendered, by its source. */
  let visuals = new Map();

  function renderVisual(visual, alt) {
    if (visual.html !== undefined)
      return visual.display
        ? `<div class="formula">${visual.html}</div>`
        : visual.html;
    // As an image, a diagram cannot run scripts or load anything.
    const image = `<img src="data:${escapeHtml(visual.mimeType)};base64,${escapeHtml(images[visual.image])}" alt="${escapeHtml(alt)}">`;
    return visual.mimeType === "image/svg+xml"
      ? `<div class="diagram">${image}</div>`
      : image;
  }

  // The export already decided what is a formula; the page only finds it again.
  function formulaExtension(name, level, display) {
    const sources = () =>
      [...visuals.values()]
        .filter((visual) => visual.html !== undefined)
        .filter((visual) => visual.display === display)
        .map((visual) => visual.raw);
    return {
      name,
      level,
      start(src) {
        const starts = sources()
          .map((raw) =>
            level === "block" && !src.startsWith(raw)
              ? src.indexOf(`\n${raw}`) + 1 || -1
              : src.indexOf(raw),
          )
          .filter((index) => index >= 0);
        return starts.length ? Math.min(...starts) : undefined;
      },
      tokenizer(src) {
        const raw = sources().find((source) => src.startsWith(source));
        return raw === undefined ? undefined : { type: name, raw };
      },
      renderer({ raw }) {
        return renderVisual(visuals.get(raw));
      },
    };
  }

  const markdown = new marked.Marked({
    gfm: true,
    breaks: true,
    tokenizer: {
      html() {
        return undefined;
      },
      tag() {
        return undefined;
      },
    },
    extensions: [
      formulaExtension("formulaBlock", "block", true),
      formulaExtension("formulaInline", "inline", false),
    ],
    renderer: {
      code({ raw, lang, text }) {
        if (/^visual(?:\s|$)/i.test(lang?.trim() ?? "")) {
          return `<details><summary>Interactive visual (source)</summary><pre><code>${escapeHtml(text)}</code></pre></details>`;
        }
        const visual = visuals.get(raw);
        return visual ? renderVisual(visual, "Diagram") : false;
      },
      html({ text }) {
        return escapeHtml(text);
      },
      link({ href, title, tokens }) {
        const label = this.parser.parseInline(tokens);
        const url = safeLink(href);
        if (url === undefined) return label;
        const titleAttribute = title ? ` title="${escapeHtml(title)}"` : "";
        return `<a href="${escapeHtml(url)}" rel="noopener noreferrer"${titleAttribute}>${label}</a>`;
      },
      image({ raw, text }) {
        const visual = visuals.get(raw);
        return visual ? renderVisual(visual, text) : escapeHtml(text);
      },
    },
  });

  // ---- Formatting -------------------------------------------------------

  const dayFormat = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  const timeFormat = new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  const fullFormat = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  function parseDate(iso) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }

  // The machine-readable original stays in datetime/title; only the label is localized.
  function timeElement(iso, format) {
    const date = parseDate(iso);
    const label = date ? format.format(date) : String(iso);
    return `<time datetime="${escapeHtml(iso)}" title="${escapeHtml(iso)}">${escapeHtml(label)}</time>`;
  }

  function formatDuration(fromIso, toIso) {
    const from = parseDate(fromIso);
    const to = parseDate(toIso);
    if (!from || !to) return undefined;
    const seconds = (to.getTime() - from.getTime()) / 1000;
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    // Round once at the displayed precision, then decompose, so carries never
    // surface as non-canonical units such as "60 s" or "60 m".
    const tenths = Math.round(seconds * 10) / 10;
    if (tenths < 10) return `${tenths.toFixed(1)} s`;
    const total = Math.round(seconds);
    if (total < 60) return `${total} s`;
    if (total < 3600)
      return `${Math.floor(total / 60)} m ${String(total % 60).padStart(2, "0")} s`;
    const minutes = Math.round(seconds / 60);
    return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} m`;
  }

  function formatCount(value) {
    return typeof value === "number" && Number.isFinite(value)
      ? value.toLocaleString("en-US")
      : String(value);
  }

  const FAILED = new Set(["error", "aborted"]);

  function state(label) {
    const tone =
      label === "running" || label === "pending"
        ? "active"
        : FAILED.has(label) || label === "failed" || label === "interrupted"
          ? "alert"
          : "neutral";
    return `<span class="state state-${tone}">${escapeHtml(label)}</span>`;
  }

  // ---- Tool output ------------------------------------------------------

  function toolText(output) {
    const image =
      /!\[([^\]\r\n]*)\]\((data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/]*={0,2}))\)/g;
    let rendered = "";
    let offset = 0;
    for (const match of output.matchAll(image)) {
      const encoded = match[3];
      // Canonical base64 also rejects bad padding, truncated and empty payloads.
      if (!encoded || encoded.length % 4 !== 0) continue;
      try {
        if (btoa(atob(encoded)) !== encoded) continue;
      } catch {
        continue;
      }
      rendered += escapeHtml(output.slice(offset, match.index));
      rendered += `<img src="${escapeHtml(match[2])}" alt="${escapeHtml(match[1])}" loading="lazy">`;
      offset = match.index + match[0].length;
    }
    return rendered + escapeHtml(output.slice(offset));
  }

  function renderText(text) {
    return text.split("\n").map(toolText);
  }

  // Colour only the hunks: before the first one, --- and +++ are file names.
  function renderDiff(text) {
    let inHunk = false;
    return text.split("\n").map((line) => {
      let kind = "";
      if (/^@@ /.test(line)) {
        inHunk = true;
        kind = "hunk";
      } else if (inHunk && line.startsWith("+")) kind = "add";
      else if (inHunk && line.startsWith("-")) kind = "del";
      return `<span${kind ? ` class="${kind}"` : ""}>${escapeHtml(line)}\n</span>`;
    });
  }

  function isDiff(text) {
    return /^@@ /m.test(text);
  }

  function renderOutput(output, diff = false) {
    const lines = diff ? renderDiff(output) : renderText(output);
    const join = (part) => part.join(diff ? "" : "\n");
    const kind = diff ? " diff" : "";
    if (lines.length <= 20)
      return `<pre class="tool-output${kind}"><code>${join(lines)}</code></pre>`;
    return `<div class="tool-output"><pre class="tool-output-preview${kind}"><code>${join(lines.slice(0, 20))}</code></pre><details class="tool-output-more"><summary>${lines.length - 20} more lines</summary><pre class="${kind.trim()}"><code>${join(lines.slice(20))}</code></pre></details></div>`;
  }

  // A one-line cue for the collapsed tool row. The complete input is always
  // rendered inside the disclosure, so this is purely a reading aid.
  const HINT_KEYS = [
    "command",
    "cmd",
    "file_path",
    "filePath",
    "path",
    "pattern",
    "query",
    "url",
    "description",
    "prompt",
    "name",
  ];
  function firstLine(input, keys) {
    if (!input || typeof input !== "object") return "";
    for (const key of keys) {
      const value = input[key];
      if (typeof value === "string" && value.trim())
        return value
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 240)
          .replace(/[\uD800-\uDBFF]$/u, "");
    }
    return "";
  }

  // MCP names carry the length of each encoded half (mcp/tool-name.ts). Names
  // too long for the model were cut and hashed, so those stay as they are.
  function toolName(name) {
    if (!name.trim()) return "(Unnamed tool)";
    const server = /^mcp_s(\d+)_/.exec(name);
    if (!server) return name;
    const end = server[0].length + Number(server[1]);
    const tool = /^_t(\d+)_(.*)$/.exec(name.slice(end));
    if (!tool || tool[2].length !== Number(tool[1])) return name;
    const decode = (part) =>
      part.replace(/__|_x([0-9a-f]+)_/g, (_match, code) =>
        code ? String.fromCodePoint(parseInt(code, 16)) : "_",
      );
    try {
      return `${decode(name.slice(server[0].length, end))} · ${decode(tool[2])}`;
    } catch {
      return name;
    }
  }

  // ---- Steps ------------------------------------------------------------

  // Same kinds and wording as the Web transcript (tool-kinds.ts).
  const TOOL_KINDS = {
    bash: "command",
    edit: "edit",
    glob: "search",
    grep: "search",
    list: "read",
    read: "read",
    web_fetch: "webFetch",
    web_search: "webSearch",
    write: "edit",
  };
  const KIND_LABELS = {
    command: ["command", "commands"],
    edit: ["edit", "edits"],
    image: ["image", "images"],
    other: ["other", "other"],
    read: ["read", "reads"],
    search: ["code search", "code searches"],
    webFetch: ["page opened", "pages opened"],
    webSearch: ["web search", "web searches"],
  };
  const MAXIMUM_KINDS = 3;

  function isDelegation(part) {
    return (
      part.tool === "subagent_run" ||
      (part.tool === "agent" &&
        (part.input?.action === "spawn" || part.input?.action === "send"))
    );
  }

  function standsAlone(part) {
    return (
      isDelegation(part) ||
      (part.tool === "bash" && part.input?.run_in_background === true)
    );
  }

  function countLabel(kind, count) {
    return `${count} ${KIND_LABELS[kind][count === 1 ? 0 : 1]}`;
  }

  function stepsTitle(tools) {
    const counts = new Map();
    for (const part of tools) {
      const kind = Object.hasOwn(TOOL_KINDS, part.tool)
        ? TOOL_KINDS[part.tool]
        : "other";
      const shown =
        counts.has(kind) || counts.size < MAXIMUM_KINDS ? kind : "other";
      counts.set(shown, (counts.get(shown) ?? 0) + 1);
    }
    const labels = [...counts].map(([kind, count]) => countLabel(kind, count));
    const shots = tools
      .flatMap((part) => part.media ?? [])
      .filter((item) => item.image !== undefined).length;
    if (shots) labels.push(countLabel("image", shots));
    const failed = tools.filter((part) => FAILED.has(part.status)).length;
    if (failed)
      labels.push(`<span class="failed-count">${failed} failed</span>`);
    return labels.join(" · ");
  }

  // One call alone saves no space under a title.
  function renderSteps(steps) {
    const tools = steps.filter((part) => part.type === "tool");
    const content = steps.map(renderPart).join("");
    if (tools.length < 2) return content;
    return `<details class="steps"><summary><span>${stepsTitle(tools)}</span></summary><div class="steps-body">${content}</div></details>`;
  }

  // ---- Media ------------------------------------------------------------

  let images = [];

  function renderMedia(media) {
    return (media ?? [])
      .map((item) => {
        const label = item.name ?? item.mimeType;
        if (item.image !== undefined)
          return `<img class="attachment" src="data:${escapeHtml(item.mimeType)};base64,${escapeHtml(images[item.image])}" alt="${escapeHtml(label)}">`;
        const missing = item.mimeType.startsWith("image/")
          ? " · image unavailable"
          : "";
        return `<p class="message-note">${escapeHtml(label)}${missing}</p>`;
      })
      .join("");
  }

  // ---- Parts ------------------------------------------------------------

  function renderTool(part) {
    const delegation = isDelegation(part);
    const hint = delegation
      ? [
          firstLine(part.input, ["name", "description"]),
          firstLine(part.input, ["prompt", "message"]),
        ]
          .filter(Boolean)
          .join(" · ")
      : firstLine(part.input, HINT_KEYS);
    const status =
      part.status && part.status !== "completed" ? state(part.status) : "";
    const label = (text) => `<div class="part-label">${text}</div>`;

    const command =
      part.tool === "bash" && typeof part.input?.command === "string"
        ? part.input.command
        : undefined;
    const { command: _, ...options } = part.input ?? {};
    const input = command === undefined ? part.input : options;
    const inputText = `<pre><code>${escapeHtml(JSON.stringify(input, null, 2))}</code></pre>`;
    const outputIsDiff =
      part.tool === "edit" && part.output !== undefined && isDiff(part.output);
    const output =
      part.output === undefined
        ? ""
        : `${outputIsDiff ? "" : label("Output")}${renderOutput(part.output, outputIsDiff)}`;

    let body;
    if (part.diff !== undefined || outputIsDiff)
      // The diff says what the input would, so the raw input steps back.
      body = `${part.diff === undefined ? "" : renderOutput(part.diff, true)}${output}<details class="tool-input"><summary>Input</summary>${inputText}</details>`;
    else if (command !== undefined)
      body = `<pre class="command"><code>${escapeHtml(command)}</code></pre>${Object.keys(options).length ? label("Input") + inputText : ""}${output}`;
    else body = label("Input") + inputText + output;

    const error =
      part.error === undefined
        ? ""
        : `${label("Error")}<pre class="error"><code>${escapeHtml(part.error)}</code></pre>`;
    return `<details class="tool"><summary><span class="tool-name">${escapeHtml(delegation ? "subagent" : toolName(part.tool))}</span>${hint ? `<span class="tool-hint">${escapeHtml(hint)}</span>` : ""}${status}</summary><div class="tool-body">${body}${renderMedia(part.media)}${error}<div class="call-id">Call ID <span>${escapeHtml(part.callId)}</span></div></div></details>`;
  }

  function renderPart(part) {
    switch (part.type) {
      case "text":
        visuals = new Map(
          (part.visuals ?? []).map((visual) => [visual.raw, visual]),
        );
        return `<div class="part"><div class="markdown">${markdown.parse(part.text)}</div>${renderMedia(part.media)}</div>`;
      case "reasoning": {
        const ending =
          part.endReason && part.endReason !== "normal"
            ? state(part.endReason)
            : "";
        return `<details class="reasoning"><summary><span class="summary-title">Reasoning</span>${ending}</summary><pre><code>${escapeHtml(part.text)}</code></pre></details>`;
      }
      case "tool":
        return renderTool(part);
      default:
        return "";
    }
  }

  // ---- Messages ---------------------------------------------------------

  let previousDay;

  function modelName(message) {
    return message.model
      ? [message.model.providerId, message.model.modelId]
          .filter(Boolean)
          .join("/")
      : "";
  }

  function renderMeta(message, { role, completed, states = "" }) {
    const created = parseDate(message.time.created);
    const day = created ? dayFormat.format(created) : undefined;
    const showDay = day !== undefined && day !== previousDay;
    if (day !== undefined) previousDay = day;
    const duration = completed
      ? formatDuration(message.time.created, completed)
      : undefined;
    const model = modelName(message);
    return `<div class="message-meta"><span class="role">${escapeHtml(role)}</span>${showDay ? `<span class="meta-day">${escapeHtml(day)}</span>` : ""}<span class="meta-time">${timeElement(message.time.created, timeFormat)}${duration ? `<span class="meta-duration" title="Completed ${escapeHtml(completed)}">${escapeHtml(duration)}</span>` : ""}</span>${model ? `<span class="meta-model">${escapeHtml(model)}</span>` : ""}${states}</div>`;
  }

  // Text, notes and calls that stand alone split the steps around them.
  function renderReplies(messages) {
    let html = "";
    let steps = [];
    const flush = () => {
      html += renderSteps(steps);
      steps = [];
    };
    let model = modelName(messages[0]);
    for (const message of messages) {
      const next = modelName(message);
      if (next && next !== model) {
        flush();
        html += renderMeta(message, { role: "assistant" });
        model = next;
      }
      for (const part of message.parts) {
        const blank =
          (part.type === "text" || part.type === "reasoning") &&
          !part.text.trim() &&
          !part.media?.length;
        if (blank) continue;
        if (
          part.type === "reasoning" ||
          (part.type === "tool" && !standsAlone(part))
        ) {
          steps.push(part);
          continue;
        }
        flush();
        html += renderPart(part);
      }
      if (message.failure || message.note) flush();
      if (message.failure)
        html += `<div class="message-error" role="note"><span class="error-text">${escapeHtml(message.failure)}</span></div>`;
      if (message.note)
        html += `<p class="message-note">${escapeHtml(message.note)}</p>`;
    }
    flush();
    return html;
  }

  function renderAssistant(messages) {
    const last = messages[messages.length - 1];
    const day = previousDay;
    const running = last.status === "running";
    // The heading comes first so that days are announced in reading order.
    const meta = renderMeta(messages[0], {
      role: "assistant",
      completed: running ? undefined : last.time.completed,
      states: running ? state("running") : "",
    });
    const content = renderReplies(messages);
    if (!content && !running) {
      previousDay = day;
      return "";
    }
    return `<article class="message role-assistant${running ? " is-running" : ""}">${meta}<div class="message-body">${content}</div></article>`;
  }

  function renderSingle(message) {
    const system = message.role !== "user";
    const label = message.runtimeInput?.replace(/[-_]/g, " ") ?? message.kind;
    const meta = renderMeta(message, {
      role: message.role,
      states: label ? state(label) : "",
    });
    return `<article class="message role-${system ? "system" : "user"}">${meta}<div class="message-body">${message.parts.map(renderPart).join("")}</div></article>`;
  }

  function renderBreak(summary) {
    const title = "Earlier messages above were summarized for the model";
    return `<details class="context-break"><summary><span>${title}</span></summary><div class="summary-body">${summary.parts.map(renderPart).join("")}</div></details>`;
  }

  function renderConversation(messages) {
    // Without a stored summary, mark the end of what the model no longer has.
    const lastCompacted = messages.some(
      (message) => message.kind === "compaction-summary",
    )
      ? undefined
      : messages.findLast((message) =>
          message.parts.some((part) => part.compacted),
        );
    let html = "";
    let replies = [];
    const flush = () => {
      if (replies.length) html += renderAssistant(replies);
      replies = [];
    };
    for (const message of messages) {
      if (message.kind === "compaction-summary") {
        flush();
        html += renderBreak(message);
      } else if (message.role === "assistant") {
        if (replies.length && replies[0].segment !== message.segment) flush();
        replies.push(message);
      } else {
        flush();
        html += renderSingle(message);
      }
      if (message === lastCompacted) {
        flush();
        html += `<div class="context-break"><span>Some content above is no longer in the model's context</span></div>`;
      }
    }
    flush();
    return html;
  }

  // ---- Header -----------------------------------------------------------

  function renderHeader(header, messages) {
    const session = header.session;
    const { models, tokens, usageCoverage } = header.stats;
    const stat = (label, value, note) =>
      `<div class="stat"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}${note ? `<span class="stat-note">${escapeHtml(note)}</span>` : ""}</dd></div>`;
    const cached =
      tokens?.cacheRead !== undefined && tokens.cacheReportedInput > 0
        ? `${Math.round((tokens.cacheRead / tokens.cacheReportedInput) * 100)}% cached`
        : undefined;
    const tokenStats = tokens
      ? stat("Input tokens", formatCount(tokens.input), cached) +
        stat("Output tokens", formatCount(tokens.output))
      : stat("Tokens", "Unknown");
    const prompts = messages.filter((message) => message.role === "user");
    const missing = usageCoverage.unknown;
    const coverage =
      missing > 0
        ? `<p class="usage-note">${formatCount(missing)} ${missing === 1 ? "reply" : "replies"} reported no usage</p>`
        : "";
    const fact = (label, value, className = "") =>
      `<dt>${escapeHtml(label)}</dt><dd${className ? ` class="${className}"` : ""}>${value}</dd>`;
    const count = (label, value) =>
      value === undefined ? "" : fact(label, escapeHtml(formatCount(value)));
    const title = session.title || "Untitled session";
    return `<p class="eyebrow">Session export</p><h1>${escapeHtml(title)}</h1><p class="lede">Exported ${timeElement(header.exportedAt, fullFormat)} <span aria-hidden="true">·</span> ${escapeHtml(header.app.name)} ${escapeHtml(header.app.version)}</p><dl class="stats">${stat("Prompts", formatCount(prompts.length))}${tokenStats}</dl>${coverage}<details class="session-details"><summary><span class="summary-title">Session details</span></summary><dl class="facts">${fact("Session", escapeHtml(session.id), "mono")}${fact("Status", escapeHtml(session.status))}${fact("Project", escapeHtml(session.projectRoot), "mono")}${fact("Agent", escapeHtml(session.agent))}${fact("Models", escapeHtml(models.length ? models.join(", ") : "Unknown"))}${count("Cached input", tokens?.cacheRead)}${count("Cache writes", tokens?.cacheWrite)}${count("Reasoning tokens", tokens?.reasoning)}${count("Total tokens", tokens?.total)}${fact("Created", timeElement(session.createdAt, fullFormat))}${fact("Updated", timeElement(session.updatedAt, fullFormat))}</dl></details>`;
  }

  // ---- Boot -------------------------------------------------------------

  let session;
  try {
    const bytes = Uint8Array.from(
      atob(document.getElementById("session-data").textContent.trim()),
      (character) => character.charCodeAt(0),
    );
    session = JSON.parse(new TextDecoder("utf-8").decode(bytes));
    images = JSON.parse(document.getElementById("session-images").textContent);
  } catch {
    document.getElementById("messages").textContent =
      "The embedded conversation could not be read. The file may be incomplete or damaged.";
    return;
  }
  // Every interpolated value above passes through escapeHtml or the hardened
  // Markdown renderer; render.unit.test.ts executes the final page against XSS input.
  document.title = `${session.header.session.title || "Untitled session"} · ohbaby-agent`;
  setHtml(
    document.getElementById("session-header"),
    renderHeader(session.header, session.messages),
  );
  setHtml(
    document.getElementById("messages"),
    renderConversation(session.messages),
  );

  // Printing must include text hidden by native disclosures. Restore their state
  // afterwards so printing does not change the reader's place in the conversation.
  let closedBeforePrint = [];
  window.addEventListener("beforeprint", () => {
    closedBeforePrint = [...document.querySelectorAll("details:not([open])")];
    for (const details of closedBeforePrint) details.open = true;
  });
  window.addEventListener("afterprint", () => {
    for (const details of closedBeforePrint) details.open = false;
    closedBeforePrint = [];
  });
})();
