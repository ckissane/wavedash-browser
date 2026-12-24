#!/usr/bin/env node
/**
 * Builds the ultra-fast WaveDash Firefox runtime overlay in .runtime/wavedash/
 * Takes ~20ms and <1MB of disk space by copying only the tiny launcher/manifest files
 * and symlinking Firefox's libxul.so, omni.ja, and libraries.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
export const RUNTIME_ROOT = path.join(REPO_ROOT, ".runtime");
export const RUNTIME_APP_DIR = path.join(RUNTIME_ROOT, "wavedash");
export const RUNTIME_PROFILE_DIR = path.join(RUNTIME_ROOT, "profile");
export const SRC_DIR = path.join(REPO_ROOT, "src");

const CANDIDATE_FIREFOX_DIRS = [
  process.env.FIREFOX_DIR,
  "/usr/lib64/firefox",
  "/usr/lib/firefox",
  "/usr/lib/firefox-esr",
  "/opt/firefox",
  "/Applications/Firefox.app/Contents/Resources",
].filter(Boolean);

const COPY_FILES = new Set([
  "firefox",
  "firefox-bin",
  "application.ini",
  "platform.ini",
  "dependentlibs.list",
]);

export function detectFirefoxDir() {
  for (const dir of CANDIDATE_FIREFOX_DIRS) {
    if (fs.existsSync(path.join(dir, "omni.ja")) && fs.existsSync(path.join(dir, "firefox"))) {
      return dir;
    }
  }
  throw new Error(
    `Could not locate a Firefox installation. Checked: ${CANDIDATE_FIREFOX_DIRS.join(", ")}. ` +
      `Set FIREFOX_DIR=/path/to/firefox and re-run.`
  );
}

export function setupRuntime({ devPort = 0, resetProfile = false, quiet = false } = {}) {
  const t0 = performance.now();
  const firefoxDir = detectFirefoxDir();

  fs.mkdirSync(RUNTIME_ROOT, { recursive: true });
  fs.rmSync(RUNTIME_APP_DIR, { recursive: true, force: true });
  fs.mkdirSync(RUNTIME_APP_DIR, { recursive: true });

  // Mirror Firefox runtime with symlinks for heavy binaries/omni.ja and copies for small launchers
  for (const entry of fs.readdirSync(firefoxDir)) {
    if (entry === "config.js" || entry === "defaults") continue;
    const srcPath = path.join(firefoxDir, entry);
    const dstPath = path.join(RUNTIME_APP_DIR, entry);
    if (COPY_FILES.has(entry)) {
      fs.copyFileSync(srcPath, dstPath);
      fs.chmodSync(dstPath, fs.statSync(srcPath).mode);
    } else {
      fs.symlinkSync(srcPath, dstPath);
    }
  }

  // Build defaults/pref with WaveDash's AutoConfig pointing straight at repo src/
  const prefDstDir = path.join(RUNTIME_APP_DIR, "defaults", "pref");
  fs.mkdirSync(prefDstDir, { recursive: true });
  const prefSrcDir = path.join(firefoxDir, "defaults", "pref");
  if (fs.existsSync(prefSrcDir)) {
    for (const entry of fs.readdirSync(prefSrcDir)) {
      // Skip system config-prefs.js so WaveDash owns AutoConfig cleanly
      if (entry === "config-prefs.js" || entry === "autoconfig.js") continue;
      fs.symlinkSync(path.join(prefSrcDir, entry), path.join(prefDstDir, entry));
    }
  }

  fs.copyFileSync(
    path.join(REPO_ROOT, "runtime", "wavedash-autoconfig.js"),
    path.join(prefDstDir, "wavedash-autoconfig.js")
  );

  const configTemplate = fs.readFileSync(
    path.join(REPO_ROOT, "runtime", "wavedash-config.js"),
    "utf8"
  );
  const renderedConfig = configTemplate
    .replaceAll("__WAVEDASH_SRC_DIR__", SRC_DIR.replace(/\\/g, "\\\\"))
    .replaceAll("__WAVEDASH_DEV_PORT__", String(devPort));
  fs.writeFileSync(path.join(RUNTIME_APP_DIR, "wavedash-config.js"), renderedConfig, "utf8");

  // Setup isolated WaveDash dev profile
  if (resetProfile) {
    fs.rmSync(RUNTIME_PROFILE_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(RUNTIME_PROFILE_DIR, { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, "runtime", "user-defaults.js"),
    path.join(RUNTIME_PROFILE_DIR, "user.js")
  );

  const elapsed = Math.round(performance.now() - t0);
  if (!quiet) {
    console.log(
      `[WaveDash] Runtime ready in ${elapsed}ms\n` +
        `  base Firefox : ${firefoxDir}\n` +
        `  overlay dir  : ${RUNTIME_APP_DIR}\n` +
        `  dev profile  : ${RUNTIME_PROFILE_DIR}`
    );
  }

  return {
    firefoxBinary: path.join(RUNTIME_APP_DIR, "firefox"),
    profileDir: RUNTIME_PROFILE_DIR,
    firefoxDir,
    elapsed,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const resetProfile = process.argv.includes("--reset-profile");
  const quiet = process.argv.includes("--quiet");
  setupRuntime({ resetProfile, quiet });
}
