import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import { DshSdkClient, DEFAULT_SDK_PROFILE, mapSdkStopReason } from "../scripts/lib/sdk/client.mjs";
import { MAX_IMAGE_BYTES, SUPPORTED_IMAGE_MIMES, buildPromptContentBlocks } from "../scripts/lib/sdk/content.mjs";
import { discoverModelCatalog, resolveEffectiveRoute } from "../scripts/lib/sdk/catalog.mjs";
import { manageDshPlugins } from "../scripts/lib/sdk/plugins.mjs";
import { DshRuntimeError } from "../scripts/lib/dsh.mjs";
import { cleanup, makeTempDir, repoRoot } from "./helpers.mjs";

const fakeSdkBin = path.join(repoRoot, "tests", "fake-sdk-runtime.mjs");
const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    cleanup(dir);
  }
});

function tempDir(prefix) {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

describe("sdk client, content blocks, catalog & plugins", () => {
  it("maps sdk stop reasons accurately without conflating aborted/blocked with success", () => {
    assert.equal(DEFAULT_SDK_PROFILE, "sdk");
    assert.deepEqual(mapSdkStopReason("completed"), {
      stopReason: "end_turn",
      sdkStopReason: "completed",
      exitStatus: 0
    });
    assert.deepEqual(mapSdkStopReason("aborted"), {
      stopReason: "aborted",
      sdkStopReason: "aborted",
      exitStatus: 1
    });
    assert.deepEqual(mapSdkStopReason("blocked"), {
      stopReason: "blocked",
      sdkStopReason: "blocked",
      exitStatus: 1
    });
    assert.deepEqual(mapSdkStopReason("max-tokens"), {
      stopReason: "max_tokens",
      sdkStopReason: "max-tokens",
      exitStatus: 1
    });
    assert.deepEqual(mapSdkStopReason("max-tokens", { maxTokensAsSuccess: true }), {
      stopReason: "max_tokens",
      sdkStopReason: "max-tokens",
      exitStatus: 0
    });
  });

  it("encodes valid images and rejects unsupported mime or oversized files", () => {
    const ws = tempDir("dsh-sdk-img-");
    assert.equal(SUPPORTED_IMAGE_MIMES.has("image/png"), true);
    assert.equal(MAX_IMAGE_BYTES, 20 * 1024 * 1024);

    const pngPath = path.join(ws, "sample.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(pngPath, pngBytes);

    const blocks = buildPromptContentBlocks({ text: "inspect", images: [pngPath] }, ws);
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks[0], { type: "text", text: "inspect" });
    assert.equal(blocks[1].type, "image");
    assert.equal(blocks[1].mimeType, "image/png");
    assert.equal(blocks[1].data, pngBytes.toString("base64"));

    const txtPath = path.join(ws, "notes.txt");
    fs.writeFileSync(txtPath, "plain text", "utf8");
    assert.throws(
      () => buildPromptContentBlocks({ text: "bad", images: [txtPath] }, ws),
      (err) => err instanceof DshRuntimeError && /ERR_UNSUPPORTED_IMAGE_MIME/.test(err.message)
    );

    const hugePath = path.join(ws, "huge.png");
    const fd = fs.openSync(hugePath, "w");
    fs.ftruncateSync(fd, MAX_IMAGE_BYTES + 1);
    fs.closeSync(fd);
    assert.throws(
      () => buildPromptContentBlocks({ text: "huge", images: [hugePath] }, ws),
      (err) => err instanceof DshRuntimeError && /ERR_IMAGE_TOO_LARGE/.test(err.message)
    );
  });

  it("handles initialize, slash command query, subagent wait, cwd switch, and clean shutdown", async () => {
    const ws = tempDir("dsh-sdk-ws-");
    const subDir = path.join(ws, "nested");
    fs.mkdirSync(subDir, { recursive: true });
    const storeFile = path.join(ws, "sessions.json");

    const notifications = [];
    const client = DshSdkClient.start({
      cwd: ws,
      dshBin: fakeSdkBin,
      env: {
        ...process.env,
        FAKE_SDK_SESSION_STORE: storeFile,
        FAKE_SDK_EMIT_SUBAGENT: "1"
      },
      onNotification: (method, params) => {
        notifications.push({ method, params });
      }
    });

    const init = await client.initialize({
      cwd: ws,
      provider: "deepseek-official",
      model: "deepseek-v4-pro",
      approvalRequests: true,
      capabilities: { userQuestions: true }
    });
    assert.equal(init.serverInfo.name, "deepseek-harness-sdk-runtime");

    const cmdRes = await client.query({
      sessionId: "ses_cmd",
      contentBlocks: buildPromptContentBlocks({ text: "/plan build feature" }, ws)
    });
    assert.equal(cmdRes.kind, "command");
    assert.equal(cmdRes.execution.result.kind, "success");

    await client.wait({ sessionId: "ses_cmd" });

    assert.ok(notifications.some((n) => n.method === "session.query.completed"));
    assert.ok(notifications.some((n) => n.method === "subagent.started"));
    assert.ok(notifications.some((n) => n.method === "subagent.finished"));

    const cwdBefore = await client.getWorkingDirectory("ses_cmd");
    assert.equal(cwdBefore.cwd, ws);
    const cwdAfter = await client.setWorkingDirectory("ses_cmd", "nested");
    assert.equal(cwdAfter.cwd, subDir);

    const promptRes = await client.query({
      sessionId: "ses_cmd",
      contentBlocks: buildPromptContentBlocks({ text: "plain question" }, ws)
    });
    assert.equal(promptRes.kind, "prompt");
    await client.wait({ sessionId: "ses_cmd" });

    const down = await client.shutdown();
    assert.equal(down.exited, true);
    assert.equal(down.code, 0);
  });

  it("handles bidirectional approval/request, user-question/ask, and user-question.cancelled", async () => {
    const ws = tempDir("dsh-sdk-rpc-");
    const approvals = [];
    const questions = [];

    const client = DshSdkClient.start({
      cwd: ws,
      dshBin: fakeSdkBin,
      env: {
        ...process.env,
        FAKE_SDK_ASK_APPROVAL: "1",
        FAKE_SDK_ASK_QUESTION: "1"
      },
      onApprovalRequest: async (params) => {
        approvals.push(params);
        return { outcome: "allowed-once" };
      },
      onUserQuestion: async (params) => {
        questions.push(params);
        return {
          answers: params.questions.map((q) => ({ id: q.id, selected: [q.options[0].label] }))
        };
      }
    });

    await client.initialize({
      cwd: ws,
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      approvalRequests: true,
      capabilities: { userQuestions: true }
    });

    await client.prompt({
      sessionId: "ses_rpc",
      contentBlocks: buildPromptContentBlocks({ text: "run rpc" }, ws)
    });
    await client.wait({ sessionId: "ses_rpc" });

    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].toolName, "write_file");
    assert.equal(questions.length, 1);
    assert.equal(questions[0].questions[0].id, "q1");
    await client.shutdown();

    const cancelledEvents = [];
    const client2 = DshSdkClient.start({
      cwd: ws,
      dshBin: fakeSdkBin,
      env: {
        ...process.env,
        FAKE_SDK_ASK_QUESTION: "1",
        FAKE_SDK_CANCEL_QUESTION_MS: "50"
      },
      onUserQuestion: () => new Promise(() => {}),
      onNotification: (method, params) => {
        if (method === "user-question.cancelled") {
          cancelledEvents.push(params);
        }
      }
    });

    await client2.initialize({
      cwd: ws,
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      approvalRequests: true,
      capabilities: { userQuestions: true }
    });
    await client2.prompt({
      sessionId: "ses_timed",
      contentBlocks: buildPromptContentBlocks({ text: "timed question" }, ws)
    });
    await client2.wait({ sessionId: "ses_timed" });
    assert.equal(cancelledEvents.length, 1);
    await client2.shutdown();
  });

  it("resolves effective routes, discovers model catalog, and invokes dsh plugin", async () => {
    const ws = tempDir("dsh-sdk-cat-");
    const route = await resolveEffectiveRoute({ cwd: ws, model: "pro", env: {} });
    assert.equal(route.provider, "deepseek-official");
    assert.equal(route.model, "deepseek-v4-pro");

    const fallback = await resolveEffectiveRoute({ cwd: ws, env: {} });
    assert.equal(fallback.provider, "deepseek-official");
    assert.equal(fallback.model, "deepseek-official");

    const catalog = await discoverModelCatalog({ cwd: ws, dshBin: fakeSdkBin, env: {} });
    assert.ok(Array.isArray(catalog.routes));
    assert.ok(catalog.routes.length >= 1);
    assert.equal(catalog.preferredProvider, "deepseek-official");

    const pluginRes = manageDshPlugins({ action: "list", cwd: ws, env: { DSH_CODEX_DSH_BIN: fakeSdkBin } });
    assert.equal(pluginRes.ok, true);
    assert.match(pluginRes.output, /fake-sdk plugin ok: --profile sdk list/);
  });
});
