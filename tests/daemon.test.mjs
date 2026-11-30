import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import { daemonRequest, ensureDaemon, stopDaemonIfRunning } from "../scripts/lib/daemon/client.mjs";
import { getHabitsSnapshot } from "../scripts/lib/habits/store.mjs";
import { WAITING_HUMAN_EXIT_STATUS } from "../scripts/lib/tracked-jobs.mjs";
import { cleanup, makeTempDir, repoRoot } from "./helpers.mjs";

const fakeSdkBin = path.join(repoRoot, "tests", "fake-sdk-runtime.mjs");
const tempDirs = [];
const activeDataRoots = [];

after(async () => {
  for (const dataRoot of activeDataRoots) {
    try {
      await stopDaemonIfRunning({ env: { ...process.env, DSH_COMPANION_DATA: dataRoot } });
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs) {
    cleanup(dir);
  }
});

function makeDaemonSandbox(prefix) {
  const dataRoot = makeTempDir(`${prefix}-data-`);
  const ws = makeTempDir(`${prefix}-ws-`);
  const storeFile = path.join(ws, ".fake-sessions.json");
  tempDirs.push(dataRoot, ws);
  activeDataRoots.push(dataRoot);
  const env = {
    ...process.env,
    DSH_COMPANION_DATA: dataRoot,
    DSH_CODEX_DSH_BIN: fakeSdkBin,
    FAKE_SDK_SESSION_STORE: storeFile
  };
  return { dataRoot, ws, env };
}

describe("dsh-daemon control plane & isolated session worker pool", () => {
  it("Review Focus #4: concurrent ensureDaemon spawns only one daemon and Windows cleanup succeeds without EBUSY", async () => {
    const { dataRoot, env } = makeDaemonSandbox("dsh-daemon-race");
    const infos = await Promise.all(Array.from({ length: 5 }, () => ensureDaemon({ env })));
    const pids = new Set(infos.map((info) => info.pid));
    assert.equal(pids.size, 1, "all concurrent callers must share one daemon PID");
    const ports = new Set(infos.map((info) => info.port));
    assert.equal(ports.size, 1, "all concurrent callers must share one port");

    const health = await daemonRequest("GET", "/v1/health", null, { env });
    assert.equal(health.ok, true);
    assert.equal(health.pid, infos[0].pid);

    const stopped = await stopDaemonIfRunning({ env });
    assert.equal(stopped, true);

    // Must remove cleanly on Windows without EBUSY
    fs.rmSync(dataRoot, { recursive: true, force: true });
    assert.equal(fs.existsSync(dataRoot), false);
  });

  it("Review Focus #3: cancelling ses_A terminates only ses_A while concurrent ses_B completes cleanly", async () => {
    const { ws, env } = makeDaemonSandbox("dsh-daemon-cancel");

    const runA = await daemonRequest(
      "POST",
      "/v1/runs",
      {
        cwd: ws,
        sessionId: "ses_A",
        prompt: "blocking question",
        wait: false,
        env: { FAKE_SDK_ASK_QUESTION: "1" }
      },
      { env }
    );

    const runB = await daemonRequest(
      "POST",
      "/v1/runs",
      {
        cwd: ws,
        sessionId: "ses_B",
        prompt: "healthy sibling",
        wait: false,
        env: { FAKE_SDK_DELAY_MS: "300", FAKE_SDK_REPLY: "B-DONE" }
      },
      { env }
    );

    // Wait for ses_A to hit waiting_human
    const waitA = await daemonRequest("GET", `/v1/jobs/${runA.jobId}?cwd=${encodeURIComponent(ws)}&wait=1&timeoutMs=10000`, null, { env });
    assert.equal(waitA.job.status, "waiting_human");

    const cancelled = await daemonRequest("POST", `/v1/jobs/${runA.jobId}/cancel`, { cwd: ws }, { env });
    assert.equal(cancelled.status, "cancelled");

    const waitB = await daemonRequest("GET", `/v1/jobs/${runB.jobId}?cwd=${encodeURIComponent(ws)}&wait=1&timeoutMs=10000`, null, { env });
    assert.equal(waitB.job.status, "completed");
    assert.equal(waitB.job.result.finalResponse, "B-DONE");

    const checkA = await daemonRequest("GET", `/v1/jobs/${runA.jobId}?cwd=${encodeURIComponent(ws)}`, null, { env });
    assert.equal(checkA.job.status, "cancelled");
  });

  it("foreground wait unblocks on waiting_human with exitStatus 2 and resumes to completion on respond", async () => {
    const { ws, env } = makeDaemonSandbox("dsh-daemon-wait");

    const highRiskApproval = JSON.stringify({
      toolName: "run_command",
      args: { command: "git push origin main" },
      reason: "Push changes to remote"
    });

    const first = await daemonRequest(
      "POST",
      "/v1/runs",
      {
        cwd: ws,
        sessionId: "ses_wait",
        prompt: "push release",
        readOnly: false,
        wait: true,
        env: { FAKE_SDK_ASK_APPROVAL: highRiskApproval, FAKE_SDK_REPLY: "PUSHED-OK" }
      },
      { env }
    );

    assert.equal(first.status, "waiting_human");
    assert.equal(first.exitStatus, WAITING_HUMAN_EXIT_STATUS);
    assert.ok(Array.isArray(first.pendingInteractions) && first.pendingInteractions.length === 1);
    const interactionId = first.pendingInteractions[0].interactionId;

    const resumed = await daemonRequest(
      "POST",
      `/v1/interactions/${interactionId}/respond`,
      {
        cwd: ws,
        outcome: "allowed-once",
        rationale: "允许本仓库脚本更新",
        wait: true
      },
      { env }
    );

    assert.equal(resumed.job.status, "completed");
    assert.equal(resumed.job.exitStatus, 0);
    assert.equal(resumed.job.result.finalResponse, "PUSHED-OK");

    const habits = getHabitsSnapshot(ws, { env });
    assert.ok(habits.workspace.decisions.some((d) => d.rationale === "允许本仓库脚本更新"));
  });

  it("Review Focus #5: late answer after user-question.cancelled is delivered via follow-up session/prompt", async () => {
    const { ws, env } = makeDaemonSandbox("dsh-daemon-timed");

    const run = await daemonRequest(
      "POST",
      "/v1/runs",
      {
        cwd: ws,
        sessionId: "ses_timed",
        prompt: "ask timed question",
        wait: true,
        env: {
          FAKE_SDK_ASK_QUESTION: "1",
          FAKE_SDK_CANCEL_QUESTION_MS: "80",
          FAKE_SDK_REPLIES_JSON: JSON.stringify(["TIMED-OUT-FIRST", "RECEIVED-LATE-ANSWER"])
        }
      },
      { env }
    );

    assert.equal(run.status, "waiting_human");
    const interactionId = run.pendingInteractions[0].interactionId;

    // Wait past the 80ms cancel window so user-question.cancelled arrives first
    await new Promise((resolve) => setTimeout(resolve, 160));

    const lateRes = await daemonRequest(
      "POST",
      `/v1/interactions/${interactionId}/respond`,
      {
        cwd: ws,
        answers: [{ id: "q1", selected: ["Yes"] }],
        rationale: "Proceed anyway",
        wait: true
      },
      { env }
    );

    assert.equal(lateRes.delivery, "continued_via_prompt");
    assert.equal(lateRes.job.status, "completed");
    assert.equal(lateRes.job.result.finalResponse, "RECEIVED-LATE-ANSWER");
  });

  it("enforces running-session concurrency guard, supports followup: true, and swaps worker on model change", async () => {
    const { ws, env } = makeDaemonSandbox("dsh-daemon-concurrency");

    const first = await daemonRequest(
      "POST",
      "/v1/runs",
      {
        cwd: ws,
        sessionId: "ses_conc",
        prompt: "slow work",
        model: "flash",
        wait: false,
        env: { FAKE_SDK_DELAY_MS: "400", FAKE_SDK_REPLY: "TURN-1" }
      },
      { env }
    );

    // Concurrent call without followup must fail with 409
    await assert.rejects(
      () =>
        daemonRequest(
          "POST",
          "/v1/runs",
          {
            cwd: ws,
            sessionId: "ses_conc",
            prompt: "accidental collision",
            wait: false
          },
          { env }
        ),
      /409|already running|followup/i
    );

    // Explicit followup succeeds
    const followup = await daemonRequest(
      "POST",
      "/v1/runs",
      {
        cwd: ws,
        sessionId: "ses_conc",
        prompt: "extra note",
        followup: true,
        wait: true
      },
      { env }
    );
    assert.equal(followup.status, "completed");

    // Ensure first job also settled
    const firstDone = await daemonRequest("GET", `/v1/jobs/${first.jobId}?cwd=${encodeURIComponent(ws)}&wait=1&timeoutMs=10000`, null, { env });
    assert.equal(firstDone.job.status, "completed");

    // Idle session model switch shuts down old worker and resumes with new model
    const switched = await daemonRequest(
      "POST",
      "/v1/runs",
      {
        cwd: ws,
        sessionId: "ses_conc",
        prompt: "after model switch",
        model: "pro",
        wait: true
      },
      { env }
    );
    assert.equal(switched.status, "completed");
    assert.match(switched.finalResponse, /deepseek-v4-pro/);
  });

  it("C3: late answer while original turn is still running succeeds via followup and preserves readOnly", async () => {
    const { ws, env } = makeDaemonSandbox("dsh-daemon-c3");

    const run = await daemonRequest(
      "POST",
      "/v1/runs",
      {
        cwd: ws,
        sessionId: "ses_c3",
        prompt: "read-only timed question",
        readOnly: true,
        wait: true,
        env: {
          FAKE_SDK_ASK_QUESTION: "1",
          FAKE_SDK_CANCEL_QUESTION_MS: "80",
          FAKE_SDK_POST_CANCEL_DELAY_MS: "450",
          FAKE_SDK_REPLIES_JSON: JSON.stringify(["FIRST-STILL-RUNNING", "LATE-FOLLOWUP-OK"])
        }
      },
      { env }
    );

    assert.equal(run.status, "waiting_human");
    const interactionId = run.pendingInteractions[0].interactionId;

    // Wait past 80ms cancel window, but STILL INSIDE the 450ms post-cancel running window!
    await new Promise((resolve) => setTimeout(resolve, 160));

    const lateRes = await daemonRequest(
      "POST",
      `/v1/interactions/${interactionId}/respond`,
      {
        cwd: ws,
        answers: [{ id: "q1", selected: ["Yes"] }],
        rationale: "Keep read-only",
        wait: true
      },
      { env }
    );

    assert.equal(lateRes.delivery, "continued_via_prompt");
    assert.equal(lateRes.job.status, "completed");
    assert.equal(lateRes.job.readOnly, true, "late answer must preserve original readOnly constraint");
    assert.equal(lateRes.job.result.finalResponse, "LATE-FOLLOWUP-OK");
  });

  it("cancel terminates spawned child process tree (FAKE_SDK_SPAWN_CHILD)", async () => {
    const { ws, env } = makeDaemonSandbox("dsh-daemon-child");
    const childPidFile = path.join(ws, "spawned-child.pid");

    const run = await daemonRequest(
      "POST",
      "/v1/runs",
      {
        cwd: ws,
        sessionId: "ses_child",
        prompt: "spawn child",
        wait: false,
        env: { FAKE_SDK_DELAY_MS: "30000", FAKE_SDK_SPAWN_CHILD: childPidFile }
      },
      { env }
    );

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !fs.existsSync(childPidFile)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(fs.existsSync(childPidFile), true, "fake sdk should have written child pid");
    const childPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
    assert.ok(Number.isFinite(childPid) && childPid > 0);

    const cancelled = await daemonRequest("POST", `/v1/jobs/${run.jobId}/cancel`, { cwd: ws }, { env });
    assert.equal(cancelled.status, "cancelled");

    let alive = true;
    const waitDeadline = Date.now() + 5000;
    while (Date.now() < waitDeadline) {
      try {
        process.kill(childPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, "spawned child process must be terminated with session tree");
  });
});
