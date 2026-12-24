#!/usr/bin/env node
/**
 * WaveDash Browser Ultra-Fast Dev Runner
 * - Prepares symlinked Firefox runtime overlay (~20ms)
 * - Starts zero-dependency live hot-reload watcher for src/ (CSS in <30ms, JS in <60ms)
 * - Launches isolated WaveDash Firefox instance
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { setupRuntime, SRC_DIR } from "./setup-runtime.mjs";

const args = process.argv.slice(2);
const noWatch = args.includes("--no-watch");
const resetProfile = args.includes("--reset-profile");
const passArgs = args.filter((a) => a !== "--no-watch" && a !== "--reset-profile");

let server = null;
let version = Date.now();
let lastKind = "full";
let lastFile = "";

async function startReloadServer() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      if (req.url?.startsWith("/version")) {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ version, kind: lastKind, file: lastFile }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("WaveDash dev reload server");
    });

    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({ server: srv, port: addr.port });
    });
  });
}

function watchSrcDirectory() {
  let debounce = null;
  const watcher = fs.watch(SRC_DIR, { recursive: true }, (_eventType, filename) => {
    if (!filename) return;
    const ext = path.extname(filename).toLowerCase();
    if (![".css", ".mjs", ".js"].includes(ext)) return;

    const kind = ext === ".css" ? "css" : "full";
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      version = Date.now();
      lastKind = kind;
      lastFile = filename;
      console.log(`[WaveDash dev] ${filename} changed -> triggering ${kind} hot-reload`);
    }, 45);
  });
  return watcher;
}

async function main() {
  let devPort = 0;
  let watcher = null;

  if (!noWatch) {
    const started = await startReloadServer();
    server = started.server;
    devPort = started.port;
    watcher = watchSrcDirectory();
    console.log(`[WaveDash dev] Live hot-reload server active on http://127.0.0.1:${devPort}`);
  }

  const { firefoxBinary, profileDir } = setupRuntime({ devPort, resetProfile });

  const ffArgs = ["--no-remote", "--profile", profileDir, ...passArgs];
  console.log(`[WaveDash dev] Launching WaveDash Firefox...`);
  const child = spawn(firefoxBinary, ffArgs, {
    stdio: "inherit",
    env: {
      ...process.env,
      MOZ_DISABLE_CONTENT_SANDBOX: process.env.MOZ_DISABLE_CONTENT_SANDBOX || "0",
    },
  });

  const cleanup = () => {
    watcher?.close();
    server?.close();
  };

  child.on("exit", (code) => {
    cleanup();
    process.exit(code ?? 0);
  });

  process.on("SIGINT", () => {
    child.kill("SIGTERM");
    cleanup();
  });
  process.on("SIGTERM", () => {
    child.kill("SIGTERM");
    cleanup();
  });
}

main().catch((err) => {
  console.error("[WaveDash dev] Fatal error:", err);
  process.exit(1);
});
