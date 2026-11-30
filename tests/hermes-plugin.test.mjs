import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import { startDaemonServer } from "../scripts/lib/daemon/server.mjs";
import { stopDaemonIfRunning } from "../scripts/lib/daemon/client.mjs";
import { upsertHabitRule } from "../scripts/lib/habits/store.mjs";
import { setHermesBinding } from "../scripts/lib/state.mjs";
import { cleanup, makeTempDir, repoRoot } from "./helpers.mjs";

const fakeSdkBin = path.join(repoRoot, "tests", "fake-sdk-runtime.mjs");
const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    cleanup(dir);
  }
});

function detectPython() {
  for (const cmd of ["python", "python3", "py"]) {
    const args = cmd === "py" ? ["-3", "--version"] : ["--version"];
    const res = spawnSync(cmd, args, { encoding: "utf8" });
    if (!res.error && res.status === 0) {
      return { cmd, prefixArgs: cmd === "py" ? ["-3"] : [] };
    }
  }
  return null;
}

const pythonInfo = detectPython();

describe("hermes-plugin gateway bridge & /dsh commands", { skip: !pythonInfo ? "python3 not available" : false }, () => {
  it("handles delegated auto-approval with habits injection and supervised human card + /dsh approve", async () => {
    const dataRoot = makeTempDir("dsh-hermes-data-");
    const ws = makeTempDir("dsh-hermes-ws-");
    tempDirs.push(dataRoot, ws);

    const env = {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      DSH_COMPANION_DATA: dataRoot,
      DSH_CODEX_DSH_BIN: fakeSdkBin,
      FAKE_SDK_SESSION_STORE: path.join(ws, ".sessions.json")
    };

    upsertHabitRule(
      ws,
      {
        scope: "workspace",
        text: "Always prefer zero runtime npm dependencies and fast test runs",
        pinned: true
      },
      { env }
    );
    setHermesBinding(ws, { sessionKey: "tg:chat-42", platform: "telegram", chatId: "42" }, env);

    const server = await startDaemonServer({ dataRoot, env });
    const daemonDir = path.join(dataRoot, "daemon");
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(
      path.join(daemonDir, "daemon.json"),
      JSON.stringify({
        pid: process.pid,
        host: server.host,
        port: server.port,
        token: server.token,
        version: server.version
      }),
      "utf8"
    );

    try {
      const pyScript = `
import importlib.util
import json
import os
import sys
import time
import urllib.request

repo_root = sys.argv[1]
ws = sys.argv[2]
port = int(sys.argv[3])
token = sys.argv[4]

plugin_dir = os.path.join(repo_root, ".hermes-plugin")
spec = importlib.util.spec_from_file_location("dsh_hermes_bridge", os.path.join(plugin_dir, "bridge.py"))
bridge_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge_mod)

class FakeLlm:
    def __init__(self):
        self.calls = []

    def complete_structured(self, system_prompt, user_prompt, schema=None):
        self.calls.append({"system": system_prompt, "user": user_prompt})
        if "approval" in user_prompt.lower() or "toolName" in user_prompt:
            return {"decision": "allowed-once", "rationale": "Matches delegated habit", "matchedHabitIds": []}
        if "extract" in system_prompt.lower() or "habit" in system_prompt.lower():
            return {"ruleText": "Allow snapshot test updates after human approval"}
        return {
            "answers": [{"id": "q1", "selected": ["Yes"], "custom": ""}],
            "rationale": "Matches repo convention",
            "matchedHabitIds": []
        }

class FakeCtx:
    def __init__(self):
        self.llm = FakeLlm()
        self.cards = []
        self.injected = []
        self.commands = {}
        self.skills = []

    def post_card(self, title, body, session_key=None, **kwargs):
        self.cards.append({"title": title, "body": body, "session_key": session_key})

    def inject_message(self, content, role="user", session_key=None, **kwargs):
        self.injected.append({"content": content, "role": role, "session_key": session_key})

    def register_command(self, name, handler, description=""):
        self.commands[name] = handler

    def register_cli_command(self, name, handler, description=""):
        pass

    def register_skill(self, path):
        self.skills.append(path)

def daemon_post(route, payload):
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}{route}",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))

def daemon_get(route):
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}{route}",
        headers={"Authorization": f"Bearer {token}"},
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))

ctx = FakeCtx()
bridge = bridge_mod.DaemonEventBridge(ctx, data_root=os.environ["DSH_COMPANION_DATA"], default_cwd=ws)
bridge.start()

# Wait until daemon sees hermesConnected == True
deadline = time.time() + 5
while time.time() < deadline:
    if daemon_get("/v1/health").get("hermesConnected"):
        break
    time.sleep(0.05)
assert daemon_get("/v1/health").get("hermesConnected") is True, "bridge did not connect SSE"

# 1. Delegated mode: high-risk approval auto-decided by ctx.llm with workspace habits injected
daemon_post("/v1/mode", {"cwd": ws, "governanceMode": "delegated", "scope": "workspace"})
high_risk = json.dumps({"toolName": "run_command", "args": {"command": "git push origin main"}, "reason": "Push"})
res1 = daemon_post("/v1/runs", {
    "cwd": ws,
    "prompt": "push delegated",
    "readOnly": False,
    "wait": True,
    "env": {"FAKE_SDK_ASK_APPROVAL": high_risk, "FAKE_SDK_REPLY": "DELEGATED-OK"}
})
assert res1["status"] == "completed", f"expected completed in delegated mode, got {res1}"
assert res1["finalResponse"] == "DELEGATED-OK"
assert any("zero runtime npm dependencies" in c["system"] for c in ctx.llm.calls), "habits digest missing from llm prompt"

# 2. Supervised mode: routine question auto-answered by Hermes, high-risk approval notifies human card + /dsh approve
daemon_post("/v1/mode", {"cwd": ws, "governanceMode": "supervised", "scope": "workspace"})
routine_q = json.dumps([{"id": "q1", "question": "Use camelCase for helper?", "options": [{"label": "Yes"}, {"label": "No"}]}])
res2 = daemon_post("/v1/runs", {
    "cwd": ws,
    "prompt": "routine question",
    "readOnly": False,
    "wait": True,
    "env": {"FAKE_SDK_ASK_QUESTION": routine_q, "FAKE_SDK_REPLY": "ROUTINE-OK"}
})
assert res2["status"] == "completed", f"expected completed for routine question, got {res2}"

res3 = daemon_post("/v1/runs", {
    "cwd": ws,
    "prompt": "supervised push",
    "readOnly": False,
    "wait": True,
    "env": {"FAKE_SDK_ASK_APPROVAL": high_risk, "FAKE_SDK_REPLY": "SUPERVISED-APPROVED"}
})
assert res3["status"] == "waiting_human", f"expected waiting_human, got {res3}"
iid = res3["pendingInteractions"][0]["interactionId"]

# Wait briefly for SSE waiting_human card & inject_message
deadline = time.time() + 5
while time.time() < deadline and not ctx.injected:
    time.sleep(0.05)
assert len(ctx.cards) >= 1, "expected post_card for waiting_human"
assert len(ctx.injected) >= 1, "expected inject_message for waiting_human"
assert ctx.injected[-1]["session_key"] == "tg:chat-42"

# Approve via /dsh slash command handler
cmd_reply = bridge.handle_dsh_command(
    f"approve {iid} 允许测试快照更新",
    session_key="tg:chat-42",
    platform="telegram",
    cwd=ws,
)
assert "approved" in cmd_reply.lower() or iid in cmd_reply

# Wait for job to complete
job3 = daemon_get(f"/v1/jobs/{res3['jobId']}?cwd={ws}&wait=1&timeoutMs=5000")
assert job3["job"]["status"] == "completed", f"expected completed after /dsh approve, got {job3}"

# Verify rationale persisted in habits AND LLM-extracted rule landed in workspace rules
deadline = time.time() + 5
extracted_landed = False
while time.time() < deadline:
    habits = daemon_get(f"/v1/habits?cwd={ws}")
    if any("Allow snapshot test updates" in r.get("text", "") for r in habits["workspace"].get("rules", [])):
        extracted_landed = True
        break
    time.sleep(0.05)
assert any(d.get("rationale") == "允许测试快照更新" for d in habits["workspace"]["decisions"])
assert extracted_landed, f"expected extracted habit rule to persist, got {habits['workspace'].get('rules')}"

# 3. M2: LLM failure during delegated_hermes must degrade to waiting_human instead of hanging forever
def failing_llm(system_prompt, user_prompt, schema=None):
    raise RuntimeError("simulated LLM outage")

ctx.llm.complete_structured = failing_llm
daemon_post("/v1/mode", {"cwd": ws, "governanceMode": "delegated", "scope": "workspace"})
custom_q = json.dumps([{"id": "custom_q_77", "question": "Proceed with migration?", "intent": {"kind": "plan-review"}}])
res4 = daemon_post("/v1/runs", {
    "cwd": ws,
    "prompt": "degrade on llm failure",
    "readOnly": False,
    "wait": True,
    "env": {"FAKE_SDK_ASK_QUESTION": custom_q, "FAKE_SDK_REPLY": "DEGRADED-ANSWERED"}
})
assert res4["status"] == "waiting_human", f"LLM failure must degrade to waiting_human, got {res4}"
iid4 = res4["pendingInteractions"][0]["interactionId"]

# M4: /dsh answer must resolve non-"q1" question id dynamically
bridge.handle_dsh_command(f"answer {iid4} ProceedNow", session_key="tg:chat-42", platform="telegram", cwd=ws)
job4 = daemon_get(f"/v1/jobs/{res4['jobId']}?cwd={ws}&wait=1&timeoutMs=5000")
assert job4["job"]["status"] == "completed", f"expected completed after /dsh answer, got {job4}"
assert "custom_q_77" in job4["job"]["result"]["finalResponse"]

# M4 tail: /dsh status must reflect 3-tier priority (session > workspace > global > supervised)
fresh_ws = os.path.join(os.path.dirname(ws), "fresh-global-mode-ws")
os.makedirs(fresh_ws, exist_ok=True)
bridge.handle_dsh_command("mode delegated --global", cwd=ws)
status_out = bridge.handle_dsh_command("status", cwd=fresh_ws)
assert "mode=delegated" in status_out, f"expected global mode=delegated in /dsh status, got: {status_out}"

# Workspace override beats global
bridge.handle_dsh_command("mode supervised", cwd=fresh_ws)
ws_status_out = bridge.handle_dsh_command("status", cwd=fresh_ws)
assert "mode=supervised" in ws_status_out, f"expected workspace mode=supervised in /dsh status, got: {ws_status_out}"

# Active session override beats workspace
slow_bg = daemon_post("/v1/runs", {
    "cwd": fresh_ws,
    "prompt": "slow session mode check",
    "readOnly": True,
    "wait": False,
    "env": {"FAKE_SDK_DELAY_MS": "15000", "FAKE_SDK_REPLY": "SLOW-DONE"}
})
active_sid = slow_bg["sessionId"]
daemon_post("/v1/mode", {"cwd": fresh_ws, "governanceMode": "delegated", "scope": "session", "sessionId": active_sid})
session_status_out = bridge.handle_dsh_command("status", cwd=fresh_ws)
daemon_post(f"/v1/jobs/{slow_bg['jobId']}/cancel", {"cwd": fresh_ws})
assert "mode=delegated" in session_status_out, f"expected active session mode=delegated in /dsh status, got: {session_status_out}"

bridge.stop()
print("HERMES_BRIDGE_OK")
`;

      const pyRes = await new Promise((resolve, reject) => {
        const child = spawn(
          pythonInfo.cmd,
          [...pythonInfo.prefixArgs, "-c", pyScript, repoRoot, ws, String(server.port), server.token],
          { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        child.once("error", reject);
        child.once("exit", (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(pyRes.status, 0, `Python bridge test failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
      assert.match(pyRes.stdout, /HERMES_BRIDGE_OK/);
    } finally {
      await server.close();
    }
  });

  it("M2: /dsh probes stale daemon.json, cleans it up, and auto-starts a fresh daemon", async () => {
    const staleDataRoot = makeTempDir("dsh-hermes-stale-data-");
    const ws = makeTempDir("dsh-hermes-stale-ws-");
    tempDirs.push(staleDataRoot, ws);

    const daemonDir = path.join(staleDataRoot, "daemon");
    fs.mkdirSync(daemonDir, { recursive: true });
    // Write a stale daemon.json pointing at an unreachable port
    fs.writeFileSync(
      path.join(daemonDir, "daemon.json"),
      JSON.stringify({ pid: 999999, host: "127.0.0.1", port: 1, token: "dead-token", version: "0.4.0" }),
      "utf8"
    );

    const env = {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      DSH_COMPANION_DATA: staleDataRoot,
      DSH_CODEX_DSH_BIN: fakeSdkBin
    };

    const pyScript = `
import importlib.util, os, sys
repo_root, ws, data_root = sys.argv[1], sys.argv[2], sys.argv[3]
spec = importlib.util.spec_from_file_location("dsh_hermes_bridge", os.path.join(repo_root, ".hermes-plugin", "bridge.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
bridge = mod.DaemonEventBridge(None, data_root=data_root, default_cwd=ws)
out = bridge.handle_dsh_command("status", cwd=ws)
assert out.startswith("DSH status:"), f"unexpected /dsh status output: {out}"
print("STALE_RECOVERED_OK")
`;

    try {
      const pyRes = await new Promise((resolve, reject) => {
        const child = spawn(
          pythonInfo.cmd,
          [...pythonInfo.prefixArgs, "-c", pyScript, repoRoot, ws, staleDataRoot],
          { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        child.once("error", reject);
        child.once("exit", (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(pyRes.status, 0, `Stale daemon recovery failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
      assert.match(pyRes.stdout, /STALE_RECOVERED_OK/);
    } finally {
      await stopDaemonIfRunning({ env }).catch(() => {});
    }
  });
});
