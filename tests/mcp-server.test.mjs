import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import { stopDaemonIfRunning } from "../scripts/lib/daemon/client.mjs";
import { MAX_IMAGE_BYTES } from "../scripts/lib/sdk/content.mjs";
import { cleanup, makeTempDir, repoRoot } from "./helpers.mjs";

const mcpServerEntry = path.join(repoRoot, "scripts", "dsh-mcp-server.mjs");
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

function spawnMcpClient(env) {
  const child = spawn(process.execPath, [mcpServerEntry], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });

  let buffer = "";
  let reqId = 0;
  const pending = new Map();
  let stderr = "";

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.once("exit", (code) => {
    for (const entry of pending.values()) {
      entry.reject(new Error(`MCP server exited with code ${code}: ${stderr.trim()}`));
    }
    pending.clear();
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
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
      const frame = JSON.parse(line);
      if (frame.id !== undefined && pending.has(frame.id)) {
        const entry = pending.get(frame.id);
        pending.delete(frame.id);
        if (frame.error) {
          entry.reject(new Error(frame.error.message || JSON.stringify(frame.error)));
        } else {
          entry.resolve(frame.result);
        }
      }
    }
  });

  const request = (method, params = {}) => {
    const id = (reqId += 1);
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };

  const callTool = async (name, args = {}) => {
    const res = await request("tools/call", { name, arguments: args });
    const text = res.content?.[0]?.text || "";
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { text };
    }
    return { raw: res, isError: Boolean(res.isError), data: parsed };
  };

  const close = () => {
    child.stdin.end();
    child.kill();
  };

  return { request, callTool, close, getStderr: () => stderr };
}

describe("dsh-mcp-server stdio MCP control plane", () => {
  it("exposes the 8 locked tools with <=64 char names and readOnlyHint annotations", async () => {
    const dataRoot = makeTempDir("dsh-mcp-data-");
    const ws = makeTempDir("dsh-mcp-ws-");
    tempDirs.push(dataRoot, ws);
    activeDataRoots.push(dataRoot);

    const env = {
      DSH_COMPANION_DATA: dataRoot,
      DSH_CODEX_DSH_BIN: fakeSdkBin,
      FAKE_SDK_SESSION_STORE: path.join(ws, ".sessions.json")
    };

    const mcp = spawnMcpClient(env);
    try {
      const init = await mcp.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" }
      });
      assert.equal(init.serverInfo.name, "dsh");

      const listed = await mcp.request("tools/list", {});
      const names = listed.tools.map((t) => t.name);
      assert.deepEqual(names, [
        "dsh_session_run",
        "dsh_session_manage",
        "dsh_job_status",
        "dsh_job_result",
        "dsh_pending_respond",
        "dsh_plugin_manage",
        "dsh_habits",
        "dsh_review"
      ]);

      for (const tool of listed.tools) {
        assert.ok(`mcp__dsh__${tool.name}`.length <= 64, `${tool.name} exceeds 64 char MCP name limit`);
      }

      const byName = new Map(listed.tools.map((t) => [t.name, t]));
      assert.equal(byName.get("dsh_job_status").annotations?.readOnlyHint, true);
      assert.equal(byName.get("dsh_job_result").annotations?.readOnlyHint, true);
      assert.equal(byName.get("dsh_review").annotations?.readOnlyHint, true);

      // Async run (wait: false default)
      const bg = await mcp.callTool("dsh_session_run", {
        cwd: ws,
        prompt: "/plan design api"
      });
      assert.equal(bg.isError, false);
      assert.ok(bg.data.jobId);
      assert.ok(bg.data.sessionId);

      const waited = await mcp.callTool("dsh_job_status", {
        cwd: ws,
        job_id: bg.data.jobId,
        wait: true
      });
      assert.equal(waited.isError, false);
      assert.equal(waited.data.job.status, "completed");

      // Multimodal PNG image
      const pngPath = path.join(ws, "ok.png");
      fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const imgRun = await mcp.callTool("dsh_session_run", {
        cwd: ws,
        prompt: "inspect screenshot",
        images: [pngPath],
        wait: true
      });
      assert.equal(imgRun.isError, false);
      assert.match(imgRun.data.finalResponse, /\[images:1\]/);

      // Oversized image returns isError: true without crashing MCP server
      const hugePath = path.join(ws, "huge.png");
      const fd = fs.openSync(hugePath, "w");
      fs.ftruncateSync(fd, MAX_IMAGE_BYTES + 1);
      fs.closeSync(fd);
      const hugeRes = await mcp.callTool("dsh_session_run", {
        cwd: ws,
        prompt: "too big",
        images: [hugePath],
        wait: true
      });
      assert.equal(hugeRes.isError, true);

      // Plugin safety confirmation in supervised mode
      const pluginNeedConfirm = await mcp.callTool("dsh_plugin_manage", {
        cwd: ws,
        action: "add",
        package_name: "@example/foo"
      });
      assert.equal(pluginNeedConfirm.isError, false);
      assert.equal(pluginNeedConfirm.data.requiresConfirmation, true);

      const pluginConfirmed = await mcp.callTool("dsh_plugin_manage", {
        cwd: ws,
        action: "add",
        package_name: "@example/foo",
        confirmed: true
      });
      assert.equal(pluginConfirmed.isError, false);
      assert.equal(pluginConfirmed.data.ok, true);
    } finally {
      mcp.close();
    }
  });

  it("handles waiting_human approval via dsh_pending_respond and persists rationale to dsh_habits", async () => {
    const dataRoot = makeTempDir("dsh-mcp-gov-data-");
    const ws = makeTempDir("dsh-mcp-gov-ws-");
    tempDirs.push(dataRoot, ws);
    activeDataRoots.push(dataRoot);

    const highRisk = JSON.stringify({
      toolName: "run_command",
      args: { command: "git push origin main" },
      reason: "Push release"
    });
    const env = {
      DSH_COMPANION_DATA: dataRoot,
      DSH_CODEX_DSH_BIN: fakeSdkBin,
      FAKE_SDK_SESSION_STORE: path.join(ws, ".sessions.json"),
      FAKE_SDK_ASK_APPROVAL: highRisk,
      FAKE_SDK_REPLY: "MCP-PUSH-DONE"
    };

    const mcp = spawnMcpClient(env);
    try {
      await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

      const run = await mcp.callTool("dsh_session_run", {
        cwd: ws,
        prompt: "push release",
        wait: true
      });
      assert.equal(run.isError, false);
      assert.equal(run.data.status, "waiting_human");

      const pending = await mcp.callTool("dsh_pending_respond", {
        cwd: ws,
        action: "list"
      });
      assert.equal(pending.data.interactions.length, 1);
      const interactionId = pending.data.interactions[0].interactionId;

      const responded = await mcp.callTool("dsh_pending_respond", {
        cwd: ws,
        action: "respond",
        interaction_id: interactionId,
        outcome: "allowed-once",
        rationale: "允许测试脚本",
        wait: true
      });
      assert.equal(responded.isError, false);
      assert.equal(responded.data.job.status, "completed");

      const habits = await mcp.callTool("dsh_habits", {
        cwd: ws,
        action: "get"
      });
      assert.equal(habits.isError, false);
      assert.ok(habits.data.workspace.decisions.some((d) => d.rationale === "允许测试脚本"));
    } finally {
      mcp.close();
    }
  });

  it("M3: parses Content-Length with Content-Type/leading blank lines and drains in-flight requests on stdin EOF", async () => {
    const dataRoot = makeTempDir("dsh-mcp-m3-data-");
    const ws = makeTempDir("dsh-mcp-m3-ws-");
    tempDirs.push(dataRoot, ws);
    activeDataRoots.push(dataRoot);

    const child = spawn(process.execPath, [mcpServerEntry], {
      env: {
        ...process.env,
        DSH_COMPANION_DATA: dataRoot,
        DSH_CODEX_DSH_BIN: fakeSdkBin,
        FAKE_SDK_SESSION_STORE: path.join(ws, ".sessions.json")
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    const stdoutChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));

    const sendCL = (obj) => {
      const body = JSON.stringify(obj);
      const len = Buffer.byteLength(body, "utf8");
      return `\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${len}\r\n\r\n${body}`;
    };

    child.stdin.write(
      sendCL({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "cl-test", version: "1" } }
      })
    );
    child.stdin.write(
      sendCL({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "dsh_habits", arguments: { cwd: ws, action: "get" } }
      })
    );
    child.stdin.end();

    const code = await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(code, 0);
    const out = Buffer.concat(stdoutChunks).toString("utf8");
    assert.match(out, /"id":1/);
    assert.match(out, /"id":2/);
    assert.match(out, /Content-Length:/i);
  });

  it("M3 regression: handles line-delimited JSON frames with leading spaces or tabs without hanging", async () => {
    const dataRoot = makeTempDir("dsh-mcp-m3-ws-data-");
    const ws = makeTempDir("dsh-mcp-m3-ws-dir-");
    tempDirs.push(dataRoot, ws);
    activeDataRoots.push(dataRoot);

    const child = spawn(process.execPath, [mcpServerEntry], {
      env: { ...process.env, DSH_COMPANION_DATA: dataRoot, DSH_CODEX_DSH_BIN: fakeSdkBin },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    const stdoutChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));

    child.stdin.write('  \t{"jsonrpc":"2.0","id":99,"method":"ping","params":{}}\n');
    child.stdin.end();

    const code = await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(code, 0);
    const out = Buffer.concat(stdoutChunks).toString("utf8");
    assert.match(out, /"id":99/);
  });
});
