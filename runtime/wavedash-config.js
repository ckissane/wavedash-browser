// skip 1st line (required by Firefox AutoConfig)
// WaveDash Browser Chrome Bootstrap
// __WAVEDASH_SRC_DIR__ and __WAVEDASH_DEV_PORT__ are filled by scripts/setup-runtime.mjs

try {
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
