import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveWorkspaceRoot } from "./workspace.mjs";

export const STATE_VERSION = 2;
const PLUGIN_DATA_ENV = "DSH_COMPANION_DATA";
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
const MAX_JOBS = 50;
const MAX_SESSIONS = 100;
const LOCK_FILE_NAME = ".state.lock";
const LOCK_WAIT_MS = 10;
const LOCK_OWNER_GRACE_MS = 1000;
const STALE_LOCK_MS = 30000;
const LOCK_TIMEOUT_MS = 35000;
const heldLocks = new Map();

function nowIso() {
  return new Date().toISOString();
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false,
      governanceMode: "supervised",
      defaultProvider: null,
      defaultModel: null,
      defaultEffort: null
    },
    jobs: [],
    sessions: [],
    hermesBinding: null
  };
}

export function resolveDataRoot(env = process.env) {
  const configured = env?.[PLUGIN_DATA_ENV];
  if (typeof configured === "string" && configured.trim()) {
    return path.resolve(configured.trim());
  }
  return path.join(os.homedir(), ".dsh-companion");
}

export function resolveDaemonDir(env = process.env) {
  return path.join(resolveDataRoot(env), "daemon");
}

export function resolveGlobalHabitsDir(env = process.env) {
  return path.join(resolveDataRoot(env), "habits");
}

export function resolveStateDir(cwd, env = process.env) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  return path.join(resolveDataRoot(env), "state", `${slug}-${hash}`);
}

export function resolveStateFile(cwd, env = process.env) {
  return path.join(resolveStateDir(cwd, env), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd, env = process.env) {
  return path.join(resolveStateDir(cwd, env), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd, env = process.env) {
  fs.mkdirSync(resolveJobsDir(cwd, env), { recursive: true });
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function lockOwnerIsAlive(lockFile) {
  try {
    const owner = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    if (!Number.isFinite(owner.pid)) {
      return null;
    }
    try {
      process.kill(owner.pid, 0);
      return true;
    } catch (error) {
      return error?.code === "EPERM";
    }
  } catch {
    return null;
  }
}

function removeStaleLock(lockFile) {
  try {
    const age = Date.now() - fs.statSync(lockFile).mtimeMs;
    const ownerAlive = lockOwnerIsAlive(lockFile);
    if (age > STALE_LOCK_MS || (ownerAlive === false && age > LOCK_OWNER_GRACE_MS)) {
      fs.unlinkSync(lockFile);
      return true;
    }
  } catch (error) {
    if (error?.code === "ENOENT") {
      return true;
    }
  }
  return false;
}

/** Serialize every read-modify-write operation for one workspace across processes. */
export function withStateLock(cwd, action, env = process.env) {
  const stateDir = resolveStateDir(cwd, env);
  const held = heldLocks.get(stateDir);
  if (held) {
    held.depth += 1;
    try {
      return action();
    } finally {
      held.depth -= 1;
    }
  }

  ensureStateDir(cwd, env);
  const lockFile = path.join(stateDir, LOCK_FILE_NAME);
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let descriptor = null;

  while (descriptor === null) {
    try {
      descriptor = fs.openSync(lockFile, "wx");
      fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token }), "utf8");
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      if (!removeStaleLock(lockFile)) {
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for the DSH state lock at ${lockFile}.`);
        }
        sleepSync(LOCK_WAIT_MS);
      }
    }
  }

  heldLocks.set(stateDir, { depth: 1 });
  try {
    return action();
  } finally {
    heldLocks.delete(stateDir);
    fs.closeSync(descriptor);
    try {
      const owner = JSON.parse(fs.readFileSync(lockFile, "utf8"));
      if (owner.token === token) {
        fs.unlinkSync(lockFile);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
  }
}

export function writeJsonAtomically(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    const deadline = Date.now() + 2000;
    for (;;) {
      try {
        fs.renameSync(temporary, filePath);
        break;
      } catch (error) {
        if (!["EACCES", "EBUSY", "EPERM"].includes(error?.code) || Date.now() >= deadline) {
          throw error;
        }
        sleepSync(LOCK_WAIT_MS);
      }
    }
  } finally {
    if (fs.existsSync(temporary)) {
      fs.unlinkSync(temporary);
    }
  }
}

function normalizeHermesBinding(binding) {
  if (!binding || typeof binding !== "object" || typeof binding.sessionKey !== "string" || !binding.sessionKey.trim()) {
    return null;
  }
  return {
    sessionKey: binding.sessionKey.trim(),
    platform: typeof binding.platform === "string" && binding.platform.trim() ? binding.platform.trim() : null,
    chatId: typeof binding.chatId === "string" && binding.chatId.trim() ? binding.chatId.trim() : null,
    updatedAt: typeof binding.updatedAt === "string" && binding.updatedAt.trim() ? binding.updatedAt : nowIso()
  };
}

export function loadState(cwd, env = process.env) {
  const stateFile = resolveStateFile(cwd, env);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const defaults = defaultState();
    return {
      ...defaults,
      ...parsed,
      version: STATE_VERSION,
      config: {
        ...defaults.config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [],
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      hermesBinding: normalizeHermesBinding(parsed.hermesBinding)
    };
  } catch {
    return defaultState();
  }
}

function pruneJobs(jobs) {
  return [...jobs]
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .slice(0, MAX_JOBS);
}

function pruneSessions(sessions) {
  return [...sessions]
    .filter((entry) => entry && typeof entry.sessionId === "string" && entry.sessionId.trim())
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .slice(0, MAX_SESSIONS);
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function saveStateUnlocked(cwd, state, env = process.env) {
  const previous = loadState(cwd, env);
  ensureStateDir(cwd, env);
  const nextJobs = pruneJobs(state.jobs ?? []);
  const nextSessions = pruneSessions(state.sessions ?? previous.sessions ?? []);
  const nextHermesBinding =
    state.hermesBinding === undefined ? previous.hermesBinding : normalizeHermesBinding(state.hermesBinding);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs,
    sessions: nextSessions,
    hermesBinding: nextHermesBinding
  };

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  for (const job of previous.jobs) {
    if (retainedIds.has(job.id)) {
      continue;
    }
    removeJobFile(resolveJobFile(cwd, job.id, env));
    removeFileIfExists(job.logFile);
  }

  writeJsonAtomically(resolveStateFile(cwd, env), nextState);
  return nextState;
}

export function saveState(cwd, state, env = process.env) {
  return withStateLock(cwd, () => saveStateUnlocked(cwd, state, env), env);
}

export function updateState(cwd, mutate, env = process.env) {
  return withStateLock(
    cwd,
    () => {
      const state = loadState(cwd, env);
      mutate(state);
      return saveStateUnlocked(cwd, state, env);
    },
    env
  );
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch, env = process.env) {
  return updateState(
    cwd,
    (state) => {
      const timestamp = nowIso();
      const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
      if (existingIndex === -1) {
        state.jobs.unshift({
          createdAt: timestamp,
          updatedAt: timestamp,
          ...jobPatch
        });
        return;
      }
      state.jobs[existingIndex] = {
        ...state.jobs[existingIndex],
        ...jobPatch,
        updatedAt: timestamp
      };
    },
    env
  );
}

export function listJobs(cwd, env = process.env) {
  return loadState(cwd, env).jobs;
}

export function setConfig(cwd, key, value, env = process.env) {
  return updateState(
    cwd,
    (state) => {
      state.config = {
        ...state.config,
        [key]: value
      };
    },
    env
  );
}

export function getConfig(cwd, env = process.env) {
  return loadState(cwd, env).config;
}

export function getGlobalConfig(env = process.env) {
  const filePath = path.join(resolveDataRoot(env), "config.json");
  if (!fs.existsSync(filePath)) {
    return { governanceMode: null };
  }
  try {
    return { governanceMode: null, ...JSON.parse(fs.readFileSync(filePath, "utf8")) };
  } catch {
    return { governanceMode: null };
  }
}

export function setGlobalConfig(key, value, env = process.env) {
  const filePath = path.join(resolveDataRoot(env), "config.json");
  const next = { ...getGlobalConfig(env), [key]: value, updatedAt: nowIso() };
  writeJsonAtomically(filePath, next);
  return next;
}

export function writeJobFile(cwd, jobId, payload, env = process.env) {
  return withStateLock(
    cwd,
    () => {
      ensureStateDir(cwd, env);
      const jobFile = resolveJobFile(cwd, jobId, env);
      writeJsonAtomically(jobFile, payload);
      return jobFile;
    },
    env
  );
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

function removeJobFile(jobFile) {
  if (fs.existsSync(jobFile)) {
    fs.unlinkSync(jobFile);
  }
}

export function resolveJobLogFile(cwd, jobId, env = process.env) {
  ensureStateDir(cwd, env);
  return path.join(resolveJobsDir(cwd, env), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId, env = process.env) {
  ensureStateDir(cwd, env);
  return path.join(resolveJobsDir(cwd, env), `${jobId}.json`);
}

export function upsertSession(cwd, patch, env = process.env) {
  if (!patch || typeof patch.sessionId !== "string" || !patch.sessionId.trim()) {
    throw new Error("upsertSession requires a non-empty sessionId.");
  }
  let savedRecord = null;
  updateState(
    cwd,
    (state) => {
      const timestamp = nowIso();
      const sessionId = patch.sessionId.trim();
      const existingIndex = state.sessions.findIndex((entry) => entry.sessionId === sessionId);
      if (existingIndex === -1) {
        savedRecord = {
          createdAt: timestamp,
          updatedAt: timestamp,
          ...patch,
          sessionId
        };
        state.sessions.unshift(savedRecord);
        return;
      }
      savedRecord = {
        ...state.sessions[existingIndex],
        ...patch,
        sessionId,
        updatedAt: timestamp
      };
      state.sessions[existingIndex] = savedRecord;
    },
    env
  );
  return savedRecord;
}

export function listSessions(cwd, env = process.env) {
  return loadState(cwd, env).sessions;
}

export function setHermesBinding(cwd, binding, env = process.env) {
  const normalized = binding == null ? null : normalizeHermesBinding({ ...binding, updatedAt: nowIso() });
  updateState(
    cwd,
    (state) => {
      state.hermesBinding = normalized;
    },
    env
  );
  return normalized;
}

export function getHermesBinding(cwd, env = process.env) {
  return loadState(cwd, env).hermesBinding ?? null;
}
