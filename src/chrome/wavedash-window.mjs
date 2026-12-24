/**
 * WaveDashWindowController
 * Per-window Firefox 162 chrome controller implementing:
 *  - 64px 4-sided bezel frame with click-to-toggle Mode 1 <-> Mode 2
 *  - Mode 1: Raycasted close tabs, bookmarks & shadow potential tabs with occlusion
 *  - Mode 2: Bottom URL bar (#nav-bar), Extensions, Bookmarks, Settings, Overview
 *  - Ctrl+T / Cmd+T: Zoom current tab into a bubble & show Force-Directed Overview
 */

import { WaveDashGraph } from "resource://wavedash/core/graph.mjs";
import { extractDomain } from "resource://wavedash/core/semantics.mjs";

const HTML_NS = "http://www.w3.org/1999/xhtml";
const BEZEL_X = 32;
const BEZEL_Y = 48;

function getPlacesUtils() {
  try {
    return ChromeUtils.importESModule("resource://gre/modules/PlacesUtils.sys.mjs").PlacesUtils;
  } catch {
    return null;
  }
}

function getPageThumbs() {
  try {
    return ChromeUtils.importESModule("resource://gre/modules/PageThumbs.sys.mjs").PageThumbs;
  } catch {
    return null;
  }
}

function makeEl(doc, tag, attrs = {}, text = "") {
  const el = doc.createElementNS(HTML_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    el.setAttribute(k, String(v));
  }
  if (text) el.textContent = text;
  return el;
}

function normalizeNavigationInput(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "about:blank";
  if (/^(https?|about|chrome|file|moz-extension):/i.test(trimmed)) {
    return trimmed;
  }
  if (!/\s/.test(trimmed) && /^[a-z0-9-]+(\.[a-z0-9-]+)+([/?#].*)?$/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
}

export class WaveDashWindowController {
  constructor(win, { stylesheetUri, persistedState = null, devMode = false, onHotReload = null } = {}) {
    this.win = win;
    this.doc = win.document;
    this.gBrowser = win.gBrowser;
    this.stylesheetUri = stylesheetUri;
    this.devMode = devMode;
    this.onHotReload = onHotReload;

    this.graph = new WaveDashGraph();
    this.mode = "bezel"; // "bezel" (Mode 1) | "controls" (Mode 2)
    this.overviewOpen = false;
    this.showBookmarks = true;
    this.showShadows = true;
    this.filterQuery = "";

    // Overview camera state (world -> screen inside viewport)
    this.camX = 0;
    this.camY = 0;
    this.camZoom = 1;

    // Runtime bookkeeping
    this._tabById = new Map();
    this._bubbleEls = new Map();
    this._thumbCache = new Map(); // nodeId -> { url, src, ts }
    this._thumbCanvas = null;
    this._cleanups = [];
    this._rafId = null;
    this._bgPhysicsTimer = null;
    this._saveTimer = null;
    this._morphTimer = null;
    this._portalAnim = null;
    this._overviewAnim = null;
    this._morphSeq = 0;
    this._nextTabCounter = 1;
    this._pendingParentOverride = undefined; // undefined = auto, null = root, string = explicit parentId
    this._dragState = null;
    this._panState = null;
    this._loadedSheetUri = null;
    this._destroyed = false;

    this._init(persistedState);
  }

  _init(persistedState) {
    this._loadStylesheet(this.stylesheetUri);
    const root = this.doc.documentElement;
    root.setAttribute("data-wavedash", "active");
    root.setAttribute("data-wavedash-mode", this.mode);
    root.setAttribute("data-wavedash-overview", "closed");
    root.setAttribute("data-wavedash-morph", "idle");
    this._syncThumbAspect();

    this._buildChromeUI();
    this._syncExistingTabs();

    if (persistedState) {
      this.graph.hydrate(persistedState);
    } else {
      this._loadStateFromDisk();
    }

    this._loadBookmarks();
    this._bindBrowserEvents();
    this._bindShortcuts();

    this.graph.settle(36);
    this._renderBezelPills();
    this._updateActiveMeta();
    this._requestActivePageScan();
    if (this.gBrowser?.selectedTab) {
      this.win.setTimeout(() => this._captureTabThumbnail(this.gBrowser.selectedTab), 450);
    }

    // Light background physics heartbeat so Mode 1 raycasting settles smoothly after tab/visit changes
    this._bgPhysicsTimer = this.win.setInterval(() => {
      if (this._destroyed || this.overviewOpen) return;
      const energy = this.graph.step(0.8);
      if (energy > 0.04) {
        this._renderBezelPills();
      }
    }, 120);
  }

  _loadStylesheet(uriStr) {
    if (!uriStr) return;
    try {
      const sss = this.win.windowUtils;
      if (this._loadedSheetUri) {
        try {
          sss.removeSheet(this._loadedSheetUri, sss.AUTHOR_SHEET);
        } catch {
          // ignore
        }
      }
      const uri = Services.io.newURI(uriStr);
      sss.loadSheet(uri, sss.AUTHOR_SHEET);
      this._loadedSheetUri = uri;
    } catch (err) {
      console.error("[WaveDash] Failed loading stylesheet:", err);
    }
  }

  reloadStylesheet(newUriStr) {
    this.stylesheetUri = newUriStr;
    this._loadStylesheet(newUriStr);
  }

  _addListener(target, type, fn, opts) {
    if (!target) return;
    target.addEventListener(type, fn, opts);
    this._cleanups.push(() => {
      try {
        target.removeEventListener(type, fn, opts);
      } catch {
        // ignore
      }
    });
  }

  /* ========================================================================
     DOM Construction (64px Bezel, Mode 1 Pills, Mode 2 Top Bar, Overview)
     ======================================================================== */

  _buildChromeUI() {
    const doc = this.doc;
    const host = doc.body || doc.documentElement;

    // Remove any stale WaveDash nodes before mounting
    for (const staleId of [
      "wavedash-bezel",
      "wavedash-pills-layer",
      "wavedash-controls-top",
      "wavedash-overview",
      "wavedash-morph-portal",
    ]) {
      doc.getElementById(staleId)?.remove();
    }

    // 1. 64px 4-sided clickable bezel frame
    const bezel = makeEl(doc, "div", { id: "wavedash-bezel" });
    const edgeTop = makeEl(doc, "div", { class: "wd-bezel-edge wd-edge-top", "data-bezel-toggle": "true" });
    const edgeRight = makeEl(doc, "div", { class: "wd-bezel-edge wd-edge-right", "data-bezel-toggle": "true" });
    const edgeBottom = makeEl(doc, "div", { class: "wd-bezel-edge wd-edge-bottom", "data-bezel-toggle": "true" });
    const edgeLeft = makeEl(doc, "div", { class: "wd-bezel-edge wd-edge-left", "data-bezel-toggle": "true" });

    const cornerBtn = makeEl(
      doc,
      "button",
      {
        class: "wd-corner-indicator",
        type: "button",
        title: "WaveDash: Click bezel to toggle Mode 1 (Tabs) / Mode 2 (Controls) • Ctrl+T for Graph Overview",
      },
      "W"
    );

    bezel.append(edgeTop, edgeRight, edgeBottom, edgeLeft, cornerBtn);
    host.appendChild(bezel);

    for (const edge of [edgeTop, edgeRight, edgeBottom, edgeLeft]) {
      this._addListener(edge, "click", (e) => {
        if (e.target !== edge) return;
        this.toggleMode();
      });
    }
    this._addListener(cornerBtn, "click", (e) => {
      e.stopPropagation();
      this.toggleMode();
    });

    // 2. Mode 1 Raycasted Pills Layer
    this.pillsLayer = makeEl(doc, "div", { id: "wavedash-pills-layer" });
    host.appendChild(this.pillsLayer);

    // 3. Mode 2 Top Controls Bezel
    this.controlsTop = makeEl(doc, "div", { id: "wavedash-controls-top" });
    const leftGroup = makeEl(doc, "div", { class: "wd-controls-group" });
    const rightGroup = makeEl(doc, "div", { class: "wd-controls-group" });

    this.activeMetaEl = makeEl(doc, "div", { class: "wd-active-meta" }, "WaveDash");
    const overviewBtn = makeEl(doc, "button", { class: "wd-ctrl-btn wd-accent", type: "button" }, "◎ Tab Graph (Ctrl+T)");
    const newTabBtn = makeEl(doc, "button", { class: "wd-ctrl-btn", type: "button" }, "+ New Tab");
    leftGroup.append(overviewBtn, newTabBtn, this.activeMetaEl);

    const extBtn = makeEl(doc, "button", { class: "wd-ctrl-btn", type: "button" }, "🧩 Extensions");
    const bmBtn = makeEl(doc, "button", { class: "wd-ctrl-btn", type: "button" }, "★ Bookmarks");
    const histBtn = makeEl(doc, "button", { class: "wd-ctrl-btn", type: "button" }, "◷ History");
    const settingsBtn = makeEl(doc, "button", { class: "wd-ctrl-btn", type: "button" }, "⚙ Settings");
    const mode1Btn = makeEl(doc, "button", { class: "wd-ctrl-btn", type: "button" }, "Mode 1");
    rightGroup.append(extBtn, bmBtn, histBtn, settingsBtn);

    if (this.devMode) {
      const reloadBtn = makeEl(doc, "button", { class: "wd-ctrl-btn", type: "button", title: "Hot reload WaveDash UI (Ctrl+Shift+Alt+R)" }, "↻ Dev");
      this._addListener(reloadBtn, "click", (e) => {
        e.stopPropagation();
        this.onHotReload?.();
      });
      rightGroup.appendChild(reloadBtn);
    }
    rightGroup.appendChild(mode1Btn);

    this.controlsTop.append(leftGroup, rightGroup);
    host.appendChild(this.controlsTop);

    this._addListener(overviewBtn, "click", (e) => {
      e.stopPropagation();
      this.openOverview();
    });
    this._addListener(newTabBtn, "click", (e) => {
      e.stopPropagation();
      this.openNewTab("about:blank", { parentId: this.graph.activeTabId });
      this.setMode("controls");
      this._focusUrlBar();
    });
    this._addListener(extBtn, "click", (e) => {
      e.stopPropagation();
      const nativeBtn = doc.getElementById("unified-extensions-button");
      if (nativeBtn && !nativeBtn.hidden) {
        nativeBtn.click();
      } else {
        this.openNewTab("about:addons", { parentId: this.graph.activeTabId });
      }
    });
    this._addListener(bmBtn, "click", (e) => {
      e.stopPropagation();
      try {
        this.win.PlacesCommandHook?.showPlacesOrganizer("AllBookmarks");
      } catch {
        this.openNewTab("chrome://browser/content/places/places.xhtml");
      }
    });
    this._addListener(histBtn, "click", (e) => {
      e.stopPropagation();
      try {
        this.win.PlacesCommandHook?.showPlacesOrganizer("History");
      } catch {
        this.openNewTab("about:history");
      }
    });
    this._addListener(settingsBtn, "click", (e) => {
      e.stopPropagation();
      try {
        this.win.openPreferences();
      } catch {
        this.openNewTab("about:preferences");
      }
    });
    this._addListener(mode1Btn, "click", (e) => {
      e.stopPropagation();
      this.setMode("bezel");
    });

    // 4. Force-Directed Layout Overview (Ctrl+T / Cmd+T)
    this.overviewEl = makeEl(doc, "div", { id: "wavedash-overview" });
    this.overviewCanvas = makeEl(doc, "canvas", { id: "wavedash-overview-canvas" });
    this.overviewNodesEl = makeEl(doc, "div", { id: "wavedash-overview-nodes" });

    const hudTop = makeEl(doc, "div", { class: "wd-overview-hud-top" });
    const legendPill = makeEl(doc, "div", { class: "wd-hud-pill" });
    legendPill.appendChild(makeEl(doc, "span", {}, "WaveDash Tab Graph"));
    const legendRow = makeEl(doc, "span", { class: "wd-legend" });
    const legendItems = [
      { label: "Tree", bg: "#8aa8d6" },
      { label: "Visit Flow", bg: "#e2b487" },
      { label: "Bookmarks", bg: "#b39ddb" },
      { label: "Shadow Links", bg: "rgba(186, 200, 224, 0.35)", dashed: true },
    ];
    for (const item of legendItems) {
      const wrap = makeEl(doc, "span");
      const dot = makeEl(doc, "i", { class: "wd-legend-dot" });
      dot.style.background = item.bg;
      if (item.dashed) dot.style.border = "1px dashed rgba(210, 220, 240, 0.8)";
      wrap.append(dot, doc.createTextNode(item.label));
      legendRow.appendChild(wrap);
    }
    legendPill.appendChild(legendRow);

    const hudActions = makeEl(doc, "div", { class: "wd-hud-actions" });
    const toggleBmBtn = makeEl(doc, "button", { class: "wd-ctrl-btn", type: "button" }, "★ Bookmarks: On");
    const toggleShadowBtn = makeEl(doc, "button", { class: "wd-ctrl-btn", type: "button" }, "◌ Shadow Links: On");
    const reclusterBtn = makeEl(doc, "button", { class: "wd-ctrl-btn", type: "button" }, "✦ Re-Layout");
    const backBtn = makeEl(doc, "button", { class: "wd-ctrl-btn wd-accent", type: "button" }, "↩ Back (Esc)");
    hudActions.append(toggleBmBtn, toggleShadowBtn, reclusterBtn, backBtn);
    hudTop.append(legendPill, hudActions);

    // Floating New Tab / Search command bar inside overview
    const commandBar = makeEl(doc, "form", { class: "wd-overview-command" });
    this.overviewInput = makeEl(doc, "input", {
      class: "wd-overview-input",
      type: "text",
      placeholder: "Type URL or search to spawn a new tab (Enter = child, Shift+Enter = root) • Filter graph…",
      autocomplete: "off",
      spellcheck: "false",
    });
    const goBtn = makeEl(doc, "button", { class: "wd-ctrl-btn wd-accent", type: "submit" }, "Open ↵");
    commandBar.append(this.overviewInput, goBtn);

    this.overviewEl.append(this.overviewCanvas, this.overviewNodesEl, hudTop, commandBar);
    host.appendChild(this.overviewEl);

    // 5. GPU-composited Morph Portal (hotswaps live webview <-> thumbnail card during transitions)
    this.morphPortal = makeEl(doc, "canvas", {
      id: "wavedash-morph-portal",
      "data-visible": "false",
    });
    host.appendChild(this.morphPortal);

    this._addListener(toggleBmBtn, "click", () => {
      this.showBookmarks = !this.showBookmarks;
      toggleBmBtn.textContent = `★ Bookmarks: ${this.showBookmarks ? "On" : "Off"}`;
      this._renderBezelPills();
    });
    this._addListener(toggleShadowBtn, "click", () => {
      this.showShadows = !this.showShadows;
      toggleShadowBtn.textContent = `◌ Shadow Links: ${this.showShadows ? "On" : "Off"}`;
      this._renderBezelPills();
    });
    this._addListener(reclusterBtn, "click", () => {
      for (const node of this.graph.nodes.values()) {
        node.pinned = false;
      }
      this.graph.recomputeSemantics();
      this.graph.settle(45);
      this._centerCameraOnActive();
    });
    this._addListener(backBtn, "click", () => this.closeOverview());

    this._addListener(this.overviewInput, "input", () => {
      this.filterQuery = this.overviewInput.value.trim().toLowerCase();
    });
    this._addListener(this.overviewInput, "keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.closeOverview();
      } else if (e.key === "Enter" && e.shiftKey) {
        e.preventDefault();
        this._submitOverviewCommand(true);
      }
    });
    this._addListener(commandBar, "submit", (e) => {
      e.preventDefault();
      this._submitOverviewCommand(false);
    });

    // Overview canvas pan & zoom interactions
    this._addListener(this.overviewEl, "wheel", (e) => {
      if (!this.overviewOpen) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      this.camZoom = Math.max(0.35, Math.min(2.4, this.camZoom * factor));
    }, { passive: false });

    this._addListener(this.overviewCanvas, "pointerdown", (e) => {
      if (e.button !== 0) return;
      this._panState = {
        startX: e.clientX,
        startY: e.clientY,
        origCamX: this.camX,
        origCamY: this.camY,
      };
      this.overviewCanvas.setPointerCapture?.(e.pointerId);
    });
    this._addListener(this.overviewCanvas, "pointermove", (e) => {
      if (!this._panState) return;
      const dx = (e.clientX - this._panState.startX) / this.camZoom;
      const dy = (e.clientY - this._panState.startY) / this.camZoom;
      this.camX = this._panState.origCamX - dx;
      this.camY = this._panState.origCamY - dy;
    });
    this._addListener(this.overviewCanvas, "pointerup", () => {
      this._panState = null;
    });

    this._bezelEl = bezel;
  }

  /* ========================================================================
     Tab Synchronization & Firefox Events
     ======================================================================== */

  _ensureTabId(tab) {
    if (!tab) return null;
    if (!tab._wavedashId) {
      tab._wavedashId = `tab-${Date.now().toString(36)}-${this._nextTabCounter++}`;
    }
    this._tabById.set(tab._wavedashId, tab);
    return tab._wavedashId;
  }

  _extractTabInfo(tab) {
    const id = this._ensureTabId(tab);
    let url = "";
    try {
      url = tab.linkedBrowser?.currentURI?.spec || "";
    } catch {
      url = "";
    }
    const title = tab.label || extractDomain(url) || "New Tab";
    const favicon = tab.image || "";
    return { id, url, title, favicon };
  }

  _syncExistingTabs() {
    if (!this.gBrowser) return;
    for (const tab of this.gBrowser.tabs) {
      const info = this._extractTabInfo(tab);
      const openerId = tab.openerTab ? this._ensureTabId(tab.openerTab) : null;
      this.graph.upsertTab({ ...info, parentId: openerId });
    }
    const selected = this.gBrowser.selectedTab;
    if (selected) {
      this.graph.setActiveTab(this._ensureTabId(selected));
    }
  }

  async _loadBookmarks() {
    const PlacesUtils = getPlacesUtils();
    if (!PlacesUtils) return;
    try {
      const tree = await PlacesUtils.promiseBookmarksTree(PlacesUtils.bookmarks.rootGuid);
      const flat = [];
      const walk = (item) => {
        if (!item) return;
        if (item.uri && /^https?:\/\//i.test(item.uri)) {
          flat.push({
            guid: item.guid,
            url: item.uri,
            title: item.title || extractDomain(item.uri),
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
      this.graph.settle(14);
      this._renderBezelPills();
    } catch (err) {
      console.warn("[WaveDash] Could not read Places bookmarks:", err);
    }
  }

  _bindBrowserEvents() {
    const container = this.gBrowser?.tabContainer;
    if (container) {
      this._addListener(container, "TabOpen", (e) => {
        const tab = e.target;
        const info = this._extractTabInfo(tab);
        let parentId = null;
        if (this._pendingParentOverride !== undefined) {
          parentId = this._pendingParentOverride;
          this._pendingParentOverride = undefined;
        } else if (tab.openerTab) {
          parentId = this._ensureTabId(tab.openerTab);
        } else if (this.graph.activeTabId) {
          parentId = this.graph.activeTabId;
        }
        this.graph.upsertTab({ ...info, parentId });
        this.graph.settle(12);
        this._renderBezelPills();
        this._scheduleSave();
      });

      this._addListener(container, "TabClose", (e) => {
        const tab = e.target;
        const id = tab._wavedashId;
        if (id) {
          this.graph.removeTab(id);
          this._tabById.delete(id);
          this._removeBubbleEl(id);
          this._renderBezelPills();
          this._scheduleSave();
        }
      });

      this._addListener(container, "TabSelect", (e) => {
        const tab = e.target;
        const info = this._extractTabInfo(tab);
        this.graph.upsertTab(info);
        this.graph.setActiveTab(info.id);
        this.graph.setShadowLinks(info.id, []);
        this.graph.settle(14);
        this._updateActiveMeta();
        this._renderBezelPills();
        this._requestActivePageScan();
        this.win.setTimeout(() => this._captureTabThumbnail(tab), 220);
        this._scheduleSave();
      });

      this._addListener(container, "TabAttrModified", (e) => {
        const tab = e.target;
        const info = this._extractTabInfo(tab);
        this.graph.upsertTab(info);
        if (tab === this.gBrowser.selectedTab) {
          this._updateActiveMeta();
        }
        this._renderBezelPills();
      });
    }

    // Track navigations inside tabs
    const progressListener = {
      onLocationChange: (browser) => {
        const tab = this.gBrowser?.getTabForBrowser?.(browser);
        if (!tab) return;
        const info = this._extractTabInfo(tab);
        this.graph.upsertTab(info);
        if (tab === this.gBrowser.selectedTab) {
          this._updateActiveMeta();
          this._requestActivePageScan();
          this.win.setTimeout(() => this._captureTabThumbnail(tab, true), 550);
        }
        this._renderBezelPills();
        this._scheduleSave();
      },
    };
    if (this.gBrowser?.addTabsProgressListener) {
      this.gBrowser.addTabsProgressListener(progressListener);
      this._cleanups.push(() => {
        try {
          this.gBrowser.removeTabsProgressListener(progressListener);
        } catch {
          // ignore
        }
      });
    }

    this._addListener(this.win, "resize", () => {
      this._syncThumbAspect();
      this._renderBezelPills();
      if (this.overviewOpen) this._resizeCanvas();
    });
  }

  _bindShortcuts() {
    // Intercept Firefox's New Tab command (Ctrl+T / Cmd+T) at #mainCommandSet in capture phase!
    const cmdSet = this.doc.getElementById("mainCommandSet");
    if (cmdSet) {
      this._addListener(
        cmdSet,
        "command",
        (event) => {
          const id = event.target?.id;
          if (id === "cmd_newNavigatorTabNoEvent" || id === "cmd_newNavigatorTab") {
            event.preventDefault();
            event.stopImmediatePropagation();
            if (this.overviewOpen) {
              this.overviewInput?.focus();
              this.overviewInput?.select();
            } else {
              this.openOverview();
            }
          } else if (id === "Browser:OpenLocation") {
            // Auto-switch to Mode 2 so bottom URL bar appears when user hits Ctrl+L!
            if (this.overviewOpen) this.closeOverview();
            this.setMode("controls");
          }
        },
        true
      );
    }

    // Global key handling for Escape & dev hot-reload shortcut
    this._addListener(
      this.win,
      "keydown",
      (e) => {
        if (e.key === "Escape") {
          if (this.overviewOpen) {
            e.preventDefault();
            this.closeOverview();
          } else if (this.mode === "controls") {
            const urlbar = this.doc.getElementById("urlbar");
            if (!urlbar?.hasAttribute("open")) {
              this.setMode("bezel");
            }
          }
        } else if (
          (e.ctrlKey || e.metaKey) &&
          e.shiftKey &&
          e.altKey &&
          e.key.toLowerCase() === "r"
        ) {
          e.preventDefault();
          this.onHotReload?.();
        }
      },
      true
    );
  }

  /* ========================================================================
     Page Signals ("Big Links" -> Shadow Potential Tabs)
     ======================================================================== */

  _requestActivePageScan() {
    try {
      const browser = this.gBrowser?.selectedBrowser;
      const actor = browser?.browsingContext?.currentWindowGlobal?.getActor("WaveDashLinks");
      actor?.sendAsyncMessage("WaveDash:RequestScan", {});
    } catch {
      // about: / chrome: pages don't have content actors
    }
  }

  onPageSignals(browser, data) {
    if (this._destroyed || !data) return;
    const tab = this.gBrowser?.getTabForBrowser?.(browser);
    if (!tab) return;
    const info = this._extractTabInfo(tab);
    this.graph.upsertTab({
      ...info,
      url: data.url || info.url,
      keywords: data.keywords || [],
    });

    if (tab === this.gBrowser.selectedTab) {
      this.graph.setShadowLinks(info.id, data.links || [], {
        viewportArea: data.viewportArea || this.win.innerWidth * this.win.innerHeight,
        maxShadowTabs: 6,
      });
      this.graph.settle(10);
      this._renderBezelPills();
    }
  }

  /* ========================================================================
     Mode 1 <-> Mode 2 Toggle (Clicking 64px Padding Bezel)
     ======================================================================== */

  setMode(nextMode) {
    if (nextMode !== "bezel" && nextMode !== "controls") return;
    this.mode = nextMode;
    this.doc.documentElement.setAttribute("data-wavedash-mode", nextMode);
    if (nextMode === "bezel") {
      this._renderBezelPills();
    } else {
      this._updateActiveMeta();
    }
  }

  toggleMode() {
    if (this.overviewOpen) {
      this.closeOverview();
      return;
    }
    this.setMode(this.mode === "bezel" ? "controls" : "bezel");
  }

  _focusUrlBar() {
    this.win.setTimeout(() => {
      try {
        this.win.gURLBar?.focus();
        this.win.gURLBar?.select();
      } catch {
        // ignore
      }
    }, 60);
  }

  _updateActiveMeta() {
    if (!this.activeMetaEl) return;
    const active = this.graph.nodes.get(this.graph.activeTabId);
    if (!active) {
      this.activeMetaEl.textContent = "WaveDash";
      return;
    }
    const domain = extractDomain(active.url);
    this.activeMetaEl.textContent = domain ? `${active.title} — ${domain}` : active.title;
  }

  /* ========================================================================
     Mode 1: Render Raycasted Bezel Pills (Top, Right, Bottom, Left)
     ======================================================================== */

  _renderBezelPills() {
    if (this._destroyed || !this.pillsLayer) return;

    const width = Math.max(320, this.win.innerWidth || 1280);
    const height = Math.max(240, this.win.innerHeight || 800);
    const layout = this.graph.computeBezelLayout({
      width,
      height,
      bezelX: BEZEL_X,
      bezelY: BEZEL_Y,
      includeBookmarks: false,
      includeShadow: this.showShadows,
    });

    const frag = this.doc.createDocumentFragment();
    for (const pill of layout.visible) {
      const el = makeEl(this.doc, "button", {
        type: "button",
        class: "wd-pill",
        "data-edge": pill.edge,
        "data-kind": pill.kind,
        title:
          pill.kind === "shadow"
            ? `Shadow potential tab (big link): ${pill.title}\n${pill.url}`
            : pill.kind === "bookmark"
              ? `Bookmark: ${pill.title}\n${pill.url}`
              : `${pill.title}${pill.occludedCount ? ` (+${pill.occludedCount} behind)` : ""}\n${pill.url}`,
      });

      el.style.width = `${pill.pillLength}px`;
      // Subtle depth fade for farther visible pills
      if (pill.kind === "tab") {
        const opacity = 1 - pill.depthNorm * 0.16;
        el.style.opacity = opacity.toFixed(2);
      }

      if (pill.edge === "top") {
        el.style.left = `${pill.edgePos}px`;
        el.style.top = `${BEZEL_Y / 2}px`;
      } else if (pill.edge === "bottom") {
        el.style.left = `${pill.edgePos}px`;
        el.style.top = `${height - BEZEL_Y / 2}px`;
      } else if (pill.edge === "left") {
        el.style.left = `${BEZEL_X / 2}px`;
        el.style.top = `${pill.edgePos}px`;
      } else if (pill.edge === "right") {
        el.style.left = `${width - BEZEL_X / 2}px`;
        el.style.top = `${pill.edgePos}px`;
      }

      const dot = makeEl(this.doc, "span", { class: "wd-pill-dot" });
      if (pill.kind === "bookmark") {
        dot.textContent = "★";
      } else if (pill.kind === "shadow") {
        dot.textContent = "+";
      } else if (pill.favicon) {
        const img = makeEl(this.doc, "img", { src: pill.favicon, alt: "" });
        dot.appendChild(img);
      }

      const label = makeEl(this.doc, "span", { class: "wd-pill-title" }, pill.title || "Tab");
      el.append(dot, label);

      if (pill.occludedCount > 0) {
        el.appendChild(makeEl(this.doc, "span", { class: "wd-pill-occluded" }, `+${pill.occludedCount}`));
      }

      el.addEventListener("click", (e) => {
        e.stopPropagation();
        this._activateNode(pill);
      });

      if (pill.kind === "tab") {
        el.addEventListener("auxclick", (e) => {
          if (e.button === 1) {
            e.preventDefault();
            e.stopPropagation();
            this._closeTabById(pill.id);
          }
        });
      }

      frag.appendChild(el);
    }

    this.pillsLayer.textContent = "";
    this.pillsLayer.appendChild(frag);
  }

  _activateNode(node) {
    if (node.kind === "tab") {
      const tab = this._tabById.get(node.id);
      if (tab && this.gBrowser) {
        this.gBrowser.selectedTab = tab;
      }
      return;
    }

    if (node.kind === "shadow" || node.kind === "bookmark") {
      // Check if URL is already open
      for (const tab of this.gBrowser?.tabs || []) {
        if (tab.linkedBrowser?.currentURI?.spec === node.url) {
          this.gBrowser.selectedTab = tab;
          return;
        }
      }
      this.openNewTab(node.url, {
        parentId: node.kind === "shadow" ? this.graph.activeTabId : null,
      });
    }
  }

  _closeTabById(id) {
    const tab = this._tabById.get(id);
    if (tab && this.gBrowser && this.gBrowser.tabs.length > 1) {
      this.gBrowser.removeTab(tab);
    }
  }

  openNewTab(url, { parentId = undefined, inBackground = false } = {}) {
    if (!this.gBrowser) return null;
    this._pendingParentOverride = parentId;
    try {
      const triggeringPrincipal = Services.scriptSecurityManager.getSystemPrincipal();
      const tab = this.gBrowser.addTab(url || "about:blank", {
        triggeringPrincipal,
        relatedToCurrent: Boolean(parentId),
      });
      if (!inBackground) {
        this.gBrowser.selectedTab = tab;
      }
      return tab;
    } catch (err) {
      this._pendingParentOverride = undefined;
      console.error("[WaveDash] Failed opening tab:", err);
      return null;
    }
  }

  /* ========================================================================
     Ctrl+T Bubble Zoom-Out & Live Force-Directed Layout Overview
     ======================================================================== */

  _getViewportRect() {
    const w = Math.max(200, (this.win.innerWidth || 1280) - BEZEL_X * 2);
    const h = Math.max(160, (this.win.innerHeight || 800) - BEZEL_Y * 2);
    return { w, h };
  }

  _worldToScreen(wx, wy) {
    const { w, h } = this._getViewportRect();
    return {
      x: (wx - this.camX) * this.camZoom + w / 2,
      y: (wy - this.camY) * this.camZoom + h / 2,
    };
  }

  _screenToWorld(sx, sy) {
    const { w, h } = this._getViewportRect();
    return {
      x: (sx - w / 2) / this.camZoom + this.camX,
      y: (sy - h / 2) / this.camZoom + this.camY,
    };
  }

  _centerCameraOnActive() {
    const active = this.graph.nodes.get(this.graph.activeTabId);
    if (active) {
      this.camX = active.x;
      this.camY = active.y;
    } else {
      this.camX = 0;
      this.camY = 0;
    }
    this.camZoom = 1;
  }

  _syncThumbAspect() {
    const { w, h } = this._getViewportRect();
    const aspect = Math.max(1.2, Math.min(2.15, w / Math.max(1, h)));
    this.doc.documentElement.style.setProperty("--wd-thumb-aspect", aspect.toFixed(4));
    return aspect;
  }

  _clearMorphAnimations() {
    if (this._morphTimer) {
      this.win.clearTimeout(this._morphTimer);
      this._morphTimer = null;
    }
    try {
      this._portalAnim?.cancel();
    } catch {
      // ignore
    }
    try {
      this._overviewAnim?.cancel();
    } catch {
      // ignore
    }
    this._portalAnim = null;
    this._overviewAnim = null;
  }

  _measureCardTransform(nodeId) {
    const { w, h } = this._getViewportRect();
    const vpCenterX = BEZEL_X + w / 2;
    const vpCenterY = BEZEL_Y + h / 2;

    const cardEl = this._bubbleEls.get(nodeId || this.graph.activeTabId);
    const thumbEl = cardEl?.querySelector(".wd-card-thumb");

    let tx = 0;
    let ty = 12;
    let sx = Math.max(0.08, Math.min(0.24, 198 / Math.max(1, w)));
    let sy = sx;

    if (thumbEl) {
      const rect = thumbEl.getBoundingClientRect();
      if (rect.width > 16 && rect.height > 12) {
        tx = rect.left + rect.width / 2 - vpCenterX;
        ty = rect.top + rect.height / 2 - vpCenterY;
        sx = Math.max(0.05, Math.min(0.95, rect.width / Math.max(1, w)));
        sy = Math.max(0.05, Math.min(0.95, rect.height / Math.max(1, h)));
      }
    } else {
      const node = this.graph.nodes.get(nodeId || this.graph.activeTabId);
      if (node) {
        const pt = this._worldToScreen(node.x, node.y);
        tx = pt.x - w / 2;
        ty = pt.y - h / 2 + 12;
      }
    }

    const radius = Math.round(10 / Math.max(0.08, Math.min(sx, sy)));
    return {
      tx,
      ty,
      sx,
      sy,
      radius,
      cardTransform: `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`,
      fullTransform: "translate3d(0px, 0px, 0px) scale(1, 1)",
    };
  }

  _drawCover(ctx, source, dstW, dstH) {
    const srcW = source.width || source.naturalWidth || dstW;
    const srcH = source.height || source.naturalHeight || dstH;
    ctx.fillStyle = "#14161b";
    ctx.fillRect(0, 0, dstW, dstH);
    if (srcW <= 0 || srcH <= 0) return;

    const srcAspect = srcW / srcH;
    const dstAspect = dstW / Math.max(1, dstH);
    let sx = 0;
    let sy = 0;
    let sw = srcW;
    let sh = srcH;
    if (srcAspect > dstAspect) {
      sw = srcH * dstAspect;
      sx = (srcW - sw) / 2;
    } else {
      sh = srcW / dstAspect;
    }
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, dstW, dstH);
  }

  _paintPortalFallback(node) {
    const portal = this.morphPortal;
    if (!portal) return;
    const { w, h } = this._getViewportRect();
    const pw = Math.max(320, Math.min(960, Math.round(w * 0.6)));
    const ph = Math.max(200, Math.min(640, Math.round(h * 0.6)));
    portal.width = pw;
    portal.height = ph;
    const ctx = portal.getContext("2d");

    const grad = ctx.createLinearGradient(0, 0, pw, ph);
    grad.addColorStop(0, "#1f242e");
    grad.addColorStop(1, "#13161c");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, pw, ph);

    const label = node?.title || extractDomain(node?.url || "") || "WaveDash";
    ctx.fillStyle = "rgba(232, 238, 248, 0.72)";
    ctx.font = "600 18px -apple-system, BlinkMacSystemFont, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label.slice(0, 48), pw / 2, ph / 2);
  }

  _paintPortalFromBitmap(bitmap) {
    const portal = this.morphPortal;
    if (!portal || !bitmap) return false;
    const { w, h } = this._getViewportRect();
    const pw = Math.max(320, Math.min(1120, Math.round(w * 0.75)));
    const ph = Math.max(200, Math.min(760, Math.round(h * 0.75)));
    portal.width = pw;
    portal.height = ph;
    const ctx = portal.getContext("2d");
    this._drawCover(ctx, bitmap, pw, ph);
    return true;
  }

  _paintPortalForNode(nodeId) {
    const portal = this.morphPortal;
    if (!portal) return;
    const node = this.graph.nodes.get(nodeId || this.graph.activeTabId);

    // 1. Prefer already-loaded <img> from the card itself (instant, synchronous!)
    const cardEl = this._bubbleEls.get(nodeId || this.graph.activeTabId);
    const thumbImg = cardEl?.querySelector(".wd-card-thumb-img");
    if (thumbImg && thumbImg.complete && thumbImg.naturalWidth > 0) {
      const { w, h } = this._getViewportRect();
      const pw = Math.max(320, Math.min(960, Math.round(w * 0.6)));
      const ph = Math.max(200, Math.min(640, Math.round(h * 0.6)));
      portal.width = pw;
      portal.height = ph;
      const ctx = portal.getContext("2d");
      try {
        this._drawCover(ctx, thumbImg, pw, ph);
        return;
      } catch {
        // fall through
      }
    }

    // 2. Fallback clean dark card preview
    this._paintPortalFallback(node);
  }

  /**
   * Captures the live scrolled webpage viewport using Firefox 162's browser.drawSnapshot.
   * Returns the ImageBitmap (caller must close or let us close if keepBitmap=false).
   */
  async _snapshotBrowser(tab, { scaleTargetWidth = 760, timeoutMs = 160 } = {}) {
    if (this._destroyed || !tab || !tab.linkedBrowser) return null;
    const browser = tab.linkedBrowser;
    if (typeof browser.drawSnapshot !== "function") return null;

    const { w, h } = this._getViewportRect();
    const bw = Math.max(320, Math.round(browser.clientWidth || w));
    const bh = Math.max(200, Math.round(browser.clientHeight || h));
    const scale = Math.max(0.25, Math.min(1.0, scaleTargetWidth / bw));

    try {
      const snapPromise = browser.drawSnapshot(0, 0, bw, bh, scale, "#14161b", false);
      const timeoutPromise = new Promise((resolve) =>
        this.win.setTimeout(() => resolve(null), timeoutMs)
      );
      const bitmap = await Promise.race([snapPromise, timeoutPromise]);
      return bitmap || null;
    } catch {
      return null;
    }
  }

  async _captureTabThumbnail(tab, force = false) {
    if (this._destroyed || !tab || !tab.linkedBrowser) return null;
    const id = this._ensureTabId(tab);
    let url = "";
    try {
      url = tab.linkedBrowser.currentURI?.spec || "";
    } catch {
      return null;
    }
    if (!url || url === "about:blank") return null;

    const existing = this._thumbCache.get(id);
    if (!force && existing && existing.url === url && Date.now() - existing.ts < 8000) {
      return existing.src;
    }

    const bitmap = await this._snapshotBrowser(tab, { scaleTargetWidth: 420, timeoutMs: 220 });
    if (!bitmap || this._destroyed) return null;

    const dataUrl = this._storeBitmapAsThumb(id, url, bitmap);
    bitmap.close?.();
    return dataUrl;
  }

  _storeBitmapAsThumb(id, url, bitmap) {
    const aspect = this._syncThumbAspect();
    const targetW = 320;
    const targetH = Math.max(120, Math.round(targetW / aspect));
    if (!this._thumbCanvas) {
      this._thumbCanvas = makeEl(this.doc, "canvas", {
        width: String(targetW),
        height: String(targetH),
      });
    } else if (this._thumbCanvas.width !== targetW || this._thumbCanvas.height !== targetH) {
      this._thumbCanvas.width = targetW;
      this._thumbCanvas.height = targetH;
    }

    const ctx = this._thumbCanvas.getContext("2d");
    this._drawCover(ctx, bitmap, this._thumbCanvas.width, this._thumbCanvas.height);

    const dataUrl = this._thumbCanvas.toDataURL("image/jpeg", 0.82);
    this._thumbCache.set(id, { url, src: dataUrl, ts: Date.now() });

    const cardEl = this._bubbleEls.get(id);
    const thumbImg = cardEl?.querySelector(".wd-card-thumb-img");
    if (thumbImg) {
      thumbImg.dataset.thumbSrc = dataUrl;
      thumbImg.setAttribute("src", dataUrl);
      cardEl?.querySelector(".wd-card-thumb")?.setAttribute("data-has-thumb", "true");
    }
    return dataUrl;
  }

  _getThumbnailSrc(node) {
    if (!node) return "";
    const cached = this._thumbCache.get(node.id);
    if (cached && cached.src && (!node.url || cached.url === node.url)) {
      return cached.src;
    }
    if (node.url && /^https?:\/\//i.test(node.url)) {
      const PageThumbs = getPageThumbs();
      if (PageThumbs?.getThumbnailURL) {
        try {
          return PageThumbs.getThumbnailURL(node.url);
        } catch {
          return "";
        }
      }
    }
    return "";
  }

  openOverview() {
    if (this.overviewOpen) return;
    this._clearMorphAnimations();
    const seq = ++this._morphSeq;
    this.overviewOpen = true;
    this.filterQuery = "";
    if (this.overviewInput) this.overviewInput.value = "";

    const root = this.doc.documentElement;
    this._syncThumbAspect();
    this.graph.recomputeSemantics();
    this._centerCameraOnActive();
    this._resizeCanvas();

    // Mark overview open for state consistency, keeping overview invisible while snapshot captures
    root.setAttribute("data-wavedash-overview", "open");
    root.setAttribute("data-wavedash-morph", "entering-prep");

    // Pre-render the FDL so active card & its .wd-card-thumb exist for exact measurement
    this._renderOverviewFrame();

    const activeTab = this.gBrowser?.selectedTab;
    const activeId = this.graph.activeTabId;
    const activeUrl = activeTab?.linkedBrowser?.currentURI?.spec || "";

    // Hotswap sequence: snapshot live webview -> swap to morph portal -> shrink into thumbnail card!
    (async () => {
      const bitmap = activeTab
        ? await this._snapshotBrowser(activeTab, { scaleTargetWidth: 880, timeoutMs: 140 })
        : null;
      if (this._destroyed || seq !== this._morphSeq || !this.overviewOpen) {
        bitmap?.close?.();
        return;
      }

      if (bitmap) {
        this._paintPortalFromBitmap(bitmap);
        if (activeId) {
          this._storeBitmapAsThumb(activeId, activeUrl, bitmap);
        }
        bitmap.close?.();
      } else {
        this._paintPortalForNode(activeId);
      }

      // 1. Hotswap: show pixel-identical snapshot portal over #browser and hide real #browser underneath
      this.morphPortal.setAttribute("data-visible", "true");
      root.setAttribute("data-wavedash-browser-hidden", "true");
      root.setAttribute("data-wavedash-morph", "entering");

      // 2. Measure exact resting screen rect of the active card's thumbnail
      const morph = this._measureCardTransform(activeId);

      // 3. Animate portal shrinking pixel-for-pixel from full viewport into thumbnail card
      const easing = "cubic-bezier(0.22, 1, 0.36, 1)";
      const duration = 340;

      if (typeof this.morphPortal.animate === "function") {
        this._portalAnim = this.morphPortal.animate(
          [
            {
              transform: morph.fullTransform,
              borderRadius: "16px",
              opacity: 1,
            },
            {
              transform: morph.cardTransform,
              borderRadius: `${morph.radius}px`,
              opacity: 1,
              offset: 0.84,
            },
            {
              transform: morph.cardTransform,
              borderRadius: `${morph.radius}px`,
              opacity: 0,
            },
          ],
          { duration, easing, fill: "forwards" }
        );
      }

      if (typeof this.overviewEl.animate === "function") {
        this._overviewAnim = this.overviewEl.animate(
          [
            { transform: "scale(1.08)", opacity: 0 },
            { transform: "scale(1)", opacity: 1 },
          ],
          { duration: 300, easing, fill: "forwards" }
        );
      }

      this._morphTimer = this.win.setTimeout(() => {
        this._morphTimer = null;
        if (this._destroyed || seq !== this._morphSeq || !this.overviewOpen) return;
        this._clearMorphAnimations();
        this.morphPortal.setAttribute("data-visible", "false");
        root.setAttribute("data-wavedash-morph", "idle");
        this._startOverviewLoop();
        this.overviewInput?.focus();
      }, duration + 15);
    })();
  }

  closeOverview(targetNodeId = null, beforeExpand = null) {
    if (!this.overviewOpen) return;
    this._clearMorphAnimations();
    const seq = ++this._morphSeq;
    this._stopOverviewLoop();

    const root = this.doc.documentElement;
    const nodeId = targetNodeId || this.graph.activeTabId;

    // 1. Measure the exact clicked/active thumbnail rectangle while overview is still visible at scale(1)
    const morph = this._measureCardTransform(nodeId);

    // 2. Paint that card's thumbnail into the hotswap portal BEFORE switching tabs
    this._paintPortalForNode(nodeId);

    this.overviewOpen = false;
    root.setAttribute("data-wavedash-morph", "leaving");
    root.setAttribute("data-wavedash-browser-hidden", "true");
    this.morphPortal.setAttribute("data-visible", "true");

    // 3. Switch Firefox's real tab underneath while the portal covers the transition
    if (typeof beforeExpand === "function") {
      beforeExpand();
    }

    const easing = "cubic-bezier(0.22, 1, 0.36, 1)";
    const duration = 320;

    // 4. Animate portal expanding seamlessly from exact thumbnail card -> full webpage window
    if (typeof this.morphPortal.animate === "function") {
      this._portalAnim = this.morphPortal.animate(
        [
          {
            transform: morph.cardTransform,
            borderRadius: `${morph.radius}px`,
            opacity: 1,
          },
          {
            transform: morph.fullTransform,
            borderRadius: "16px",
            opacity: 1,
          },
        ],
        { duration, easing, fill: "forwards" }
      );
    }

    if (typeof this.overviewEl.animate === "function") {
      this._overviewAnim = this.overviewEl.animate(
        [
          { transform: "scale(1)", opacity: 1 },
          { transform: "scale(1.08)", opacity: 0 },
        ],
        { duration: 240, easing, fill: "forwards" }
      );
    }

    root.setAttribute("data-wavedash-overview", "closed");
    this._renderBezelPills();

    // 5. Hotswap back to the live interactive #browser once the portal reaches full window
    this._morphTimer = this.win.setTimeout(() => {
      if (this._destroyed || seq !== this._morphSeq || this.overviewOpen) return;
      root.setAttribute("data-wavedash-browser-hidden", "false");

      if (typeof this.morphPortal.animate === "function") {
        const fade = this.morphPortal.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 75,
          easing: "ease-out",
          fill: "forwards",
        });
        this._portalAnim = fade;
      }

      this._morphTimer = this.win.setTimeout(() => {
        this._morphTimer = null;
        if (this._destroyed || seq !== this._morphSeq || this.overviewOpen) return;
        this._clearMorphAnimations();
        this.morphPortal.setAttribute("data-visible", "false");
        root.setAttribute("data-wavedash-morph", "idle");
      }, 85);
    }, duration);
  }

  _submitOverviewCommand(asRoot = false) {
    const raw = (this.overviewInput?.value || "").trim();
    if (!raw) {
      this.openNewTab("about:blank", {
        parentId: asRoot ? null : this.graph.activeTabId,
      });
      this.closeOverview();
      this.setMode("controls");
      this._focusUrlBar();
      return;
    }

    const url = normalizeNavigationInput(raw);
    const parentId = asRoot ? null : this.graph.activeTabId;
    this.openNewTab(url, { parentId });
    this.closeOverview();
    this.setMode("bezel");
  }

  _resizeCanvas() {
    if (!this.overviewCanvas) return;
    const { w, h } = this._getViewportRect();
    const dpr = this.win.devicePixelRatio || 1;
    this.overviewCanvas.width = Math.round(w * dpr);
    this.overviewCanvas.height = Math.round(h * dpr);
  }

  _startOverviewLoop() {
    this._stopOverviewLoop();
    const tick = () => {
      if (this._destroyed || !this.overviewOpen) return;
      this.graph.step(0.65);
      this._renderOverviewFrame();
      this._rafId = this.win.requestAnimationFrame(tick);
    };
    this._rafId = this.win.requestAnimationFrame(tick);
  }

  _stopOverviewLoop() {
    if (this._rafId !== null) {
      this.win.cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  _removeBubbleEl(id) {
    const el = this._bubbleEls.get(id);
    if (el) {
      el.remove();
      this._bubbleEls.delete(id);
    }
  }

  _ensureBubbleEl(node) {
    let el = this._bubbleEls.get(node.id);
    if (el) return el;

    el = makeEl(this.doc, "div", {
      class: "wd-bubble",
      "data-kind": node.kind,
      "data-node-id": node.id,
    });

    // Header ABOVE the thumbnail rectangle: icon + tab title (+ close button on hover)
    const header = makeEl(this.doc, "div", { class: "wd-card-header" });
    const icon = makeEl(this.doc, "div", { class: "wd-bubble-icon" });
    const title = makeEl(this.doc, "div", { class: "wd-bubble-title" });
    header.append(icon, title);

    if (node.kind === "tab") {
      const closeBtn = makeEl(this.doc, "button", {
        type: "button",
        class: "wd-bubble-close",
        title: "Close tab",
      }, "×");
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this._closeTabById(node.id);
      });
      header.appendChild(closeBtn);
    }

    // Rectangular page thumbnail frame below header
    const thumbWrap = makeEl(this.doc, "div", { class: "wd-card-thumb" });
    const thumbImg = makeEl(this.doc, "img", { class: "wd-card-thumb-img", alt: "" });
    const thumbFallback = makeEl(this.doc, "div", { class: "wd-card-thumb-fallback" });
    const domain = makeEl(this.doc, "div", { class: "wd-bubble-domain" });
    thumbFallback.appendChild(domain);
    thumbImg.addEventListener("load", () => {
      thumbWrap.setAttribute("data-has-thumb", "true");
    });
    thumbImg.addEventListener("error", () => {
      thumbWrap.setAttribute("data-has-thumb", "false");
    });
    thumbWrap.append(thumbFallback, thumbImg);

    el.append(header, thumbWrap);

    // Drag to reposition & pin; click to zoom into tab!
    let moved = false;
    el.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".wd-bubble-close") || e.button !== 0) return;
      e.stopPropagation();
      moved = false;
      this._dragState = {
        nodeId: node.id,
        startX: e.clientX,
        startY: e.clientY,
        origX: node.x,
        origY: node.y,
      };
      el.setPointerCapture?.(e.pointerId);
    });

    el.addEventListener("pointermove", (e) => {
      if (!this._dragState || this._dragState.nodeId !== node.id) return;
      const dx = e.clientX - this._dragState.startX;
      const dy = e.clientY - this._dragState.startY;
      if (Math.hypot(dx, dy) > 5) moved = true;
      if (moved) {
        this.graph.pinNode(
          node.id,
          this._dragState.origX + dx / this.camZoom,
          this._dragState.origY + dy / this.camZoom,
          true
        );
      }
    });

    el.addEventListener("pointerup", (e) => {
      if (!this._dragState || this._dragState.nodeId !== node.id) return;
      const wasDrag = moved;
      this._dragState = null;
      if (wasDrag) {
        this._scheduleSave();
        return;
      }
      e.stopPropagation();
      const targetNode = this.graph.nodes.get(node.id);
      if (!targetNode) return;
      this.closeOverview(targetNode.id, () => this._activateNode(targetNode));
    });

    el.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      const targetNode = this.graph.nodes.get(node.id);
      if (targetNode) targetNode.pinned = false;
    });

    this.overviewNodesEl.appendChild(el);
    this._bubbleEls.set(node.id, el);
    return el;
  }

  _renderOverviewFrame() {
    const canvas = this.overviewCanvas;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const dpr = this.win.devicePixelRatio || 1;
    const { w, h } = this._getViewportRect();

    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      this._resizeCanvas();
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    // 1. Semantic cluster halos
    for (const cluster of this.graph.clusters) {
      const members = cluster.memberIds
        .map((id) => this.graph.nodes.get(id))
        .filter((n) => n && (n.kind === "tab" || (n.kind === "bookmark" && this.showBookmarks)));
      if (members.length < 2) continue;

      let cx = 0;
      let cy = 0;
      for (const m of members) {
        cx += m.x;
        cy += m.y;
      }
      cx /= members.length;
      cy /= members.length;

      let maxR = 110;
      for (const m of members) {
        maxR = Math.max(maxR, Math.hypot(m.x - cx, m.y - cy) + 106);
      }

      const sc = this._worldToScreen(cx, cy);
      const sr = maxR * this.camZoom;

      ctx.beginPath();
      ctx.arc(sc.x, sc.y, sr, 0, Math.PI * 2);
      ctx.fillStyle = `${cluster.color}14`;
      ctx.fill();
      ctx.strokeStyle = `${cluster.color}44`;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.font = "600 11px -apple-system, BlinkMacSystemFont, system-ui, sans-serif";
      ctx.fillStyle = `${cluster.color}cc`;
      ctx.textAlign = "center";
      ctx.fillText(cluster.label.toUpperCase(), sc.x, sc.y - sr + 16);
    }

    // 2. Sequential visit-attraction trails (tabs visited one after the other)
    for (const edge of this.graph.getVisitEdges()) {
      const a = this.graph.nodes.get(edge.a);
      const b = this.graph.nodes.get(edge.b);
      if (!a || !b) continue;
      const pa = this._worldToScreen(a.x, a.y);
      const pb = this._worldToScreen(b.x, b.y);
      const midX = (pa.x + pb.x) / 2 - (pb.y - pa.y) * 0.14;
      const midY = (pa.y + pb.y) / 2 + (pb.x - pa.x) * 0.14;

      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.quadraticCurveTo(midX, midY, pb.x, pb.y);
      ctx.strokeStyle = `rgba(246, 173, 85, ${Math.min(0.85, 0.25 + Math.log1p(edge.weight) * 0.22)})`;
      ctx.lineWidth = Math.min(5, 1.4 + Math.log1p(edge.weight) * 1.1);
      ctx.setLineDash([6, 5]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 3. Hierarchy tree edges + shadow potential tab tethers
    for (const edge of this.graph.getHierarchyEdges()) {
      const from = this.graph.nodes.get(edge.from);
      const to = this.graph.nodes.get(edge.to);
      if (!from || !to) continue;
      if (to.kind === "shadow" && !this.showShadows) continue;

      const p1 = this._worldToScreen(from.x, from.y);
      const p2 = this._worldToScreen(to.x, to.y);

      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);

      if (edge.kind === "shadow") {
        ctx.strokeStyle = "rgba(186, 202, 228, 0.36)";
        ctx.lineWidth = 1.4;
        ctx.setLineDash([4, 5]);
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        ctx.strokeStyle = "rgba(154, 180, 218, 0.68)";
        ctx.lineWidth = 2.1;
        ctx.stroke();

        // Directional arrowhead pointing from parent -> child
        const angle = Math.atan2(p2.y - p1.y, p2.x - p1.x);
        const tipDist = Math.max(28, Math.hypot(p2.x - p1.x, p2.y - p1.y) - 92 * this.camZoom);
        const ax = p1.x + Math.cos(angle) * tipDist;
        const ay = p1.y + Math.sin(angle) * tipDist;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(ax - Math.cos(angle - 0.45) * 9, ay - Math.sin(angle - 0.45) * 9);
        ctx.lineTo(ax - Math.cos(angle + 0.45) * 9, ay - Math.sin(angle + 0.45) * 9);
        ctx.closePath();
        ctx.fillStyle = "rgba(176, 200, 236, 0.88)";
        ctx.fill();
      }
    }

    ctx.restore();

    // 4. Sync HTML bubbles with world coordinates
    const visibleIds = new Set();
    const q = this.filterQuery;

    for (const node of this.graph.nodes.values()) {
      if (node.kind === "bookmark" && !this.showBookmarks) continue;
      if (node.kind === "shadow" && !this.showShadows) continue;

      visibleIds.add(node.id);
      const el = this._ensureBubbleEl(node);
      const pt = this._worldToScreen(node.x, node.y);
      el.style.left = `${pt.x}px`;
      el.style.top = `${pt.y}px`;
      el.style.setProperty("--wd-cluster-color", node.clusterColor || "#8aa8d6");
      el.setAttribute("data-active", String(node.id === this.graph.activeTabId));

      const matches =
        !q ||
        (node.title || "").toLowerCase().includes(q) ||
        (node.url || "").toLowerCase().includes(q) ||
        (node.clusterLabel || "").toLowerCase().includes(q);
      el.setAttribute("data-dimmed", String(!matches));

      const iconEl = el.querySelector(".wd-bubble-icon");
      const titleEl = el.querySelector(".wd-bubble-title");
      const domainEl = el.querySelector(".wd-bubble-domain");
      const thumbWrap = el.querySelector(".wd-card-thumb");
      const thumbImg = el.querySelector(".wd-card-thumb-img");

      if (titleEl && titleEl.textContent !== node.title) {
        titleEl.textContent = node.title || "Tab";
      }
      const domText = node.kind === "shadow" ? `shadow · ${extractDomain(node.url)}` : extractDomain(node.url);
      if (domainEl && domainEl.textContent !== domText) {
        domainEl.textContent = domText || "tab";
      }
      if (thumbImg && thumbWrap) {
        const thumbSrc = node.kind === "shadow" ? "" : this._getThumbnailSrc(node);
        if (thumbImg.dataset.thumbSrc !== thumbSrc) {
          thumbImg.dataset.thumbSrc = thumbSrc;
          if (thumbSrc) {
            thumbImg.setAttribute("src", thumbSrc);
          } else {
            thumbImg.removeAttribute("src");
            thumbWrap.setAttribute("data-has-thumb", "false");
          }
        }
      }
      if (iconEl) {
        const iconSig = `${node.kind}:${node.favicon || ""}`;
        if (iconEl.dataset.sig !== iconSig) {
          iconEl.dataset.sig = iconSig;
          iconEl.textContent = "";
          if (node.kind === "bookmark") {
            iconEl.textContent = "★";
          } else if (node.kind === "shadow") {
            iconEl.textContent = "+";
          } else if (node.favicon) {
            iconEl.appendChild(makeEl(this.doc, "img", { src: node.favicon, alt: "" }));
          } else {
            iconEl.textContent = "◎";
          }
        }
      }
    }

    for (const id of [...this._bubbleEls.keys()]) {
      if (!visibleIds.has(id)) {
        this._removeBubbleEl(id);
      }
    }
  }

  /* ========================================================================
     State Persistence & Clean Hot-Reload Teardown
     ======================================================================== */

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
        this._renderBezelPills();
      }
    } catch {
      // ignore first-run missing or malformed state
    }
  }

  _scheduleSave() {
    if (this._saveTimer) this.win.clearTimeout(this._saveTimer);
    this._saveTimer = this.win.setTimeout(async () => {
      this._saveTimer = null;
      const path = this._stateFilePath();
      if (!path || typeof IOUtils === "undefined") return;
      try {
        await IOUtils.writeJSON(path, this.graph.serialize());
      } catch {
        // ignore disk write failures
      }
    }, 800);
  }

  exportRuntimeState() {
    return this.graph.serialize();
  }

  destroy() {
    this._destroyed = true;
    this._stopOverviewLoop();
    this._clearMorphAnimations();
    if (this._bgPhysicsTimer) this.win.clearInterval(this._bgPhysicsTimer);
    if (this._saveTimer) this.win.clearTimeout(this._saveTimer);

    for (const fn of this._cleanups) fn();
    this._cleanups = [];

    this._bezelEl?.remove();
    this.pillsLayer?.remove();
    this.controlsTop?.remove();
    this.overviewEl?.remove();
    this.morphPortal?.remove();

    if (this._loadedSheetUri) {
      try {
        this.win.windowUtils.removeSheet(this._loadedSheetUri, this.win.windowUtils.AUTHOR_SHEET);
      } catch {
        // ignore
      }
      this._loadedSheetUri = null;
    }

    const root = this.doc.documentElement;
    root.removeAttribute("data-wavedash");
    root.removeAttribute("data-wavedash-mode");
    root.removeAttribute("data-wavedash-overview");
    root.removeAttribute("data-wavedash-morph");
    root.removeAttribute("data-wavedash-browser-hidden");
  }
}
