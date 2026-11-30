import { randomBytes } from "node:crypto";
import path from "node:path";

import { resolveDshHome } from "../dsh.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  isActiveJobStatus,
  readStoredJob
} from "../job-control.mjs";
import {
  ensureWorkspaceHabits,
  recordHumanDecision
} from "../habits/store.mjs";
import {
  generateJobId,
  getConfig,
  getGlobalConfig,
  listJobs,
  listSessions,
  setConfig,
  setGlobalConfig,
  upsertJob,
  upsertSession,
  writeJobFile
} from "../state.mjs";
import {
  TERMINAL_STATUSES,
  WAITING_HUMAN_EXIT_STATUS,
  appendLogBlock,
  appendLogLine,
  applyTerminalState,
  applyWaitingState,
  createJobLogFile,
  nowIso,
  readStoredJobOrNull
} from "../tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "../workspace.mjs";
import { resolveEffectiveRoute } from "../sdk/catalog.mjs";
import { DEFAULT_SDK_PROFILE, DshSdkClient, mapSdkStopReason } from "../sdk/client.mjs";
import { buildPromptContentBlocks } from "../sdk/content.mjs";
import {
  classifyApprovalRequest,
  classifyUserQuestions,
  decideGovernanceRoute,
  formatLateAnswerPrompt
} from "./governance.mjs";

const DEFAULT_WORKER_IDLE_MS = 10 * 60 * 1000;
const LATE_INTERACTION_TTL_MS = 10 * 60 * 1000;

function makeError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function makeShortId(prefix) {
  return `${prefix}_${randomBytes(4).toString("hex")}`;
}

function extractAssistantText(event) {
  const message = event?.message;
  if (!message) {
    return "";
  }
  if (typeof message.text === "string") {
    return message.text;
  }
  if (typeof message.content === "string") {
    return message.content;
  }
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part) => part && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
  }
  return "";
}

export class SessionWorkerPool {
  constructor(options = {}) {
    this.baseEnv = { ...process.env, ...(options.env || {}) };
    this.workerIdleMs = Number(options.workerIdleMs ?? this.baseEnv.DSH_WORKER_IDLE_MS ?? DEFAULT_WORKER_IDLE_MS);
    this.onEvent = options.onEvent || (() => {});
    this.isHermesConnected = options.isHermesConnected || (() => false);

    this.workers = new Map();
    this.interactions = new Map();
    this.jobWaiters = new Map();
    this.sessionGovernanceOverrides = new Map();
    this.jobToSession = new Map();
  }

  get activeSessionCount() {
    let count = 0;
    for (const worker of this.workers.values()) {
      if (worker.state === "running" || worker.state === "waiting_human" || worker.activeGoal) {
        count += 1;
      }
    }
    return count;
  }

  get pendingInteractionCount() {
    let count = 0;
    for (const item of this.interactions.values()) {
      if (item.status === "pending" || item.status === "delegated_hermes") {
        count += 1;
      }
    }
    return count;
  }

  #resolveGovernanceMode(workspaceRoot, sessionId, explicitMode) {
    if (explicitMode === "supervised" || explicitMode === "delegated") {
      return explicitMode;
    }
    if (sessionId && this.sessionGovernanceOverrides.has(sessionId)) {
      return this.sessionGovernanceOverrides.get(sessionId);
    }
    const wsConfig = getConfig(workspaceRoot, this.baseEnv);
    if (wsConfig.governanceModeExplicit && (wsConfig.governanceMode === "supervised" || wsConfig.governanceMode === "delegated")) {
      return wsConfig.governanceMode;
    }
    const globalCfg = getGlobalConfig(this.baseEnv);
    if (globalCfg.governanceMode === "supervised" || globalCfg.governanceMode === "delegated") {
      return globalCfg.governanceMode;
    }
    return wsConfig.governanceMode === "delegated" ? "delegated" : "supervised";
  }

  setGovernanceMode({ cwd, governanceMode, scope = "workspace", sessionId = null }) {
    if (governanceMode !== "supervised" && governanceMode !== "delegated") {
      throw makeError(`Invalid governance mode "${governanceMode}". Expected supervised or delegated.`, 400);
    }
    if (scope === "global") {
      setGlobalConfig("governanceMode", governanceMode, this.baseEnv);
      for (const worker of this.workers.values()) {
        if (!this.sessionGovernanceOverrides.has(worker.sessionId)) {
          const wsCfg = getConfig(worker.workspaceRoot, this.baseEnv);
          if (!wsCfg.governanceModeExplicit) {
            worker.governanceMode = governanceMode;
          }
        }
      }
      return { scope: "global", governanceMode };
    }
    const workspaceRoot = resolveWorkspaceRoot(cwd || process.cwd());
    if (scope === "session" && sessionId) {
      this.sessionGovernanceOverrides.set(sessionId, governanceMode);
      upsertSession(workspaceRoot, { sessionId, governanceMode }, this.baseEnv);
      const worker = this.workers.get(sessionId);
      if (worker) {
        worker.governanceMode = governanceMode;
      }
      return { scope: "session", sessionId, governanceMode };
    }
    setConfig(workspaceRoot, "governanceMode", governanceMode, this.baseEnv);
    setConfig(workspaceRoot, "governanceModeExplicit", true, this.baseEnv);
    for (const worker of this.workers.values()) {
      if (worker.workspaceRoot === workspaceRoot && !this.sessionGovernanceOverrides.has(worker.sessionId)) {
        worker.governanceMode = governanceMode;
      }
    }
    return { scope: "workspace", workspaceRoot, governanceMode };
  }

  getGovernanceMode({ cwd, sessionId = null }) {
    const workspaceRoot = resolveWorkspaceRoot(cwd || process.cwd());
    const wsCfg = getConfig(workspaceRoot, this.baseEnv);
    const globalCfg = getGlobalConfig(this.baseEnv);
    return {
      workspaceRoot,
      sessionId,
      governanceMode: this.#resolveGovernanceMode(workspaceRoot, sessionId, null),
      workspaceDefault: wsCfg.governanceModeExplicit ? wsCfg.governanceMode : null,
      globalDefault: globalCfg.governanceMode || null,
      sessionOverride: sessionId ? this.sessionGovernanceOverrides.get(sessionId) ?? null : null
    };
  }

  #notifyJobWaiters(jobId, snapshot) {
    const list = this.jobWaiters.get(jobId);
    if (!list || list.length === 0) {
      return;
    }
    this.jobWaiters.delete(jobId);
    for (const waiter of list) {
      if (waiter.timer) {
        clearTimeout(waiter.timer);
      }
      waiter.resolve(snapshot);
    }
  }

  waitForJobChange(workspaceRoot, jobId, timeoutMs = 300000) {
    const stored = readStoredJobOrNull(workspaceRoot, jobId, this.baseEnv);
    if (stored && (TERMINAL_STATUSES.has(stored.status) || stored.status === "waiting_human")) {
      return Promise.resolve(stored);
    }
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const arr = this.jobWaiters.get(jobId);
          if (arr) {
            const idx = arr.indexOf(waiter);
            if (idx >= 0) {
              arr.splice(idx, 1);
            }
          }
          resolve(readStoredJobOrNull(workspaceRoot, jobId, this.baseEnv));
        }, timeoutMs);
      }
      const list = this.jobWaiters.get(jobId) || [];
      list.push(waiter);
      this.jobWaiters.set(jobId, list);
    });
  }

  #scheduleWorkerIdleRecycle(worker) {
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    if (!Number.isFinite(this.workerIdleMs) || this.workerIdleMs <= 0) {
      return;
    }
    worker.idleTimer = setTimeout(async () => {
      if (
        worker.state === "idle" &&
        !worker.activeGoal &&
        this.workers.get(worker.sessionId) === worker
      ) {
        this.workers.delete(worker.sessionId);
        await worker.client.shutdown().catch(() => {});
      }
    }, this.workerIdleMs);
  }

  #clearWorkerIdleRecycle(worker) {
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
  }

  #getPendingForJob(jobId) {
    const list = [];
    for (const item of this.interactions.values()) {
      if (item.jobId === jobId && (item.status === "pending" || item.status === "delegated_hermes")) {
        list.push(this.#publicInteraction(item));
      }
    }
    return list;
  }

  #publicInteraction(item) {
    return {
      interactionId: item.interactionId,
      kind: item.kind,
      status: item.status,
      sessionId: item.sessionId,
      jobId: item.jobId,
      workspaceRoot: item.workspaceRoot,
      toolName: item.toolName ?? null,
      args: item.args ?? null,
      reason: item.reason ?? null,
      questions: item.questions ?? null,
      classification: item.classification ?? null,
      governanceMode: item.governanceMode,
      readOnly: Boolean(item.readOnly),
      createdAt: item.createdAt
    };
  }

  getInteraction(interactionId) {
    const item = this.interactions.get(interactionId);
    return item ? this.#publicInteraction(item) : null;
  }

  listPendingInteractions(cwd = null) {
    const targetRoot = cwd ? resolveWorkspaceRoot(cwd) : null;
    const items = [];
    for (const item of this.interactions.values()) {
      if (item.status !== "pending" && item.status !== "delegated_hermes") {
        continue;
      }
      if (targetRoot && item.workspaceRoot !== targetRoot) {
        continue;
      }
      items.push(this.#publicInteraction(item));
    }
    return items;
  }

  degradeInteractionToHuman(interactionId, reason = "Hermes delegate unavailable") {
    const item = this.interactions.get(interactionId);
    if (!item || item.status !== "delegated_hermes") {
      return { degraded: false, interaction: item ? this.#publicInteraction(item) : null };
    }
    item.status = "pending";
    const worker = this.workers.get(item.sessionId);
    if (worker) {
      worker.state = "waiting_human";
      appendLogLine(worker.logFile, `Interaction ${interactionId} degraded to waiting_human: ${reason}`);
    }
    const pendingList = this.#getPendingForJob(item.jobId);
    const waiting = applyWaitingState(
      item.workspaceRoot,
      item.jobId,
      {
        sessionId: item.sessionId,
        pendingInteractions: pendingList,
        summary: `Waiting for human response (${item.kind})`
      },
      this.baseEnv
    );
    if (waiting.applied) {
      this.#notifyJobWaiters(item.jobId, waiting.job);
    }
    this.onEvent("interaction.waiting_human", this.#publicInteraction(item));
    return { degraded: true, interaction: this.#publicInteraction(item) };
  }

  onHermesDisconnected() {
    for (const item of this.interactions.values()) {
      if (item.status === "delegated_hermes") {
        this.degradeInteractionToHuman(item.interactionId, "Hermes SSE disconnected");
      }
    }
  }

  async #handleApprovalRequest(worker, params) {
    const callId = params.callId ?? null;
    const cached = callId ? worker.toolCalls.get(callId) : null;
    const toolName = params.toolName || cached?.toolName || "unknown";
    const args = cached?.args ?? params.args ?? null;
    const habits = ensureWorkspaceHabits(worker.workspaceRoot, { env: this.baseEnv });
    const allowedScripts = Object.keys(habits.conventions?.scripts ?? {});

    const classification = classifyApprovalRequest({
      toolName,
      args,
      reason: params.reason ?? null,
      sessionCwd: worker.cwd,
      allowedScripts
    });

    if (worker.nonInteractive) {
      if (worker.readOnly && classification.isWriteOrMutating) {
        appendLogLine(worker.logFile, `Non-interactive read-only gate rejected ${toolName}: ${classification.reason}`);
        return { outcome: "rejected" };
      }
      if (classification.risk === "low") {
        return { outcome: "allowed-once" };
      }
      return { outcome: "rejected" };
    }

    const decision = decideGovernanceRoute({
      kind: "approval",
      readOnly: worker.readOnly,
      governanceMode: worker.governanceMode,
      classification,
      hermesConnected: this.isHermesConnected()
    });

    if (decision.disposition === "auto_allow") {
      appendLogLine(worker.logFile, `Auto-allowed ${toolName}: ${decision.reason}`);
      return { outcome: "allowed-once" };
    }
    if (decision.disposition === "auto_reject") {
      appendLogLine(worker.logFile, `Auto-rejected ${toolName}: ${decision.reason}`);
      return { outcome: "rejected" };
    }

    const interactionId = makeShortId("apr");
    const summary = `${toolName}${args ? ` ${JSON.stringify(args).slice(0, 120)}` : ""}`;
    const item = {
      interactionId,
      kind: "approval",
      status: decision.disposition === "delegate_hermes" ? "delegated_hermes" : "pending",
      sessionId: worker.sessionId,
      jobId: worker.activeJobId,
      workspaceRoot: worker.workspaceRoot,
      toolName,
      args,
      reason: params.reason ?? classification.reason,
      summary,
      classification,
      governanceMode: worker.governanceMode,
      readOnly: worker.readOnly,
      createdAt: nowIso(),
      resolveFn: null
    };

    return new Promise((resolve) => {
      item.resolveFn = resolve;
      this.interactions.set(interactionId, item);

      if (item.status === "delegated_hermes") {
        appendLogLine(worker.logFile, `Delegated approval ${interactionId} (${toolName}) to Hermes.`);
        this.onEvent("interaction.delegate_hermes", this.#publicInteraction(item));
      } else {
        worker.state = "waiting_human";
        appendLogLine(worker.logFile, `Waiting for human approval ${interactionId} (${toolName}): ${classification.reason}`);
        const waiting = applyWaitingState(
          worker.workspaceRoot,
          worker.activeJobId,
          {
            sessionId: worker.sessionId,
            pendingInteractions: this.#getPendingForJob(worker.activeJobId),
            summary: `Waiting for approval: ${toolName}`,
            logFile: worker.logFile
          },
          this.baseEnv
        );
        if (waiting.applied) {
          this.#notifyJobWaiters(worker.activeJobId, waiting.job);
        }
        this.onEvent("interaction.waiting_human", this.#publicInteraction(item));
      }
    });
  }

  async #handleUserQuestion(worker, params) {
    const questions = Array.isArray(params.questions) ? params.questions : [];
    const requestId = params.requestId || makeShortId("qreq");

    if (worker.nonInteractive) {
      appendLogLine(worker.logFile, `Non-interactive mode cancelled user-question ${requestId}.`);
      return { cancelled: true };
    }

    const classification = classifyUserQuestions(questions);
    const decision = decideGovernanceRoute({
      kind: "question",
      readOnly: worker.readOnly,
      governanceMode: worker.governanceMode,
      classification,
      hermesConnected: this.isHermesConnected()
    });

    const interactionId = makeShortId("qst");
    const summary = questions.map((q) => q.question || q.id).join("; ").slice(0, 180);
    const item = {
      interactionId,
      requestId,
      kind: "question",
      status: decision.disposition === "delegate_hermes" ? "delegated_hermes" : "pending",
      sessionId: worker.sessionId,
      jobId: worker.activeJobId,
      workspaceRoot: worker.workspaceRoot,
      questions,
      summary,
      classification,
      governanceMode: worker.governanceMode,
      readOnly: worker.readOnly,
      createdAt: nowIso(),
      resolveFn: null
    };

    return new Promise((resolve) => {
      item.resolveFn = resolve;
      this.interactions.set(interactionId, item);

      if (item.status === "delegated_hermes") {
        appendLogLine(worker.logFile, `Delegated question ${interactionId} to Hermes.`);
        this.onEvent("interaction.delegate_hermes", this.#publicInteraction(item));
      } else {
        worker.state = "waiting_human";
        appendLogLine(worker.logFile, `Waiting for human answer ${interactionId}: ${summary}`);
        const waiting = applyWaitingState(
          worker.workspaceRoot,
          worker.activeJobId,
          {
            sessionId: worker.sessionId,
            pendingInteractions: this.#getPendingForJob(worker.activeJobId),
            summary: `Waiting for answer: ${summary}`,
            logFile: worker.logFile
          },
          this.baseEnv
        );
        if (waiting.applied) {
          this.#notifyJobWaiters(worker.activeJobId, waiting.job);
        }
        this.onEvent("interaction.waiting_human", this.#publicInteraction(item));
      }
    });
  }

  #handleNotification(worker, method, params) {
    if (method === "session.event") {
      const event = params?.event || {};
      if (event.type === "tool/call" && event.callId) {
        worker.toolCalls.set(event.callId, {
          toolName: event.toolName || event.name || "unknown",
          args: event.args ?? event.input ?? null
        });
      } else if (event.type === "assistant/message") {
        const text = extractAssistantText(event);
        if (text) {
          worker.assistantChunks.push(text);
        }
      } else if (event.type === "turn/end") {
        worker.lastTurnReason = event.reason?.kind || "completed";
      } else if (event.type === "goal/change") {
        worker.activeGoal = event.state === "active";
      }
      return;
    }

    if (method === "session.query.completed") {
      if (typeof params?.finalResponse === "string" && params.finalResponse && worker.assistantChunks.length === 0) {
        worker.assistantChunks.push(params.finalResponse);
      }
      if (params?.finishReason) {
        worker.lastTurnReason = params.finishReason;
      }
      return;
    }

    if (method === "subagent.started" && params?.subagentId) {
      worker.subagents.add(params.subagentId);
      appendLogLine(worker.logFile, `Subagent started: ${params.subagentId}`);
      return;
    }

    if (method === "subagent.finished" && params?.subagentId) {
      worker.subagents.delete(params.subagentId);
      appendLogLine(worker.logFile, `Subagent finished: ${params.subagentId}`);
      return;
    }

    if (method === "user-question.cancelled") {
      const reqId = params?.requestId;
      let anyCancelled = false;
      for (const item of this.interactions.values()) {
        if (
          item.kind === "question" &&
          item.sessionId === worker.sessionId &&
          (item.requestId === reqId || !reqId) &&
          (item.status === "pending" || item.status === "delegated_hermes")
        ) {
          anyCancelled = true;
          item.status = "timed_out_cancelled";
          item.cancelledAt = Date.now();
          if (item.resolveFn) {
            const fn = item.resolveFn;
            item.resolveFn = null;
            fn({ cancelled: true });
          }
          appendLogLine(worker.logFile, `Question ${item.interactionId} timed out on DSH; retaining for late answer.`);
          setTimeout(() => {
            if (this.interactions.get(item.interactionId)?.status === "timed_out_cancelled") {
              this.interactions.delete(item.interactionId);
            }
          }, LATE_INTERACTION_TTL_MS).unref?.();
        }
      }
      // Restore worker state from waiting_human back to running once DSH cancelled the timed question
      if (anyCancelled && worker.state === "waiting_human") {
        worker.state = "running";
      }
    }
  }

  async #spawnWorker({ sessionId, workspaceRoot, cwd, route, env, resumeExisting, profile }) {
    const effectiveProfile = profile || DEFAULT_SDK_PROFILE;
    const worker = {
      sessionId,
      workspaceRoot,
      cwd,
      provider: route.provider,
      model: route.model,
      reasoningEffort: route.reasoningEffort ?? null,
      dshProfile: effectiveProfile,
      state: "spawning",
      activeGoal: false,
      activeJobId: null,
      queuedJobIds: new Set(),
      turnQueue: Promise.resolve(),
      logFile: null,
      readOnly: false,
      governanceMode: "supervised",
      nonInteractive: false,
      toolCalls: new Map(),
      subagents: new Set(),
      assistantChunks: [],
      lastTurnReason: null,
      idleTimer: null,
      client: null,
      env
    };

    const client = DshSdkClient.start({
      cwd,
      env,
      profile: effectiveProfile,
      onApprovalRequest: (params) => this.#handleApprovalRequest(worker, params),
      onUserQuestion: (params) => this.#handleUserQuestion(worker, params),
      onNotification: (method, params) => this.#handleNotification(worker, method, params)
    });
    worker.client = client;

    await client.initialize({
      cwd,
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      approvalRequests: true,
      capabilities: { userQuestions: true }
    });

    if (resumeExisting) {
      await client.resume({ sessionId });
    }

    worker.state = "idle";
    this.workers.set(sessionId, worker);
    upsertSession(
      workspaceRoot,
      {
        sessionId,
        cwd,
        provider: route.provider,
        model: route.model,
        reasoningEffort: route.reasoningEffort ?? null,
        dshHome: resolveDshHome(env),
        dshProfile: effectiveProfile,
        status: "idle"
      },
      this.baseEnv
    );
    return worker;
  }

  async runSession(params = {}) {
    const cwd = path.resolve(params.cwd || process.cwd());
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    const mergedEnv = { ...this.baseEnv, ...(params.env || {}) };
    ensureWorkspaceHabits(workspaceRoot, { env: mergedEnv });

    const requestedSessionId = typeof params.sessionId === "string" && params.sessionId.trim()
      ? params.sessionId.trim()
      : null;
    const sessionId = requestedSessionId || makeShortId("ses");
    const route = await resolveEffectiveRoute({
      cwd: workspaceRoot,
      model: params.model,
      provider: params.provider,
      effort: params.effort,
      env: mergedEnv
    });
    const dshProfile = String(params.dshProfile || mergedEnv.DSH_CODEX_PROFILE || DEFAULT_SDK_PROFILE).trim() || DEFAULT_SDK_PROFILE;

    let worker = this.workers.get(sessionId) || null;
    let isFollowup = false;

    if (worker && worker.client.exitCode !== null) {
      this.workers.delete(sessionId);
      worker = null;
    }

    if (worker) {
      if (worker.state === "waiting_human") {
        throw makeError(
          `Session "${sessionId}" is waiting for human interaction. Use respond or cancel before sending new input.`,
          409
        );
      }
      const routeChanged =
        (params.model && worker.model !== route.model) ||
        (params.provider && worker.provider !== route.provider) ||
        (params.effort && worker.reasoningEffort !== (route.reasoningEffort ?? null));

      if (worker.state === "running") {
        if (!params.followup) {
          throw makeError(
            `Session "${sessionId}" is already running. Pass followup: true to append a follow-up message.`,
            409
          );
        }
        if (routeChanged) {
          throw makeError(
            `Cannot switch model while session "${sessionId}" is actively running.`,
            409
          );
        }
        isFollowup = true;
      } else if (worker.state === "idle" && routeChanged) {
        this.#clearWorkerIdleRecycle(worker);
        this.workers.delete(sessionId);
        await worker.client.shutdown().catch(() => {});
        worker = await this.#spawnWorker({
          sessionId,
          workspaceRoot,
          cwd: worker.cwd,
          route,
          env: mergedEnv,
          resumeExisting: true,
          profile: dshProfile
        });
      }
    } else {
      const shouldResume =
        Boolean(params.resume) ||
        (Boolean(requestedSessionId) && listSessions(workspaceRoot, this.baseEnv).some((s) => s.sessionId === requestedSessionId));
      try {
        worker = await this.#spawnWorker({
          sessionId,
          workspaceRoot,
          cwd,
          route,
          env: mergedEnv,
          resumeExisting: shouldResume,
          profile: dshProfile
        });
      } catch (error) {
        if (shouldResume && !params.resume) {
          worker = await this.#spawnWorker({
            sessionId,
            workspaceRoot,
            cwd,
            route,
            env: mergedEnv,
            resumeExisting: false,
            profile: dshProfile
          });
        } else {
          throw error;
        }
      }
    }

    const contentBlocks = buildPromptContentBlocks(
      { text: params.prompt || "", images: params.images || [] },
      worker.cwd
    );
    if (contentBlocks.length === 0) {
      throw makeError("A non-empty prompt or at least one image is required.", 400);
    }

    const ephemeral = Boolean(params.ephemeral);
    const jobId = ephemeral ? null : generateJobId(params.kind || "task");
    const logFile = ephemeral ? null : createJobLogFile(workspaceRoot, jobId, params.title || "DSH Task", this.baseEnv);
    const readOnly = Boolean(params.readOnly);
    const governanceMode = this.#resolveGovernanceMode(workspaceRoot, sessionId, params.governanceMode);
    const nonInteractive = Boolean(params.nonInteractive);

    if (!ephemeral) {
      const jobRecord = {
        id: jobId,
        kind: params.kind || "task",
        title: params.title || "DSH Task",
        status: isFollowup ? "queued" : "running",
        phase: isFollowup ? "queued" : "running",
        workspaceRoot,
        cwd: worker.cwd,
        sessionId,
        provider: worker.provider,
        model: worker.model,
        reasoningEffort: worker.reasoningEffort,
        write: !readOnly,
        readOnly,
        governanceMode,
        resumable: params.resumable !== false,
        dshHome: resolveDshHome(mergedEnv),
        dshProfile: worker.dshProfile,
        pid: process.pid,
        runtimePid: worker.client.identity.pid,
        logFile,
        startedAt: nowIso(),
        createdAt: nowIso(),
        updatedAt: nowIso()
      };

      writeJobFile(workspaceRoot, jobId, jobRecord, this.baseEnv);
      upsertJob(workspaceRoot, jobRecord, this.baseEnv);
      this.jobToSession.set(jobId, sessionId);
      worker.queuedJobIds.add(jobId);
    }

    this.#clearWorkerIdleRecycle(worker);

    if (ephemeral) {
      worker.readOnly = readOnly;
      worker.governanceMode = governanceMode;
      worker.nonInteractive = nonInteractive;
      worker.activeJobId = null;
      worker.logFile = null;
      worker.assistantChunks = [];
      worker.lastTurnReason = null;
      worker.toolCalls.clear();
      worker.state = "running";
      try {
        await worker.client.query({ sessionId, contentBlocks });
        await worker.client.wait({ sessionId });
        const rawReason = worker.lastTurnReason || "completed";
        const mapped = mapSdkStopReason(rawReason, { maxTokensAsSuccess: Boolean(params.maxTokensAsSuccess) });
        const finalResponse = worker.assistantChunks.join("\n").trim();
        return {
          jobId: null,
          sessionId,
          status: mapped.exitStatus === 0 ? "completed" : "failed",
          provider: worker.provider,
          model: worker.model,
          stopReason: mapped.stopReason,
          sdkStopReason: mapped.sdkStopReason,
          finalResponse,
          exitStatus: mapped.exitStatus,
          errorMessage: null
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return {
          jobId: null,
          sessionId,
          status: "failed",
          provider: worker.provider,
          model: worker.model,
          stopReason: "error",
          sdkStopReason: "error",
          finalResponse: "",
          exitStatus: 1,
          errorMessage
        };
      } finally {
        this.workers.delete(sessionId);
        await worker.client.shutdown().catch(() => worker.client.terminate().catch(() => {}));
      }
    }

    worker.state = "running";
    upsertSession(workspaceRoot, { sessionId, status: "running", lastJobId: jobId }, this.baseEnv);

    // Serialize turns on the same worker so follow-up jobs never clobber each other's chunks or activeJobId
    const executeTurn = async () => {
      const existingBeforeStart = readStoredJobOrNull(workspaceRoot, jobId, this.baseEnv);
      if (existingBeforeStart && TERMINAL_STATUSES.has(existingBeforeStart.status)) {
        worker.queuedJobIds.delete(jobId);
        return;
      }

      worker.readOnly = readOnly;
      worker.governanceMode = governanceMode;
      worker.nonInteractive = nonInteractive;
      worker.activeJobId = jobId;
      worker.logFile = logFile;
      worker.assistantChunks = [];
      worker.lastTurnReason = null;
      worker.toolCalls.clear();
      worker.state = "running";

      try {
        if (isFollowup) {
          await worker.client.prompt({ sessionId, contentBlocks });
        } else {
          await worker.client.query({ sessionId, contentBlocks });
        }
        await worker.client.wait({ sessionId });

        const rawReason = worker.lastTurnReason || "completed";
        const mapped = mapSdkStopReason(rawReason, { maxTokensAsSuccess: Boolean(params.maxTokensAsSuccess) });
        const finalResponse = worker.assistantChunks.join("\n").trim();
        const status = mapped.exitStatus === 0 ? "completed" : "failed";
        const completedAt = nowIso();
        const payload = {
          jobId,
          status,
          sessionId,
          provider: worker.provider,
          model: worker.model,
          reasoningEffort: worker.reasoningEffort,
          stopReason: mapped.stopReason,
          sdkStopReason: mapped.sdkStopReason,
          finalResponse,
          exitStatus: mapped.exitStatus,
          rendered: finalResponse
        };

        const settled = applyTerminalState(
          workspaceRoot,
          jobId,
          {
            status,
            phase: status === "completed" ? "done" : "failed",
            sessionId,
            summary: finalResponse.slice(0, 200) || `Finished (${mapped.sdkStopReason})`,
            stopReason: mapped.stopReason,
            sdkStopReason: mapped.sdkStopReason,
            exitStatus: mapped.exitStatus,
            completedAt,
            result: payload
          },
          this.baseEnv
        );
        if (settled.applied) {
          appendLogBlock(logFile, "Final output", finalResponse);
          this.onEvent(status === "completed" ? "job.completed" : "job.failed", {
            jobId,
            sessionId,
            workspaceRoot,
            status,
            stopReason: mapped.stopReason,
            sdkStopReason: mapped.sdkStopReason,
            summary: settled.job.summary
          });
        }
        this.#notifyJobWaiters(jobId, settled.job);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const settled = applyTerminalState(
          workspaceRoot,
          jobId,
          {
            status: "failed",
            phase: "failed",
            sessionId,
            errorMessage,
            stopReason: "error",
            sdkStopReason: "error",
            exitStatus: 1,
            completedAt: nowIso()
          },
          this.baseEnv
        );
        if (settled.applied) {
          appendLogBlock(logFile, "Failure", errorMessage);
          this.onEvent("job.failed", {
            jobId,
            sessionId,
            workspaceRoot,
            status: "failed",
            errorMessage
          });
        }
        this.#notifyJobWaiters(jobId, settled.job);
      } finally {
        worker.queuedJobIds.delete(jobId);
        if (this.workers.get(sessionId) === worker && worker.activeJobId === jobId && worker.queuedJobIds.size === 0) {
          worker.state = "idle";
          worker.activeJobId = null;
          upsertSession(workspaceRoot, { sessionId, status: "idle" }, this.baseEnv);
          this.#scheduleWorkerIdleRecycle(worker);
        }
      }
    };

    worker.turnQueue = worker.turnQueue.catch(() => {}).then(executeTurn);

    if (!params.wait) {
      return {
        jobId,
        sessionId,
        status: "running",
        provider: worker.provider,
        model: worker.model,
        governanceMode,
        readOnly
      };
    }

    const timeoutMs = Number(params.timeoutMs ?? (params.timeoutSec ? params.timeoutSec * 1000 : 300000));
    const settledJob = await this.waitForJobChange(workspaceRoot, jobId, timeoutMs);
    if (!settledJob) {
      return { jobId, sessionId, status: "running" };
    }
    if (settledJob.status === "waiting_human") {
      return {
        jobId,
        sessionId,
        status: "waiting_human",
        exitStatus: WAITING_HUMAN_EXIT_STATUS,
        pendingInteractions: settledJob.pendingInteractions ?? this.#getPendingForJob(jobId),
        summary: settledJob.summary ?? null
      };
    }
    return {
      jobId,
      sessionId,
      status: settledJob.status,
      provider: worker.provider,
      model: worker.model,
      stopReason: settledJob.stopReason ?? null,
      sdkStopReason: settledJob.sdkStopReason ?? null,
      finalResponse: settledJob.result?.finalResponse ?? "",
      exitStatus: settledJob.exitStatus ?? (settledJob.status === "completed" ? 0 : 1),
      errorMessage: settledJob.errorMessage ?? null
    };
  }

  async respondInteraction(interactionId, payload = {}) {
    const item = this.interactions.get(interactionId);
    if (!item) {
      throw makeError(`Interaction "${interactionId}" not found or already resolved.`, 404);
    }

    const resolvedBy = payload.resolvedBy === "hermes" ? "hermes" : "human";
    const rationale = typeof payload.rationale === "string" && payload.rationale.trim() ? payload.rationale.trim() : null;

    if (item.status === "timed_out_cancelled") {
      const answers = Array.isArray(payload.answers) ? payload.answers : [];
      const latePrompt = formatLateAnswerPrompt(item.questions || [], { answers, rationale });
      const worker = this.workers.get(item.sessionId);
      const needsFollowup = Boolean(worker && worker.state === "running");

      // Preserve readOnly & governanceMode from the original interaction; only delete after delivery succeeds
      const runResult = await this.runSession({
        cwd: item.workspaceRoot,
        sessionId: item.sessionId,
        prompt: latePrompt,
        readOnly: Boolean(item.readOnly),
        governanceMode: item.governanceMode,
        followup: needsFollowup,
        wait: Boolean(payload.wait),
        timeoutMs: payload.timeoutMs
      });

      this.interactions.delete(interactionId);
      if (resolvedBy === "human") {
        recordHumanDecision(
          item.workspaceRoot,
          {
            interactionId,
            kind: item.kind,
            summary: item.summary,
            outcome: JSON.stringify(answers),
            rationale
          },
          { env: this.baseEnv }
        );
        if (rationale) {
          this.onEvent("interaction.resolved", {
            interactionId,
            resolvedBy: "human",
            workspaceRoot: item.workspaceRoot,
            rationale,
            summary: item.summary,
            outcome: JSON.stringify(answers)
          });
        }
      }

      const job = readStoredJobOrNull(item.workspaceRoot, runResult.jobId, this.baseEnv);
      return {
        ok: true,
        delivery: "continued_via_prompt",
        interactionId,
        sessionId: item.sessionId,
        job: job || runResult
      };
    }

    if (item.status !== "pending" && item.status !== "delegated_hermes") {
      throw makeError(`Interaction "${interactionId}" is already ${item.status}.`, 409);
    }

    let rpcResponse;
    let outcomeLabel;
    if (item.kind === "approval") {
      const outcome =
        payload.outcome === "allowed-once" || payload.outcome === "rejected" || payload.outcome === "cancelled"
          ? payload.outcome
          : "rejected";
      rpcResponse = { outcome };
      outcomeLabel = outcome;
    } else {
      if (payload.cancelled === true) {
        rpcResponse = { cancelled: true };
        outcomeLabel = "cancelled";
      } else {
        const answers = Array.isArray(payload.answers) ? payload.answers : [];
        rpcResponse = { answers };
        outcomeLabel = JSON.stringify(answers);
      }
    }

    item.status = "resolved";
    const resolveFn = item.resolveFn;
    item.resolveFn = null;
    this.interactions.delete(interactionId);

    const worker = this.workers.get(item.sessionId);
    if (worker) {
      worker.state = "running";
      appendLogLine(
        worker.logFile,
        `Interaction ${interactionId} resolved by ${resolvedBy}: ${outcomeLabel}${rationale ? ` (${rationale})` : ""}`
      );
    }

    const storedJob = readStoredJobOrNull(item.workspaceRoot, item.jobId, this.baseEnv);
    if (storedJob && !TERMINAL_STATUSES.has(storedJob.status)) {
      const nextPending = this.#getPendingForJob(item.jobId);
      const nextJob = {
        ...storedJob,
        status: "running",
        phase: "running",
        pendingInteractions: nextPending,
        pendingInteractionIds: nextPending.map((p) => p.interactionId),
        updatedAt: nowIso()
      };
      writeJobFile(item.workspaceRoot, item.jobId, nextJob, this.baseEnv);
      upsertJob(
        item.workspaceRoot,
        {
          id: item.jobId,
          status: "running",
          phase: "running",
          pendingInteractionIds: nextJob.pendingInteractionIds
        },
        this.baseEnv
      );
    }

    if (resolvedBy === "human") {
      recordHumanDecision(
        item.workspaceRoot,
        {
          interactionId,
          kind: item.kind,
          summary: item.summary,
          outcome: outcomeLabel,
          rationale
        },
        { env: this.baseEnv }
      );
      if (rationale) {
        this.onEvent("interaction.resolved", {
          interactionId,
          resolvedBy: "human",
          workspaceRoot: item.workspaceRoot,
          rationale,
          summary: item.summary,
          outcome: outcomeLabel
        });
      }
    }

    resolveFn?.(rpcResponse);

    if (payload.wait) {
      const timeoutMs = Number(payload.timeoutMs ?? (payload.timeoutSec ? payload.timeoutSec * 1000 : 300000));
      const settledJob = await this.waitForJobChange(item.workspaceRoot, item.jobId, timeoutMs);
      return {
        ok: true,
        delivery: "direct",
        interactionId,
        sessionId: item.sessionId,
        job: settledJob
      };
    }

    return {
      ok: true,
      delivery: "direct",
      interactionId,
      sessionId: item.sessionId,
      job: readStoredJobOrNull(item.workspaceRoot, item.jobId, this.baseEnv)
    };
  }

  async cancelJob(cwd, jobId) {
    const workspaceRoot = resolveWorkspaceRoot(cwd || process.cwd());
    const stored = readStoredJob(workspaceRoot, jobId, this.baseEnv);
    if (!stored) {
      throw makeError(`No job found for "${jobId}".`, 404);
    }
    if (TERMINAL_STATUSES.has(stored.status)) {
      throw makeError(`No active job found for "${jobId}". It already finished as ${stored.status}.`, 409);
    }

    const sessionId = stored.sessionId || this.jobToSession.get(jobId) || null;
    const cancelledAt = nowIso();
    const settled = applyTerminalState(
      workspaceRoot,
      jobId,
      {
        status: "cancelled",
        phase: "cancelled",
        sessionId,
        summary: "Cancelled by user",
        stopReason: "cancelled",
        sdkStopReason: "cancelled",
        exitStatus: 1,
        completedAt: cancelledAt
      },
      this.baseEnv
    );

    // Also mark any queued follow-up jobs on the same terminated session as cancelled instead of failed
    const worker = sessionId ? this.workers.get(sessionId) : null;
    if (worker) {
      for (const queuedId of worker.queuedJobIds) {
        if (queuedId !== jobId) {
          const qSettled = applyTerminalState(
            workspaceRoot,
            queuedId,
            {
              status: "cancelled",
              phase: "cancelled",
              sessionId,
              summary: "Cancelled with session",
              stopReason: "cancelled",
              sdkStopReason: "cancelled",
              exitStatus: 1,
              completedAt: cancelledAt
            },
            this.baseEnv
          );
          this.#notifyJobWaiters(queuedId, qSettled.job);
        }
      }
      worker.queuedJobIds.clear();
    }

    for (const [id, item] of this.interactions.entries()) {
      if (item.jobId === jobId || (sessionId && item.sessionId === sessionId)) {
        item.status = "cancelled";
        const fn = item.resolveFn;
        item.resolveFn = null;
        this.interactions.delete(id);
        if (item.kind === "approval") {
          fn?.({ outcome: "cancelled" });
        } else {
          fn?.({ cancelled: true });
        }
      }
    }

    let termination = { exited: true, method: "no-worker" };
    if (sessionId && this.workers.has(sessionId)) {
      const targetWorker = this.workers.get(sessionId);
      this.#clearWorkerIdleRecycle(targetWorker);
      this.workers.delete(sessionId);
      targetWorker.state = "terminated";
      termination = await targetWorker.client.terminate();
      upsertSession(workspaceRoot, { sessionId, status: "cancelled" }, this.baseEnv);
    }

    this.#notifyJobWaiters(jobId, settled.job);
    return {
      jobId,
      sessionId,
      status: settled.job.status,
      termination
    };
  }

  async manageSession(sessionId, payload = {}) {
    const workspaceRoot = resolveWorkspaceRoot(payload.cwd || process.cwd());
    const action = String(payload.action || "").trim().toLowerCase();
    const worker = this.workers.get(sessionId) || null;

    if (action === "get") {
      const persisted = listSessions(workspaceRoot, this.baseEnv).find((s) => s.sessionId === sessionId) || null;
      return {
        sessionId,
        active: Boolean(worker),
        state: worker?.state ?? persisted?.status ?? "unknown",
        cwd: worker?.cwd ?? persisted?.cwd ?? workspaceRoot,
        provider: worker?.provider ?? persisted?.provider ?? null,
        model: worker?.model ?? persisted?.model ?? null,
        governanceMode: this.#resolveGovernanceMode(workspaceRoot, sessionId, null),
        activeSubagents: worker ? [...worker.subagents] : [],
        pendingInteractions: this.listPendingInteractions(workspaceRoot).filter((i) => i.sessionId === sessionId)
      };
    }

    if (action === "set_governance") {
      return this.setGovernanceMode({
        cwd: workspaceRoot,
        governanceMode: payload.governanceMode,
        scope: payload.scope || "session",
        sessionId
      });
    }

    if (action === "set_cwd") {
      if (!payload.targetPath) {
        throw makeError("set_cwd requires targetPath.", 400);
      }
      if (!worker) {
        throw makeError(`Session "${sessionId}" has no active worker. Resume it first.`, 404);
      }
      const res = await worker.client.setWorkingDirectory(sessionId, payload.targetPath);
      worker.cwd = res.cwd;
      upsertSession(workspaceRoot, { sessionId, cwd: res.cwd }, this.baseEnv);
      return { sessionId, cwd: res.cwd };
    }

    if (action === "resume") {
      if (worker) {
        return { sessionId, resumed: true, state: worker.state, cwd: worker.cwd };
      }
      const route = await resolveEffectiveRoute({ cwd: workspaceRoot, env: this.baseEnv });
      const spawned = await this.#spawnWorker({
        sessionId,
        workspaceRoot,
        cwd: workspaceRoot,
        route,
        env: this.baseEnv,
        resumeExisting: true
      });
      return { sessionId, resumed: true, state: spawned.state, cwd: spawned.cwd };
    }

    if (action === "cancel") {
      const jobs = listJobs(workspaceRoot, this.baseEnv).filter((j) => j.sessionId === sessionId && isActiveJobStatus(j.status));
      if (jobs.length > 0) {
        return this.cancelJob(workspaceRoot, jobs[0].id);
      }
      if (worker) {
        this.#clearWorkerIdleRecycle(worker);
        this.workers.delete(sessionId);
        worker.state = "terminated";
        const termination = await worker.client.terminate();
        upsertSession(workspaceRoot, { sessionId, status: "cancelled" }, this.baseEnv);
        return { sessionId, status: "cancelled", termination };
      }
      return { sessionId, status: "idle" };
    }

    throw makeError(`Unsupported session manage action "${action}".`, 400);
  }

  getJobsSnapshot(cwd, options = {}) {
    return buildStatusSnapshot(cwd || process.cwd(), { ...options, env: this.baseEnv });
  }

  getSingleJob(cwd, jobId) {
    return buildSingleJobSnapshot(cwd || process.cwd(), jobId, { env: this.baseEnv });
  }

  async shutdownAll() {
    for (const [id, item] of this.interactions.entries()) {
      item.status = "cancelled";
      const fn = item.resolveFn;
      item.resolveFn = null;
      this.interactions.delete(id);
      fn?.(item.kind === "approval" ? { outcome: "cancelled" } : { cancelled: true });
    }
    const shutdowns = [];
    for (const [sessionId, worker] of this.workers.entries()) {
      this.#clearWorkerIdleRecycle(worker);
      this.workers.delete(sessionId);
      shutdowns.push(worker.client.shutdown().catch(() => worker.client.terminate().catch(() => {})));
    }
    await Promise.all(shutdowns);
  }
}
