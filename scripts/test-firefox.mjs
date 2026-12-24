#!/usr/bin/env node
/**
 * Real Headless Firefox Integration Smoke Test for WaveDash Browser.
 * Launches the actual local Firefox runtime overlay in --headless mode,
 * verifies WaveDash chrome bootstrap, 64px bezel DOM, Mode 1 <-> Mode 2 toggle,
 * raycasted edge pills + shadow potential tabs, and Ctrl+T overview open/close.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { setupRuntime, RUNTIME_ROOT, REPO_ROOT } from "./setup-runtime.mjs";

const testProfile = path.join(RUNTIME_ROOT, "test-profile");
fs.rmSync(testProfile, { recursive: true, force: true });
fs.mkdirSync(testProfile, { recursive: true });
fs.copyFileSync(
  path.join(REPO_ROOT, "runtime", "user-defaults.js"),
  path.join(testProfile, "user.js")
);

const { firefoxBinary } = setupRuntime({ devPort: 0, quiet: true });

let output = "";
let passed = false;

const child = spawn(
  firefoxBinary,
  ["--headless", "--no-remote", "--profile", testProfile, "about:blank"],
  {
    env: {
      ...process.env,
      WAVEDASH_SMOKE_TEST: "1",
    },
  }
);

const timeout = setTimeout(() => {
  if (!passed) {
    console.error("[WaveDash test:firefox] Timed out waiting for smoke test.\nOutput:\n", output);
    child.kill("SIGKILL");
    process.exit(1);
  }
}, 20000);

const onChunk = (chunk) => {
  const text = chunk.toString();
  output += text;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("WAVEDASH_SMOKE_PASS:")) {
      passed = true;
      clearTimeout(timeout);
      console.log("[WaveDash test:firefox] PASS:", line.slice("WAVEDASH_SMOKE_PASS:".length));
      // Give Firefox a tiny moment to exit cleanly, then force-exit if headless shutdown hangs
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already exited
        }
        process.exit(0);
      }, 400);
    } else if (line.startsWith("WAVEDASH_SMOKE_FAIL:")) {
      clearTimeout(timeout);
      console.error("[WaveDash test:firefox] FAIL:", line.slice("WAVEDASH_SMOKE_FAIL:".length));
      child.kill("SIGKILL");
      process.exit(1);
    }
  }
};

child.stdout.on("data", onChunk);
child.stderr.on("data", onChunk);

child.on("exit", (code) => {
  clearTimeout(timeout);
  if (passed) {
    process.exit(0);
  }
  console.error(`[WaveDash test:firefox] Firefox exited with code ${code} without PASS.\n`, output);
  process.exit(1);
});
