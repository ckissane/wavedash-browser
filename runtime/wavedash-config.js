// skip 1st line (required by Firefox AutoConfig)
// WaveDash Browser Chrome Bootstrap
// __WAVEDASH_SRC_DIR__ and __WAVEDASH_DEV_PORT__ are filled by scripts/setup-runtime.mjs

try {
  // Preserve unsigned extension support
  lockPref("xpinstall.signatures.required", false);
  lockPref("extensions.install_origins.enabled", false);

  // Prevent legacy userChrome.css themes (e.g. FF Ultima) and native vertical tab rails
  // from conflicting with WaveDash's bezel & force-directed tab UI
  lockPref("toolkit.legacyUserProfileCustomizations.stylesheets", false);
  lockPref("sidebar.verticalTabs", false);

  // Enforce one tab per window (ideal for tiling WMs like Niri)
  lockPref("browser.link.open_newwindow", 2);
  lockPref("browser.link.open_newwindow.override.external", 2);
  lockPref("browser.link.open_newwindow.restriction", 0);
  defaultPref("browser.tabs.closeWindowWithLastTab", true);

  if (Services.env.get("WAVEDASH_SMOKE_TEST") === "1" || Services.env.get("WAVEDASH_DISABLE_ADDONS")) {
    pref("browser.dom.window.dump.enabled", true);
  }

  const WAVEDASH_SRC_DIR = "__WAVEDASH_SRC_DIR__";
  const WAVEDASH_DEV_PORT = Number("__WAVEDASH_DEV_PORT__") || 0;

  // Map resource://wavedash/ directly to the repo's src/ folder for instant live edits!
  const resProt = Services.io
    .getProtocolHandler("resource")
    .QueryInterface(Ci.nsIResProtocolHandler);
  const srcFile = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  srcFile.initWithPath(WAVEDASH_SRC_DIR);
  resProt.setSubstitution("wavedash", Services.io.newFileURI(srcFile));

  const { initWaveDash } = ChromeUtils.importESModule(
    "resource://wavedash/chrome/bootstrap.sys.mjs"
  );
  initWaveDash({ devReloadPort: WAVEDASH_DEV_PORT });
} catch (err) {
  dump("[WaveDash] AutoConfig bootstrap error: " + err + "\n" + (err?.stack || "") + "\n");
}
