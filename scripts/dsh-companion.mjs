#!/usr/bin/env node
/**
 * dsh-companion: cross-host CLI entry point for agent-plugin-dsh.
 *
 * Drives the resident local control-plane daemon (dsh-daemon) backed by
 * `dsh --profile sdk`, sharing one workspace-scoped job store and habits store
 * across Codex, Claude Code, pi, and Hermes.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs } from "./lib/args.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { collectReviewContext, resolveReviewTarget } from "./lib/git.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  findLatestResumableTaskJob,
  isActiveJobStatus,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import { binaryAvailable, runCommand } from "./lib/process.mjs";
import {
  renderCancelReport,
  renderJobStatusReport,
  renderQueuedTaskLaunch,
  renderResumeCandidate,
  renderRouteCatalog,
  renderSetupReport,
  renderStatusReport,
  renderStoredJobResult,
  renderTaskResult,
  renderTransferResult
} from "./lib/render.mjs";
import {
  MODEL_ALIASES,
  PREFERRED_PROVIDER,
  getDshAvailability,
  getDshCredentialStatus,
  isResumableSession,
  normalizeModel,
  normalizeProvider,
  normalizeReasoningEffort,
  resolveDshHome,
  resolveProfile
} from "./lib/dsh.mjs";
import {
  getConfig,
  listJobs,
  resolveStateDir,
  setConfig
} from "./lib/state.mjs";
import {
  TERMINAL_STATUSES,
  WAITING_HUMAN_EXIT_STATUS,
  applyTerminalState,
  nowIso
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  daemonRequest,
  ensureDaemon,
  stopDaemonIfRunning
} from "./lib/daemon/client.mjs";
import { discoverModelCatalog } from "./lib/sdk/catalog.mjs";
import {
  ensureWorkspaceHabits,
  getHabitsSnapshot,
  removeHabitRule,
  upsertHabitRule
} from "./lib/habits/store.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const MCP_SERVER_PATH = path.join(ROOT_DIR, "scripts", "dsh-mcp-server.mjs");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_CONTINUE_PROMPT = "Continue the previous task.";
const MAX_TRANSFER_PROMPT_BYTES = 200 * 1024;

function printUsage() {
  process.stdout.write(
    [
      "dsh-companion <command> [options]",
      "",
      "  setup [--enable-review-gate|--disable-review-gate] [--hermes] [--apply] [--json]",
      "  task [--background|--wait] [--resume|--resume-last|--fresh] [--write] [--followup]",
      "       [--mode supervised|delegated] [--image <path>]",
      "       [--model <id|flash|pro>] [--provider <id>] [--effort <level>]",
      "       [--analyze] [--analyze-model <id|flash|pro>] [--analyze-provider <id>]",
      "       [--analyze-effort <level>]",
      "       [--prompt-file <path>] [--dsh-profile <name>] [--cwd <dir>] [--json] [prompt...]",
      "  review [--adversarial] [--background|--wait] [--base <ref>] [--scope auto|working-tree|branch]",
      "         [--model <id>] [--provider <id>] [--effort <level>] [--cwd <dir>] [--json] [focus...]",
      "  status [job-id] [--all] [--wait] [--timeout-ms N] [--cwd <dir>] [--json]",
      "  result [job-id] [--cwd <dir>] [--json]",
      "  cancel [job-id] [--cwd <dir>] [--json]",
      "  pending [--cwd <dir>] [--json]",
      "  respond <interaction-id> [--approve|--reject|--select <label>|--custom <text>]",
      "          [--note <rationale>] [--wait] [--cwd <dir>] [--json]",
      "  mode [supervised|delegated] [--session <id>] [--cwd <dir>] [--json]",
      "  habits [show|refresh|add|pin|remove] [text-or-id] [--global] [--pin] [--cwd <dir>] [--json]",
      "  daemon <status|start|stop> [--json]",
      "  mcp <serve|config>",
      "  models [--cwd <dir>] [--dsh-profile <name>] [--json]",
      "  task-resume-candidate [--cwd <dir>] [--json]",
      "  transfer --source <transcript.jsonl> [--cwd <dir>] [--json]",
      ""
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    const payload = value && typeof value === "object" && !Array.isArray(value) ? value : { value: value ?? null };
    const job = payload.job || payload.storedJob || null;
    const storedResult = payload.storedJob?.result || payload.job?.result || null;
    process.stdout.write(
      `${JSON.stringify(
        {
          ...payload,
          jobId: payload.jobId ?? job?.id ?? null,
          status: payload.status ?? job?.status ?? null,
          sessionId: payload.sessionId ?? job?.sessionId ?? null,
          stopReason: payload.stopReason ?? job?.stopReason ?? null,
          sdkStopReason: payload.sdkStopReason ?? job?.sdkStopReason ?? storedResult?.sdkStopReason ?? null,
          finalResponse: payload.finalResponse ?? storedResult?.finalResponse ?? null,
          exitStatus: payload.exitStatus ?? job?.exitStatus ?? null
        },
        null,
        2
      )}\n`
    );
    return;
  }
  process.stdout.write(String(value === undefined || value === null ? "" : value));
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(argv, config);
}

function resolveCommandCwd(options) {
  if (options.cwd) {
    return path.resolve(String(options.cwd));
  }
  return process.cwd();
}

function resolveCommandWorkspace(options) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function ensureDshReady(cwd) {
  const availability = getDshAvailability({ cwd });
  if (!availability.available) {
    throw new Error(`dsh is not available (${availability.detail}). Run the dsh-setup skill first.`);
  }
}

// ---------------------------------------------------------------------------
// setup
// ---------------------------------------------------------------------------

function buildHermesSetupInfo() {
  const hermesAvail = binaryAvailable("hermes", ["--version"]);
  const mcpAddCommand = `hermes mcp add dsh --command node --args "${MCP_SERVER_PATH}"`;
  return {
    available: hermesAvail.available,
    detail: hermesAvail.detail,
    pluginPath: ROOT_DIR,
    mcpServerPath: MCP_SERVER_PATH,
    mcpAddCommand,
    gatewayInjectionNote: "Set allow_gateway_injection: true in ~/.hermes/config.yaml for proactive chat notifications."
  };
}

function buildSetupReport(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const env = process.env;
  const dshHome = resolveDshHome(env);
  const profile = resolveProfile(env);
  const config = getConfig(workspaceRoot);
  return {
    dsh: getDshAvailability({ env, cwd }),
    credentials: getDshCredentialStatus({ env, dshHome, cwd: workspaceRoot }),
    dshHome,
    profile,
    preferredProvider: PREFERRED_PROVIDER,
    model: normalizeModel(undefined, env) || "runtime default",
    effort: normalizeReasoningEffort(undefined, env) || "runtime default",
    stateRoot: resolveStateDir(workspaceRoot),
    stopReviewGate: Boolean(config.stopReviewGate),
    governanceMode: config.governanceMode || "supervised"
  };
}

function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate", "hermes", "apply"]
  });
  const cwd = process.cwd();
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const actions = [];

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actions.push("Enabled the stop review gate for this workspace.");
  }
  if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actions.push("Disabled the stop review gate for this workspace.");
  }

  const report = { ...buildSetupReport(cwd), actionsTaken: actions };
  if (options.hermes) {
    const hermesInfo = buildHermesSetupInfo();
    if (options.apply && hermesInfo.available) {
      const reg = runCommand("hermes", ["mcp", "add", "dsh", "--command", "node", "--args", MCP_SERVER_PATH], { cwd });
      if (!reg.error && reg.status === 0) {
        actions.push("Registered dsh MCP server with Hermes.");
      } else {
        actions.push(`Failed to register dsh MCP server: ${reg.stderr.trim() || reg.error?.message || "unknown error"}`);
      }
    }
    report.hermes = hermesInfo;
  }

  if (options.json) {
    outputResult(report, true);
    return;
  }
  process.stdout.write(renderSetupReport(report));
  if (report.hermes) {
    process.stdout.write(`\nHermes integration:\n`);
    process.stdout.write(`- hermes CLI: ${report.hermes.available ? report.hermes.detail : `unavailable (${report.hermes.detail})`}\n`);
    process.stdout.write(`- plugin root: ${report.hermes.pluginPath}\n`);
    process.stdout.write(`- register MCP: ${report.hermes.mcpAddCommand}\n`);
    process.stdout.write(`- gateway note: ${report.hermes.gatewayInjectionNote}\n`);
  }
  for (const action of actions) {
    process.stdout.write(`${action}\n`);
  }
}

// ---------------------------------------------------------------------------
// prompts
// ---------------------------------------------------------------------------

function loadTemplate(name) {
  return loadPromptTemplate(ROOT_DIR, name);
}

function buildDelegatedTaskPrompt({ workspaceRoot, userPrompt, write }) {
  const preamble = interpolateTemplate(loadTemplate("delegated-task"), {
    WORKSPACE_ROOT: workspaceRoot,
    WRITE_MODE: write
      ? "You may modify files in the workspace when the task requires it."
      : "Do NOT create, modify, delete, or rename any file. This is a read-only delegation: investigate and report."
  });
  return userPrompt ? `${preamble.trimEnd()}\n\n---\n\n${userPrompt.trim()}\n` : preamble;
}

function buildAnalysisPrompt({ workspaceRoot, userPrompt }) {
  const preamble = interpolateTemplate(loadTemplate("analyze"), {
    WORKSPACE_ROOT: workspaceRoot
  });
  return `${preamble.trimEnd()}\n\n---\n\n${String(userPrompt || "").trim()}\n`;
}

function resolveAnalyzeRoute(options) {
  const modelRequested = String(options["analyze-model"] || process.env.DSH_CODEX_ANALYZE_MODEL || "").trim();
  const providerRequested = String(options["analyze-provider"] || process.env.DSH_CODEX_ANALYZE_PROVIDER || "").trim();
  const effortRequested = String(options["analyze-effort"] || process.env.DSH_CODEX_ANALYZE_EFFORT || "").trim();

  return {
    enabled: true,
    model: normalizeModel(modelRequested || MODEL_ALIASES.get("pro")),
    provider: providerRequested || null,
    effort: effortRequested ? normalizeReasoningEffort(effortRequested) : null
  };
}

function buildReviewPrompt({ adversarial, context, focusText }) {
  const template = loadTemplate(adversarial ? "adversarial-review" : "review");
  return interpolateTemplate(template, {
    REPO_ROOT: context.repoRoot,
    BRANCH: context.branch,
    TARGET_LABEL: context.target.label,
    REVIEW_TARGET: context.target.label,
    CHANGED_FILES: context.changedFiles.join("\n") || "(none)",
    REVIEW_CONTEXT: context.content,
    COLLECTION_GUIDANCE: context.collectionGuidance,
    FOCUS: focusText || "(none given)"
  });
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    const filePath = path.resolve(cwd, String(options["prompt-file"]));
    if (!fs.existsSync(filePath)) {
      throw new Error(`Prompt file not found: ${filePath}`);
    }
    return fs.readFileSync(filePath, "utf8").trim();
  }
  const positionalText = positionals.join(" ").trim();
  if (positionalText) {
    return positionalText;
  }
  return readStdinIfPiped().trim();
}

function renderWaitingHuman(payload) {
  const lines = [
    `DSH job ${payload.jobId} (session ${payload.sessionId}) is waiting for human confirmation:`
  ];
  for (const item of payload.pendingInteractions || []) {
    if (item.kind === "approval") {
      lines.push(`- [${item.interactionId}] Approval required for ${item.toolName}: ${item.reason || ""}`);
    } else {
      const qs = (item.questions || []).map((q) => q.question || q.id).join("; ");
      lines.push(`- [${item.interactionId}] Question: ${qs}`);
    }
  }
  lines.push("Run `node scripts/dsh-companion.mjs respond <interaction-id> --approve|--reject|--select <label>|--custom <text> --wait` to continue.");
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// task & stop-review-gate & review
// ---------------------------------------------------------------------------

function findActiveTaskJob(jobs) {
  return jobs.find((job) => job.kind === "task" && isActiveJobStatus(job.status)) || null;
}

async function resolveResumeCandidate(workspaceRoot) {
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot));
  const active = findActiveTaskJob(jobs);
  if (active) {
    throw new Error(`DSH task job ${active.id} is still ${active.status}. Wait for it or cancel it before resuming.`);
  }
  const latest = findLatestResumableTaskJob(jobs);
  if (!latest) {
    throw new Error("No previous resumable DSH task session found for this workspace.");
  }
  const check = isResumableSession(latest, { dshHome: resolveDshHome(), profile: resolveProfile() });
  if (!check.available) {
    throw new Error(check.reason || "Previous DSH session cannot be resumed.");
  }
  return { sessionId: latest.sessionId, job: latest };
}

async function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });
  const workspaceRoot = resolveCommandWorkspace(options);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot));
  const active = findActiveTaskJob(jobs);
  if (active) {
    const payload = { available: false, reason: `Job ${active.id} is still ${active.status}.`, sessionId: active.sessionId ?? null, jobId: active.id };
    outputResult(options.json ? payload : renderResumeCandidate(payload), options.json);
    return;
  }
  const latest = findLatestResumableTaskJob(jobs);
  if (!latest) {
    const payload = { available: false, reason: "No resumable DSH task session recorded for this workspace.", sessionId: null, jobId: null };
    outputResult(options.json ? payload : renderResumeCandidate(payload), options.json);
    return;
  }
  const check = isResumableSession(latest, { dshHome: resolveDshHome(), profile: resolveProfile() });
  const payload = {
    available: check.available,
    reason: check.reason,
    candidate: check.available ? latest : null,
    sessionId: check.available ? latest.sessionId : null,
    jobId: latest.id,
    summary: latest.summary || null
  };
  outputResult(options.json ? payload : renderResumeCandidate(payload), options.json);
}

function emitForegroundRunResult(result, options) {
  if (result.status === "waiting_human") {
    outputResult(options.json ? result : renderWaitingHuman(result), options.json);
    process.exitCode = WAITING_HUMAN_EXIT_STATUS;
    return;
  }

  if (options.json) {
    outputResult(result, true);
  } else {
    const rendered = renderTaskResult({ rawOutput: result.finalResponse, failureMessage: result.errorMessage });
    outputResult(rendered, false);
  }

  if (result.exitStatus !== 0) {
    if (!options.json) {
      process.stderr.write(`${result.errorMessage || `DSH ended with ${result.sdkStopReason || result.stopReason || "failure"}.`}\n`);
    }
    process.exitCode = result.exitStatus || 1;
  }
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: [
      "model",
      "provider",
      "effort",
      "cwd",
      "prompt-file",
      "dsh-profile",
      "analyze-model",
      "analyze-provider",
      "analyze-effort",
      "mode",
      "session"
    ],
    multiValueOptions: ["image"],
    booleanOptions: [
      "json",
      "write",
      "resume-last",
      "resume",
      "fresh",
      "background",
      "wait",
      "analyze",
      "followup"
    ],
    aliasMap: { m: "model" }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const prompt = readTaskPrompt(cwd, options, positionals);
  const resumeRequested = Boolean(options["resume-last"] || options.resume);
  const effectivePrompt = resumeRequested && !prompt ? DEFAULT_CONTINUE_PROMPT : prompt;

  if (resumeRequested && options.fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  if (options.background && options.wait) {
    throw new Error("Choose either --background or --wait.");
  }
  if (options.analyze && resumeRequested) {
    throw new Error("The analysis layer runs a fresh pipeline; do not combine --analyze with --resume/--resume-last.");
  }
  if (!prompt && !resumeRequested) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
  ensureDshReady(cwd);

  let sessionId = options.session ? String(options.session).trim() : null;
  if (resumeRequested && !sessionId) {
    const candidate = await resolveResumeCandidate(workspaceRoot);
    sessionId = candidate.sessionId;
  }

  const images = Array.isArray(options.image) ? options.image.map(String) : options.image ? [String(options.image)] : [];
  const dshProfile = options["dsh-profile"] ? String(options["dsh-profile"]).trim() : undefined;
  const write = Boolean(options.write);

  if (options.analyze) {
    const analyzeRoute = resolveAnalyzeRoute(options);
    const analysisRes = await daemonRequest("POST", "/v1/runs", {
      cwd,
      prompt: buildAnalysisPrompt({ workspaceRoot, userPrompt: effectivePrompt }),
      model: analyzeRoute.model,
      provider: analyzeRoute.provider,
      effort: analyzeRoute.effort,
      dshProfile,
      readOnly: true,
      governanceMode: options.mode || undefined,
      wait: true,
      kind: "task",
      title: "DSH Analysis Pass",
      resumable: false
    });
    if (analysisRes.exitStatus !== 0 || !String(analysisRes.finalResponse || "").trim()) {
      const msg = analysisRes.errorMessage || "Analysis pass failed or returned an empty brief.";
      if (options.json) {
        outputResult({ ...analysisRes, exitStatus: 1, errorMessage: msg }, true);
      } else {
        process.stderr.write(`${msg}\n`);
      }
      process.exitCode = 1;
      return;
    }

    const execPrompt = buildDelegatedTaskPrompt({
      workspaceRoot,
      userPrompt: `Execution brief from research pass:\n\n${analysisRes.finalResponse.trim()}\n\nOriginal request:\n${effectivePrompt}`,
      write
    });
    const execRes = await daemonRequest("POST", "/v1/runs", {
      cwd,
      prompt: execPrompt,
      images,
      model: normalizeModel(options.model),
      provider: normalizeProvider(options.provider),
      effort: normalizeReasoningEffort(options.effort),
      dshProfile,
      readOnly: !write,
      governanceMode: options.mode || undefined,
      wait: !options.background,
      kind: "task",
      title: "DSH Analyzed Task"
    });
    if (options.background) {
      outputResult(options.json ? execRes : renderQueuedTaskLaunch(execRes), options.json);
      return;
    }
    emitForegroundRunResult(execRes, options);
    return;
  }

  const fullPrompt = buildDelegatedTaskPrompt({
    workspaceRoot,
    userPrompt: effectivePrompt,
    write
  });

  const runRes = await daemonRequest("POST", "/v1/runs", {
    cwd,
    sessionId,
    resume: resumeRequested,
    prompt: fullPrompt,
    images,
    model: normalizeModel(options.model),
    provider: normalizeProvider(options.provider),
    effort: normalizeReasoningEffort(options.effort),
    dshProfile,
    readOnly: !write,
    followup: Boolean(options.followup),
    governanceMode: options.mode || undefined,
    wait: !options.background,
    kind: "task",
    title: resumeRequested ? "DSH Resume" : "DSH Task"
  });

  if (options.background) {
    outputResult(options.json ? runRes : renderQueuedTaskLaunch(runRes), options.json);
    return;
  }
  emitForegroundRunResult(runRes, options);
}

async function handleStopReviewGate(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "provider", "effort", "cwd", "prompt-file", "dsh-profile"],
    booleanOptions: ["json"],
    aliasMap: { m: "model" }
  });
  const cwd = resolveCommandCwd(options);
  const prompt = readTaskPrompt(cwd, options, positionals);
  if (!prompt) {
    throw new Error("The internal stop-review gate requires a prompt.");
  }
  ensureDshReady(cwd);

  const runRes = await daemonRequest("POST", "/v1/runs", {
    cwd,
    prompt,
    model: normalizeModel(options.model),
    provider: normalizeProvider(options.provider),
    effort: normalizeReasoningEffort(options.effort),
    dshProfile: options["dsh-profile"] ? String(options["dsh-profile"]).trim() : undefined,
    readOnly: true,
    nonInteractive: true,
    resumable: false,
    ephemeral: true,
    wait: true,
    kind: "stop-review",
    title: "DSH Stop Review"
  });
  emitForegroundRunResult(runRes, options);
}

async function handleReview(argv, adversarial) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "provider", "effort", "cwd", "dsh-profile"],
    booleanOptions: ["json", "background", "wait", "adversarial"],
    aliasMap: { m: "model" }
  });

  const isAdversarial = adversarial || Boolean(options.adversarial);
  const cwd = resolveCommandCwd(options);
  const focusText = positionals.join(" ").trim();
  ensureDshReady(cwd);

  const target = resolveReviewTarget(cwd, { base: options.base, scope: options.scope });
  const context = collectReviewContext(cwd, target);
  const prompt = buildReviewPrompt({ adversarial: isAdversarial, context, focusText });

  const runRes = await daemonRequest("POST", "/v1/runs", {
    cwd,
    prompt,
    model: normalizeModel(options.model),
    provider: normalizeProvider(options.provider),
    effort: normalizeReasoningEffort(options.effort),
    dshProfile: options["dsh-profile"] ? String(options["dsh-profile"]).trim() : undefined,
    readOnly: true,
    resumable: false,
    wait: !options.background,
    kind: isAdversarial ? "adversarial-review" : "review",
    title: isAdversarial ? "DSH Adversarial Review" : "DSH Review"
  });

  if (options.background) {
    outputResult(options.json ? runRes : renderQueuedTaskLaunch(runRes), options.json);
    return;
  }
  emitForegroundRunResult({ ...runRes, target: context.target }, options);
}

// ---------------------------------------------------------------------------
// status, result, cancel, pending, respond, mode, habits, daemon, mcp, models
// ---------------------------------------------------------------------------

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] || "";

  if (reference) {
    if (options.wait) {
      const timeoutMs = Number(options["timeout-ms"] || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
      const snapshot = await daemonRequest(
        "GET",
        `/v1/jobs/${encodeURIComponent(reference)}?cwd=${encodeURIComponent(cwd)}&wait=1&timeoutMs=${timeoutMs}`
      );
      outputResult(options.json ? snapshot : renderJobStatusReport(snapshot.job), options.json);
      if (snapshot.job?.status === "waiting_human") {
        process.exitCode = WAITING_HUMAN_EXIT_STATUS;
      }
      return;
    }
    const snapshot = buildSingleJobSnapshot(cwd, reference);
    outputResult(options.json ? snapshot : renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  if (options.wait) {
    throw new Error("status --wait requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(options.json ? report : renderStatusReport(report), options.json);
}

async function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });
  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] || "";
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const resumable = isResumableSession(storedJob || job, { dshHome: resolveDshHome(), profile: resolveProfile() });
  const payload = {
    job,
    storedJob,
    sessionId: storedJob ? storedJob.sessionId || null : null,
    resumable: resumable.available,
    resumeUnavailableReason: resumable.reason,
    resumeCommand: resumable.available
      ? `node "${path.join(ROOT_DIR, "scripts", "dsh-companion.mjs")}" task --resume --wait "<follow-up>"`
      : null
  };
  outputResult(options.json ? payload : renderStoredJobResult(job, storedJob), options.json);
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });
  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] || "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference);

  try {
    const res = await daemonRequest("POST", `/v1/jobs/${encodeURIComponent(job.id)}/cancel`, { cwd: workspaceRoot });
    const stored = readStoredJob(workspaceRoot, job.id) || { ...job, status: "cancelled" };
    outputResult(options.json ? res : renderCancelReport(stored), options.json);
  } catch {
    const settled = applyTerminalState(workspaceRoot, job.id, {
      status: "cancelled",
      phase: "cancelled",
      termination: "local",
      errorMessage: "Cancelled by user.",
      pid: null,
      completedAt: nowIso()
    });
    outputResult(
      options.json ? { jobId: job.id, status: settled.job.status } : renderCancelReport(settled.job),
      options.json
    );
  }
}

async function handlePending(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });
  const cwd = resolveCommandCwd(options);
  const data = await daemonRequest("GET", `/v1/interactions?cwd=${encodeURIComponent(cwd)}`);
  if (options.json) {
    outputResult(data, true);
    return;
  }
  const list = data.interactions || [];
  if (list.length === 0) {
    process.stdout.write("No pending DSH interactions for this workspace.\n");
    return;
  }
  for (const item of list) {
    process.stdout.write(`- [${item.interactionId}] (${item.kind}/${item.status}) session=${item.sessionId} ${item.toolName || item.reason || ""}\n`);
  }
}

async function handleRespond(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "select", "custom", "note", "question-id"],
    booleanOptions: ["approve", "reject", "wait", "json"]
  });
  const interactionId = positionals[0];
  if (!interactionId) {
    throw new Error("respond requires an <interaction-id>.");
  }
  const cwd = resolveCommandCwd(options);
  const body = {
    cwd,
    rationale: options.note || null,
    wait: Boolean(options.wait)
  };
  if (options.approve) {
    body.outcome = "allowed-once";
  } else if (options.reject) {
    body.outcome = "rejected";
  }
  if (options.select || options.custom) {
    let questionIds = options["question-id"] ? [String(options["question-id"])] : [];
    if (questionIds.length === 0) {
      try {
        const info = await daemonRequest("GET", `/v1/interactions/${encodeURIComponent(interactionId)}`);
        const qs = info?.interaction?.questions;
        if (Array.isArray(qs) && qs.length > 0) {
          questionIds = qs.map((q) => q.id).filter(Boolean);
        }
      } catch {
        // fall back below
      }
    }
    if (questionIds.length === 0) {
      questionIds = ["q1"];
    }
    body.answers = questionIds.map((qid) => ({
      id: qid,
      selected: options.select ? [String(options.select)] : [],
      ...(options.custom ? { custom: String(options.custom) } : {})
    }));
  }

  const res = await daemonRequest("POST", `/v1/interactions/${encodeURIComponent(interactionId)}/respond`, body);
  if (options.wait && res.job) {
    const job = res.job;
    const flat = {
      ...res,
      jobId: job.id,
      status: job.status,
      sessionId: job.sessionId ?? res.sessionId,
      stopReason: job.stopReason ?? null,
      sdkStopReason: job.sdkStopReason ?? null,
      finalResponse: job.result?.finalResponse ?? "",
      exitStatus: job.exitStatus ?? (job.status === "completed" ? 0 : 1),
      pendingInteractions: job.pendingInteractions ?? []
    };
    emitForegroundRunResult(flat, options);
    return;
  }
  outputResult(options.json ? res : `Responded to ${interactionId} (${res.delivery}).\n`, options.json);
}

async function handleMode(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "session"],
    booleanOptions: ["json", "global"]
  });
  const cwd = resolveCommandCwd(options);
  const mode = positionals[0] || null;
  const scope = options.global ? "global" : options.session ? "session" : "workspace";
  const res = await daemonRequest("POST", "/v1/mode", {
    cwd,
    governanceMode: mode,
    scope,
    sessionId: options.session || null
  });
  if (options.json) {
    outputResult(res, true);
    return;
  }
  process.stdout.write(`Governance mode (${res.scope || scope}): ${res.governanceMode}\n`);
}

async function handleHabits(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "category"],
    booleanOptions: ["json", "global", "pin"]
  });
  const cwd = resolveCommandCwd(options);
  const action = (positionals[0] || "show").toLowerCase();
  const scope = options.global ? "global" : "workspace";

  if (action === "refresh") {
    ensureWorkspaceHabits(cwd, { refresh: true });
    const snap = getHabitsSnapshot(cwd);
    outputResult(options.json ? snap : `${snap.promptDigest}\n`, options.json);
    return;
  }
  if (action === "add" || action === "pin") {
    const text = positionals.slice(1).join(" ").trim();
    if (!text) {
      throw new Error("habits add requires rule text.");
    }
    const rule = upsertHabitRule(scope === "global" ? null : cwd, {
      scope,
      text,
      pinned: action === "pin" || Boolean(options.pin),
      category: options.category || "preference"
    });
    outputResult(options.json ? { rule } : `Saved habit rule ${rule.id}: ${rule.text}\n`, options.json);
    return;
  }
  if (action === "remove") {
    const id = positionals[1];
    if (!id) {
      throw new Error("habits remove requires a rule id.");
    }
    const removed = removeHabitRule(scope === "global" ? null : cwd, id, scope);
    outputResult(options.json ? { removed, id } : `${removed ? "Removed" : "Not found"}: ${id}\n`, options.json);
    return;
  }

  const snap = getHabitsSnapshot(cwd);
  outputResult(options.json ? snap : `${snap.promptDigest || "(no habits recorded yet)"}\n`, options.json);
}

async function handleDaemon(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    booleanOptions: ["json"]
  });
  const action = (positionals[0] || "status").toLowerCase();
  if (action === "stop") {
    const stopped = await stopDaemonIfRunning();
    outputResult(options.json ? { ok: true, stopped } : `Daemon ${stopped ? "stopped" : "was not running"}.\n`, options.json);
    return;
  }
  if (action === "start") {
    const info = await ensureDaemon();
    outputResult(options.json ? { ok: true, ...info } : `Daemon running on 127.0.0.1:${info.port} (pid ${info.pid}).\n`, options.json);
    return;
  }
  const health = await daemonRequest("GET", "/v1/health");
  outputResult(
    options.json ? health : `Daemon healthy (pid ${health.pid}, version ${health.version}, activeSessions=${health.activeSessions}, pending=${health.pendingInteractions}).\n`,
    options.json
  );
}

async function handleMcp(argv) {
  const action = (argv[0] || "config").toLowerCase();
  if (action === "config") {
    const config = {
      mcpServers: {
        dsh: {
          command: "node",
          args: [MCP_SERVER_PATH]
        }
      }
    };
    process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
    return;
  }
  if (action === "serve") {
    await import("./dsh-mcp-server.mjs");
    return;
  }
  throw new Error(`Unknown mcp action "${action}". Expected serve or config.`);
}

async function handleModels(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "dsh-profile"],
    booleanOptions: ["json"]
  });
  const cwd = resolveCommandCwd(options);
  ensureDshReady(cwd);
  const catalog = await discoverModelCatalog({ cwd });
  outputResult(options.json ? catalog : renderRouteCatalog(catalog), options.json);
}

// ---------------------------------------------------------------------------
// transfer
// ---------------------------------------------------------------------------

const CLAUDE_RECORD_TYPES = new Set(["assistant", "mode", "summary", "system", "user"]);

function isClaudeSessionRecord(record) {
  if (!record || typeof record !== "object") {
    return false;
  }
  if (record.message && typeof record.message.role === "string") {
    return true;
  }
  return CLAUDE_RECORD_TYPES.has(String(record.type || ""));
}

function isCodexSessionRecord(record) {
  if (!record || typeof record !== "object") {
    return false;
  }
  return record.type === "session_meta" || typeof record.session_id === "string" || typeof record.sessionId === "string";
}

function messageText(content) {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => {
      if (typeof block === "string") {
        return block;
      }
      return block && block.type === "text" && typeof block.text === "string" ? block.text : "";
    })
    .join("");
}

function readCodexTranscript(records) {
  const meta = records[0];
  const turns = [];
  for (const record of records.slice(1)) {
    const role = record.role || (record.payload && record.payload.role);
    if (role !== "user" && role !== "assistant") {
      continue;
    }
    const body = messageText(record.content || (record.payload && record.payload.content)).trim();
    if (body) {
      turns.push(`${role.toUpperCase()}: ${body}`);
    }
  }
  return { host: "Codex", cwd: meta.cwd || meta.payload?.cwd || null, turns };
}

function readClaudeTranscript(records) {
  const turns = [];
  let cwd = null;
  for (const record of records) {
    if (!cwd && typeof record.cwd === "string" && record.cwd) {
      cwd = record.cwd;
    }
    if (record.isSidechain === true) {
      continue;
    }
    const role =
      (record.message && record.message.role) ||
      (record.type === "user" || record.type === "assistant" ? record.type : null);
    if (role !== "user" && role !== "assistant") {
      continue;
    }
    const content = record.message && record.message.content !== undefined ? record.message.content : record.content;
    const body = messageText(content).trim();
    if (body) {
      turns.push(`${role.toUpperCase()}: ${body}`);
    }
  }
  return { host: "Claude Code", cwd, turns };
}

function extractTranscript(sourcePath) {
  if (sourcePath.endsWith(".zst") || sourcePath.endsWith(".jsonl.zst")) {
    throw new Error("Compressed transcripts are not supported. Decompress the .jsonl.zst file first.");
  }
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`No such transcript: ${sourcePath}`);
  }
  const text = fs.readFileSync(sourcePath, "utf8");
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) {
    throw new Error(`The transcript is empty: ${sourcePath}`);
  }
  const records = lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`The transcript is not newline-delimited JSON: ${sourcePath}`);
    }
  });
  const first = records[0];
  const parsed = isClaudeSessionRecord(first)
    ? readClaudeTranscript(records)
    : isCodexSessionRecord(first)
      ? readCodexTranscript(records)
      : null;
  if (parsed === null) {
    throw new Error(`The transcript is neither a Codex rollout nor a Claude Code session: ${sourcePath}`);
  }
  if (parsed.turns.length === 0) {
    throw new Error(`The transcript holds no user or assistant text: ${sourcePath}`);
  }
  return { host: parsed.host, cwd: parsed.cwd, transcript: parsed.turns.join("\n\n") };
}

async function handleTransfer(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["source", "cwd", "model", "provider", "effort"],
    booleanOptions: ["json"]
  });
  if (!options.source) {
    throw new Error("transfer requires --source <transcript.jsonl>; the plugin never guesses the current conversation.");
  }
  const cwd = resolveCommandCwd(options);
  const sourcePath = path.resolve(cwd, String(options.source));
  const { host, cwd: sourceCwd, transcript } = extractTranscript(sourcePath);
  ensureDshReady(cwd);

  const budget = MAX_TRANSFER_PROMPT_BYTES;
  const encoded = Buffer.from(transcript, "utf8");
  const truncated = encoded.length > budget;
  let body = transcript;
  if (truncated) {
    const tail = encoded.subarray(encoded.length - budget);
    let start = 0;
    while (start < tail.length && (tail[start] & 0xc0) === 0x80) {
      start += 1;
    }
    body = tail.subarray(start).toString("utf8");
  }
  const prompt = [
    `The following ${host} conversation is being handed over to you. Continue the work from here.`,
    "",
    `Source transcript: ${sourcePath}`,
    sourceCwd ? `${host} working directory: ${sourceCwd}` : null,
    truncated ? `Note: the transcript was truncated to its last ${budget} bytes.` : null,
    "",
    "---",
    "",
    body
  ]
    .filter((line) => line !== null)
    .join("\n");

  const runRes = await daemonRequest("POST", "/v1/runs", {
    cwd,
    prompt,
    model: normalizeModel(options.model),
    provider: normalizeProvider(options.provider),
    effort: normalizeReasoningEffort(options.effort),
    readOnly: false,
    wait: true,
    kind: "task",
    title: "DSH Transfer"
  });

  if (options.json) {
    outputResult({ ...runRes, host, sourcePath, truncated }, true);
  } else {
    outputResult(
      renderTransferResult({ sessionId: runRes.sessionId, host, sourcePath, truncated, maxBytes: budget }),
      false
    );
  }
  if (runRes.exitStatus !== 0) {
    process.stderr.write(`${runRes.errorMessage || "DSH did not complete the turn."}\n`);
    process.exitCode = runRes.exitStatus || 1;
  }
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  switch (subcommand) {
    case undefined:
    case "help":
    case "--help":
      printUsage();
      return;
    case "setup":
      handleSetup(argv);
      return;
    case "task":
      await handleTask(argv);
      return;
    case "stop-review-gate":
      await handleStopReviewGate(argv);
      return;
    case "models":
      await handleModels(argv);
      return;
    case "review":
      await handleReview(argv, false);
      return;
    case "adversarial-review":
      await handleReview(argv, true);
      return;
    case "status":
      await handleStatus(argv);
      return;
    case "result":
      await handleResult(argv);
      return;
    case "cancel":
      await handleCancel(argv);
      return;
    case "pending":
      await handlePending(argv);
      return;
    case "respond":
      await handleRespond(argv);
      return;
    case "mode":
      await handleMode(argv);
      return;
    case "habits":
      await handleHabits(argv);
      return;
    case "daemon":
      await handleDaemon(argv);
      return;
    case "mcp":
      await handleMcp(argv);
      return;
    case "task-resume-candidate":
      await handleTaskResumeCandidate(argv);
      return;
    case "transfer":
      await handleTransfer(argv);
      return;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
