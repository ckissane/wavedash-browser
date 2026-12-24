/**
 * WaveDash Browser Chrome Bootstrap (ESM)
 * Loaded at startup by AutoConfig (wavedash-config.js).
 * - Registers the WaveDashLinks JSWindowActor for live big-link shadow tabs
 * - Mounts WaveDashWindowController on every Firefox browser window
 * - Connects to the optional local dev hot-reload daemon for instant <50ms iteration
 */

const CONTROLLERS = new WeakMap();
const OPEN_WINDOWS = new Set();

let actorRegistered = false;
let initialized = false;
let cssVersion = Date.now();
let jsVersion = Date.now();
let devPollTimer = null;
let lastSeenVersion = null;
let devPort = 0;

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
    // Actor may already be registered
    console.warn("[WaveDash] Actor registration note:", err?.message || err);
    actorRegistered = true;
  }
}

async function mountWindow(win, { persistedState = null, forceFreshModule = false } = {}) {
  if (!win || win.closed) return;
  if (win.document?.documentElement?.getAttribute("windowtype") !== "navigator:browser") {
    return;
  }

  const existing = CONTROLLERS.get(win);
  let carryState = persistedState;
  if (existing) {
    try {
      carryState = existing.exportRuntimeState();
      existing.destroy();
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
      stylesheetUri: getStylesheetUri(),
      persistedState: carryState,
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

    win.addEventListener(
      "unload",
      () => {
        OPEN_WINDOWS.delete(win);
        const ctrl = CONTROLLERS.get(win);
        if (ctrl) {
          try {
            ctrl.destroy();
          } catch {
            // ignore
          }
          CONTROLLERS.delete(win);
        }
        delete win.__wavedashController;
      },
      { once: true }
    );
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

  // Mount any already-open browser windows
  for (const win of Services.wm.getEnumerator("navigator:browser")) {
    if (win.gBrowserInit?.delayedStartupFinished) {
      mountWindow(win);
    }
  }

  // Mount every newly opened browser window as soon as startup finishes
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
    assertCheck("morph portal mounted", Boolean(doc.getElementById("wavedash-morph-portal")));

    // Toggle Mode 1 -> Mode 2 -> Mode 1
    controller.toggleMode();
    assertCheck("toggle to Mode 2 (controls)", root.getAttribute("data-wavedash-mode") === "controls");
    controller.toggleMode();
    assertCheck("toggle back to Mode 1 (bezel)", root.getAttribute("data-wavedash-mode") === "bezel");

    // Simulate multi-tab tree + visit attraction + shadow links + bezel raycast
    controller.graph.upsertTab({ id: "smoke-1", url: "https://github.com/ckissane/wavedash-browser", title: "WaveDash" });
    controller.graph.setActiveTab("smoke-1");
    controller.graph.upsertTab({ id: "smoke-2", url: "https://developer.mozilla.org/en-US/", title: "MDN Docs", parentId: "smoke-1" });
    controller.graph.setShadowLinks("smoke-1", [
      { href: "https://github.com/ckissane/wavedash-browser/issues", text: "Issues", area: 24000, fontSize: 20, headingLevel: 2, inViewport: true, rx: 0.85, ry: 0.4 },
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
