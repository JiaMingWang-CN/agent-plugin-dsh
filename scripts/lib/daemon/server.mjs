import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveResultJob } from "../job-control.mjs";
import {
  ensureWorkspaceHabits,
  getHabitsSnapshot,
  removeHabitRule,
  upsertHabitRule
} from "../habits/store.mjs";
import {
  getHermesBinding,
  listSessions,
  setHermesBinding
} from "../state.mjs";
import { discoverModelCatalog } from "../sdk/catalog.mjs";
import { manageDshPlugins } from "../sdk/plugins.mjs";
import { resolveWorkspaceRoot } from "../workspace.mjs";
import { SessionWorkerPool } from "./worker-pool.mjs";

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const SSE_HEARTBEAT_MS = 20000;

function readPackageVersion() {
  try {
    const pkgPath = path.resolve(fileURLToPath(new URL("../../../package.json", import.meta.url)));
    return JSON.parse(fs.readFileSync(pkgPath, "utf8")).version || "0.4.0";
  } catch {
    return "0.4.0";
  }
}

export const DAEMON_VERSION = readPackageVersion();

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 32 * 1024 * 1024) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, data) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

export async function startDaemonServer(options = {}) {
  const env = { ...process.env, ...(options.env || {}) };
  if (options.dataRoot) {
    env.DSH_COMPANION_DATA = path.resolve(options.dataRoot);
  }
  const token = options.token || randomBytes(32).toString("hex");
  const idleTimeoutMs = Number(options.idleTimeoutMs ?? env.DSH_DAEMON_IDLE_MS ?? DEFAULT_IDLE_TIMEOUT_MS);

  const sseClients = new Set();
  let hermesClients = 0;
  let idleSince = Date.now();
  let closing = false;

  const broadcastSse = (eventName, payload) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.res.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const pool = new SessionWorkerPool({
    env,
    workerIdleMs: options.workerIdleMs,
    onEvent: broadcastSse,
    isHermesConnected: () => hermesClients > 0
  });

  const touchActivity = () => {
    idleSince = Date.now();
  };

  const server = http.createServer(async (req, res) => {
    touchActivity();
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${token}`) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const method = req.method || "GET";

    try {
      if (method === "GET" && pathname === "/v1/health") {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version: DAEMON_VERSION,
          activeSessions: pool.activeSessionCount,
          pendingInteractions: pool.pendingInteractionCount,
          hermesConnected: hermesClients > 0,
          sseClients: sseClients.size
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/shutdown") {
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setImmediate(() => {
          close().then(() => options.onShutdownRequested?.());
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/events") {
        const isHermes = url.searchParams.get("hermes") === "1";
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, hermes: isHermes })}\n\n`);
        const clientEntry = { res, isHermes };
        sseClients.add(clientEntry);
        if (isHermes) {
          hermesClients += 1;
        }
        req.on("close", () => {
          if (sseClients.delete(clientEntry) && isHermes) {
            hermesClients = Math.max(0, hermesClients - 1);
            if (hermesClients === 0) {
              pool.onHermesDisconnected();
            }
          }
          touchActivity();
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/runs") {
        const body = await readJsonBody(req);
        const result = await pool.runSession(body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/v1/jobs") {
        const cwd = url.searchParams.get("cwd") || process.cwd();
        const all = url.searchParams.get("all") === "1";
        sendJson(res, 200, pool.getJobsSnapshot(cwd, { all }));
        return;
      }

      const jobCancelMatch = pathname.match(/^\/v1\/jobs\/([^/]+)\/cancel$/);
      if (method === "POST" && jobCancelMatch) {
        const body = await readJsonBody(req);
        const result = await pool.cancelJob(body.cwd || process.cwd(), decodeURIComponent(jobCancelMatch[1]));
        sendJson(res, 200, result);
        return;
      }

      const jobResultMatch = pathname.match(/^\/v1\/jobs\/([^/]+)\/result$/);
      if (method === "GET" && jobResultMatch) {
        const cwd = url.searchParams.get("cwd") || process.cwd();
        const jobId = decodeURIComponent(jobResultMatch[1]);
        const resolved = resolveResultJob(cwd, jobId === "latest" ? null : jobId, env);
        sendJson(res, 200, resolved);
        return;
      }

      const jobSingleMatch = pathname.match(/^\/v1\/jobs\/([^/]+)$/);
      if (method === "GET" && jobSingleMatch) {
        const cwd = url.searchParams.get("cwd") || process.cwd();
        const jobId = decodeURIComponent(jobSingleMatch[1]);
        const wait = url.searchParams.get("wait") === "1";
        const timeoutMs = Number(url.searchParams.get("timeoutMs") || "300000");
        if (wait) {
          const workspaceRoot = resolveWorkspaceRoot(cwd);
          const settled = await pool.waitForJobChange(workspaceRoot, jobId, timeoutMs);
          sendJson(res, 200, { workspaceRoot, job: settled });
          return;
        }
        sendJson(res, 200, pool.getSingleJob(cwd, jobId));
        return;
      }

      if (method === "GET" && pathname === "/v1/interactions") {
        const cwd = url.searchParams.get("cwd") || null;
        sendJson(res, 200, { interactions: pool.listPendingInteractions(cwd) });
        return;
      }

      const singleInteractionMatch = pathname.match(/^\/v1\/interactions\/([^/]+)$/);
      if (method === "GET" && singleInteractionMatch) {
        const interaction = pool.getInteraction(decodeURIComponent(singleInteractionMatch[1]));
        if (!interaction) {
          sendJson(res, 404, { error: "Interaction not found" });
          return;
        }
        sendJson(res, 200, { interaction });
        return;
      }

      const degradeMatch = pathname.match(/^\/v1\/interactions\/([^/]+)\/degrade$/);
      if (method === "POST" && degradeMatch) {
        const body = await readJsonBody(req);
        const result = pool.degradeInteractionToHuman(
          decodeURIComponent(degradeMatch[1]),
          body.reason || "Hermes delegate failed"
        );
        sendJson(res, 200, result);
        return;
      }

      const respondMatch = pathname.match(/^\/v1\/interactions\/([^/]+)\/respond$/);
      if (method === "POST" && respondMatch) {
        const body = await readJsonBody(req);
        const result = await pool.respondInteraction(decodeURIComponent(respondMatch[1]), body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/v1/sessions") {
        const cwd = url.searchParams.get("cwd") || process.cwd();
        const workspaceRoot = resolveWorkspaceRoot(cwd);
        const sessions = listSessions(workspaceRoot, env).map((s) => ({
          ...s,
          activeWorker: pool.workers.has(s.sessionId),
          liveState: pool.workers.get(s.sessionId)?.state ?? s.status ?? "idle"
        }));
        sendJson(res, 200, { workspaceRoot, sessions });
        return;
      }

      const sessionManageMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/manage$/);
      if (method === "POST" && sessionManageMatch) {
        const body = await readJsonBody(req);
        const result = await pool.manageSession(decodeURIComponent(sessionManageMatch[1]), body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/v1/mode") {
        const body = await readJsonBody(req);
        if (!body.governanceMode) {
          sendJson(res, 200, pool.getGovernanceMode(body));
          return;
        }
        sendJson(res, 200, pool.setGovernanceMode(body));
        return;
      }

      if (method === "GET" && pathname === "/v1/habits") {
        const cwd = url.searchParams.get("cwd") || process.cwd();
        sendJson(res, 200, getHabitsSnapshot(cwd, { env }));
        return;
      }

      if (method === "POST" && pathname === "/v1/habits") {
        const body = await readJsonBody(req);
        const cwd = body.cwd || process.cwd();
        const action = String(body.action || "get").toLowerCase();
        if (action === "refresh") {
          ensureWorkspaceHabits(cwd, { refresh: true, env });
          sendJson(res, 200, getHabitsSnapshot(cwd, { env }));
          return;
        }
        if (action === "upsert") {
          const rule = upsertHabitRule(
            body.scope === "global" ? null : cwd,
            {
              id: body.ruleId,
              scope: body.scope || "workspace",
              text: body.text,
              pinned: Boolean(body.pinned),
              category: body.category
            },
            { env }
          );
          sendJson(res, 200, { rule, snapshot: getHabitsSnapshot(cwd, { env }) });
          return;
        }
        if (action === "remove") {
          const removed = removeHabitRule(
            body.scope === "global" ? null : cwd,
            body.ruleId,
            body.scope || "workspace",
            { env }
          );
          sendJson(res, 200, { removed, snapshot: getHabitsSnapshot(cwd, { env }) });
          return;
        }
        sendJson(res, 200, getHabitsSnapshot(cwd, { env }));
        return;
      }

      if (method === "POST" && pathname === "/v1/plugins") {
        const body = await readJsonBody(req);
        const cwd = body.cwd || process.cwd();
        const action = String(body.action || "list").toLowerCase();
        const modeInfo = pool.getGovernanceMode({ cwd });
        if ((action === "add" || action === "remove") && modeInfo.governanceMode === "supervised" && !body.confirmed) {
          sendJson(res, 200, {
            ok: false,
            requiresConfirmation: true,
            action,
            packageName: body.packageName || null,
            message: `Plugin ${action} is a high-risk operation in supervised mode. Re-run with confirmed: true or switch to delegated mode.`
          });
          return;
        }
        const mergedEnv = { ...env, ...(body.env || {}) };
        const result = manageDshPlugins({
          action,
          pkg: body.packageName,
          cwd,
          env: mergedEnv
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/v1/models") {
        const cwd = url.searchParams.get("cwd") || process.cwd();
        const catalog = await discoverModelCatalog({ cwd, env });
        sendJson(res, 200, catalog);
        return;
      }

      if (method === "POST" && pathname === "/v1/hermes/bind") {
        const body = await readJsonBody(req);
        const cwd = body.cwd || process.cwd();
        if (body.sessionKey === null) {
          sendJson(res, 200, { binding: setHermesBinding(cwd, null, env) });
          return;
        }
        if (!body.sessionKey) {
          sendJson(res, 200, { binding: getHermesBinding(cwd, env) });
          return;
        }
        const binding = setHermesBinding(
          cwd,
          {
            sessionKey: body.sessionKey,
            platform: body.platform ?? null,
            chatId: body.chatId ?? null
          },
          env
        );
        sendJson(res, 200, { binding });
        return;
      }

      sendJson(res, 404, { error: `Unknown route: ${method} ${pathname}` });
    } catch (error) {
      const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      sendJson(res, statusCode, {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.res.write(": ping\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  heartbeatTimer.unref?.();

  const idleCheckTimer = setInterval(() => {
    if (
      !closing &&
      Number.isFinite(idleTimeoutMs) &&
      idleTimeoutMs > 0 &&
      pool.activeSessionCount === 0 &&
      pool.pendingInteractionCount === 0 &&
      sseClients.size === 0 &&
      Date.now() - idleSince >= idleTimeoutMs
    ) {
      close().then(() => options.onIdleShutdown?.());
    }
  }, Math.min(30000, Math.max(1000, Math.floor(idleTimeoutMs / 4) || 1000)));
  idleCheckTimer.unref?.();

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  async function close() {
    if (closing) {
      return;
    }
    closing = true;
    clearInterval(heartbeatTimer);
    clearInterval(idleCheckTimer);
    for (const client of sseClients) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    await pool.shutdownAll();
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  return {
    host: "127.0.0.1",
    port,
    token,
    version: DAEMON_VERSION,
    pool,
    close
  };
}
