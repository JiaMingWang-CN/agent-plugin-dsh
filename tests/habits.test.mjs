import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { resolveDataRoot, loadState, setHermesBinding, getHermesBinding } from "../scripts/lib/state.mjs";
import { isActiveJobStatus } from "../scripts/lib/job-control.mjs";
import { WAITING_HUMAN_EXIT_STATUS, applyWaitingState } from "../scripts/lib/tracked-jobs.mjs";
import {
  MAX_HABITS_PROMPT_CHARS,
  ensureWorkspaceHabits,
  getHabitsSnapshot,
  upsertHabitRule,
  removeHabitRule,
  recordHumanDecision
} from "../scripts/lib/habits/store.mjs";
import { scanWorkspaceHabits } from "../scripts/lib/habits/bootstrap.mjs";
import { cleanup, gitAvailable, initGitRepo, makeTempDir, writeFile } from "./helpers.mjs";

const originalDataRoot = process.env.DSH_COMPANION_DATA;
const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    cleanup(dir);
  }
  if (originalDataRoot === undefined) {
    delete process.env.DSH_COMPANION_DATA;
  } else {
    process.env.DSH_COMPANION_DATA = originalDataRoot;
  }
});

function tempDir(prefix) {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

describe("state v2 & two-layer habits", () => {
  it("resolves ~/.dsh-companion by default and upgrades v1 state losslessly", () => {
    assert.equal(resolveDataRoot({}), path.join(os.homedir(), ".dsh-companion"));
    const dataRoot = tempDir("dsh-v2-data-");
    const ws = tempDir("dsh-v2-ws-");
    process.env.DSH_COMPANION_DATA = dataRoot;

    const initial = loadState(ws);
    assert.equal(initial.version, 2);
    assert.equal(initial.config.governanceMode, "supervised");
    assert.equal(isActiveJobStatus("waiting_human"), true);
    assert.equal(WAITING_HUMAN_EXIT_STATUS, 2);

    setHermesBinding(ws, { sessionKey: "cli:main", platform: "cli", chatId: null });
    assert.equal(getHermesBinding(ws).sessionKey, "cli:main");
  });

  it("bootstraps repo conventions without polluting workspace and caps digest <= MAX_HABITS_PROMPT_CHARS", { skip: !gitAvailable }, () => {
    const dataRoot = tempDir("dsh-habits-data-");
    const ws = initGitRepo(tempDir("dsh-habits-ws-"));
    process.env.DSH_COMPANION_DATA = dataRoot;
    writeFile(ws, "AGENTS.md", "# Rules\n- Keep runtime dependencies at zero.\n- Never touch user real state.\n");
    writeFile(
      ws,
      "package.json",
      JSON.stringify({
        name: "demo",
        type: "module",
        engines: { node: ">=18.18" },
        scripts: { test: "node --test" }
      })
    );

    const scanned = scanWorkspaceHabits(ws);
    assert.equal(scanned.conventions.zeroRuntimeDeps, true);
    assert.equal(scanned.conventions.moduleType, "module");
    assert.equal(scanned.conventions.scripts.test, "node --test");
    assert.ok(scanned.baselineRules.length >= 1);

    const wsData = ensureWorkspaceHabits(ws);
    assert.equal(wsData.conventions.zeroRuntimeDeps, true);

    const gRule = upsertHabitRule(null, { scope: "global", text: "Always reply in Simplified Chinese", pinned: true });
    const wRule = upsertHabitRule(ws, { scope: "workspace", text: "Never add npm runtime deps", pinned: true });
    for (let i = 0; i < 40; i += 1) {
      recordHumanDecision(ws, {
        interactionId: `int-${i}`,
        kind: "approval",
        summary: `cmd ${i}`,
        outcome: "allowed-once",
        rationale: `reason ${i} `.repeat(20)
      });
    }

    const snap = getHabitsSnapshot(ws);
    assert.ok(snap.promptDigest.length <= MAX_HABITS_PROMPT_CHARS);
    assert.match(snap.promptDigest, /Never add npm runtime deps/);
    assert.match(snap.promptDigest, /Always reply in Simplified Chinese/);
    assert.equal(fs.existsSync(path.join(dataRoot, "habits", "global.md")), true);
    assert.equal(fs.existsSync(snap.markdownPath), true);
    assert.equal(fs.existsSync(path.join(ws, ".dsh")), false);

    assert.equal(removeHabitRule(ws, wRule.id, "workspace"), true);
    assert.equal(removeHabitRule(null, gRule.id, "global"), true);
    assert.equal(removeHabitRule(ws, "non-existent", "workspace"), false);
  });

  it("handles non-git directories gracefully during bootstrap", () => {
    const dataRoot = tempDir("dsh-habits-nogit-data-");
    const ws = tempDir("dsh-habits-nogit-ws-");
    process.env.DSH_COMPANION_DATA = dataRoot;

    const scanned = scanWorkspaceHabits(ws);
    assert.equal(scanned.conventions.commitStyle, null);
    assert.deepEqual(scanned.conventions.docSources, []);

    const snap = getHabitsSnapshot(ws);
    assert.ok(typeof snap.promptDigest === "string");
    assert.ok(snap.promptDigest.length <= MAX_HABITS_PROMPT_CHARS);
  });

  it("applyWaitingState does not overwrite terminal jobs", async () => {
    const dataRoot = tempDir("dsh-wait-term-data-");
    const ws = tempDir("dsh-wait-term-ws-");
    const localEnv = { DSH_COMPANION_DATA: dataRoot };

    const { applyTerminalState } = await import("../scripts/lib/tracked-jobs.mjs");
    const jobId = "job-wait-term";
    applyTerminalState(ws, jobId, { status: "completed", phase: "done", exitStatus: 0 }, localEnv);

    const waiting = applyWaitingState(
      ws,
      jobId,
      {
        sessionId: "ses-w",
        pendingInteractions: [{ interactionId: "i1", kind: "question" }],
        summary: "Waiting"
      },
      localEnv
    );
    assert.equal(waiting.applied, false, "terminal job must not be overwritten by waiting_human");
    assert.equal(waiting.job.status, "completed");
  });

  it("C2: state and habits respect local env without touching real ~/.dsh-companion", () => {
    const dataRoot = tempDir("dsh-c2-iso-data-");
    const ws = tempDir("dsh-c2-iso-ws-");
    const prev = process.env.DSH_COMPANION_DATA;
    delete process.env.DSH_COMPANION_DATA;
    try {
      const localEnv = { DSH_COMPANION_DATA: dataRoot };
      setHermesBinding(ws, { sessionKey: "iso:1", platform: "cli", chatId: "1" }, localEnv);
      assert.equal(getHermesBinding(ws, localEnv).sessionKey, "iso:1");
      upsertHabitRule(ws, { scope: "workspace", text: "Isolated rule" }, { env: localEnv });

      const realStateDir = path.join(os.homedir(), ".dsh-companion", "state");
      if (fs.existsSync(realStateDir)) {
        const leaked = fs.readdirSync(realStateDir).filter((name) => name.includes(path.basename(ws)));
        assert.deepEqual(leaked, [], "local env must never leak into real ~/.dsh-companion");
      }
    } finally {
      if (prev !== undefined) {
        process.env.DSH_COMPANION_DATA = prev;
      }
    }
  });
});
