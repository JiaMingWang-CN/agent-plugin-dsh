import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isProcessAlive, sleep, waitForProcessExit } from "../process.mjs";
import { resolveDaemonDir } from "../state.mjs";
import { DAEMON_VERSION } from "./server.mjs";

const DAEMON_ENTRY = path.resolve(fileURLToPath(new URL("../../dsh-daemon.mjs", import.meta.url)));
const DEFAULT_START_TIMEOUT_MS = 15000;
const LOCK_STALE_MS = 30000;

export function collectForwardedEnv(env = process.env) {
  const forwarded = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (value === undefined) {
      continue;
    }
    if (/^(DSH_|DEEPSEEK_|FAKE_)/.test(key)) {
      forwarded[key] = String(value);
    }
  }
  return forwarded;
}

function resolveDaemonJsonPath(env = process.env) {
  return path.join(resolveDaemonDir(env), "daemon.json");
}

function resolveDaemonLockPath(env = process.env) {
  return path.join(resolveDaemonDir(env), ".daemon.lock");
}

function readDaemonInfo(env = process.env) {
  const filePath = resolveDaemonJsonPath(env);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const info = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!info || !info.port || !info.token) {
      return null;
    }
    return info;
  } catch {
    return null;
  }
}

function httpJsonRequest({ host, port, token, method, routePath, body, timeoutMs = 300000 }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || body === null ? null : JSON.stringify(body);
    const headers = {
      authorization: `Bearer ${token}`
    };
    if (payload !== null) {
      headers["content-type"] = "application/json; charset=utf-8";
      headers["content-length"] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        host: host || "127.0.0.1",
        port,
        path: routePath,
        method,
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            const err = new Error(parsed?.error || `Daemon request failed with HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            err.body = parsed;
            reject(err);
          }
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Daemon request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

async function probeHealth(info) {
  if (!info || !info.port || !info.token) {
    return null;
  }
  if (Number.isFinite(info.pid) && !isProcessAlive(info.pid)) {
    return null;
  }
  try {
    return await httpJsonRequest({
      host: info.host || "127.0.0.1",
      port: info.port,
      token: info.token,
      method: "GET",
      routePath: "/v1/health",
      timeoutMs: 2500
    });
  } catch {
    return null;
  }
}

function tryAcquireDaemonLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    const fd = fs.openSync(lockPath, "wx");
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }), "utf8");
    fs.closeSync(fd);
    return { acquired: true, token };
  } catch (error) {
    if (error?.code !== "EEXIST") {
      throw error;
    }
    try {
      const stat = fs.statSync(lockPath);
      const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      const deadOwner = Number.isFinite(raw?.pid) && !isProcessAlive(raw.pid);
      if (deadOwner || Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        const verify = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        if (verify?.token === raw?.token && verify?.pid === raw?.pid) {
          fs.unlinkSync(lockPath);
          const fd = fs.openSync(lockPath, "wx");
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }), "utf8");
          fs.closeSync(fd);
          return { acquired: true, token };
        }
      }
    } catch {
      // Another contender won the race.
    }
    return { acquired: false, token: null };
  }
}

function releaseDaemonLock(lockPath, expectedToken) {
  try {
    if (!fs.existsSync(lockPath)) {
      return;
    }
    const owner = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (owner?.token === expectedToken) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // ignore
  }
}

export async function ensureDaemon(options = {}) {
  const env = options.env || process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const existing = readDaemonInfo(env);
  if (existing) {
    const health = await probeHealth(existing);
    if (health?.ok) {
      if (health.version === DAEMON_VERSION || health.activeSessions > 0 || health.pendingInteractions > 0) {
        return {
          host: existing.host || "127.0.0.1",
          port: existing.port,
          token: existing.token,
          pid: health.pid || existing.pid
        };
      }
      await stopDaemonIfRunning({ env });
    }
  }

  const lockPath = resolveDaemonLockPath(env);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const infoNow = readDaemonInfo(env);
    if (infoNow) {
      const health = await probeHealth(infoNow);
      if (health?.ok) {
        return {
          host: infoNow.host || "127.0.0.1",
          port: infoNow.port,
          token: infoNow.token,
          pid: health.pid || infoNow.pid
        };
      }
    }

    const lock = tryAcquireDaemonLock(lockPath);
    if (lock.acquired) {
      try {
        const insideInfo = readDaemonInfo(env);
        const insideHealth = insideInfo ? await probeHealth(insideInfo) : null;
        if (insideHealth?.ok) {
          return {
            host: insideInfo.host || "127.0.0.1",
            port: insideInfo.port,
            token: insideInfo.token,
            pid: insideHealth.pid || insideInfo.pid
          };
        }

        const daemonEnv = { ...process.env, ...env };
        for (const key of Object.keys(daemonEnv)) {
          if (key.startsWith("FAKE_SDK_") && key !== "FAKE_SDK_SESSION_STORE") {
            delete daemonEnv[key];
          }
        }
        const child = spawn(process.execPath, [DAEMON_ENTRY], {
          cwd: os.tmpdir(),
          env: daemonEnv,
          detached: true,
          stdio: "ignore",
          windowsHide: true
        });
        child.unref();

        while (Date.now() < deadline) {
          const spawnedInfo = readDaemonInfo(env);
          if (spawnedInfo && (!child.pid || spawnedInfo.pid === child.pid)) {
            const health = await probeHealth(spawnedInfo);
            if (health?.ok) {
              return {
                host: spawnedInfo.host || "127.0.0.1",
                port: spawnedInfo.port,
                token: spawnedInfo.token,
                pid: health.pid || spawnedInfo.pid
              };
            }
          }
          await sleep(50);
        }
        throw new Error(`Timed out waiting for dsh-daemon to become healthy after ${timeoutMs}ms.`);
      } finally {
        releaseDaemonLock(lockPath, lock.token);
      }
    }

    await sleep(60);
  }

  throw new Error(`Timed out waiting for dsh-daemon startup lock after ${timeoutMs}ms.`);
}

export async function daemonRequest(method, routePath, body = null, options = {}) {
  const env = options.env || process.env;
  const info = await ensureDaemon({ env });
  const forwarded = collectForwardedEnv(env);
  let finalBody = body;
  if (method === "POST" && routePath === "/v1/runs" && body && typeof body === "object") {
    finalBody = {
      ...body,
      env: { ...forwarded, ...(body.env || {}) }
    };
  }
  return httpJsonRequest({
    host: info.host,
    port: info.port,
    token: info.token,
    method,
    routePath,
    body: finalBody,
    timeoutMs: options.timeoutMs ?? 300000
  });
}

export async function stopDaemonIfRunning(options = {}) {
  const env = options.env || process.env;
  const info = readDaemonInfo(env);
  if (!info) {
    return false;
  }
  const health = await probeHealth(info);
  if (!health?.ok) {
    const filePath = resolveDaemonJsonPath(env);
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore
      }
    }
    return false;
  }

  try {
    await httpJsonRequest({
      host: info.host || "127.0.0.1",
      port: info.port,
      token: info.token,
      method: "POST",
      routePath: "/v1/shutdown",
      body: {},
      timeoutMs: 5000
    });
  } catch {
    // ignore connection reset during shutdown
  }

  if (Number.isFinite(info.pid)) {
    await waitForProcessExit(info.pid, 8000);
  }
  const filePath = resolveDaemonJsonPath(env);
  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  }
  return true;
}
