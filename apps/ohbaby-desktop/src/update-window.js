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

  let copy;
  function t(key, args) {
    return copy[key].replace(/\{(\w+)\}/g, (_, name) => args[name]);
  }
  /** What one state looks like: title, small line, paragraphs, buttons. */
  function describe(state) {
    const CHECK = { action: "check", label: t("check") };
    const RETRY = { action: "check", label: t("retry"), primary: true };
    const QUIT = { action: "quit", label: t("quit") };
    const { version, currentVersion, recovery, notice, hint, cliStatus } =
      state;
    const message = notice ? t(notice) : state.message;
    const current = currentVersion
      ? t("version", { version: currentVersion })
      : "";
    const change =
      version && currentVersion ? `${currentVersion} → ${version}` : current;
    // Without a main window behind it, this one also has to offer a way out.
    const quit = recovery || state.detached ? [QUIT] : [];
    const logs =
      state.showLogs && state.logs && t("logLocation", { path: state.logs });

    if (state.confirmStop)
      return {
        title: t("confirm"),
        body: [message || t("disconnect"), t("onlyApp")],
        actions: [
          { action: "cancel", label: t("cancel"), focus: true },
          {
            action: "confirm",
            label: t("stop"),
            primary: true,
          },
        ],
      };
    if (state.confirmUpdate)
      return {
        title: t("waiting"),
        meta: change,
        body: [message, logs, t("appOnly")],
        actions: [
          { action: "cancel", label: t("cancel"), focus: true },
          { action: "confirm", label: t("recheck"), primary: true },
        ],
      };

    switch (state.status) {
      case "checking":
        return {
          title: t("checking"),
          meta: current,
          body: [message],
          ring: "busy",
          actions: quit,
        };
      case "available": {
        const cli = { linked: "cli", npm: "cliNpm", other: "cliUnknown" };
        const appOnly = { action: "appOnly", label: t("appOnlyUpdate") };
        let update = { action: "install", label: t("updateRestart") };
        // A CLI of unknown origin takes an explicit choice. Recovery never
        // involves the CLI, so there the usual action already means this.
        if (cliStatus === "other") update = appOnly;
        else if (recovery) update.label = appOnly.label;
        return {
          title: t("available"),
          meta: change,
          body: [
            message,
            !recovery && t("downloadRestart"),
            cli[cliStatus] && t(cli[cliStatus]),
          ],
          notes: true,
          actions: [
            ...quit,
            ...(cliStatus === "linked" ? [appOnly] : []),
            { ...update, primary: true },
          ],
        };
      }
      case "downloading": {
        const known = state.percent !== undefined;
        const percent = Math.floor(
          Math.min(100, Math.max(0, state.percent ?? 0)),
        );
        return {
          title: version
            ? t("downloadingVersion", { version })
            : t("downloading"),
          meta: known ? `${percent}%` : t("starting"),
          body: [
            recovery
              ? t("restartWhenReady")
              : state.background
                ? t("background")
                : // After a failure nothing restarts by itself any more.
                  t(cliStatus === "failed" ? "cliNotReady" : "keepOpen"),
            cliStatus === "skipped" && !state.background && t("cliOld"),
          ],
          notes: true,
          ring: known ? "progress" : "busy",
          percent,
          actions: quit,
        };
      }
      case "ready": {
        // The app is downloaded, but the CLI needs time or a decision. Leaving
        // it behind takes an explicit choice.
        const cli = {
          preparing: {
            title: "cliPreparing",
            body: t("cliWait"),
            ring: "busy",
          },
          failed: { title: "cliNotReady", ring: "progress" },
        }[cliStatus];
        if (cli)
          return {
            title: t(cli.title),
            meta: change,
            body: [message, hint && t(hint), cli.body, t("cliOld")],
            ring: cli.ring,
            percent: 100,
            actions: [
              ...quit,
              { action: "appOnly", label: t("appOnlyRestart") },
              ...(cliStatus === "failed"
                ? [{ action: "retryCli", label: t("cliRetry"), primary: true }]
                : []),
            ],
          };
        return {
          title: message ? t("waiting") : t("ready"),
          meta: change,
          body: [
            message || t("finish"),
            hint && t(hint),
            state.file && t("fileName", { file: state.file }),
            logs,
          ],
          notes: true,
          ring: "progress",
          percent: 100,
          actions: [
            ...quit,
            {
              action: "install",
              label: message ? t("retry") : t("restart"),
              primary: true,
            },
          ],
        };
      }
      case "installing":
        return {
          title: notice === "checkTasks" ? message : t("installing"),
          meta: change,
          body:
            notice === "checkTasks"
              ? []
              : [notice === "password" && message, t("restartAfter")],
          ring: "busy",
          actions: [],
        };
      case "error": {
        return {
          title: message || t("incomplete"),
          body: [
            state.detail && t(state.detail),
            state.errorCode,
            hint && t(hint),
            state.reason,
          ],
          actions: state.reopen
            ? [{ action: "reopen", label: t("reopen"), primary: true }]
            : [...quit, RETRY],
        };
      }
      default:
        return {
          title: message || "ohbaby agent",
          body: [],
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
        failure.textContent = t("failed");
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
      button.addEventListener("click", (event) => {
        // A double-click must not also press the button that takes its place.
        if (event.detail <= 1) perform(item.action);
      });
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
    copy = state.copy;
    document.documentElement.lang = state.locale;
    document.title = t("window");
    setText(notes, t("notes"));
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
      if (!received) failure.textContent = "ohbaby agent";
    },
  );
})();
