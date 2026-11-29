#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP control-plane server for agent-plugin-dsh.
 * Exposes 8 orthogonal tools over the resident dsh-daemon.
 */

import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { daemonRequest } from "./lib/daemon/client.mjs";
import { collectReviewContext, resolveReviewTarget } from "./lib/git.mjs";
import { McpStdioServer } from "./lib/mcp/stdio-server.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./lib/prompts.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function buildReviewPrompt({ adversarial, context, focusText }) {
  const template = loadPromptTemplate(ROOT_DIR, adversarial ? "adversarial-review" : "review");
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

const TOOLS = [
  {
    name: "dsh_session_run",
    description:
      "Create or continue a DSH SDK session with text, native slash commands (/plan, /goal, /compact, /permission), or multimodal images. Runs asynchronously by default (wait=false) and returns jobId + sessionId.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Prompt text or native slash command (/plan, /goal, /compact, /permission)." },
        session_id: { type: "string", description: "Optional existing root sessionId to continue." },
        cwd: { type: "string", description: "Workspace directory path." },
        images: {
          type: "array",
          description: "Optional list of image file paths or inline { data, mimeType, name } objects (png/jpeg/webp/gif, <=20MB).",
          items: {}
        },
        model: { type: "string", description: "Model id or alias (flash, pro)." },
        provider: { type: "string", description: "Optional provider id." },
        effort: { type: "string", description: "Optional reasoning effort." },
        read_only: { type: "boolean", description: "When true, protocol hard gate rejects mutating approvals. Defaults to false." },
        followup: { type: "boolean", description: "Allow appending a follow-up prompt to a currently running session. Defaults to false." },
        governance_mode: { type: "string", enum: ["supervised", "delegated"], description: "Optional per-run governance mode override." },
        wait: { type: "boolean", description: "Wait until completion or waiting_human. Defaults to false." },
        timeout_sec: { type: "number", description: "Optional wait timeout in seconds." }
      },
      required: ["prompt"]
    },
    handler: async (args) =>
      daemonRequest("POST", "/v1/runs", {
        cwd: args.cwd || process.cwd(),
        prompt: args.prompt,
        sessionId: args.session_id || null,
        images: args.images || [],
        model: args.model || null,
        provider: args.provider || null,
        effort: args.effort || null,
        readOnly: Boolean(args.read_only),
        followup: Boolean(args.followup),
        governanceMode: args.governance_mode || undefined,
        wait: Boolean(args.wait),
        timeoutSec: args.timeout_sec
      })
  },
  {
    name: "dsh_session_manage",
    description: "Manage DSH SDK sessions: list, get, resume, set_cwd, set_governance (supervised|delegated), or cancel.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "get", "resume", "set_cwd", "set_governance", "cancel"] },
        session_id: { type: "string" },
        cwd: { type: "string" },
        target_path: { type: "string" },
        governance_mode: { type: "string", enum: ["supervised", "delegated"] },
        scope: { type: "string", enum: ["session", "workspace"] }
      },
      required: ["action"]
    },
    handler: async (args) => {
      const cwd = args.cwd || process.cwd();
      if (args.action === "list") {
        return daemonRequest("GET", `/v1/sessions?cwd=${encodeURIComponent(cwd)}`);
      }
      if (args.action === "set_governance" && (!args.session_id || args.scope === "workspace")) {
        return daemonRequest("POST", "/v1/mode", {
          cwd,
          governanceMode: args.governance_mode,
          scope: args.scope || "workspace",
          sessionId: args.session_id || null
        });
      }
      if (!args.session_id) {
        throw new Error(`dsh_session_manage action "${args.action}" requires session_id.`);
      }
      return daemonRequest("POST", `/v1/sessions/${encodeURIComponent(args.session_id)}/manage`, {
        cwd,
        action: args.action,
        targetPath: args.target_path,
        governanceMode: args.governance_mode,
        scope: args.scope
      });
    }
  },
  {
    name: "dsh_job_status",
    description: "Inspect cross-host DSH job status, waiting_human interactions, and progress.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        cwd: { type: "string" },
        all: { type: "boolean" },
        wait: { type: "boolean" },
        timeout_sec: { type: "number" }
      }
    },
    handler: async (args) => {
      const cwd = args.cwd || process.cwd();
      if (args.job_id) {
        const waitParam = args.wait ? "&wait=1" : "";
        const timeoutParam = args.timeout_sec ? `&timeoutMs=${Math.round(args.timeout_sec * 1000)}` : "";
        return daemonRequest(
          "GET",
          `/v1/jobs/${encodeURIComponent(args.job_id)}?cwd=${encodeURIComponent(cwd)}${waitParam}${timeoutParam}`
        );
      }
      return daemonRequest("GET", `/v1/jobs?cwd=${encodeURIComponent(cwd)}${args.all ? "&all=1" : ""}`);
    }
  },
  {
    name: "dsh_job_result",
    description: "Retrieve structured output and audit metadata for a finished DSH job.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        cwd: { type: "string" }
      }
    },
    handler: async (args) => {
      const cwd = args.cwd || process.cwd();
      const target = args.job_id ? encodeURIComponent(args.job_id) : "latest";
      return daemonRequest("GET", `/v1/jobs/${target}/result?cwd=${encodeURIComponent(cwd)}`);
    }
  },
  {
    name: "dsh_pending_respond",
    description: "List pending approval/question interactions or submit a decision and optional rationale.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "respond"] },
        interaction_id: { type: "string" },
        outcome: { type: "string", enum: ["allowed-once", "rejected", "cancelled"] },
        answers: { type: "array", items: { type: "object" } },
        rationale: { type: "string" },
        cwd: { type: "string" },
        wait: { type: "boolean" },
        timeout_sec: { type: "number" }
      },
      required: ["action"]
    },
    handler: async (args) => {
      const cwd = args.cwd || process.cwd();
      if (args.action === "list") {
        return daemonRequest("GET", `/v1/interactions?cwd=${encodeURIComponent(cwd)}`);
      }
      if (!args.interaction_id) {
        throw new Error("dsh_pending_respond action \"respond\" requires interaction_id.");
      }
      return daemonRequest("POST", `/v1/interactions/${encodeURIComponent(args.interaction_id)}/respond`, {
        cwd,
        outcome: args.outcome,
        answers: args.answers,
        rationale: args.rationale || null,
        wait: Boolean(args.wait),
        timeoutSec: args.timeout_sec
      });
    }
  },
  {
    name: "dsh_plugin_manage",
    description: "List, add, or remove DSH SDK plugins via `dsh plugin --profile sdk`.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "add", "remove"] },
        package_name: { type: "string" },
        confirmed: { type: "boolean" },
        cwd: { type: "string" }
      },
      required: ["action"]
    },
    handler: async (args) =>
      daemonRequest("POST", "/v1/plugins", {
        cwd: args.cwd || process.cwd(),
        action: args.action,
        packageName: args.package_name || null,
        confirmed: Boolean(args.confirmed)
      })
  },
  {
    name: "dsh_habits",
    description: "Read, refresh, upsert, or remove global and per-workspace project habits.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "refresh", "upsert", "remove"] },
        scope: { type: "string", enum: ["workspace", "global"] },
        rule_id: { type: "string" },
        text: { type: "string" },
        pinned: { type: "boolean" },
        category: { type: "string" },
        cwd: { type: "string" }
      },
      required: ["action"]
    },
    handler: async (args) =>
      daemonRequest("POST", "/v1/habits", {
        cwd: args.cwd || process.cwd(),
        action: args.action,
        scope: args.scope || "workspace",
        ruleId: args.rule_id,
        text: args.text,
        pinned: Boolean(args.pinned),
        category: args.category
      })
  },
  {
    name: "dsh_review",
    description: "Run a read-only standard or adversarial code review via DSH SDK.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        focus: { type: "string" },
        adversarial: { type: "boolean" },
        base: { type: "string" },
        scope: { type: "string", enum: ["auto", "working-tree", "branch"] },
        model: { type: "string" },
        provider: { type: "string" },
        effort: { type: "string" },
        wait: { type: "boolean" },
        cwd: { type: "string" }
      }
    },
    handler: async (args) => {
      const cwd = args.cwd || process.cwd();
      const target = resolveReviewTarget(cwd, { base: args.base, scope: args.scope });
      const context = collectReviewContext(cwd, target);
      const prompt = buildReviewPrompt({
        adversarial: Boolean(args.adversarial),
        context,
        focusText: args.focus || ""
      });
      return daemonRequest("POST", "/v1/runs", {
        cwd,
        prompt,
        model: args.model || null,
        provider: args.provider || null,
        effort: args.effort || null,
        readOnly: true,
        resumable: false,
        wait: args.wait !== false,
        kind: args.adversarial ? "adversarial-review" : "review",
        title: args.adversarial ? "DSH Adversarial Review" : "DSH Review"
      });
    }
  }
];

const server = new McpStdioServer({
  name: "dsh",
  version: "0.4.0",
  tools: TOOLS
});
server.start();
