"use strict";
// Shows the update state the main process owns. The page never decides what is
// installed: it can only ask for one of the fixed actions below.
(() => {
  const bridge = globalThis.ohbabyUpdate;
  const element = (id) => document.getElementById(id);
  const [ring, title, meta, body, notes, failure, actions] = [
    "ring",
    "title",
    "meta",
    "body",
    "notes",
    "failure",
    "actions",
  ].map(element);

  const CHECK = { action: "check", label: "Check for updates" };
  const RETRY = { action: "check", label: "Try again", primary: true };
  const QUIT = { action: "quit", label: "Quit" };

  /** The first sentence is the headline, the rest explains it. */
  function headline(message) {
    const [, first, rest] = /^(.+?)\.(?:\s+(.+))?$/s.exec(message) ?? [];
    return first
      ? { title: first, body: [rest] }
      : { title: message, body: [] };
  }

  /** What one state looks like: title, small line, paragraphs, buttons. */
  function describe(state) {
    const { version, currentVersion, message, recovery } = state;
    const current = currentVersion ? `Version ${currentVersion}` : "";
    const change =
      version && currentVersion ? `${currentVersion} → ${version}` : current;
    // Without a main window behind it, this one also has to offer a way out.
    const quit = recovery ? [QUIT] : [];

    if (state.confirmStop)
      return {
        title: "Stop the shared service?",
        body: [
          message ||
            "ohbaby serve will end, and any web pages and remote TUIs using it will disconnect.",
          "After the update, only the desktop app will restart. Run ohbaby serve again to use the web app or connect a remote TUI.",
        ],
        actions: [
          { action: "cancel", label: "Cancel", focus: true },
          {
            action: "confirm",
            label: "Stop service and update",
            primary: true,
          },
        ],
      };

    switch (state.status) {
      case "checking":
        return {
          title: "Checking for updates…",
          meta: current,
          body: [message],
          ring: "busy",
          actions: quit,
        };
      case "available":
        return {
          title: "Update available",
          meta: change,
          body: [
            message,
            !recovery && "ohbaby will download the update, then restart.",
            state.cliVersion &&
              `The ohbaby command in your terminal (${state.cliVersion}) will be updated too.`,
          ],
          notes: true,
          actions: [
            ...quit,
            { action: "install", label: "Update and restart", primary: true },
          ],
        };
      case "downloading": {
        const known = state.percent !== undefined;
        const percent = Math.floor(
          Math.min(100, Math.max(0, state.percent ?? 0)),
        );
        return {
          title: version ? `Downloading ${version}` : "Downloading update",
          meta: known ? `${percent}%` : "Starting…",
          body: [
            recovery
              ? "ohbaby will restart when the update is ready."
              : "Keep this window open to restart automatically. If you close it, the download continues and you can restart later.",
          ],
          notes: true,
          ring: known ? "progress" : "busy",
          percent,
          actions: quit,
        };
      }
      case "ready":
        return {
          title: "Ready to update",
          meta: change,
          body: [message || "Restart ohbaby to finish the update."],
          notes: true,
          ring: "progress",
          percent: 100,
          actions: [
            ...quit,
            { action: "install", label: "Restart to update", primary: true },
          ],
        };
      case "installing": {
        // "Checking for active tasks…" names a step; anything else is a note.
        const step = message?.endsWith("…") ? message : "Installing…";
        return {
          title: step,
          meta: change,
          body: [
            message !== step && message,
            step === "Installing…" && "ohbaby will restart when it's done.",
          ],
          ring: "busy",
          actions: [],
        };
      }
      case "error": {
        const { title, body } = headline(
          message || "The update didn't finish.",
        );
        return {
          title,
          meta: change,
          body: [...body, state.reason],
          actions: state.reopen
            ? [{ action: "reopen", label: "Reopen ohbaby", primary: true }]
            : [...quit, RETRY],
        };
      }
      default:
        return {
          ...headline(message || "ohbaby"),
          meta: current,
          actions: [...quit, CHECK],
        };
    }
  }

  function perform(action) {
    failure.textContent = "";
    // Reading the notes must not hold up the update itself.
    if (action !== "releaseNotes") setBusy(true);
    bridge.perform(action).then(
      () => setBusy(false),
      () => {
        setBusy(false);
        failure.textContent = "That didn't work. Try again.";
      },
    );
  }

  function setBusy(busy) {
    for (const button of actions.children) button.disabled = busy;
  }

  // Download progress arrives many times a second; only touch what changed so
  // focus, text selection and screen readers are left alone.
  function setText(target, text) {
    if (target.textContent !== text) target.textContent = text;
  }

  let shownActions = "";
  function showActions(list) {
    const key = JSON.stringify(list);
    if (key === shownActions) {
      setBusy(false);
      return;
    }
    shownActions = key;
    const hadFocus = actions.contains(document.activeElement);
    const buttons = list.map((item) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = item.label;
      button.dataset.action = item.action;
      button.classList.toggle("primary", item.primary === true);
      button.addEventListener("click", () => perform(item.action));
      return button;
    });
    actions.replaceChildren(...buttons);
    // Stopping the service needs a deliberate click, so Cancel has the focus.
    const focus = list.findIndex((item) => item.focus);
    if (focus !== -1) buttons[focus].focus();
    else if (hadFocus) buttons.at(-1)?.focus();
  }

  let shownBody = "";
  function render(state) {
    const view = describe(state);
    failure.textContent = "";
    setText(title, view.title);
    setText(meta, view.meta ?? "");
    const paragraphs = view.body.filter(Boolean);
    if (paragraphs.join("\n\n") !== shownBody) {
      shownBody = paragraphs.join("\n\n");
      body.replaceChildren(
        ...paragraphs.map((text) => {
          const paragraph = document.createElement("p");
          paragraph.textContent = text;
          return paragraph;
        }),
      );
    }
    notes.hidden = !(view.notes && state.version);

    if (view.ring) ring.dataset.mode = view.ring;
    else delete ring.dataset.mode;
    ring.toggleAttribute("data-empty", view.percent === 0);
    ring.style.setProperty("--percent", String(view.percent ?? 0));
    showActions(view.actions);
  }

  notes.addEventListener("click", () => perform("releaseNotes"));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape")
      actions.querySelector('[data-action="cancel"]:enabled')?.click();
  });

  let received = false;
  const receive = (state) => {
    received = true;
    render(state);
  };
  bridge.subscribe(receive);
  // A pushed state is newer than the answer to this first read.
  bridge.getState().then(
    (state) => {
      if (!received) receive(state);
    },
    () => {
      if (!received) receive({ status: "error" });
    },
  );
})();
