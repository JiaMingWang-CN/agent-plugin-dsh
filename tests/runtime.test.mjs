import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { stopDaemonIfRunning } from "../scripts/lib/daemon/client.mjs";
import { WAITING_HUMAN_EXIT_STATUS } from "../scripts/lib/tracked-jobs.mjs";
import { gitAvailable, initGitRepo, writeFile } from "./helpers.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const COMPANION = path.join(ROOT, "scripts", "dsh-companion.mjs");
const FAKE_RUNTIME = path.join(ROOT, "tests", "fake-sdk-runtime.mjs");

const STABLE_JSON_KEYS = ["jobId", "status", "sessionId", "stopReason", "finalResponse", "exitStatus"];

const tempDirs = [];
const activeStateRoots = [];

after(async () => {
  for (const stateRoot of activeStateRoots) {
    try {
      await stopDaemonIfRunning({ env: { ...process.env, DSH_COMPANION_DATA: stateRoot } });
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function assertStableJsonKeys(payload) {
  for (const key of STABLE_JSON_KEYS) {
    assert.ok(Object.hasOwn(payload, key), `missing stable JSON key "${key}"`);
  }
}

function makeSandbox(prefix) {
  const workspace = makeTempDir(`${prefix}-ws-`);
  const stateRoot = makeTempDir(`${prefix}-state-`);
  const dshHome = makeTempDir(`${prefix}-home-`);
  const sessionStore = path.join(makeTempDir(`${prefix}-store-`), "sessions.json");
  activeStateRoots.push(stateRoot);

  const baseEnv = {
    ...process.env,
    DSH_CODEX_DSH_BIN: FAKE_RUNTIME,
    DSH_COMPANION_DATA: stateRoot,
    DSH_HOME: dshHome,
    FAKE_SDK_SESSION_STORE: sessionStore
  };

  const run = (args, options = {}) => {
    const result = spawnSync(process.execPath, [COMPANION, ...args], {
      cwd: options.cwd || workspace,
      encoding: "utf8",
      input: options.input,
      timeout: options.timeoutMs || 60000,
      env: { ...baseEnv, ...(options.env || {}) }
    });
    return {
      status: result.status,
      stdout: result.stdout || "",
      stderr: result.stderr || ""
    };
  };

  return { workspace, stateRoot, dshHome, sessionStore, baseEnv, run };
}

test("setup reports sdk profile, dsh availability, and --hermes guidance", () => {
  const sandbox = makeSandbox("setup");
  const result = sandbox.run(["setup", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.dsh.available, true);
  assert.equal(report.profile, "sdk");

  const hermesReport = sandbox.run(["setup", "--hermes", "--json"]);
  assert.equal(hermesReport.status, 0, hermesReport.stderr);
  const parsed = JSON.parse(hermesReport.stdout);
  assert.ok(parsed.hermes);
  assert.match(parsed.hermes.mcpAddCommand, /dsh-mcp-server\.mjs/);

  const mcpConfig = sandbox.run(["mcp", "config"]);
  assert.equal(mcpConfig.status, 0, mcpConfig.stderr);
  const cfg = JSON.parse(mcpConfig.stdout);
  assert.ok(cfg.mcpServers?.dsh);
  assert.match(cfg.mcpServers.dsh.args[0], /dsh-mcp-server\.mjs$/);
});

test("task --wait writes finalResponse byte-for-byte and --json emits STABLE_JSON_KEYS + sdkStopReason", () => {
  const sandbox = makeSandbox("task-wait");
  const raw = sandbox.run(["task", "--wait", "say hello"], {
    env: { FAKE_SDK_REPLY: "EXACT-BYTES\nline2" }
  });
  assert.equal(raw.status, 0, raw.stderr);
  assert.equal(raw.stdout, "EXACT-BYTES\nline2");

  const jsonRes = sandbox.run(["task", "--wait", "--json", "say json"], {
    env: { FAKE_SDK_REPLY: "JSON-OK" }
  });
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const payload = JSON.parse(jsonRes.stdout);
  assertStableJsonKeys(payload);
  assert.equal(payload.stopReason, "end_turn");
  assert.equal(payload.sdkStopReason, "completed");
  assert.equal(payload.exitStatus, 0);
  assert.equal(payload.finalResponse, "JSON-OK");
});

test("aborted and blocked sdk stop reasons exit non-zero (1)", () => {
  const sandbox = makeSandbox("task-stop-reasons");
  for (const reason of ["aborted", "blocked"]) {
    const res = sandbox.run(["task", "--wait", "--json", `trigger ${reason}`], {
      env: { FAKE_SDK_TURN_REASON: reason, FAKE_SDK_REPLY: `stopped:${reason}` }
    });
    assert.equal(res.status, 1, `${reason} must exit 1`);
    const payload = JSON.parse(res.stdout);
    assertStableJsonKeys(payload);
    assert.equal(payload.sdkStopReason, reason);
    assert.equal(payload.exitStatus, 1);
  }
});

test("task --wait exits with code 2 on waiting_human and respond --wait resumes to completion", () => {
  const sandbox = makeSandbox("task-waiting");
  const highRiskApproval = JSON.stringify({
    toolName: "run_command",
    args: { command: "git push origin main" },
    reason: "Push to remote"
  });

  const first = sandbox.run(["task", "--write", "--wait", "--json", "push branch"], {
    env: { FAKE_SDK_ASK_APPROVAL: highRiskApproval, FAKE_SDK_REPLY: "PUSH-COMPLETE" }
  });
  assert.equal(first.status, WAITING_HUMAN_EXIT_STATUS, first.stderr);
  const firstPayload = JSON.parse(first.stdout);
  assert.equal(firstPayload.status, "waiting_human");
  assert.equal(firstPayload.exitStatus, 2);
  assert.equal(firstPayload.pendingInteractions.length, 1);
  const interactionId = firstPayload.pendingInteractions[0].interactionId;

  const pending = sandbox.run(["pending", "--json"]);
  assert.equal(pending.status, 0, pending.stderr);
  assert.equal(JSON.parse(pending.stdout).interactions.length, 1);

  const responded = sandbox.run([
    "respond",
    interactionId,
    "--approve",
    "--note",
    "以后允许",
    "--wait",
    "--json"
  ]);
  assert.equal(responded.status, 0, responded.stderr);
  const donePayload = JSON.parse(responded.stdout);
  assert.equal(donePayload.status, "completed");
  assert.equal(donePayload.exitStatus, 0);
  assert.equal(donePayload.finalResponse, "PUSH-COMPLETE");
});

test("read-only hard gate rejects write approvals when --write is omitted and on review", { skip: !gitAvailable }, () => {
  const sandbox = makeSandbox("readonly-gate");
  initGitRepo(sandbox.workspace);
  writeFile(sandbox.workspace, "tracked.txt", "changed\n");

  const writeAttempt = JSON.stringify({
    toolName: "write_file",
    args: { path: path.join(sandbox.workspace, "mutated.txt"), content: "nope" },
    reason: "Try to write in read-only mode"
  });

  const roTask = sandbox.run(["task", "--wait", "--json", "inspect only"], {
    env: { FAKE_SDK_ASK_APPROVAL: writeAttempt, FAKE_SDK_WRITE_FILE: "mutated.txt" }
  });
  assert.equal(roTask.status, 0, roTask.stderr);
  assert.equal(fs.existsSync(path.join(sandbox.workspace, "mutated.txt")), false, "read-only task must not write");

  const reviewRes = sandbox.run(["review", "--wait", "--json"], {
    env: { FAKE_SDK_ASK_APPROVAL: writeAttempt, FAKE_SDK_WRITE_FILE: "mutated-review.txt", FAKE_SDK_REPLY: "Looks good" }
  });
  assert.equal(reviewRes.status, 0, reviewRes.stderr);
  assert.equal(fs.existsSync(path.join(sandbox.workspace, "mutated-review.txt")), false, "review must not write");
});

test("background task: status --wait then result returns stored output, and cancel stops active job", () => {
  const sandbox = makeSandbox("bg-job");
  const bg = sandbox.run(["task", "--background", "--json", "bg work"], {
    env: { FAKE_SDK_DELAY_MS: "150", FAKE_SDK_REPLY: "BG-ANSWER" }
  });
  assert.equal(bg.status, 0, bg.stderr);
  const jobId = JSON.parse(bg.stdout).jobId;
  assert.ok(jobId);

  const waited = sandbox.run(["status", jobId, "--wait", "--json"]);
  assert.equal(waited.status, 0, waited.stderr);
  assert.equal(JSON.parse(waited.stdout).job.status, "completed");

  const res = sandbox.run(["result", jobId, "--json"]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).finalResponse, "BG-ANSWER");

  // Cancel an active slow job
  const slow = sandbox.run(["task", "--background", "--json", "slow cancel"], {
    env: { FAKE_SDK_DELAY_MS: "30000" }
  });
  assert.equal(slow.status, 0, slow.stderr);
  const slowId = JSON.parse(slow.stdout).jobId;
  const cancelled = sandbox.run(["cancel", slowId, "--json"]);
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).status, "cancelled");
});

test("--resume continues previous session and --analyze runs two passes", () => {
  const sandbox = makeSandbox("resume-analyze");
  const first = sandbox.run(["task", "--wait", "--json", "first step"], {
    env: { FAKE_SDK_REPLY: "STEP-1" }
  });
  assert.equal(first.status, 0, first.stderr);
  const firstSession = JSON.parse(first.stdout).sessionId;

  const candidate = sandbox.run(["task-resume-candidate", "--json"]);
  assert.equal(candidate.status, 0, candidate.stderr);
  assert.equal(JSON.parse(candidate.stdout).sessionId, firstSession);

  const resumed = sandbox.run(["task", "--resume", "--wait", "--json", "second step"], {
    env: { FAKE_SDK_REPLY: "STEP-2" }
  });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).sessionId, firstSession);

  const analyzed = sandbox.run(["task", "--analyze", "--wait", "--json", "complex feature"], {
    env: { FAKE_SDK_REPLY: "ANALYZED-OUTPUT" }
  });
  assert.equal(analyzed.status, 0, analyzed.stderr);
  assert.equal(JSON.parse(analyzed.stdout).finalResponse, "ANALYZED-OUTPUT");

  const invalidCombo = sandbox.run(["task", "--analyze", "--resume", "nope"]);
  assert.equal(invalidCombo.status, 1);
});

test("mode, habits, models, daemon, and transfer subcommands work end-to-end", () => {
  const sandbox = makeSandbox("subcommands");

  const modeSet = sandbox.run(["mode", "delegated", "--json"]);
  assert.equal(modeSet.status, 0, modeSet.stderr);
  assert.equal(JSON.parse(modeSet.stdout).governanceMode, "delegated");

  const habitAdd = sandbox.run(["habits", "add", "Always write unit tests", "--pin", "--json"]);
  assert.equal(habitAdd.status, 0, habitAdd.stderr);
  const habitsShow = sandbox.run(["habits", "show", "--json"]);
  assert.equal(habitsShow.status, 0, habitsShow.stderr);
  assert.match(JSON.parse(habitsShow.stdout).promptDigest, /Always write unit tests/);

  const models = sandbox.run(["models", "--json"]);
  assert.equal(models.status, 0, models.stderr);
  assert.ok(JSON.parse(models.stdout).routes.length >= 1);

  const daemonStatus = sandbox.run(["daemon", "status", "--json"]);
  assert.equal(daemonStatus.status, 0, daemonStatus.stderr);
  assert.equal(JSON.parse(daemonStatus.stdout).ok, true);

  const transcriptPath = path.join(sandbox.workspace, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    `${JSON.stringify({ type: "user", message: { content: "Help me refactor" } })}\n${JSON.stringify({ type: "assistant", message: { content: "Sure" } })}\n`,
    "utf8"
  );
  const transferred = sandbox.run(["transfer", "--source", transcriptPath, "--json"], {
    env: { FAKE_SDK_REPLY: "HANDOFF-OK" }
  });
  assert.equal(transferred.status, 0, transferred.stderr);
  assert.equal(JSON.parse(transferred.stdout).finalResponse, "HANDOFF-OK");

  // M5: text `models` output never prints "undefined"
  const modelsText = sandbox.run(["models"]);
  assert.equal(modelsText.status, 0, modelsText.stderr);
  assert.doesNotMatch(modelsText.stdout, /undefined/);

  // M4: mode --global sets global default and applies to fresh workspace
  const globalMode = sandbox.run(["mode", "delegated", "--global", "--json"]);
  assert.equal(globalMode.status, 0, globalMode.stderr);
  assert.equal(JSON.parse(globalMode.stdout).scope, "global");
  const otherWs = makeTempDir("global-mode-ws-");
  const otherMode = sandbox.run(["mode", "--cwd", otherWs, "--json"]);
  assert.equal(otherMode.status, 0, otherMode.stderr);
  assert.equal(JSON.parse(otherMode.stdout).governanceMode, "delegated");

  // Minor #5: multiple --image flags are all forwarded
  const pngA = path.join(sandbox.workspace, "a.png");
  const pngB = path.join(sandbox.workspace, "b.png");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(pngA, pngBytes);
  fs.writeFileSync(pngB, pngBytes);
  const multiImg = sandbox.run(["task", "--wait", "--image", pngA, "--image", pngB, "--json", "compare two"]);
  assert.equal(multiImg.status, 0, multiImg.stderr);
  assert.match(JSON.parse(multiImg.stdout).finalResponse, /\[images:2\]/);

  // M4: respond resolves non-"q1" question id dynamically
  const customQ = JSON.stringify([
    { id: "plan_confirm_42", question: "Approve custom plan?", intent: { kind: "plan-review", approve: "Approve" } }
  ]);
  const waitQ = sandbox.run(["task", "--write", "--mode", "supervised", "--wait", "--json", "ask custom id"], {
    env: { FAKE_SDK_ASK_QUESTION: customQ }
  });
  assert.equal(waitQ.status, WAITING_HUMAN_EXIT_STATUS, waitQ.stderr);
  const qIid = JSON.parse(waitQ.stdout).pendingInteractions[0].interactionId;
  const ansQ = sandbox.run(["respond", qIid, "--custom", "Approved!", "--wait", "--json"]);
  assert.equal(ansQ.status, 0, ansQ.stderr);
  assert.match(JSON.parse(ansQ.stdout).finalResponse, /plan_confirm_42/);

  // Minor #5: --dsh-profile is forwarded on task --analyze (both passes), review, and stop-review-gate
  initGitRepo(sandbox.workspace);
  writeFile(sandbox.workspace, "tracked.txt", "profile test\n");
  const analyzedProf = sandbox.run(
    ["task", "--analyze", "--dsh-profile", "custom-sdk", "--wait", "--json", "check profile"],
    { env: { FAKE_SDK_ECHO_PROFILE: "1" } }
  );
  assert.equal(analyzedProf.status, 0, analyzedProf.stderr);
  const analyzedParsed = JSON.parse(analyzedProf.stdout);
  const analyzedJob = JSON.parse(sandbox.run(["status", analyzedParsed.jobId, "--json"]).stdout).job;
  assert.equal(analyzedJob.dshProfile, "custom-sdk");
  const profileMatches = String(analyzedParsed.finalResponse || "").match(/\[profile:custom-sdk\]/g) || [];
  assert.ok(profileMatches.length >= 2, `expected both analyze passes to receive custom-sdk, got: ${analyzedParsed.finalResponse}`);

  const reviewProf = sandbox.run(["review", "--dsh-profile", "custom-sdk", "--wait", "--json"]);
  assert.equal(reviewProf.status, 0, reviewProf.stderr);
  const reviewJobId = JSON.parse(reviewProf.stdout).jobId;
  const reviewJob = JSON.parse(sandbox.run(["status", reviewJobId, "--json"]).stdout).job;
  assert.equal(reviewJob.dshProfile, "custom-sdk");

  const gateProf = sandbox.run(
    ["stop-review-gate", "--dsh-profile", "custom-sdk", "--json", "check gate profile"],
    { env: { FAKE_SDK_ECHO_PROFILE: "1" } }
  );
  assert.equal(gateProf.status, 0, gateProf.stderr);
  assert.match(JSON.parse(gateProf.stdout).finalResponse, /\[profile:custom-sdk\]/);
});
