import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { runCommand } from "../process.mjs";

const DOC_CANDIDATES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"];
const RULE_KEYWORDS = /\b(must|never|do not|don't|always|keep|avoid|required|forbid|prohibit|strict|invariant|zero|test)\b|必须|严禁|不得|不要|禁止|保持|始终|同步/i;
const CONVENTIONAL_COMMIT_RE = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?!?:\s+/i;
const CJK_RE = /[\u4e00-\u9fff]/;

function makeRuleId(prefix, text) {
  const hash = createHash("sha256").update(`${prefix}:${text}`).digest("hex").slice(0, 10);
  return `${prefix}-${hash}`;
}

function extractDocRules(filePath, fileName) {
  const rules = [];
  let content = "";
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return rules;
  }

  const lines = content.split(/\r?\n/);
  let inCodeFence = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !line) {
      continue;
    }
    const bullet = line.replace(/^[-*+]\s+/, "").replace(/^\d+\.\s+/, "").trim();
    if (bullet.length < 12 || bullet.length > 220) {
      continue;
    }
    if ((line.startsWith("-") || line.startsWith("*") || /^\d+\.\s+/.test(line)) && RULE_KEYWORDS.test(bullet)) {
      rules.push({
        id: makeRuleId("doc", `${fileName}:${bullet}`),
        text: bullet,
        category: "convention",
        source: fileName
      });
    }
    if (rules.length >= 12) {
      break;
    }
  }
  return rules;
}

function detectCommitStyle(workspaceRoot) {
  const result = runCommand("git", ["log", "-n", "30", "--pretty=format:%s"], { cwd: workspaceRoot });
  if (result.error || result.status !== 0) {
    return null;
  }
  const subjects = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (subjects.length === 0) {
    return null;
  }

  const conventionalCount = subjects.filter((subject) => CONVENTIONAL_COMMIT_RE.test(subject)).length;
  const cjkCount = subjects.filter((subject) => CJK_RE.test(subject)).length;
  const parts = [];
  if (conventionalCount >= Math.ceil(subjects.length * 0.5)) {
    parts.push(`conventional (${conventionalCount}/${subjects.length})`);
  } else {
    parts.push("freeform");
  }
  if (cjkCount >= Math.ceil(subjects.length * 0.5)) {
    parts.push("zh");
  } else if (cjkCount === 0) {
    parts.push("en");
  } else {
    parts.push("mixed-zh-en");
  }
  return parts.join(", ");
}

export function scanWorkspaceHabits(workspaceRoot) {
  const docSources = [];
  const baselineRules = [];
  const seenTexts = new Set();

  for (const docName of DOC_CANDIDATES) {
    const fullPath = path.join(workspaceRoot, docName);
    if (!fs.existsSync(fullPath)) {
      continue;
    }
    docSources.push(docName);
    for (const rule of extractDocRules(fullPath, docName)) {
      const normalized = rule.text.toLowerCase();
      if (seenTexts.has(normalized)) {
        continue;
      }
      seenTexts.add(normalized);
      baselineRules.push(rule);
    }
  }

  let scripts = {};
  let moduleType = null;
  let engineNode = null;
  let zeroRuntimeDeps = false;

  const packageJsonPath = path.join(workspaceRoot, "package.json");
  if (fs.existsSync(packageJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
      if (pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts)) {
        scripts = Object.fromEntries(
          Object.entries(pkg.scripts).filter(([, value]) => typeof value === "string")
        );
      }
      moduleType = typeof pkg.type === "string" ? pkg.type : null;
      engineNode = typeof pkg.engines?.node === "string" ? pkg.engines.node : null;
      const deps = pkg.dependencies && typeof pkg.dependencies === "object" ? Object.keys(pkg.dependencies) : [];
      zeroRuntimeDeps = deps.length === 0;
    } catch {
      // Ignore malformed package.json during read-only bootstrap.
    }
  }

  const commitStyle = detectCommitStyle(workspaceRoot);

  return {
    conventions: {
      docSources,
      scripts,
      moduleType,
      engineNode,
      zeroRuntimeDeps,
      commitStyle
    },
    baselineRules
  };
}
