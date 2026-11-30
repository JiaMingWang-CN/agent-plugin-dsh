#!/usr/bin/env node
/**
 * Fake DeepSeek Harness SDK runtime (`dsh --profile sdk`) for isolated tests.
 * Speaks JSON-RPC 2.0 line-delimited frames matching @deepseek-ai/dsh-sdk-protocol v0.0.1.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const argv = process.argv.slice(2);

if (argv.includes("--version")) {
  process.stdout.write("dsh 0.9.0-fake-sdk\n");
  process.exit(0);
}

if (argv[0] === "plugin") {
  if (process.env.FAKE_SDK_PLUGIN_FAIL === "1") {
    process.stderr.write("fake plugin command failed\n");
    process.exit(1);
  }
  const rest = argv.slice(1).join(" ");
  process.stdout.write(`fake-sdk plugin ok: ${rest}\n`);
  process.exit(0);
}

const storePath = process.env.FAKE_SDK_SESSION_STORE || null;
const logPath = process.env.FAKE_SDK_LOG_FILE || null;

function logEvent(entry) {
  if (!logPath) {
    return;
  }
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
}

function loadStore() {
  if (!storePath || !fs.existsSync(storePath)) {
    return { sessions: {} };
  }
  try {
    return JSON.parse(fs.readFileSync(storePath, "utf8"));
  } catch {
    return { sessions: {} };
  }
}

function saveStore(store) {
  if (!storePath) {
    return;
  }
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
}

function writeFrame(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function sendNotification(method, params) {
  writeFrame({ jsonrpc: "2.0", method, params });
}

let serverRequestSerial = 0;
const pendingServerRequests = new Map();

function sendServerRequest(method, params) {
  const id = `srv_${(serverRequestSerial += 1)}`;
  return new Promise((resolve, reject) => {
    pendingServerRequests.set(id, { resolve, reject, method });
    writeFrame({ jsonrpc: "2.0", id, method, params });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let initialized = false;
let initConfig = null;
const openSessions = new Map();
const activeTurns = new Map();
const activeSubagents = new Map();
let turnCounter = 0;
let childProc = null;

function ensureSpawnedChild() {
  const pidFile = process.env.FAKE_SDK_SPAWN_CHILD;
  if (!pidFile || childProc) {
    return;
  }
  childProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000);"], {
    stdio: "ignore",
    windowsHide: true
  });
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, String(childProc.pid), "utf8");
}

function getOrCreateSession(sessionId) {
  let session = openSessions.get(sessionId);
  if (session) {
    return session;
  }
  const store = loadStore();
  const persisted = store.sessions?.[sessionId];
  session = {
    sessionId,
    cwd: persisted?.cwd || initConfig?.cwd || process.cwd(),
    provider: initConfig?.provider || "deepseek-official",
    model: initConfig?.model || "deepseek-official",
    reasoningEffort: initConfig?.reasoningEffort || null,
    history: Array.isArray(persisted?.history) ? [...persisted.history] : []
  };
  openSessions.set(sessionId, session);
  return session;
}

function persistSession(session) {
  const store = loadStore();
  store.sessions = store.sessions || {};
  store.sessions[session.sessionId] = {
    cwd: session.cwd,
    provider: session.provider,
    model: session.model,
    reasoningEffort: session.reasoningEffort,
    history: session.history
  };
  saveStore(store);
}

function extractPromptText(contentBlocks) {
  if (!Array.isArray(contentBlocks)) {
    return "";
  }
  return contentBlocks
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function pickReplyText(promptText, imageCount, turnIndex) {
  if (process.env.FAKE_SDK_REPLIES_JSON) {
    try {
      const list = JSON.parse(process.env.FAKE_SDK_REPLIES_JSON);
      if (Array.isArray(list) && list.length > 0) {
        return String(list[Math.min(turnIndex, list.length - 1)]);
      }
    } catch {
      // ignore malformed override
    }
  }
  if (process.env.FAKE_SDK_REPLY !== undefined) {
    return process.env.FAKE_SDK_REPLY;
  }
  const imgSuffix = imageCount > 0 ? ` [images:${imageCount}]` : "";
  const profileIdx = argv.indexOf("--profile");
  const profileVal = profileIdx >= 0 && argv[profileIdx + 1] ? argv[profileIdx + 1] : "sdk";
  const profileSuffix = process.env.FAKE_SDK_ECHO_PROFILE === "1" ? ` [profile:${profileVal}]` : "";
  return `SDK reply (${initConfig?.provider}/${initConfig?.model}): ${promptText}${imgSuffix}${profileSuffix}`;
}

async function runTurn(session, contentBlocks, options = {}) {
  const sessionId = session.sessionId;
  const turnIndex = turnCounter;
  turnCounter += 1;
  ensureSpawnedChild();

  const promptText = extractPromptText(contentBlocks);
  const imageCount = Array.isArray(contentBlocks)
    ? contentBlocks.filter((block) => block?.type === "image").length
    : 0;

  session.history.push({ role: "user", text: promptText, imageCount });
  sendNotification("session.status", { sessionId, status: "running" });

  let approvalOutcome = null;
  let questionAnswers = null;
  let questionCancelled = false;

  const delayMs = Number(process.env.FAKE_SDK_DELAY_MS || "0");
  if (delayMs > 0) {
    await sleep(delayMs);
  }

  const askEveryTurn = process.env.FAKE_SDK_ASK_EVERY_TURN === "1";
  if (process.env.FAKE_SDK_ASK_APPROVAL && (turnIndex === 0 || askEveryTurn) && initConfig?.approvalRequests !== false) {
    let spec = {
      toolName: "write_file",
      args: { path: path.join(session.cwd, "fake-output.txt"), content: "hello" },
      reason: "Write file in workspace"
    };
    if (process.env.FAKE_SDK_ASK_APPROVAL !== "1") {
      try {
        spec = { ...spec, ...JSON.parse(process.env.FAKE_SDK_ASK_APPROVAL) };
      } catch {
        // use default
      }
    }
    const callId = `call_${turnIndex + 1}`;
    sendNotification("session.event", {
      sessionId,
      event: {
        type: "tool/call",
        callId,
        toolName: spec.toolName,
        args: spec.args
      }
    });
    const res = await sendServerRequest("approval/request", {
      sessionId,
      toolName: spec.toolName,
      callId,
      reason: spec.reason
    });
    approvalOutcome = res?.outcome ?? "rejected";
    logEvent({ kind: "approval_result", sessionId, toolName: spec.toolName, outcome: approvalOutcome });
    sendNotification("session.event", {
      sessionId,
      event: {
        type: "tool/result",
        callId,
        toolName: spec.toolName,
        outcome: approvalOutcome
      }
    });
  }

  if (process.env.FAKE_SDK_ASK_QUESTION && (turnIndex === 0 || askEveryTurn) && initConfig?.capabilities?.userQuestions !== false) {
    let questions = [
      {
        id: "q1",
        question: "Proceed with implementation?",
        options: [
          { label: "Yes", description: "Continue" },
          { label: "No", description: "Stop" }
        ]
      }
    ];
    if (process.env.FAKE_SDK_ASK_QUESTION !== "1") {
      try {
        const parsed = JSON.parse(process.env.FAKE_SDK_ASK_QUESTION);
        if (Array.isArray(parsed)) {
          questions = parsed;
        } else if (Array.isArray(parsed?.questions)) {
          questions = parsed.questions;
        }
      } catch {
        // use default
      }
    }
    const requestId = `qreq_${turnIndex + 1}`;
    const cancelAfterMs = Number(process.env.FAKE_SDK_CANCEL_QUESTION_MS || "0");
    if (cancelAfterMs > 0) {
      const reqPromise = sendServerRequest("user-question/ask", { requestId, sessionId, questions });
      reqPromise.catch(() => {});
      await sleep(cancelAfterMs);
      questionCancelled = true;
      sendNotification("user-question.cancelled", { requestId, sessionId });
      const postCancelDelayMs = Number(process.env.FAKE_SDK_POST_CANCEL_DELAY_MS || "0");
      if (postCancelDelayMs > 0) {
        await sleep(postCancelDelayMs);
      }
    } else {
      const res = await sendServerRequest("user-question/ask", { requestId, sessionId, questions });
      questionAnswers = res;
      logEvent({ kind: "question_result", sessionId, requestId, response: res });
    }
  }

  if (process.env.FAKE_SDK_EMIT_SUBAGENT === "1") {
    const subagentId = `sub_${turnIndex + 1}`;
    const set = activeSubagents.get(sessionId) || new Set();
    set.add(subagentId);
    activeSubagents.set(sessionId, set);
    sendNotification("subagent.started", { sessionId, subagentId, role: "helper" });
    setTimeout(() => {
      set.delete(subagentId);
      sendNotification("subagent.finished", { sessionId, subagentId, status: "completed" });
    }, 60);
  }

  if (process.env.FAKE_SDK_WRITE_FILE && approvalOutcome !== "rejected" && approvalOutcome !== "cancelled") {
    const target = path.isAbsolute(process.env.FAKE_SDK_WRITE_FILE)
      ? process.env.FAKE_SDK_WRITE_FILE
      : path.join(session.cwd, process.env.FAKE_SDK_WRITE_FILE);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "written by fake sdk\n", "utf8");
  }

  let finalText = pickReplyText(promptText, imageCount, turnIndex);
  if (approvalOutcome === "rejected") {
    finalText = `Action rejected: ${finalText}`;
  }
  if (questionAnswers?.answers) {
    finalText = `${finalText} [answered:${JSON.stringify(questionAnswers.answers)}]`;
  }
  if (questionCancelled) {
    finalText = `${finalText} [question_cancelled]`;
  }

  const reasonKind = process.env.FAKE_SDK_TURN_REASON || "completed";

  sendNotification("session.event", {
    sessionId,
    event: {
      type: "assistant/message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: finalText }]
      }
    }
  });

  sendNotification("session.event", {
    sessionId,
    event: {
      type: "turn/end",
      reason: { kind: reasonKind }
    }
  });

  session.history.push({ role: "assistant", text: finalText });
  persistSession(session);
  sendNotification("session.status", { sessionId, status: "idle" });

  if (options.commandId) {
    sendNotification("session.query.completed", {
      sessionId,
      commandId: options.commandId,
      finalResponse: finalText,
      finishReason: reasonKind
    });
  }
}

function startSessionTurn(session, contentBlocks, options = {}) {
  const prev = activeTurns.get(session.sessionId) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => runTurn(session, contentBlocks, options));
  activeTurns.set(session.sessionId, next);
  return next;
}

const SLASH_COMMAND_RE = /^\/(plan|goal|compact|permission)(\s+.*)?$/i;

async function handleRequest(frame) {
  const { id, method, params = {} } = frame;
  logEvent({ kind: "request", method, params });

  const reply = (result) => writeFrame({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => writeFrame({ jsonrpc: "2.0", id, error: { code, message } });

  if (process.env.FAKE_SDK_FAIL === "1" && method !== "shutdown") {
    fail(-32001, "fake sdk forced failure");
    return;
  }

  if (method === "initialize") {
    if (initialized) {
      fail(-32600, "initialize already called on this SDK process");
      return;
    }
    initialized = true;
    initConfig = {
      cwd: params.cwd || process.cwd(),
      provider: params.provider || "deepseek-official",
      model: params.model || "deepseek-official",
      reasoningEffort: params.reasoningEffort || null,
      approvalRequests: params.approvalRequests !== false,
      capabilities: params.capabilities || {}
    };
    reply({ serverInfo: { name: "deepseek-harness-sdk-runtime", version: "0.0.1" } });
    return;
  }

  if (!initialized && method !== "shutdown") {
    fail(-32002, "SDK runtime not initialized");
    return;
  }

  if (method === "session/prompt") {
    const session = getOrCreateSession(params.sessionId);
    const messageId = `msg_${Date.now().toString(36)}_${turnCounter + 1}`;
    reply({ messageId });
    startSessionTurn(session, params.contentBlocks || []);
    return;
  }

  if (method === "session/query") {
    const session = getOrCreateSession(params.sessionId);
    const text = extractPromptText(params.contentBlocks || []);
    const match = text.match(SLASH_COMMAND_RE);
    if (match) {
      const cmdName = match[1].toLowerCase();
      const commandId = `cmd_${cmdName}_${Date.now().toString(36)}`;
      if (cmdName === "goal") {
        sendNotification("session.event", {
          sessionId: session.sessionId,
          event: { type: "goal/change", state: "active", goal: (match[2] || "").trim() }
        });
      }
      reply({
        kind: "command",
        execution: {
          commandId,
          result: { kind: "success", text: `Executed /${cmdName}` }
        }
      });
      startSessionTurn(session, params.contentBlocks || [], { commandId }).then(() => {
        if (cmdName === "goal") {
          sendNotification("session.event", {
            sessionId: session.sessionId,
            event: { type: "goal/change", state: "idle" }
          });
        }
      });
      return;
    }
    const messageId = `msg_${Date.now().toString(36)}_${turnCounter + 1}`;
    reply({ kind: "prompt", messageId });
    startSessionTurn(session, params.contentBlocks || []);
    return;
  }

  if (method === "session/resume") {
    const sessionId = params.sessionId;
    if (openSessions.has(sessionId)) {
      fail(-32602, `session "${sessionId}" is already open in this process`);
      return;
    }
    const store = loadStore();
    if (!store.sessions?.[sessionId]) {
      fail(-32602, `session "${sessionId}" not found`);
      return;
    }
    const session = getOrCreateSession(sessionId);
    persistSession(session);
    reply({});
    return;
  }

  if (method === "session/wait") {
    const sessionId = params.sessionId;
    const active = activeTurns.get(sessionId);
    if (active) {
      await active;
    }
    while ((activeSubagents.get(sessionId)?.size ?? 0) > 0) {
      await sleep(15);
    }
    reply({});
    return;
  }

  if (method === "session/working-directory/get") {
    const session = getOrCreateSession(params.sessionId);
    reply({ cwd: session.cwd });
    return;
  }

  if (method === "session/working-directory/set") {
    const session = getOrCreateSession(params.sessionId);
    session.cwd = path.resolve(session.cwd, params.path);
    persistSession(session);
    reply({ cwd: session.cwd });
    return;
  }

  if (method === "shutdown") {
    for (const promise of activeTurns.values()) {
      await promise.catch(() => {});
    }
    if (childProc && !childProc.killed) {
      try {
        childProc.kill();
      } catch {
        // ignore
      }
    }
    reply({});
    setImmediate(() => process.exit(0));
    return;
  }

  fail(-32601, `Unknown method: ${method}`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const idx = buffer.indexOf("\n");
    if (idx < 0) {
      return;
    }
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) {
      continue;
    }
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof frame.method === "string") {
      handleRequest(frame).catch((err) => {
        if (frame.id !== undefined) {
          writeFrame({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: err.message } });
        }
      });
    } else if (frame.id !== undefined && pendingServerRequests.has(frame.id)) {
      const pending = pendingServerRequests.get(frame.id);
      pendingServerRequests.delete(frame.id);
      if (frame.error) {
        pending.reject(new Error(frame.error.message || "server request failed"));
      } else {
        pending.resolve(frame.result);
      }
    }
  }
});

process.stdin.on("end", () => {
  if (childProc && !childProc.killed) {
    try {
      childProc.kill();
    } catch {
      // ignore
    }
  }
  process.exit(0);
});
