/**
 * WaveDash Browser Chrome Bootstrap (ESM)
 * Loaded at startup by AutoConfig (wavedash-config.js).
 * - Hosts a single shared cross-window WaveDashHub (one tab per window -> every window is a graph node)
 * - Registers the WaveDashLinks JSWindowActor for live big-link shadow tabs
 * - Mounts WaveDashWindowController on every Firefox browser window
 * - Connects to the optional local dev hot-reload daemon for instant <50ms iteration
 */

import { WaveDashGraph } from "resource://wavedash/core/graph.mjs";

const CONTROLLERS = new WeakMap();
const OPEN_WINDOWS = new Set();

let actorRegistered = false;
let initialized = false;
let cssVersion = Date.now();
let jsVersion = Date.now();
let devPollTimer = null;
let lastSeenVersion = null;
let devPort = 0;

class WaveDashHub {
  constructor() {
    this.graph = new WaveDashGraph();
    this.thumbs = new Map(); // winId -> { url, src, ts }
    this.windows = new Map(); // winId -> { win, controller }
    this._nextWinCounter = 1;
    this._pendingParent = null; // { parentId, expiresAt }
    this._stateLoaded = false;
    this._saveTimer = null;
    this._bookmarksLoaded = false;
  }

  ensureWindowId(win) {
    if (!win._wavedashWinId) {
      win._wavedashWinId = `win-${Date.now().toString(36)}-${this._nextWinCounter++}`;
    }
    return win._wavedashWinId;
  }

  setPendingParent(parentId) {
    this._pendingParent = {
      parentId: parentId || null,
      expiresAt: Date.now() + 3000,
    };
  }

  consumePendingParent(selfId) {
    const p = this._pendingParent;
    this._pendingParent = null;
    if (!p || Date.now() > p.expiresAt) return null;
    if (p.parentId && p.parentId !== selfId && this.graph.nodes.has(p.parentId)) {
      return p.parentId;
    }
    return null;
  }

  registerWindow(win, controller) {
    const winId = this.ensureWindowId(win);
    this.windows.set(winId, { win, controller });
    if (!this._stateLoaded) {
      this._stateLoaded = true;
      this._loadStateFromDisk();
    }
    if (!this._bookmarksLoaded) {
      this._bookmarksLoaded = true;
      this._loadBookmarks();
    }
    return winId;
  }

  unregisterWindow(winId) {
    this.windows.delete(winId);
    this.thumbs.delete(winId);
    this.graph.removeTab(winId);
    this.broadcastUpdate(winId);
    this.scheduleSave();
  }

  onWindowFocused(winId) {
    if (!winId || !this.graph.nodes.has(winId)) return;
    if (this.graph.activeTabId !== winId) {
      this.graph.setActiveTab(winId);
      this.broadcastUpdate();
      this.scheduleSave();
    }
  }

  focusWindow(winId) {
    const entry = this.windows.get(winId);
    if (!entry || !entry.win || entry.win.closed) return false;
    try {
      entry.win.focus();
      return true;
    } catch {
      return false;
    }
  }

  closeWindow(winId) {
    const entry = this.windows.get(winId);
    if (!entry || !entry.win || entry.win.closed) return false;
    try {
      entry.win.close();
      return true;
    } catch {
      return false;
    }
  }

  findWindowByUrl(url) {
    if (!url) return null;
    for (const [winId, entry] of this.windows.entries()) {
      if (!entry.win || entry.win.closed) continue;
      try {
        const spec = entry.win.gBrowser?.selectedBrowser?.currentURI?.spec || "";
        if (spec === url) return winId;
      } catch {
        // ignore
      }
    }
    return null;
  }

  broadcastUpdate(excludeWinId = null) {
    for (const [winId, entry] of this.windows.entries()) {
      if (winId === excludeWinId || !entry.win || entry.win.closed) continue;
      try {
        entry.controller.onHubUpdate();
      } catch {
        // ignore
      }
    }
  }

  _stateFilePath() {
    try {
      return PathUtils.join(PathUtils.profileDir, "wavedash-state.json");
    } catch {
      return null;
    }
  }

  async _loadStateFromDisk() {
    const path = this._stateFilePath();
    if (!path || typeof IOUtils === "undefined") return;
    try {
      if (await IOUtils.exists(path)) {
        const data = await IOUtils.readJSON(path);
        this.graph.hydrate(data);
        this.broadcastUpdate();
      }
    } catch {
      // ignore missing/malformed state
    }
  }

  scheduleSave() {
    if (this._saveTimer) {
      this._saveTimer.cancel();
      this._saveTimer = null;
    }
    this._saveTimer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
    this._saveTimer.initWithCallback(
      {
        notify: async () => {
          this._saveTimer = null;
          const path = this._stateFilePath();
          if (!path || typeof IOUtils === "undefined") return;
          try {
            await IOUtils.writeJSON(path, this.graph.serialize());
          } catch {
            // ignore
          }
        },
      },
      750,
      Ci.nsITimer.TYPE_ONE_SHOT
    );
  }

  async _loadBookmarks() {
    try {
      const { PlacesUtils } = ChromeUtils.importESModule(
        "resource://gre/modules/PlacesUtils.sys.mjs"
      );
      const tree = await PlacesUtils.promiseBookmarksTree(PlacesUtils.bookmarks.rootGuid);
      const flat = [];
      const walk = (item) => {
        if (!item) return;
        if (item.uri && /^https?:\/\//i.test(item.uri)) {
          flat.push({
            guid: item.guid,
            url: item.uri,
            title: item.title || item.uri,
            lastModified: item.lastModified || 0,
          });
        }
        if (Array.isArray(item.children)) {
          for (const child of item.children) walk(child);
        }
      };
      walk(tree);
      flat.sort((a, b) => (b.lastModified || 0) - (a.lastModified || 0));
      this.graph.setBookmarks(flat, 24);
      this.broadcastUpdate();
    } catch {
      // ignore
    }
  }
}

const HUB = new WaveDashHub();

function getStylesheetUri() {
  return `resource://wavedash/chrome/styles/wavedash.css?v=${cssVersion}`;
}

function registerLinksActor() {
  if (actorRegistered) return;
  try {
    ChromeUtils.registerWindowActor("WaveDashLinks", {
      parent: {
        esModuleURI: "resource://wavedash/actors/WaveDashLinksParent.sys.mjs",
      },
      child: {
        esModuleURI: "resource://wavedash/actors/WaveDashLinksChild.sys.mjs",
        events: {
          DOMContentLoaded: {},
          pageshow: {},
          scroll: { passive: true },
        },
      },
      allFrames: false,
      matches: ["http://*/*", "https://*/*"],
    });
    actorRegistered = true;
  } catch (err) {
    console.warn("[WaveDash] Actor registration note:", err?.message || err);
    actorRegistered = true;
  }
}

async function mountWindow(win, { forceFreshModule = false } = {}) {
  if (!win || win.closed) return;
  if (win.document?.documentElement?.getAttribute("windowtype") !== "navigator:browser") {
    return;
  }

  const existing = CONTROLLERS.get(win);
  if (existing) {
    try {
      existing.destroy({ keepInHub: true });
    } catch (err) {
      console.error("[WaveDash] Error destroying previous controller:", err);
    }
    CONTROLLERS.delete(win);
  }

  if (forceFreshModule) {
    jsVersion = Date.now();
  }

  try {
    const modUri = `resource://wavedash/chrome/wavedash-window.mjs?v=${jsVersion}`;
    const { WaveDashWindowController } = ChromeUtils.importESModule(modUri);
    const controller = new WaveDashWindowController(win, {
      hub: HUB,
      stylesheetUri: getStylesheetUri(),
      devMode: devPort > 0,
      onHotReload: () => reloadAllWindows("full"),
    });
    CONTROLLERS.set(win, controller);
    win.__wavedashController = controller;
    OPEN_WINDOWS.add(win);

    if (Services.env.get("WAVEDASH_SMOKE_TEST") === "1") {
      win.setTimeout(() => runSmokeTest(win, controller), 350);
    }

    const disableList = Services.env.get("WAVEDASH_DISABLE_ADDONS");
    if (disableList) {
      win.setTimeout(() => disableAddonsAndQuit(win, disableList), 450);
    }

    if (!win._wavedashUnloadBound) {
      win._wavedashUnloadBound = true;
      win.addEventListener(
        "unload",
        () => {
          OPEN_WINDOWS.delete(win);
          const ctrl = CONTROLLERS.get(win);
          if (ctrl) {
            try {
              ctrl.destroy({ keepInHub: false });
            } catch {
              // ignore
            }
            CONTROLLERS.delete(win);
          }
          delete win.__wavedashController;
        },
        { once: true }
      );
    }
  } catch (err) {
    console.error("[WaveDash] Failed mounting window controller:", err);
  }
}

export function reloadAllWindows(kind = "full") {
  if (kind === "css") {
    cssVersion = Date.now();
    const uri = getStylesheetUri();
    for (const win of OPEN_WINDOWS) {
      if (win.closed) {
        OPEN_WINDOWS.delete(win);
        continue;
      }
      CONTROLLERS.get(win)?.reloadStylesheet(uri);
    }
    dump("[WaveDash] Hot-reloaded CSS\n");
    return;
  }

  cssVersion = Date.now();
  jsVersion = Date.now();
  for (const win of [...OPEN_WINDOWS]) {
    if (win.closed) {
      OPEN_WINDOWS.delete(win);
      continue;
    }
    mountWindow(win, { forceFreshModule: false });
  }
  dump("[WaveDash] Hot-reloaded JS + CSS\n");
}

function startDevReloadWatcher(port) {
  if (!port || devPollTimer) return;
  const hiddenWin = Services.appShell?.hiddenDOMWindow;
  const fetchFn = globalThis.fetch || hiddenWin?.fetch;
  if (!fetchFn) return;

  const poll = async () => {
    try {
      const res = await fetchFn(`http://127.0.0.1:${port}/version`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      if (lastSeenVersion === null) {
        lastSeenVersion = data.version;
        return;
      }
      if (data.version !== lastSeenVersion) {
        lastSeenVersion = data.version;
        reloadAllWindows(data.kind === "css" ? "css" : "full");
      }
    } catch {
      // dev server not running; quietly ignore
    }
  };

  devPollTimer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
  devPollTimer.initWithCallback(
    { notify: () => poll() },
    260,
    Ci.nsITimer.TYPE_REPEATING_SLACK
  );
}

export function initWaveDash({ devReloadPort = 0 } = {}) {
  if (initialized) return;
  initialized = true;
  devPort = Number(devReloadPort) || 0;

  registerLinksActor();

  for (const win of Services.wm.getEnumerator("navigator:browser")) {
    if (win.gBrowserInit?.delayedStartupFinished) {
      mountWindow(win);
    }
  }

  Services.obs.addObserver((subject) => {
    mountWindow(subject);
  }, "browser-delayed-startup-finished");

  if (devPort > 0) {
    startDevReloadWatcher(devPort);
  }

  dump("[WaveDash] Bootstrap initialized\n");
}

function runSmokeTest(win, controller) {
  try {
    const doc = win.document;
    const root = doc.documentElement;
    const checks = [];
    const assertCheck = (name, cond) => {
      checks.push({ name, pass: Boolean(cond) });
      if (!cond) throw new Error(`Smoke check failed: ${name}`);
    };

    assertCheck("data-wavedash active", root.getAttribute("data-wavedash") === "active");
    assertCheck("initial mode is bezel (Mode 1)", root.getAttribute("data-wavedash-mode") === "bezel");
    assertCheck("bezel element mounted", Boolean(doc.getElementById("wavedash-bezel")));
    assertCheck("pills layer mounted", Boolean(doc.getElementById("wavedash-pills-layer")));
    assertCheck("controls top mounted", Boolean(doc.getElementById("wavedash-controls-top")));
    assertCheck("overview mounted", Boolean(doc.getElementById("wavedash-overview")));
    assertCheck("world stage mounted", Boolean(doc.getElementById("wavedash-world-stage")));
    assertCheck("single tab per window enforced", win.gBrowser.tabs.length === 1);

    // Toggle Mode 1 -> Mode 2 -> Mode 1
    controller.toggleMode();
    assertCheck("toggle to Mode 2 (controls)", root.getAttribute("data-wavedash-mode") === "controls");
    controller.toggleMode();
    assertCheck("toggle back to Mode 1 (bezel)", root.getAttribute("data-wavedash-mode") === "bezel");

    // Simulate multi-window graph + shadow links + bezel raycast relative to this window
    controller.graph.upsertTab({
      id: "smoke-win-2",
      url: "https://developer.mozilla.org/en-US/",
      title: "MDN Docs",
      parentId: controller.winId,
    });
    controller.graph.upsertTab({
      id: "smoke-win-3",
      url: "https://github.com/ckissane/wavedash-browser",
      title: "WaveDash Repo",
      parentId: controller.winId,
    });
    controller.graph.setShadowLinks(controller.winId, [
      {
        href: "https://github.com/ckissane/wavedash-browser/issues",
        text: "Issues",
        area: 24000,
        fontSize: 20,
        headingLevel: 2,
        inViewport: true,
        rx: 0.85,
        ry: 0.4,
      },
    ]);
    controller.graph.settle(20);
    controller._renderBezelPills();
    const pillCount = doc.querySelectorAll("#wavedash-pills-layer .wd-pill").length;
    assertCheck("mode 1 raycasted pills rendered", pillCount >= 2);

    // Open & close Ctrl+T force-directed overview
    controller.openOverview();
    assertCheck("overview opened", root.getAttribute("data-wavedash-overview") === "open");
    controller.closeOverview();
    assertCheck("overview closed", root.getAttribute("data-wavedash-overview") === "closed");

    // Verify instant CSS hot-reload works without tearing down state
    reloadAllWindows("css");
    assertCheck("css hot-reload preserves active state", root.getAttribute("data-wavedash") === "active");

    dump(`WAVEDASH_SMOKE_PASS:${JSON.stringify({ passed: checks.length, pillCount })}\n`);
  } catch (err) {
    dump(`WAVEDASH_SMOKE_FAIL:${err.message}\n`);
  } finally {
    win.setTimeout(() => {
      Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
    }, 100);
  }
}

async function disableAddonsAndQuit(win, csvIds) {
  try {
    const { AddonManager } = ChromeUtils.importESModule(
      "resource://gre/modules/AddonManager.sys.mjs"
    );
    const ids = csvIds
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const results = [];
    for (const id of ids) {
      const addon = await AddonManager.getAddonByID(id);
      if (!addon) {
        results.push({ id, status: "not-found" });
        continue;
      }
      if (!addon.userDisabled) {
        await addon.disable();
        results.push({ id, name: addon.name, status: "disabled" });
      } else {
        results.push({ id, name: addon.name, status: "already-disabled" });
      }
    }
    dump(`WAVEDASH_DISABLE_ADDONS_DONE:${JSON.stringify(results)}\n`);
  } catch (err) {
    dump(`WAVEDASH_DISABLE_ADDONS_ERR:${err.message}\n`);
  } finally {
    win.setTimeout(() => {
      Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit);
    }, 250);
  }
}
