"use strict";
const { session, shell, WebContentsView } = require("electron");
const {
  address,
  allowedUrl,
  isRuntimePort,
  viewBounds,
} = require("./browser-policy.cjs");

function browserSession(runtime) {
  // All manual tabs share site logins across restarts. They never share the
  // privileged application's cookies, cache, service workers or preload.
  const profile = session.fromPartition("persist:ohbaby-browser");
  profile.setPermissionRequestHandler((_wc, _permission, reply) =>
    reply(false),
  );
  profile.setPermissionCheckHandler(() => false);
  profile.setDevicePermissionHandler(() => false);
  profile.on("will-download", (event) => event.preventDefault());
  profile.webRequest.onBeforeRequest(({ url, resourceType }, reply) => {
    const target = URL.parse(url);
    if (!target || isRuntimePort(target, runtime))
      return reply({ cancel: true });
    const allowed =
      resourceType === "mainFrame"
        ? allowedUrl(url, runtime)
        : [
            "https:",
            "http:",
            "wss:",
            "ws:",
            "data:",
            "blob:",
            "about:",
          ].includes(target.protocol);
    reply({ cancel: !allowed });
  });
  return profile;
}

// A window owns its tabs. The application controls placement and receives
// only display state. A future authorized controller can target this same
// tab lifecycle without handing a renderer access to the debugging protocol.
function createBrowserHost(win, profile, runtime) {
  const pages = new Map();
  let live = new Set();
  let selected;
  let viewport;

  function place(page) {
    if (win.isDestroyed() || page.view.webContents.isDestroyed()) return;
    const bounds =
      page.id === selected &&
      !page.error &&
      viewBounds(
        viewport,
        win.webContents.getZoomFactor(),
        win.getContentSize(),
      );
    if (bounds) page.view.setBounds(bounds);
    page.view.setVisible(!!bounds);
  }

  function publish(page) {
    const wc = page.view.webContents;
    if (win.isDestroyed() || wc.isDestroyed() || pages.get(page.id) !== page)
      return;
    const history = wc.navigationHistory;
    win.webContents.send("browser:state", {
      id: page.id,
      url: page.url,
      title: page.error ? "" : wc.getTitle().slice(0, 256),
      loading: !page.error && wc.isLoadingMainFrame(),
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
      error: page.error,
    });
  }

  function fail(page, message) {
    page.error = message;
    place(page);
    publish(page);
  }

  function navigate(page, url) {
    if (!url) {
      fail(page, "Enter an HTTP or HTTPS address outside the ohbaby service.");
      return;
    }
    page.url = url;
    page.error = undefined;
    const wc = page.view.webContents;
    wc.loadURL(url).catch((error) => {
      if (error.code !== "ERR_ABORTED" && page.url === url && !page.error)
        fail(
          page,
          "Could not open this page. Check the address and try again.",
        );
    });
    place(page);
    publish(page);
  }

  function createPage(id) {
    const view = new WebContentsView({
      webPreferences: {
        session: profile,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        disableDialogs: true,
        navigateOnDragDrop: false,
      },
    });
    view.setVisible(false);
    win.contentView.addChildView(view);
    const page = { id, view, url: "", error: undefined };
    pages.set(id, page);
    const wc = view.webContents;
    const guard = (event) => {
      if (event.isMainFrame && !allowedUrl(event.url, runtime))
        event.preventDefault();
    };
    wc.on("will-frame-navigate", guard);
    wc.on("will-redirect", guard);
    // Follow ordinary target=_blank links in this tab without creating an
    // unmanaged native window or launching an external protocol handler.
    wc.setWindowOpenHandler(({ url, postBody }) => {
      const target = allowedUrl(url, runtime);
      if (target && !postBody && selected === id) {
        setImmediate(() => {
          if (pages.get(id) === page && selected === id) navigate(page, target);
        });
      }
      return { action: "deny" };
    });
    wc.on("did-start-navigation", (event) => {
      if (!event.isMainFrame || !allowedUrl(event.url, runtime)) return;
      page.error = undefined;
      page.url = event.url;
      place(page);
      publish(page);
    });
    wc.on("did-navigate", (_event, url) => {
      page.url = url;
      publish(page);
    });
    wc.on("did-navigate-in-page", (_event, url, main) => {
      if (main) {
        page.url = url;
        publish(page);
      }
    });
    for (const name of [
      "did-stop-loading",
      "page-title-updated",
      "did-start-loading",
    ]) {
      wc.on(name, () => publish(page));
    }
    wc.on("did-fail-load", (_event, code, description, url, main) => {
      if (!main || code === -3) return;
      if (allowedUrl(url, runtime)) page.url = url;
      fail(page, "Could not load this page (" + (description || code) + ").");
    });
    wc.on("render-process-gone", () =>
      fail(page, "This page stopped responding. Reload to try again."),
    );
    return page;
  }

  function action(page, name) {
    const wc = page.view.webContents;
    const history = wc.navigationHistory;
    switch (name) {
      case "back":
        if (history.canGoBack()) history.goBack();
        break;
      case "forward":
        if (history.canGoForward()) history.goForward();
        break;
      case "reload":
        if (page.error) navigate(page, allowedUrl(page.url, runtime));
        else wc.reload();
        break;
      case "stop":
        wc.stop();
        break;
      case "external": {
        const url = allowedUrl(page.url, runtime);
        if (url)
          void shell
            .openExternal(url)
            .catch(() => fail(page, "Cannot open the system browser."));
        break;
      }
    }
  }

  function syncTabs(ids) {
    if (
      !Array.isArray(ids) ||
      !ids.every(
        (id) => typeof id === "string" && id.length > 0 && id.length <= 100,
      )
    )
      return;
    live = new Set(ids);
    if (!live.has(selected)) selected = undefined;
    for (const [id, { view }] of pages) {
      if (live.has(id)) continue;
      pages.delete(id);
      if (!win.isDestroyed()) win.contentView.removeChildView(view);
      if (!view.webContents.isDestroyed()) view.webContents.close();
    }
  }

  function handle(op, id, value) {
    if (op === "syncTabs") return syncTabs(id);
    if (!live.has(id)) return;
    const page = pages.get(id);
    if (op === "show") {
      const previous = pages.get(selected);
      selected = id;
      viewport = value;
      if (previous && previous !== page) place(previous);
      if (page) place(page);
    } else if (op === "hide" && selected === id) {
      selected = undefined;
      if (page) place(page);
    } else if (op === "navigate") {
      navigate(page ?? createPage(id), address(value, runtime));
    } else if (op === "action" && page) {
      action(page, value);
    }
  }

  // The application stands this still in for the page while one of its own
  // menus or dialogs is open, because the native view would cover them.
  async function capture(id) {
    const page = pages.get(id);
    if (!page || id !== selected || !page.view.getVisible()) return null;
    const image = await page.view.webContents.capturePage();
    if (image.isEmpty()) return null;
    return "data:image/jpeg;base64," + image.toJPEG(90).toString("base64");
  }

  return { handle, capture, dispose: () => syncTabs([]) };
}

module.exports = { browserSession, createBrowserHost };
