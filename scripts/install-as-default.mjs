#!/usr/bin/env node
/**
 * Replaces the user's normal Firefox entrypoints with WaveDash Browser
 * while preserving their real Firefox profile (extensions, logins, bookmarks,
 * history, cookies, and open tabs).
 *
 * Installs cleanly at the user level (no sudo, 100% reversible via uninstall-default.mjs):
 *  - ~/.local/bin/firefox
 *  - ~/.local/share/applications/org.mozilla.firefox.desktop
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { setupRuntime, REPO_ROOT, RUNTIME_APP_DIR } from "./setup-runtime.mjs";

const HOME = os.homedir();

function detectDefaultProfile() {
  const candidates = [
    path.join(HOME, ".config", "mozilla", "firefox"),
    path.join(HOME, ".mozilla", "firefox"),
  ];

  for (const baseDir of candidates) {
    const iniPath = path.join(baseDir, "profiles.ini");
    if (!fs.existsSync(iniPath)) continue;

    const text = fs.readFileSync(iniPath, "utf8");
    const sections = {};
    let current = null;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith(";")) continue;
      const m = line.match(/^\[(.+)\]$/);
      if (m) {
        current = m[1];
        sections[current] = {};
      } else if (current) {
        const idx = line.indexOf("=");
        if (idx > 0) {
          sections[current][line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
        }
      }
    }

    // Prefer [Install...] Default entry, matching Firefox's real default profile
    let targetPath = null;
    for (const [secName, sec] of Object.entries(sections)) {
      if (secName.startsWith("Install") && sec.Default) {
        targetPath = sec.Default;
        break;
      }
    }

    // Find matching [ProfileN] section
    let profileName = "default-release";
    let fullProfileDir = null;
    for (const [secName, sec] of Object.entries(sections)) {
      if (!secName.startsWith("Profile")) continue;
      if (targetPath && sec.Path === targetPath) {
        profileName = sec.Name || profileName;
        fullProfileDir = sec.IsRelative === "0" ? sec.Path : path.join(baseDir, sec.Path);
        break;
      }
    }

    if (!fullProfileDir) {
      for (const [secName, sec] of Object.entries(sections)) {
        if (!secName.startsWith("Profile")) continue;
        if (sec.Default === "1" || sec.Name === "default-release") {
          profileName = sec.Name || profileName;
          fullProfileDir = sec.IsRelative === "0" ? sec.Path : path.join(baseDir, sec.Path);
          break;
        }
      }
    }

    if (fullProfileDir && fs.existsSync(fullProfileDir)) {
      return { baseDir, profileName, fullProfileDir };
    }
  }

  throw new Error("Could not locate an existing Firefox profile in ~/.config/mozilla/firefox or ~/.mozilla/firefox.");
}

function writeLocalFirefoxWrapper({ firefoxDir, profileName }) {
  const binDir = path.join(HOME, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const wrapperPath = path.join(binDir, "firefox");

  const script = `#!/usr/bin/env bash
set -euo pipefail

WAVEDASH_REPO="${REPO_ROOT}"
WAVEDASH_RUNTIME="${RUNTIME_APP_DIR}"
SYSTEM_FIREFOX_DIR="${firefoxDir}"
DEFAULT_PROFILE="${profileName}"

# Auto-refresh the 20ms symlinked runtime if the system Firefox package was upgraded
if [[ ! -x "$WAVEDASH_RUNTIME/firefox" ]] || ! cmp -s "$SYSTEM_FIREFOX_DIR/application.ini" "$WAVEDASH_RUNTIME/application.ini" 2>/dev/null; then
  node "$WAVEDASH_REPO/scripts/setup-runtime.mjs" --quiet
fi

# Pass the user's real Firefox profile unless caller explicitly specified one
HAS_PROFILE_ARG=0
for arg in "$@"; do
  case "$arg" in
    -P|--profile|-profile|--ProfileManager|-ProfileManager|--version|-v|--help|-h)
      HAS_PROFILE_ARG=1
      break
      ;;
  esac
done

if [[ "$HAS_PROFILE_ARG" -eq 0 ]]; then
  exec "$WAVEDASH_RUNTIME/firefox" -P "$DEFAULT_PROFILE" "$@"
else
  exec "$WAVEDASH_RUNTIME/firefox" "$@"
fi
`;

  fs.writeFileSync(wrapperPath, script, { mode: 0o755 });
  return wrapperPath;
}

function writeDesktopEntry(wrapperPath) {
  const appsDir = path.join(HOME, ".local", "share", "applications");
  fs.mkdirSync(appsDir, { recursive: true });
  const desktopPath = path.join(appsDir, "org.mozilla.firefox.desktop");

  const desktop = `[Desktop Entry]
Version=1.0
Name=WaveDash Browser
GenericName=Web Browser
Comment=WaveDash spatial force-directed Firefox fork
Exec=${wrapperPath} %u
Icon=firefox
Terminal=false
Type=Application
MimeType=text/html;text/xml;application/xhtml+xml;application/vnd.mozilla.xul+xml;text/mml;x-scheme-handler/http;x-scheme-handler/https;
StartupNotify=true
StartupWMClass=firefox
Categories=Network;WebBrowser;
Keywords=web;browser;internet;firefox;wavedash;
Actions=new-window;new-private-window;profile-manager-window;

[Desktop Action new-window]
Name=Open a New Window
Exec=${wrapperPath} --new-window %u

[Desktop Action new-private-window]
Name=Open a New Private Window
Exec=${wrapperPath} --private-window %u

[Desktop Action profile-manager-window]
Name=Open the Profile Manager
Exec=${wrapperPath} --ProfileManager
`;

  fs.writeFileSync(desktopPath, desktop, "utf8");

  try {
    execFileSync("update-desktop-database", [appsDir], { stdio: "ignore" });
  } catch {
    // optional utility
  }

  return desktopPath;
}

async function disableAddonsInProfile(firefoxBinary, fullProfileDir, addonIds) {
  if (!addonIds || addonIds.length === 0) return null;

  // Back up extensions.json before touching AddonManager
  const extJson = path.join(fullProfileDir, "extensions.json");
  const backupPath = path.join(fullProfileDir, "extensions.json.bak-pre-wavedash");
  if (fs.existsSync(extJson) && !fs.existsSync(backupPath)) {
    fs.copyFileSync(extJson, backupPath);
  }

  return new Promise((resolve, reject) => {
    let output = "";
    let donePayload = null;

    const child = spawn(
      firefoxBinary,
      ["--headless", "--no-remote", "--profile", fullProfileDir, "about:blank"],
      {
        env: {
          ...process.env,
          WAVEDASH_DISABLE_ADDONS: addonIds.join(","),
        },
      }
    );

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Timed out disabling extensions via AddonManager.\n" + output));
    }, 25000);

    const handleChunk = (chunk) => {
      const text = chunk.toString();
      output += text;
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith("WAVEDASH_DISABLE_ADDONS_DONE:")) {
          donePayload = JSON.parse(line.slice("WAVEDASH_DISABLE_ADDONS_DONE:".length));
        } else if (line.startsWith("WAVEDASH_DISABLE_ADDONS_ERR:")) {
          clearTimeout(timer);
          child.kill("SIGKILL");
          reject(new Error(line.slice("WAVEDASH_DISABLE_ADDONS_ERR:".length)));
        }
      }
    };

    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);
    child.on("exit", () => {
      clearTimeout(timer);
      if (donePayload) {
        resolve(donePayload);
      } else {
        reject(new Error("Firefox exited before AddonManager finished.\n" + output));
      }
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  let disableIds = [];
  const disableFlagIdx = args.indexOf("--disable-addons");
  if (disableFlagIdx !== -1 && args[disableFlagIdx + 1]) {
    disableIds = args[disableFlagIdx + 1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const { firefoxBinary, firefoxDir } = setupRuntime({ devPort: 0 });
  const profile = detectDefaultProfile();

  const wrapperPath = writeLocalFirefoxWrapper({
    firefoxDir,
    profileName: profile.profileName,
  });
  const desktopPath = writeDesktopEntry(wrapperPath);

  console.log("[WaveDash] Installed as default Firefox replacement:");
  console.log(`  launcher      : ${wrapperPath}`);
  console.log(`  desktop entry : ${desktopPath}`);
  console.log(`  real profile  : ${profile.fullProfileDir} (-P ${profile.profileName})`);

  if (disableIds.length > 0) {
    console.log(`[WaveDash] Disabling requested extensions via AddonManager...`);
    const results = await disableAddonsInProfile(firefoxBinary, profile.fullProfileDir, disableIds);
    for (const r of results) {
      console.log(`  - ${r.name || r.id} (${r.id}): ${r.status}`);
    }
  }
}

main().catch((err) => {
  console.error("[WaveDash install] Error:", err.message || err);
  process.exit(1);
});
