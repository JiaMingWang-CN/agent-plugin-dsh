import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SENSITIVE_NAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /^authorized_keys$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^_netrc$/i,
  /^kubeconfig(\..+)?$/i,
  /secret/i,
  /credential/i
];

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".hermes",
  ".dsh",
  ".dsh-companion"
]);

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
const ENV_VAR_EXPANSION_RE = /\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9?@$*#!])|\$\{[^}]+\}|%[A-Za-z_][A-Za-z0-9_]*%|\$env:[A-Za-z_]/i;
const GIT_READ_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "branch", "rev-parse", "ls-files"]);
const FILE_READ_COMMANDS = new Set(["cat", "head", "tail", "wc", "ls", "dir"]);
const SEARCH_COMMANDS = new Set(["rg", "ripgrep", "grep"]);
const NO_PATH_READ_COMMANDS = new Set(["pwd", "which", "where"]);
const SAFE_NPX_TOOLS = new Set(["tsc", "eslint", "prettier", "vitest", "jest"]);

const CRITICAL_QUESTION_KEYWORDS = /\b(delete|destroy|drop|reset|force|push|publish|billing|payment|production|prod|scope|remove|permission|approve|sign.?off)\b|删除|破坏|强制|推送|发布|付费|权限|方案审批|确认/i;

function expandTilde(rawPath) {
  const s = String(rawPath || "");
  if (s === "~") {
    return os.homedir();
  }
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function stripWindowsStreamAndTrailing(segment) {
  let clean = String(segment || "");
  // Strip NTFS Alternate Data Streams (e.g. .env::$DATA or .env:stream) except Windows drive letters (C:)
  if (!/^[A-Za-z]:$/.test(clean)) {
    const colonIdx = clean.indexOf(":");
    if (colonIdx > 0) {
      clean = clean.slice(0, colonIdx);
    }
  }
  // Windows silently strips trailing dots and spaces when resolving filenames (.env. -> .env)
  clean = clean.replace(/[. ]+$/, "");
  return clean;
}

function canonicalizePath(targetPath) {
  const expanded = expandTilde(targetPath);
  const absolute = path.resolve(expanded);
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
  const raw = expandTilde(filePath);
  const normalized = path.resolve(raw);
  const parts = normalized.split(/[\\/]+/).filter(Boolean).map(stripWindowsStreamAndTrailing);
  for (const segment of parts) {
    if (SENSITIVE_DIR_SEGMENTS.has(segment.toLowerCase())) {
      return true;
    }
  }
  const base = stripWindowsStreamAndTrailing(path.basename(normalized));
  const rawBase = stripWindowsStreamAndTrailing(path.basename(raw));
  for (const candidateBase of [base, rawBase]) {
    if (!candidateBase) {
      continue;
    }
    for (const pattern of SENSITIVE_NAME_PATTERNS) {
      if (pattern.test(candidateBase)) {
        return true;
      }
    }
  }
  // Detect ~/.kube/config or kube/config
  if (parts.length >= 2 && parts[parts.length - 1].toLowerCase() === "config" && parts[parts.length - 2].toLowerCase() === ".kube") {
    return true;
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

  const expanded = expandTilde(rawTarget);
  const baseCwd = canonicalizePath(sessionCwd || process.cwd());
  const candidate = path.isAbsolute(expanded) ? expanded : path.resolve(baseCwd, expanded);
  const resolvedPath = canonicalizePath(candidate);

  const normBase = normalizeForBoundaryCompare(baseCwd);
  const normResolved = normalizeForBoundaryCompare(resolvedPath);
  const relative = path.relative(normBase, normResolved);
  const confined = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  const sensitive = isSensitivePath(resolvedPath) || isSensitivePath(candidate) || isSensitivePath(rawTarget);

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

function tokenizeShellCommand(command) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        i += 1;
        current += command[i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote) {
    return null; // Unterminated quote -> unsafe
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function checkCommandPaths(paths, sessionCwd) {
  for (const p of paths) {
    const check = isPathConfinedToWorkspace(p, sessionCwd);
    if (!check.confined || check.sensitive) {
      return check;
    }
  }
  return null;
}

function classifyGitCommand(tokens, sessionCwd) {
  const rest = tokens.slice(1);
  // Reject global/subcommand git flags that override config, repo root, diff arbitrary files, or execute helpers
  for (const tok of rest) {
    const lower = tok.toLowerCase();
    if (
      tok === "-c" ||
      lower.startsWith("-c=") ||
      lower === "--config-env" ||
      lower.startsWith("--config-env=") ||
      lower === "--exec-path" ||
      lower.startsWith("--exec-path=") ||
      lower === "--git-dir" ||
      lower.startsWith("--git-dir=") ||
      lower === "--work-tree" ||
      lower.startsWith("--work-tree=") ||
      lower === "--output" ||
      lower.startsWith("--output=") ||
      lower === "--ext-diff" ||
      lower === "--textconv" ||
      lower === "--no-index"
    ) {
      return { risk: "high", isWriteOrMutating: true, category: "git-restricted-flag", reason: `restricted git flag "${tok}"` };
    }
  }

  const sub = (rest[0] || "").toLowerCase();
  if (!GIT_READ_SUBCOMMANDS.has(sub)) {
    return { risk: "high", isWriteOrMutating: true, category: "git-mutating", reason: `git subcommand "${sub || "(none)"}" is not in read-only allowlist` };
  }

  const subArgs = rest.slice(1);
  if (sub === "branch") {
    for (const arg of subArgs) {
      if (/^(-[dDmMcC]|--delete|--move|--copy|--set-upstream|--unset-upstream|--edit-description|--force|-f)$/.test(arg)) {
        return { risk: "high", isWriteOrMutating: true, category: "git-mutating", reason: `mutating git branch flag "${arg}"` };
      }
    }
  }

  // Validate pathspecs, <rev>:<path> object specs, and bare sensitive filenames
  const dashDash = subArgs.indexOf("--");
  const candidatePaths = [];
  for (let i = 0; i < subArgs.length; i += 1) {
    const arg = subArgs[i];
    if (arg === "--") {
      candidatePaths.push(...subArgs.slice(i + 1));
      break;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    const colonIdx = arg.indexOf(":");
    if (colonIdx >= 0 && !/^[A-Za-z]:[\\/]/.test(arg)) {
      const revPath = arg.slice(colonIdx + 1);
      if (revPath) {
        candidatePaths.push(revPath);
      }
      continue;
    }
    if (arg.includes("/") || arg.includes("\\") || arg.startsWith("~") || arg.startsWith(".") || isSensitivePath(arg)) {
      candidatePaths.push(arg);
    }
  }
  if (dashDash >= 0 && candidatePaths.length === 0) {
    candidatePaths.push(...subArgs.slice(dashDash + 1));
  }

  const violation = checkCommandPaths(candidatePaths, sessionCwd);
  if (violation) {
    return { risk: "high", isWriteOrMutating: false, category: "git-read-restricted", reason: violation.reason };
  }

  return { risk: "low", isWriteOrMutating: false, category: "shell-read", reason: `read-only git ${sub}` };
}

function classifyReadCommand(cmd, tokens, sessionCwd) {
  const args = tokens.slice(1);
  if (NO_PATH_READ_COMMANDS.has(cmd)) {
    return { risk: "low", isWriteOrMutating: false, category: "shell-read", reason: `read-only ${cmd}` };
  }

  // Reject dangerous flags on search/file-read tools
  for (const arg of args) {
    const lower = arg.toLowerCase();
    if (lower === "--pre" || lower.startsWith("--pre=") || lower === "-o" || lower === "--output" || lower.startsWith("--output=")) {
      return { risk: "high", isWriteOrMutating: true, category: "shell-read-restricted", reason: `restricted flag "${arg}" on ${cmd}` };
    }
  }

  // Extract positional (non-flag) arguments and file-valued flags (including POSIX short-option clusters)
  const positionals = [];
  const fileFlagPaths = [];
  let hasPatternFlag = false;
  const isSearch = SEARCH_COMMANDS.has(cmd);
  const SEARCH_BOOL_SHORT_FLAGS = new Set([
    "i", "n", "H", "h", "l", "L", "c", "v", "w", "x", "F", "E", "P", "s", "q", "S", "u", "z", "r", "R", "a", "I", "b"
  ]);
  const SEARCH_NUM_SHORT_FLAGS = new Set(["m", "A", "B", "C", "d", "M", "j"]);
  const SEARCH_TYPE_SHORT_FLAGS = new Set(["t", "T"]);
  const LONG_VALUE_FLAGS = new Set(["--glob", "--iglob", "--type", "--max-count", "--after-context", "--before-context", "--context"]);

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const lower = arg.toLowerCase();
      if (lower === "--regexp" || lower.startsWith("--regexp=")) {
        hasPatternFlag = true;
        if (lower === "--regexp" && i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
      if (lower === "--file" || lower === "--files-from") {
        if (lower === "--file") {
          hasPatternFlag = true;
        }
        if (i + 1 < args.length) {
          fileFlagPaths.push(args[i + 1]);
          i += 1;
        }
        continue;
      }
      if (lower.startsWith("--file=")) {
        hasPatternFlag = true;
        fileFlagPaths.push(arg.slice("--file=".length));
        continue;
      }
      if (lower.startsWith("--files-from=")) {
        fileFlagPaths.push(arg.slice("--files-from=".length));
        continue;
      }
      if (lower.startsWith("--glob=") || lower.startsWith("--iglob=")) {
        fileFlagPaths.push(arg.slice(arg.indexOf("=") + 1));
        continue;
      }
      if ((lower === "--glob" || lower === "--iglob") && i + 1 < args.length) {
        fileFlagPaths.push(args[i + 1]);
        i += 1;
        continue;
      }
      if (LONG_VALUE_FLAGS.has(lower) && i + 1 < args.length) {
        i += 1;
        continue;
      }
      if ((cmd === "head" || cmd === "tail") && (lower === "--lines" || lower === "--bytes") && i + 1 < args.length) {
        if (/^[+-]?\d+[bkmgtpezy]?$/i.test(args[i + 1])) {
          i += 1;
        }
      }
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      if (isSearch) {
        // Walk POSIX short-option cluster char-by-char; fail-safe high on unknown short flags
        for (let k = 1; k < arg.length; k += 1) {
          const ch = arg[k];
          const rest = arg.slice(k + 1);
          if (ch === "e") {
            hasPatternFlag = true;
            if (!rest) {
              if (i + 1 >= args.length) {
                return { risk: "high", isWriteOrMutating: false, category: "shell-read-restricted", reason: `missing value for -e in "${arg}"` };
              }
              i += 1;
            }
            break;
          }
          if (ch === "f" || ch === "g") {
            if (ch === "f") {
              hasPatternFlag = true;
            }
            let val = rest;
            if (!val) {
              if (i + 1 >= args.length) {
                return { risk: "high", isWriteOrMutating: false, category: "shell-read-restricted", reason: `missing value for -${ch} in "${arg}"` };
              }
              val = args[i + 1];
              i += 1;
            }
            fileFlagPaths.push(val);
            break;
          }
          if (SEARCH_NUM_SHORT_FLAGS.has(ch)) {
            let val = rest;
            if (!val) {
              if (i + 1 >= args.length) {
                return { risk: "high", isWriteOrMutating: false, category: "shell-read-restricted", reason: `missing value for -${ch} in "${arg}"` };
              }
              val = args[i + 1];
              i += 1;
            }
            if (!/^\d+$/.test(val)) {
              return { risk: "high", isWriteOrMutating: false, category: "shell-read-restricted", reason: `non-numeric value "${val}" for -${ch}` };
            }
            break;
          }
          if (SEARCH_TYPE_SHORT_FLAGS.has(ch)) {
            let val = rest;
            if (!val) {
              if (i + 1 >= args.length) {
                return { risk: "high", isWriteOrMutating: false, category: "shell-read-restricted", reason: `missing value for -${ch} in "${arg}"` };
              }
              val = args[i + 1];
              i += 1;
            }
            if (!/^[A-Za-z0-9_+-]+$/.test(val)) {
              return { risk: "high", isWriteOrMutating: false, category: "shell-read-restricted", reason: `unsafe value "${val}" for -${ch}` };
            }
            break;
          }
          if (SEARCH_BOOL_SHORT_FLAGS.has(ch)) {
            continue;
          }
          return {
            risk: "high",
            isWriteOrMutating: false,
            category: "shell-read-restricted",
            reason: `unrecognized short flag "-${ch}" in "${arg}" on ${cmd}`
          };
        }
        continue;
      }
      if ((cmd === "head" || cmd === "tail") && (arg === "-n" || arg === "-c") && i + 1 < args.length) {
        if (/^[+-]?\d+[bkmgtpezy]?$/i.test(args[i + 1])) {
          i += 1;
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  // For rg/grep, first positional is the search pattern unless a pattern flag (-e/-f/--regexp/--file) was used
  let pathArgs = [...fileFlagPaths];
  if (isSearch) {
    pathArgs.push(...(hasPatternFlag ? positionals : positionals.slice(1)));
  } else {
    pathArgs.push(...positionals);
  }

  const violation = checkCommandPaths(pathArgs, sessionCwd);
  if (violation) {
    return { risk: "high", isWriteOrMutating: false, category: "shell-read-restricted", reason: violation.reason };
  }

  return { risk: "low", isWriteOrMutating: false, category: "shell-read", reason: `read-only ${cmd} within workspace` };
}

function classifyShellCommand(command, { sessionCwd = process.cwd(), allowedScripts = [] } = {}) {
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
  if (ENV_VAR_EXPANSION_RE.test(trimmed)) {
    return {
      risk: "high",
      isWriteOrMutating: true,
      category: "shell-env-expansion",
      reason: "shell environment variable expansion detected"
    };
  }

  const tokens = tokenizeShellCommand(trimmed);
  if (!tokens || tokens.length === 0) {
    return { risk: "high", isWriteOrMutating: true, category: "shell-parse", reason: "unterminated quote or unparseable command" };
  }

  const cmd = tokens[0].toLowerCase();

  if (cmd === "git") {
    return classifyGitCommand(tokens, sessionCwd);
  }

  if (FILE_READ_COMMANDS.has(cmd) || SEARCH_COMMANDS.has(cmd) || NO_PATH_READ_COMMANDS.has(cmd)) {
    return classifyReadCommand(cmd, tokens, sessionCwd);
  }

  // node --test (strictly reject code injection / preload flags)
  if (cmd === "node" && tokens[1] === "--test") {
    const rest = tokens.slice(2);
    for (const arg of rest) {
      const lower = arg.toLowerCase();
      if (
        arg.startsWith("-r") ||
        lower.startsWith("--require") ||
        lower.startsWith("--import") ||
        lower.startsWith("--loader") ||
        lower.startsWith("--experimental-loader") ||
        arg.startsWith("-e") ||
        lower.startsWith("--eval") ||
        arg.startsWith("-p") ||
        lower.startsWith("--print") ||
        lower.startsWith("--env-file")
      ) {
        return { risk: "high", isWriteOrMutating: true, category: "node-restricted-flag", reason: `restricted node flag "${arg}"` };
      }
      if (!arg.startsWith("-")) {
        const check = isPathConfinedToWorkspace(arg, sessionCwd);
        if (!check.confined || check.sensitive) {
          return { risk: "high", isWriteOrMutating: true, category: "node-test-path", reason: check.reason };
        }
      }
    }
    return { risk: "low", isWriteOrMutating: true, category: "shell-build-test", reason: "local node --test command" };
  }

  // npm / pnpm / yarn: strictly `test` or `run <scriptName>`, rejecting directory-override flags
  if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn") {
    for (const tok of tokens.slice(1)) {
      const lower = tok.toLowerCase();
      if (
        lower === "--prefix" ||
        lower.startsWith("--prefix=") ||
        tok.startsWith("-C") ||
        lower === "--dir" ||
        lower.startsWith("--dir=") ||
        lower === "--cwd" ||
        lower.startsWith("--cwd=") ||
        lower === "--filter" ||
        lower.startsWith("--filter=") ||
        tok.startsWith("-F")
      ) {
        return { risk: "high", isWriteOrMutating: true, category: "shell-pkg-dir-override", reason: `restricted directory flag "${tok}"` };
      }
    }
    const sub = (tokens[1] || "").toLowerCase();
    if (sub === "test") {
      return { risk: "low", isWriteOrMutating: true, category: "shell-build-test", reason: `local ${cmd} test` };
    }
    if (sub === "run" && tokens[2] && /^[A-Za-z0-9:_-]+$/.test(tokens[2])) {
      const scriptName = tokens[2];
      if (Array.isArray(allowedScripts) && allowedScripts.length > 0 && !allowedScripts.includes(scriptName)) {
        return {
          risk: "high",
          isWriteOrMutating: true,
          category: "shell-script",
          reason: `script "${scriptName}" is not in allowed workspace scripts`
        };
      }
      return { risk: "low", isWriteOrMutating: true, category: "shell-build-test", reason: `local ${cmd} run ${scriptName}` };
    }
    return {
      risk: "high",
      isWriteOrMutating: true,
      category: "shell-pkg-manager",
      reason: `unapproved ${cmd} subcommand "${sub || "(none)"}"`
    };
  }

  if (cmd === "npx") {
    const tool = (tokens[1] || "").toLowerCase();
    if (SAFE_NPX_TOOLS.has(tool) && !tokens.slice(2).some((a) => a === "-p" || a === "--package" || a === "-c" || a === "--call")) {
      return { risk: "low", isWriteOrMutating: true, category: "shell-build-test", reason: `local npx ${tool}` };
    }
    return { risk: "high", isWriteOrMutating: true, category: "shell-npx", reason: `unapproved npx invocation` };
  }

  if (cmd === "pytest") {
    for (const arg of tokens.slice(1)) {
      const lower = arg.toLowerCase();
      if (
        lower === "--rootdir" ||
        lower.startsWith("--rootdir=") ||
        lower === "-c" ||
        lower.startsWith("--confcutdir") ||
        arg.startsWith("-o") ||
        lower === "--override-ini" ||
        lower.startsWith("--override-ini=") ||
        lower === "--import-mode" ||
        lower.startsWith("--import-mode=")
      ) {
        return { risk: "high", isWriteOrMutating: true, category: "pytest-restricted-flag", reason: `restricted pytest flag "${arg}"` };
      }
      if (!arg.startsWith("-")) {
        const targetPath = arg.split("::")[0];
        const check = isPathConfinedToWorkspace(targetPath, sessionCwd);
        if (!check.confined || check.sensitive) {
          return { risk: "high", isWriteOrMutating: true, category: "pytest-path", reason: check.reason };
        }
      }
    }
    return { risk: "low", isWriteOrMutating: true, category: "shell-build-test", reason: "local pytest build/test" };
  }

  if (
    (cmd === "cargo" && ["test", "check", "clippy", "build"].includes((tokens[1] || "").toLowerCase())) ||
    (cmd === "go" && ["test", "vet", "build"].includes((tokens[1] || "").toLowerCase()))
  ) {
    for (const arg of tokens.slice(2)) {
      const lower = arg.toLowerCase();
      if (lower === "--manifest-path" || lower.startsWith("--manifest-path=") || arg === "-C") {
        return { risk: "high", isWriteOrMutating: true, category: `${cmd}-restricted-flag`, reason: `restricted ${cmd} flag "${arg}"` };
      }
      if (!arg.startsWith("-") && (arg.includes("/") || arg.includes("\\") || arg.startsWith("."))) {
        const check = isPathConfinedToWorkspace(arg, sessionCwd);
        if (!check.confined || check.sensitive) {
          return { risk: "high", isWriteOrMutating: true, category: `${cmd}-path`, reason: check.reason };
        }
      }
    }
    return { risk: "low", isWriteOrMutating: true, category: "shell-build-test", reason: `local ${cmd} build/test` };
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
    return classifyShellCommand(command, { sessionCwd, allowedScripts: input.allowedScripts });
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
