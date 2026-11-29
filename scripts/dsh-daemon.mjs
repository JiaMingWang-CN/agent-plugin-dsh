#!/usr/bin/env node
/**
 * Resident local control-plane daemon for agent-plugin-dsh.
 * Listens on 127.0.0.1:0 with Bearer token auth and manages isolated dsh --profile sdk workers.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { startDaemonServer } from "./lib/daemon/server.mjs";
import { resolveDaemonDir, writeJsonAtomically } from "./lib/state.mjs";

const daemonDir = resolveDaemonDir(process.env);
const daemonJsonPath = path.join(daemonDir, "daemon.json");

function cleanupDaemonFile(expectedPid) {
  try {
    if (!fs.existsSync(daemonJsonPath)) {
      return;
    }
    const current = JSON.parse(fs.readFileSync(daemonJsonPath, "utf8"));
    if (current?.pid === expectedPid) {
      fs.unlinkSync(daemonJsonPath);
    }
  } catch {
    // ignore
  }
}

async function main() {
  let server = null;
  let shuttingDown = false;

  const exitCleanly = async (code = 0) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await server?.close();
    } catch {
      // ignore
    }
    cleanupDaemonFile(process.pid);
    process.exit(code);
  };

  server = await startDaemonServer({
    env: process.env,
    onShutdownRequested: () => exitCleanly(0),
    onIdleShutdown: () => exitCleanly(0)
  });

  writeJsonAtomically(daemonJsonPath, {
    pid: process.pid,
    host: server.host,
    port: server.port,
    token: server.token,
    version: server.version,
    startedAt: new Date().toISOString()
  });

  if (process.platform !== "win32") {
    try {
      fs.chmodSync(daemonJsonPath, 0o600);
    } catch {
      // ignore
    }
  }

  process.on("SIGINT", () => exitCleanly(0));
  process.on("SIGTERM", () => exitCleanly(0));
}

main().catch((error) => {
  process.stderr.write(`[dsh-daemon] fatal: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  cleanupDaemonFile(process.pid);
  process.exit(1);
});
