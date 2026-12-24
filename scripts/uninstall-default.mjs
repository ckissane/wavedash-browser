#!/usr/bin/env node
/**
 * Cleanly restores stock system Firefox by removing the user-level WaveDash
 * launcher (~/.local/bin/firefox) and desktop override
 * (~/.local/share/applications/org.mozilla.firefox.desktop).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const HOME = os.homedir();
const wrapperPath = path.join(HOME, ".local", "bin", "firefox");
const appsDir = path.join(HOME, ".local", "share", "applications");
const desktopPath = path.join(appsDir, "org.mozilla.firefox.desktop");

for (const p of [wrapperPath, desktopPath]) {
  if (fs.existsSync(p)) {
    fs.unlinkSync(p);
    console.log(`[WaveDash] Removed ${p}`);
  } else {
    console.log(`[WaveDash] Already absent: ${p}`);
  }
}

try {
  execFileSync("update-desktop-database", [appsDir], { stdio: "ignore" });
} catch {
  // optional
}

console.log("[WaveDash] Restored normal system Firefox.");
