# WaveDash Browser

A spatial, force-directed **Firefox fork** with a sub-second, zero-compilation live-reloading dev environment.

Instead of a traditional linear tab bar, WaveDash organizes browsing around two core interactions:

1. **Spatial Tab Tree + Force-Directed Overview (`Ctrl+T` / `Cmd+T`)**
   - Every open tab lives in a continuous 2D force-directed graph combining:
     - **Semantic clustering** (TF-IDF + domain/path/title/page-heading vectors & topic buckets)
     - **Hierarchy tree connections** (parent → child springs when tabs spawn from links/other tabs)
     - **Sequential visit attraction** (switching directly from Tab A → Tab B strengthens an attraction spring between them so alternating tabs drift together)
   - Pressing **`Ctrl+T` / `Cmd+T`** zooms the current webpage smoothly down into its bubble and reveals the interactive force-directed layout overview with a floating URL/search/filter command bar, draggable pinned bubbles, semantic cluster halos, visit-flow trails, bookmarks, and shadow link bubbles.

2. **64px Clickable Bezel Frame (2 Modes)**
   - The webpage sits inside a rounded viewport with **64px padding on all four sides**.
   - Clicking anywhere on empty space in the 64px bezel toggles between two modes:
     - **Mode 1 — Raycasted Tabs, Bookmarks & Shadow Potential Tabs**:
       - Projects all tabs, bookmarks, and prominent **"big links"** from the active webpage (scanned live via a `JSWindowActor` as **shadow potential tabs**) by raycasting from the active tab onto all 4 edges of the 64px bezel (horizontal pills on top/bottom, rotated vertical pills on left/right).
       - **Depth-sorted occlusion**: closer nodes in the force-directed layout occlude farther nodes along the same ray.
       - Click any open-tab pill to switch, middle-click to close, or click a dashed shadow potential tab to spawn it as a child tab in the tree.
     - **Mode 2 — Bottom URL Bar, Extensions & Settings**:
       - Docks Firefox's native `#nav-bar` + `#urlbar` into the bottom 64px bezel (with upward-expanding autocomplete suggestions) and exposes Extensions, Bookmarks, History, Settings, and Graph Overview controls in the top 64px bezel.

---

## Very Fast Dev Environment

WaveDash avoids 60-minute `mozilla-central` C++ rebuilds by assembling a **~20ms, <1MB symlinked Firefox runtime overlay** (`.runtime/wavedash/`) paired with an isolated dev profile (`.runtime/profile/`) and a zero-dependency live hot-reload server:

- **Setup time**: ~20ms (does not modify your system Firefox or personal profile)
- **CSS hot-reload**: <30ms in-place stylesheet swap while Firefox stays open
- **JS hot-reload**: <60ms in-place controller reload preserving live graph positions & visit weights

### Quick Start

```bash
# Run WaveDash Firefox with live hot-reload watching src/
npm run dev

# Launch without file watching
npm start

# Run core algorithm unit tests (semantics, physics, raycast, graph)
npm test

# Run real headless Firefox integration smoke test
npm run test:firefox

# Reset the isolated dev profile
npm run reset-profile

# Replace normal Firefox as your default browser (keeps your real profile & extensions)
npm run install:default

# Restore stock system Firefox at any time
npm run uninstall:default
```

If Firefox is installed in a non-standard location, pass `FIREFOX_DIR=/path/to/firefox npm run dev`.

---

## Controls & Shortcuts

| Action | Trigger |
| --- | --- |
| Zoom out into Force-Directed Overview / New Tab | `Ctrl+T` / `Cmd+T` |
| Return from Overview to current tab | `Esc` or click active bubble |
| Toggle **Mode 1** (Raycasted Tabs) ↔ **Mode 2** (Bottom URL Bar & Controls) | Click empty 64px bezel padding (or top-left `W` button) |
| Jump directly to Mode 2 & focus bottom URL bar | `Ctrl+L` / `Cmd+L` |
| Open URL/search as child tab in Overview | Type + `Enter` |
| Open URL/search as root tab in Overview | Type + `Shift+Enter` |
| Close tab from Mode 1 bezel | Middle-click tab pill |
| Reposition & pin bubble in Overview | Drag bubble (`double-click` to unpin) |
| Manual full UI hot-reload (dev mode) | `Ctrl+Shift+Alt+R` |

---

## Project Structure

```text
wavedash-browser/
├── scripts/
│   ├── setup-runtime.mjs     # Builds .runtime/wavedash/ overlay (~20ms) + isolated profile
│   ├── dev.mjs               # Live hot-reload server + watcher + Firefox launcher
│   └── test-firefox.mjs      # Real headless Firefox chrome smoke test
├── runtime/
│   ├── wavedash-autoconfig.js
│   ├── wavedash-config.js    # Maps resource://wavedash/ -> src/ and boots chrome ESM
│   └── user-defaults.js      # Fast-dev & clean browser prefs
├── src/
│   ├── core/
│   │   ├── semantics.mjs     # TF-IDF semantic vectorization & clustering
│   │   ├── physics.mjs       # Force-directed layout (hierarchy + visit + semantic forces)
│   │   ├── raycast.mjs       # 4-edge bezel raycaster & closer-occludes-farther culling
│   │   ├── shadow-links.mjs  # "Big link" scoring & shadow potential tab projection
│   │   └── graph.mjs         # Unified spatial tab tree & state persistence
│   ├── actors/
│   │   ├── WaveDashLinksChild.sys.mjs   # Content process DOM scanner for big links & headings
│   │   └── WaveDashLinksParent.sys.mjs  # Parent actor forwarding signals to window controller
│   └── chrome/
│       ├── bootstrap.sys.mjs            # Actor registration, window mounting & hot-reload loop
│       ├── wavedash-window.mjs          # Per-window UI, bezel modes, Ctrl+T overview & gBrowser sync
│       └── styles/wavedash.css          # 64px bezel, vertical/horizontal pills, bottom URL bar, bubbles
└── test/
    ├── semantics.test.mjs
    ├── physics.test.mjs
    ├── raycast.test.mjs
    └── graph.test.mjs
```
