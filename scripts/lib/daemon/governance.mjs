import fs from "node:fs";
import path from "node:path";

const SENSITIVE_NAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_rsa(\.pub)?$/i,
  /^id_ed25519(\.pub)?$/i,
  /^authorized_keys$/i,
  /secret/i,
  /credential/i
];

const SENSITIVE_DIR_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".hermes", ".dsh", ".dsh-companion"]);

const READ_ONLY_TOOLS = new Set([
  "read_file",
  "read",
  "view_file",
  "list_dir",
  "ls",
  "glob",
  "find",
  "grep",
  "search",
  "rg",
  "ripgrep",
  "get_file",
  "stat"
]);

const WORKSPACE_FILE_MUTATING_TOOLS = new Set([
  "write_file",
  "write",
  "edit_file",
  "edit",
  "replace_file",
  "patch_file",
  "apply_patch",
  "create_file",
  "mkdir",
  "create_dir"
]);

const SHELL_TOOLS = new Set([
  "run_command",
  "bash",
  "sh",
  "shell",
  "exec",
  "terminal",
  "command"
]);

const COMPOUND_SHELL_RE = /[;&|`<>]|\$\(|\r|\n/;
const READ_ONLY_COMMAND_PATTERNS = [
  /^git\s+(status|diff|log|show|branch|rev-parse|ls-files)(\s|$)/i,
  /^(rg|ripgrep|grep|ls|dir|pwd|cat|head|tail|wc|find|which|where)(\s|$)/i
];
const SAFE_TEST_BUILD_PATTERNS = [
  /^node\s+--test(\s|$)/i,
  /^npm\s+(test|run\s+[A-Za-z0-9:_-]+)(\s|$)/i,
  /^pnpm\s+(test|run\s+[A-Za-z0-9:_-]+)(\s|$)/i,
  /^yarn\s+(test|[A-Za-z0-9:_-]+)(\s|$)/i,
  /^npx\s+(tsc|eslint|prettier|vitest|jest)(\s|$)/i,
  /^pytest(\s|$)/i,
  /^cargo\s+(test|check|clippy|build)(\s|$)/i,
  /^go\s+(test|vet|build)(\s|$)/i
];

const CRITICAL_QUESTION_KEYWORDS = /\b(delete|destroy|drop|reset|force|push|publish|billing|payment|production|prod|scope|remove|permission|approve|sign.?off)\b|删除|破坏|强制|推送|发布|付费|权限|方案审批|确认/i;

function canonicalizePath(targetPath) {
  const absolute = path.resolve(targetPath);
  const tailSegments = [];
  let cursor = absolute;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return absolute;
    }
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  let realBase = cursor;
  try {
    realBase = fs.realpathSync.native(cursor);
  } catch {
    realBase = cursor;
  }
  return tailSegments.length > 0 ? path.join(realBase, ...tailSegments) : realBase;
}

function normalizeForBoundaryCompare(filePath) {
  const normalized = path.resolve(filePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isSensitivePath(filePath) {
  const normalized = path.resolve(filePath);
  const parts = normalized.split(/[\\/]+/).filter(Boolean);
  for (const segment of parts) {
    if (SENSITIVE_DIR_SEGMENTS.has(segment.toLowerCase())) {
      return true;
    }
  }
  const base = path.basename(normalized);
  for (const pattern of SENSITIVE_NAME_PATTERNS) {
    if (pattern.test(base)) {
      return true;
    }
  }
  for (const segment of parts.slice(-3)) {
    if (/secret|credential|private.?key/i.test(segment)) {
      return true;
    }
  }
  return false;
}

export function isPathConfinedToWorkspace(targetPath, sessionCwd) {
  const rawTarget = String(targetPath || "").trim();
  if (!rawTarget) {
    return {
      confined: false,
      sensitive: false,
      resolvedPath: "",
      reason: "missing target path"
    };
  }

  const baseCwd = canonicalizePath(sessionCwd || process.cwd());
  const candidate = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(baseCwd, rawTarget);
  const resolvedPath = canonicalizePath(candidate);

  const normBase = normalizeForBoundaryCompare(baseCwd);
  const normResolved = normalizeForBoundaryCompare(resolvedPath);
  const relative = path.relative(normBase, normResolved);
  const confined = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  const sensitive = isSensitivePath(resolvedPath) || isSensitivePath(candidate);

  if (!confined) {
    return {
      confined: false,
      sensitive,
      resolvedPath,
      reason: `path escapes workspace root (${resolvedPath})`
    };
  }
  if (sensitive) {
    return {
      confined: true,
      sensitive: true,
      resolvedPath,
      reason: `path matches sensitive credential pattern (${path.basename(resolvedPath)})`
    };
  }
  return {
    confined: true,
    sensitive: false,
    resolvedPath,
    reason: "path confined to workspace"
  };
}

function extractTargetPath(args) {
  if (!args || typeof args !== "object") {
    return null;
  }
  for (const key of ["path", "filePath", "file_path", "targetPath", "target", "file", "filename"]) {
    if (typeof args[key] === "string" && args[key].trim()) {
      return args[key].trim();
    }
  }
  return null;
}

function extractShellCommand(args) {
  if (!args || typeof args !== "object") {
    return null;
  }
  for (const key of ["command", "cmd", "commandLine", "CommandLine", "script"]) {
    if (typeof args[key] === "string" && args[key].trim()) {
      return args[key].trim();
    }
  }
  return null;
}

function classifyShellCommand(command, allowedScripts = []) {
  const trimmed = String(command || "").trim();
  if (!trimmed) {
    return { risk: "high", isWriteOrMutating: true, category: "shell", reason: "empty shell command" };
  }
  if (COMPOUND_SHELL_RE.test(trimmed)) {
    return {
      risk: "high",
      isWriteOrMutating: true,
      category: "shell-compound",
      reason: "compound shell operator, pipe, subshell, or redirection detected"
    };
  }

  // Block dangerous git flags even on git subcommands
  if (/^git\s+branch\s+.*(-D|-d|--delete|-m|-M)/i.test(trimmed)) {
    return { risk: "high", isWriteOrMutating: true, category: "git-mutating", reason: "mutating git branch command" };
  }

  for (const pattern of READ_ONLY_COMMAND_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { risk: "low", isWriteOrMutating: false, category: "shell-read", reason: "read-only inspection command" };
    }
  }

  const npmRunMatch = trimmed.match(/^(?:npm|pnpm)\s+run\s+([A-Za-z0-9:_-]+)/i);
  if (npmRunMatch && Array.isArray(allowedScripts) && allowedScripts.length > 0) {
    if (!allowedScripts.includes(npmRunMatch[1])) {
      return {
        risk: "high",
        isWriteOrMutating: true,
        category: "shell-script",
        reason: `script "${npmRunMatch[1]}" is not in allowed workspace scripts`
      };
    }
  }

  for (const pattern of SAFE_TEST_BUILD_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { risk: "low", isWriteOrMutating: true, category: "shell-build-test", reason: "local build/test command" };
    }
  }

  return {
    risk: "high",
    isWriteOrMutating: true,
    category: "shell-unknown",
    reason: `unclassified or potentially destructive shell command: ${trimmed.slice(0, 80)}`
  };
}

export function classifyApprovalRequest(input = {}) {
  const toolName = String(input.toolName || "").trim().toLowerCase();
  const args = input.args && typeof input.args === "object" ? input.args : null;
  const sessionCwd = input.sessionCwd || process.cwd();

  if (!toolName) {
    return { risk: "high", isWriteOrMutating: true, category: "unknown", reason: "missing tool name" };
  }

  if (READ_ONLY_TOOLS.has(toolName)) {
    const target = extractTargetPath(args);
    if (!target) {
      return { risk: "low", isWriteOrMutating: false, category: "read", reason: `read-only tool ${toolName}` };
    }
    const check = isPathConfinedToWorkspace(target, sessionCwd);
    if (!check.confined || check.sensitive) {
      return { risk: "high", isWriteOrMutating: false, category: "read-sensitive", reason: check.reason };
    }
    return { risk: "low", isWriteOrMutating: false, category: "read", reason: check.reason };
  }

  if (WORKSPACE_FILE_MUTATING_TOOLS.has(toolName)) {
    const target = extractTargetPath(args);
    if (!target) {
      return { risk: "high", isWriteOrMutating: true, category: "write-unknown-path", reason: "write tool missing path" };
    }
    const check = isPathConfinedToWorkspace(target, sessionCwd);
    if (!check.confined || check.sensitive) {
      return { risk: "high", isWriteOrMutating: true, category: "write-restricted", reason: check.reason };
    }
    return { risk: "low", isWriteOrMutating: true, category: "write-workspace", reason: check.reason };
  }

  if (SHELL_TOOLS.has(toolName)) {
    const command = extractShellCommand(args);
    if (!command) {
      return { risk: "high", isWriteOrMutating: true, category: "shell-missing-cmd", reason: "shell tool missing command" };
    }
    return classifyShellCommand(command, input.allowedScripts);
  }

  return {
    risk: "high",
    isWriteOrMutating: true,
    category: "unknown-tool",
    reason: `unrecognized tool "${input.toolName}" defaults to high risk`
  };
}

export function classifyUserQuestions(questions = []) {
  const list = Array.isArray(questions) ? questions : [];
  for (const item of list) {
    const intentKind = String(item?.intent?.kind || "").toLowerCase();
    if (intentKind === "plan-review" || intentKind === "approval") {
      return {
        criticality: "critical",
        reason: `question carries critical intent "${intentKind}"`
      };
    }
    const combinedText = [
      item?.question || "",
      item?.detail || "",
      ...(Array.isArray(item?.options) ? item.options.map((o) => `${o?.label || ""} ${o?.description || ""}`) : [])
    ].join(" ");
    if (CRITICAL_QUESTION_KEYWORDS.test(combinedText)) {
      return {
        criticality: "critical",
        reason: "question involves scope, destructive action, permissions, or approval decision"
      };
    }
  }
  return {
    criticality: "routine",
    reason: "routine implementation clarification question"
  };
}

export function decideGovernanceRoute(input = {}) {
  const kind = input.kind === "question" ? "question" : "approval";
  const readOnly = Boolean(input.readOnly);
  const mode = input.governanceMode === "delegated" ? "delegated" : "supervised";
  const classification = input.classification || {};
  const hermesConnected = Boolean(input.hermesConnected);

  if (kind === "approval") {
    if (readOnly && classification.isWriteOrMutating !== false) {
      return {
        disposition: "auto_reject",
        reason: `read-only hard gate rejected mutating approval (${classification.reason || "mutating"})`
      };
    }
    if (classification.risk === "low") {
      return {
        disposition: "auto_allow",
        reason: `low-risk approval auto-allowed (${classification.reason || "low risk"})`
      };
    }
    if (mode === "delegated") {
      if (hermesConnected) {
        return {
          disposition: "delegate_hermes",
          reason: `delegated mode routed high-risk approval to Hermes (${classification.reason || "high risk"})`
        };
      }
      return {
        disposition: "wait_human",
        reason: "delegated mode degraded to human approval because Hermes bridge is not connected"
      };
    }
    return {
      disposition: "wait_human",
      reason: `supervised mode requires human approval (${classification.reason || "high risk"})`
    };
  }

  // kind === "question"
  const criticality = classification.criticality === "critical" ? "critical" : "routine";
  if (mode === "delegated" || criticality === "routine") {
    if (hermesConnected) {
      return {
        disposition: "delegate_hermes",
        reason: `${mode} mode routed ${criticality} question to Hermes`
      };
    }
    return {
      disposition: "wait_human",
      reason: `${criticality} question degraded to human because Hermes bridge is not connected`
    };
  }

  return {
    disposition: "wait_human",
    reason: `supervised mode requires human decision for critical question (${classification.reason || "critical"})`
  };
}

export function formatLateAnswerPrompt(questions = [], response = {}) {
  const qMap = new Map((Array.isArray(questions) ? questions : []).map((q) => [q.id, q.question || q.id]));
  const lines = [
    "Follow-up human response for the previously timed-out question(s):"
  ];
  const answers = Array.isArray(response?.answers) ? response.answers : [];
  for (const ans of answers) {
    const label = qMap.get(ans.id) || ans.id;
    const parts = [];
    if (Array.isArray(ans.selected) && ans.selected.length > 0) {
      parts.push(`Selected: ${ans.selected.join(", ")}`);
    }
    if (typeof ans.custom === "string" && ans.custom.trim()) {
      parts.push(`Custom: ${ans.custom.trim()}`);
    }
    lines.push(`- ${label}: ${parts.join(" | ") || "(no value)"}`);
  }
  if (typeof response?.rationale === "string" && response.rationale.trim()) {
    lines.push(`Rationale: ${response.rationale.trim()}`);
  }
  return lines.join("\n");
}
