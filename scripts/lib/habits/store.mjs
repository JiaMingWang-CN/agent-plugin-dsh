import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  resolveGlobalHabitsDir,
  resolveStateDir,
  withStateLock,
  writeJsonAtomically
} from "../state.mjs";
import { resolveWorkspaceRoot } from "../workspace.mjs";
import { scanWorkspaceHabits } from "./bootstrap.mjs";

export const MAX_HABITS_PROMPT_CHARS = 5600;
const MAX_DECISIONS = 50;

function nowIso() {
  return new Date().toISOString();
}

function generateRuleId(scope, text) {
  const hash = createHash("sha256").update(`${scope}:${text}`).digest("hex").slice(0, 10);
  return `${scope === "global" ? "g" : "w"}-${hash}`;
}

function defaultGlobalHabits() {
  return {
    version: 1,
    updatedAt: null,
    rules: []
  };
}

function defaultWorkspaceHabits(workspaceRoot) {
  return {
    version: 1,
    workspaceRoot,
    bootstrappedAt: null,
    updatedAt: null,
    conventions: {
      docSources: [],
      scripts: {},
      moduleType: null,
      engineNode: null,
      zeroRuntimeDeps: false,
      commitStyle: null
    },
    baselineRules: [],
    rules: [],
    decisions: []
  };
}

function resolveGlobalPaths(env = process.env) {
  const dir = resolveGlobalHabitsDir(env);
  return {
    dir,
    jsonPath: path.join(dir, "global.json"),
    mdPath: path.join(dir, "global.md")
  };
}

function resolveWorkspacePaths(cwd, env = process.env) {
  const stateDir = resolveStateDir(cwd, env);
  return {
    dir: stateDir,
    jsonPath: path.join(stateDir, "habits.json"),
    mdPath: path.join(stateDir, "habits.md")
  };
}

function readJsonOrDefault(filePath, fallback) {
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return { ...fallback, ...parsed };
  } catch {
    return fallback;
  }
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function writeTextAtomically(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temporary, content, "utf8");
    const deadline = Date.now() + 2000;
    for (;;) {
      try {
        fs.renameSync(temporary, filePath);
        break;
      } catch (error) {
        if (!["EACCES", "EBUSY", "EPERM"].includes(error?.code) || Date.now() >= deadline) {
          throw error;
        }
        sleepSync(10);
      }
    }
  } finally {
    if (fs.existsSync(temporary)) {
      fs.unlinkSync(temporary);
    }
  }
}

function renderGlobalMarkdown(globalData) {
  const lines = ["# Global DSH Preferences", ""];
  const rules = Array.isArray(globalData.rules) ? globalData.rules : [];
  if (rules.length === 0) {
    lines.push("- (none)");
  } else {
    const sorted = [...rules].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
    for (const rule of sorted) {
      const pin = rule.pinned ? "[pinned] " : "";
      lines.push(`- (${rule.id}) ${pin}${rule.text}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function buildPromptDigest(globalData, workspaceData) {
  const sections = [];
  let remaining = MAX_HABITS_PROMPT_CHARS;

  const pushSection = (title, items) => {
    if (!items.length || remaining <= 40) {
      return;
    }
    const header = `## ${title}\n`;
    if (header.length >= remaining) {
      return;
    }
    const lines = [header];
    remaining -= header.length;
    for (const item of items) {
      const line = `- ${item}\n`;
      if (line.length > remaining) {
        if (remaining > 20) {
          lines.push(`${line.slice(0, remaining - 4)}...\n`);
          remaining = 0;
        }
        break;
      }
      lines.push(line);
      remaining -= line.length;
    }
    if (lines.length > 1) {
      sections.push(lines.join(""));
    }
  };

  const globalRules = [...(globalData.rules ?? [])].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  pushSection(
    "Global Preferences",
    globalRules.map((rule) => `[${rule.id}]${rule.pinned ? " (pinned)" : ""} ${rule.text}`)
  );

  const wsRules = workspaceData.rules ?? [];
  const pinnedWsRules = wsRules.filter((rule) => rule.pinned);
  const normalWsRules = wsRules.filter((rule) => !rule.pinned);
  pushSection(
    "Pinned Workspace Habits",
    pinnedWsRules.map((rule) => `[${rule.id}] ${rule.text}`)
  );

  const conv = workspaceData.conventions ?? {};
  const convItems = [];
  if (conv.moduleType) {
    convItems.push(`Module type: ${conv.moduleType}`);
  }
  if (conv.engineNode) {
    convItems.push(`Node engine: ${conv.engineNode}`);
  }
  if (conv.zeroRuntimeDeps) {
    convItems.push("Zero runtime npm dependencies");
  }
  if (conv.commitStyle) {
    convItems.push(`Recent git commit style: ${conv.commitStyle}`);
  }
  const scriptNames = Object.keys(conv.scripts ?? {});
  if (scriptNames.length > 0) {
    convItems.push(`Declared scripts: ${scriptNames.join(", ")}`);
  }
  for (const rule of workspaceData.baselineRules ?? []) {
    convItems.push(`[${rule.source}] ${rule.text}`);
  }
  pushSection("Workspace Conventions", convItems);

  pushSection(
    "Learned Workspace Habits",
    normalWsRules.map((rule) => `[${rule.id}] ${rule.text}`)
  );

  const recentDecisions = [...(workspaceData.decisions ?? [])].slice(0, 8);
  pushSection(
    "Recent Human Decisions",
    recentDecisions.map((decision) => {
      const rationale = decision.rationale ? ` — ${decision.rationale.slice(0, 180)}` : "";
      return `[${decision.kind}] ${decision.summary} => ${decision.outcome}${rationale}`;
    })
  );

  const digest = sections.join("\n").trim();
  return digest.length <= MAX_HABITS_PROMPT_CHARS ? digest : digest.slice(0, MAX_HABITS_PROMPT_CHARS);
}

function loadGlobalHabits(env = process.env) {
  const { jsonPath } = resolveGlobalPaths(env);
  return readJsonOrDefault(jsonPath, defaultGlobalHabits());
}

function saveGlobalHabits(data, env = process.env) {
  const { jsonPath, mdPath } = resolveGlobalPaths(env);
  const next = {
    ...defaultGlobalHabits(),
    ...data,
    updatedAt: nowIso()
  };
  writeJsonAtomically(jsonPath, next);
  writeTextAtomically(mdPath, renderGlobalMarkdown(next));
  return next;
}

function saveWorkspaceHabits(cwd, workspaceData, globalData, env = process.env) {
  const { jsonPath, mdPath } = resolveWorkspacePaths(cwd, env);
  const next = {
    ...workspaceData,
    updatedAt: nowIso()
  };
  writeJsonAtomically(jsonPath, next);
  const digest = buildPromptDigest(globalData, next);
  writeTextAtomically(mdPath, `${digest}\n`);
  return { workspace: next, promptDigest: digest, markdownPath: mdPath };
}

export function ensureWorkspaceHabits(cwd, options = {}) {
  const env = options.env ?? process.env;
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const { jsonPath } = resolveWorkspacePaths(workspaceRoot, env);
  const existing = readJsonOrDefault(jsonPath, defaultWorkspaceHabits(workspaceRoot));
  const globalData = loadGlobalHabits(env);

  if (existing.bootstrappedAt && !options.refresh) {
    if (!fs.existsSync(resolveWorkspacePaths(workspaceRoot, env).mdPath)) {
      saveWorkspaceHabits(workspaceRoot, existing, globalData, env);
    }
    return existing;
  }

  const scanned = scanWorkspaceHabits(workspaceRoot);
  const next = {
    ...existing,
    workspaceRoot,
    bootstrappedAt: nowIso(),
    conventions: scanned.conventions,
    baselineRules: scanned.baselineRules
  };
  const saved = saveWorkspaceHabits(workspaceRoot, next, globalData, env);
  return saved.workspace;
}

export function getHabitsSnapshot(cwd, options = {}) {
  const env = options.env ?? process.env;
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const globalData = loadGlobalHabits(env);
  const workspaceData = ensureWorkspaceHabits(workspaceRoot, { env });
  const { mdPath } = resolveWorkspacePaths(workspaceRoot, env);
  const promptDigest = buildPromptDigest(globalData, workspaceData);
  return {
    global: globalData,
    workspace: workspaceData,
    promptDigest,
    markdownPath: mdPath
  };
}

export function upsertHabitRule(cwd, rule, options = {}) {
  const env = options.env ?? process.env;
  const scope = rule?.scope === "global" ? "global" : "workspace";
  const text = String(rule?.text ?? "").trim();
  if (!text) {
    throw new Error("Habit rule text is required.");
  }
  const timestamp = nowIso();
  const id = typeof rule.id === "string" && rule.id.trim() ? rule.id.trim() : generateRuleId(scope, text);
  const entry = {
    id,
    scope,
    text,
    pinned: Boolean(rule.pinned),
    category: typeof rule.category === "string" && rule.category.trim() ? rule.category.trim() : "preference",
    source: typeof rule.source === "string" && rule.source.trim() ? rule.source.trim() : "user",
    updatedAt: timestamp
  };

  if (scope === "global") {
    const globalData = loadGlobalHabits(env);
    const rules = Array.isArray(globalData.rules) ? [...globalData.rules] : [];
    const index = rules.findIndex((item) => item.id === id);
    if (index === -1) {
      rules.unshift({ createdAt: timestamp, ...entry });
    } else {
      rules[index] = { ...rules[index], ...entry };
    }
    saveGlobalHabits({ ...globalData, rules }, env);
    if (cwd) {
      const workspaceData = ensureWorkspaceHabits(cwd, { env });
      saveWorkspaceHabits(cwd, workspaceData, { ...globalData, rules }, env);
    }
    return entry;
  }

  if (!cwd) {
    throw new Error("Workspace habit rules require a cwd.");
  }
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  return withStateLock(
    workspaceRoot,
    () => {
      const globalData = loadGlobalHabits(env);
      const workspaceData = ensureWorkspaceHabits(workspaceRoot, { env });
      const rules = Array.isArray(workspaceData.rules) ? [...workspaceData.rules] : [];
      const index = rules.findIndex((item) => item.id === id);
      if (index === -1) {
        rules.unshift({ createdAt: timestamp, ...entry });
      } else {
        rules[index] = { ...rules[index], ...entry };
      }
      saveWorkspaceHabits(workspaceRoot, { ...workspaceData, rules }, globalData, env);
      return entry;
    },
    env
  );
}

export function removeHabitRule(cwd, ruleId, scope, options = {}) {
  const env = options.env ?? process.env;
  const targetId = String(ruleId ?? "").trim();
  if (!targetId) {
    return false;
  }

  if (scope === "global") {
    const globalData = loadGlobalHabits(env);
    const rules = Array.isArray(globalData.rules) ? globalData.rules : [];
    const nextRules = rules.filter((item) => item.id !== targetId);
    if (nextRules.length === rules.length) {
      return false;
    }
    const savedGlobal = saveGlobalHabits({ ...globalData, rules: nextRules }, env);
    if (cwd) {
      const workspaceData = ensureWorkspaceHabits(cwd, { env });
      saveWorkspaceHabits(cwd, workspaceData, savedGlobal, env);
    }
    return true;
  }

  if (!cwd) {
    return false;
  }
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const globalData = loadGlobalHabits(env);
  const workspaceData = ensureWorkspaceHabits(workspaceRoot, { env });
  const rules = Array.isArray(workspaceData.rules) ? workspaceData.rules : [];
  const nextRules = rules.filter((item) => item.id !== targetId);
  if (nextRules.length === rules.length) {
    return false;
  }
  saveWorkspaceHabits(workspaceRoot, { ...workspaceData, rules: nextRules }, globalData, env);
  return true;
}

export function recordHumanDecision(cwd, decision, options = {}) {
  const env = options.env ?? process.env;
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  return withStateLock(
    workspaceRoot,
    () => {
      const globalData = loadGlobalHabits(env);
      const workspaceData = ensureWorkspaceHabits(workspaceRoot, { env });

      const record = {
        interactionId: String(decision?.interactionId ?? ""),
        kind: decision?.kind === "question" ? "question" : "approval",
        summary: String(decision?.summary ?? "").trim(),
        outcome: String(decision?.outcome ?? "").trim(),
        rationale: typeof decision?.rationale === "string" && decision.rationale.trim() ? decision.rationale.trim() : null,
        timestamp: nowIso()
      };

      const decisions = [record, ...(Array.isArray(workspaceData.decisions) ? workspaceData.decisions : [])].slice(
        0,
        MAX_DECISIONS
      );
      let rules = Array.isArray(workspaceData.rules) ? [...workspaceData.rules] : [];
      if (typeof decision?.extractedRuleText === "string" && decision.extractedRuleText.trim()) {
        const text = decision.extractedRuleText.trim();
        const id = generateRuleId("workspace", text);
        const idx = rules.findIndex((item) => item.id === id);
        const ruleEntry = {
          id,
          scope: "workspace",
          text,
          pinned: false,
          category: "learned",
          source: "human-decision",
          createdAt: record.timestamp,
          updatedAt: record.timestamp
        };
        if (idx === -1) {
          rules.unshift(ruleEntry);
        } else {
          rules[idx] = { ...rules[idx], ...ruleEntry };
        }
      }

      const saved = saveWorkspaceHabits(workspaceRoot, { ...workspaceData, decisions, rules }, globalData, env);
      return { record, workspace: saved.workspace, promptDigest: saved.promptDigest };
    },
    env
  );
}
