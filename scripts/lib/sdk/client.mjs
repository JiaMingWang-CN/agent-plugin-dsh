import { spawn } from "node:child_process";
import process from "node:process";

import { DshRuntimeError, buildLaunch, resolveDshCommand } from "../dsh.mjs";
import { terminateProcessTree } from "../process.mjs";

export const DEFAULT_SDK_PROFILE = "sdk";
const STDERR_TAIL_LIMIT = 200;
const INITIALIZE_TIMEOUT_MS = 30000;
const SHUTDOWN_RPC_TIMEOUT_MS = 5000;
const SHUTDOWN_EOF_TIMEOUT_MS = 10000;

export function mapSdkStopReason(sdkReason, options = {}) {
  const normalized = String(sdkReason || "error").trim().toLowerCase();
  if (normalized === "completed" || normalized === "end_turn") {
    return { stopReason: "end_turn", sdkStopReason: "completed", exitStatus: 0 };
  }
  if (normalized === "max-tokens" || normalized === "max_tokens") {
    return {
      stopReason: "max_tokens",
      sdkStopReason: "max-tokens",
      exitStatus: options.maxTokensAsSuccess ? 0 : 1
    };
  }
  if (normalized === "cancelled" || normalized === "canceled") {
    return { stopReason: "cancelled", sdkStopReason: "cancelled", exitStatus: 1 };
  }
  if (normalized === "aborted") {
    return { stopReason: "aborted", sdkStopReason: "aborted", exitStatus: 1 };
  }
  if (normalized === "blocked") {
    return { stopReason: "blocked", sdkStopReason: "blocked", exitStatus: 1 };
  }
  return { stopReason: normalized || "error", sdkStopReason: normalized || "error", exitStatus: 1 };
}

function assertSafeProfile(profile) {
  if (!/^[A-Za-z0-9._-]+$/.test(profile)) {
    throw new DshRuntimeError(`Unsupported dsh profile name "${profile}".`);
  }
}

export class DshSdkClient {
  #child;
  #pending = new Map();
  #buffer = "";
  #exit = null;
  #exitSignal = null;
  #spawnError = null;
  #stderrTail = [];
  #stderrRest = "";
  #exitWaiters = [];
  #requestSerial = 0;
  #onApprovalRequest;
  #onUserQuestion;
  #onNotification;

  constructor(child, options = {}) {
    this.#child = child;
    this.platform = options.platform || process.platform;
    this.cwd = options.cwd || process.cwd();
    this.command = options.command || "dsh";
    this.#onApprovalRequest = options.onApprovalRequest || null;
    this.#onUserQuestion = options.onUserQuestion || null;
    this.#onNotification = options.onNotification || null;

    child.stdin.on("error", () => {
      // Ignore EPIPE / broken pipe when a worker is terminated while answering a server request.
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.#onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => this.#onStderr(chunk));
    child.once("error", (error) => {
      this.#spawnError = error;
      this.#failAll(new DshRuntimeError(`failed to start ${this.command}: ${error.message}`));
    });
    child.once("exit", (code, signal) => {
      this.#exitSignal = signal || null;
      this.#exit = code === null || code === undefined ? (signal ? 1 : 0) : code;
      for (const waiter of this.#exitWaiters.splice(0)) {
        waiter(this.#exit);
      }
      this.#failAll(this.#closedError("SDK runtime exited"));
    });
  }

  static start(options = {}) {
    const platform = options.platform || process.platform;
    const env = options.env || process.env;
    const profile = options.profile || DEFAULT_SDK_PROFILE;
    assertSafeProfile(profile);
    const command = options.dshBin || resolveDshCommand(env);
    const launch = buildLaunch(command, ["--profile", profile], platform);
    const child = spawn(launch.command, launch.args, {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: launch.shell,
      detached: platform !== "win32",
      windowsHide: true
    });
    return new DshSdkClient(child, {
      platform,
      cwd: options.cwd,
      command,
      onApprovalRequest: options.onApprovalRequest,
      onUserQuestion: options.onUserQuestion,
      onNotification: options.onNotification
    });
  }

  get identity() {
    const pid = this.#child.pid === undefined ? null : this.#child.pid;
    return { pid, pgid: this.platform === "win32" ? null : pid };
  }

  get exitCode() {
    return this.#exit;
  }

  get stderrTail() {
    return this.#stderrTail.join("\n");
  }

  #onStderr(chunk) {
    this.#stderrRest += chunk;
    const lines = this.#stderrRest.split(/\r?\n/);
    this.#stderrRest = lines.pop() || "";
    this.#stderrTail.push(...lines.filter(Boolean));
    if (this.#stderrTail.length > STDERR_TAIL_LIMIT) {
      this.#stderrTail.splice(0, this.#stderrTail.length - STDERR_TAIL_LIMIT);
    }
  }

  #closedError(reason) {
    const parts = [`${this.command}: ${reason}`];
    if (this.#spawnError) {
      parts.push(`spawn error: ${this.#spawnError.message}`);
    }
    if (this.#exit !== null) {
      parts.push(`exit code: ${this.#exit}${this.#exitSignal ? ` (signal ${this.#exitSignal})` : ""}`);
    }
    if (this.#stderrTail.length > 0) {
      parts.push(`stderr tail:\n${this.#stderrTail.join("\n")}`);
    }
    return new DshRuntimeError(parts.join("\n"));
  }

  #failAll(error) {
    for (const pending of this.#pending.values()) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pending.reject(error);
    }
    this.#pending.clear();
  }

  #onData(chunk) {
    this.#buffer += chunk;
    for (;;) {
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (!line) {
        continue;
      }
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      this.#dispatch(frame);
    }
  }

  #dispatch(frame) {
    if (typeof frame.method === "string" && frame.id !== undefined) {
      this.#handleServerRequest(frame);
      return;
    }
    if (typeof frame.method === "string" && frame.id === undefined) {
      try {
        this.#onNotification?.(frame.method, frame.params ?? {});
      } catch {
        // Notification handlers must not crash the transport loop.
      }
      return;
    }
    const pending = this.#pending.get(frame.id);
    if (!pending) {
      return;
    }
    this.#pending.delete(frame.id);
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    if (frame.error) {
      const detail = frame.error.message === undefined ? JSON.stringify(frame.error) : frame.error.message;
      pending.reject(new DshRuntimeError(`${pending.method} failed: ${detail}`));
      return;
    }
    pending.resolve(frame.result);
  }

  async #handleServerRequest(frame) {
    try {
      let result = {};
      if (frame.method === "approval/request") {
        if (this.#onApprovalRequest) {
          result = (await this.#onApprovalRequest(frame.params ?? {})) ?? { outcome: "rejected" };
        } else {
          result = { outcome: "rejected" };
        }
      } else if (frame.method === "user-question/ask") {
        if (this.#onUserQuestion) {
          result = (await this.#onUserQuestion(frame.params ?? {})) ?? { cancelled: true };
        } else {
          result = { cancelled: true };
        }
      }
      if (this.#exit === null && !this.#child.stdin.destroyed) {
        this.#write({ jsonrpc: "2.0", id: frame.id, result });
      }
    } catch (error) {
      if (this.#exit === null && !this.#child.stdin.destroyed) {
        this.#write({
          jsonrpc: "2.0",
          id: frame.id,
          error: { code: -32000, message: error instanceof Error ? error.message : String(error) }
        });
      }
    }
  }

  #write(message) {
    if (this.#exit !== null || this.#child.stdin.destroyed) {
      throw this.#closedError("cannot write, the SDK runtime is gone");
    }
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params, timeoutMs) {
    const id = `sdk_${(this.#requestSerial += 1)}_${Date.now().toString(36)}`;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? null
          : setTimeout(() => {
              this.#pending.delete(id);
              reject(new DshRuntimeError(`${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
      this.#pending.set(id, { method, resolve, reject, timer });
      try {
        this.#write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.#pending.delete(id);
        if (timer) {
          clearTimeout(timer);
        }
        reject(error);
      }
    });
  }

  initialize(params) {
    return this.request("initialize", params, INITIALIZE_TIMEOUT_MS);
  }

  prompt(params) {
    return this.request("session/prompt", params);
  }

  query(params) {
    return this.request("session/query", params);
  }

  resume(params) {
    return this.request("session/resume", params);
  }

  wait(params) {
    return this.request("session/wait", params);
  }

  getWorkingDirectory(sessionId) {
    return this.request("session/working-directory/get", { sessionId });
  }

  setWorkingDirectory(sessionId, targetPath) {
    return this.request("session/working-directory/set", { sessionId, path: targetPath });
  }

  #waitForExit(timeoutMs) {
    if (this.#exit !== null) {
      return Promise.resolve(this.#exit);
    }
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, timeoutMs);
      this.#exitWaiters.push((code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(code);
        }
      });
    });
  }

  async shutdown() {
    if (this.#exit !== null) {
      return { exited: true, code: this.#exit, method: "already-exited" };
    }
    try {
      await this.request("shutdown", {}, SHUTDOWN_RPC_TIMEOUT_MS);
      const code = await this.#waitForExit(SHUTDOWN_EOF_TIMEOUT_MS);
      if (code !== null) {
        return { exited: true, code, method: "rpc-shutdown" };
      }
    } catch {
      // Fall back to EOF and forced termination.
    }

    try {
      if (!this.#child.stdin.destroyed) {
        this.#child.stdin.end();
      }
      const code = await this.#waitForExit(3000);
      if (code !== null) {
        return { exited: true, code, method: "stdin-eof" };
      }
    } catch {
      // Fall through to terminate.
    }

    const terminated = await this.terminate();
    return { exited: terminated.exited, code: this.#exit, method: terminated.method };
  }

  async terminate() {
    if (this.#exit !== null) {
      return { exited: true, method: "already-exited" };
    }
    const { pid, pgid } = this.identity;
    if (!pid) {
      return { exited: true, method: "no-pid" };
    }
    const report = await terminateProcessTree(pid, { pgid, platform: this.platform });
    return { exited: Boolean(report.exited || this.#exit !== null), method: report.method || "terminate" };
  }
}
