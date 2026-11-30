# agent-plugin-dsh

[中文](README.md)

A Codex, Claude Code, pi, and Hermes plugin for handing complex work to **DeepSeek Harness (DSH)**. Backed by a resident local `dsh --profile sdk` control-plane daemon, it provides a zero-dependency stdio MCP server, two-tier autonomous governance, two-layer project habits, a shared cross-host job store, and independent code reviews.

## Table of Contents

- [How it works](#how-it-works)
- [Installation](#installation)
- [The basic workflow](#the-basic-workflow)
- [Optional capabilities](#optional-capabilities)
- [What's inside](#whats-inside)
- [Models and permissions](#models-and-permissions)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

## How it works

1. Ask for delegation or review in natural language in Codex or pi, invoke `/dsh:*` commands in Claude Code, or orchestrate through MCP tools and `/dsh` slash commands in Hermes.
2. All hosts talk to an on-demand resident local daemon (`scripts/dsh-daemon.mjs`, bound to `127.0.0.1` with Bearer token auth) managing per-root-session isolated `dsh --profile sdk` workers with full support for `/plan`, `/goal`, `/compact`, `/permission`, multimodal images, and subagent lifecycle tracking.
3. Approvals and questions pass through a read-only hard gate and risk classifier supporting `supervised` (default: low-risk auto-allowed, routine questions answered silently by Hermes using project habits, high-risk/critical decisions paused in `waiting_human` for human sign-off) and `delegated` (100% autonomous Hermes decisions guided by project habits).
4. State persists under `~/.dsh-companion` by default (overridable via `DSH_COMPANION_DATA`), so Codex, Claude Code, pi, and Hermes share one job pool and two-layer project habits store.

The plugin does not bind a provider or proxy models. Model routing, reasoning effort, and OS-level sandboxing still belong to DSH.

## Installation

Requirements:

- Node.js 18.18 or newer
- `dsh` available on `PATH`
- At least one working model configured in DSH

Install the plugin separately in each host you use.

### Codex

```sh
codex plugin marketplace add JiaMingWang-CN/codex-dsh
codex plugin add dsh@dsh
```

For local development, replace the repository name with the absolute path to this repository. Start a new Codex task after installing or updating so it loads the latest skills.

### Claude Code

```sh
/plugin marketplace add JiaMingWang-CN/codex-dsh
/plugin install dsh@dsh
/reload-plugins
```

For local development, the repository name can also be replaced with its absolute path.

### pi

```sh
pi install git:github.com/JiaMingWang-CN/codex-dsh   # or pi install <path/to/the/repository>
```

For local development, `pi -e <path/to/the/repository>` loads it for the current run only, without writing to settings. Start a new pi session after installing: pi asks whether to trust the `.pi` directory on first use, because project-local extensions and skills load only for trusted projects. The plugin is not published to npm (`private: true`), so only a local path or a git source can be installed.

### Hermes

Mount this repository under `~/.hermes/plugins/agent-plugin-dsh` (Hermes discovers `.hermes-plugin/plugin.yaml` and `.hermes-plugin/__init__.py` natively), then register the stdio MCP server:

```sh
node scripts/dsh-companion.mjs setup --hermes
node scripts/dsh-companion.mjs setup --hermes --apply   # runs hermes mcp add dsh automatically
```

To allow proactive chat wakeups on `waiting_human` approvals in `supervised` mode, enable `allow_gateway_injection: true` in `~/.hermes/config.yaml`. Other MCP clients can export a standard snippet via `node scripts/dsh-companion.mjs mcp config` (the repository root intentionally omits `.mcp.json` so Claude Code never auto-invokes DSH unless explicitly asked).

## The basic workflow

### 1. Check the environment

```sh
npm run setup
node scripts/dsh-companion.mjs models
```

`setup` checks DSH, the profile, credential sources, and the workspace state directory. `models` lists the providers, models, and effort values actually offered by the current environment.

### 2. Delegate a task

In Codex, simply ask:

> Ask DSH to investigate and fix this failing test.

In Claude Code, use:

```text
/dsh:rescue investigate and fix this failing test
```

In pi, call the `dsh_task` tool, or use the skill command:

```text
/skill:dsh-delegate investigate and fix this failing test
```

The shared script can also be called directly:

```sh
node scripts/dsh-companion.mjs task --wait "investigate and fix this failing test"
```

### 3. Manage long-running work

```sh
node scripts/dsh-companion.mjs task --background "run the full test suite and fix failures"
node scripts/dsh-companion.mjs status <job-id> --wait
node scripts/dsh-companion.mjs result <job-id>
node scripts/dsh-companion.mjs cancel <job-id>
```

In Codex, ask for the DSH job status directly. Claude Code provides `/dsh:status`, `/dsh:result`, and `/dsh:cancel`; pi provides the `dsh_jobs` tool.

`--background` is an option for calling the CLI directly. When work is delegated through a skill or slash command (Codex's `dsh-delegate` / `dsh-review`, Claude Code's `/dsh:rescue`, `/dsh:review`, `/dsh:adversarial-review`), the agent runs DSH in the foreground with `--wait` and returns the final output to you when it finishes; the `--background` / `--wait` flags in `/dsh:rescue` and the two review commands only decide whether the host runs that call in the background — DSH never detaches from the agent on its own.

### 4. Resume a session

```sh
node scripts/dsh-companion.mjs task --resume "continue with the remaining issues"
```

`--resume` restores the real context through SDK `session/resume`. It fails when no resumable session exists instead of reconstructing history from a summary.

### 5. Request an independent review

```sh
node scripts/dsh-companion.mjs review --wait
node scripts/dsh-companion.mjs review --adversarial --base main --wait "focus on concurrency"
```

Codex triggers the `dsh-review` skill automatically. Claude Code provides `/dsh:review` and `/dsh:adversarial-review`; pi provides the `dsh_review` tool and `/skill:dsh-review`.

For the complete CLI surface:

```sh
node scripts/dsh-companion.mjs --help
```

## Optional capabilities

### Analysis pass

`task --analyze` starts a read-only DSH session to produce a task brief, then starts a separate session to execute it:

```sh
node scripts/dsh-companion.mjs task --analyze --wait "make the login flow survive an expired session"
```

Execution does not start if analysis fails. This consumes an extra turn, leaves two DSH sessions, and cannot be combined with `--resume`.

### Stop review gate

The review gate asks DSH to inspect the final response before the host ends a turn. It is disabled by default and configured per workspace:

```sh
node scripts/dsh-companion.mjs setup --enable-review-gate
node scripts/dsh-companion.mjs setup --disable-review-gate
```

The hook first checks the final response locally and starts DSH only when the response reports a repository change; questions, read-only findings, and status-only turns are allowed without opening a DSH session. Only a first line of `BLOCK: <reason>` blocks the turn. A missing DSH, timeout, crash, or unparseable response allows the turn to finish. A host turn can be blocked at most once. Codex must also trust the plugin hook; Claude Code handles trust during installation; pi triggers the same gate at `agent_settled` — the moment pi will not continue on its own — and asks to trust the `.pi` directory on first use.

## What's inside

Codex uses these skills automatically:

| Skill | Purpose |
|---|---|
| `dsh-delegate` | Delegate tasks and resume sessions when the user explicitly asks for DSH |
| `dsh-review` | DSH review explicitly requested by the user |
| `dsh-jobs` | Inspect, retrieve, and cancel background jobs |
| `dsh-setup` | Diagnose DSH and plugin configuration |

Claude Code also exposes these commands:

| Command | Purpose |
|---|---|
| `/dsh:setup` | Run diagnostics and manage the review gate |
| `/dsh:rescue` | Explicitly hand a task to the DSH subagent |
| `/dsh:review` / `/dsh:adversarial-review` | Request code review |
| `/dsh:status` / `/dsh:result` / `/dsh:cancel` | Manage background jobs |
| `/dsh:transfer` | Hand a Codex or Claude Code JSONL session to DSH |

pi exposes these tools through its extension; the four skills above are shared across all hosts and can also be invoked in pi as `/skill:dsh-*`:

| Tool | Purpose |
|---|---|
| `dsh_task` | Delegate tasks and resume sessions (supports optional `write` flag) |
| `dsh_review` | Standard and adversarial code review |
| `dsh_jobs` | Inspect, retrieve, cancel jobs, and handle `pending`/`respond` interactions |
| `dsh_setup` | Diagnostics, list models, toggle the review gate |

Hermes (and any MCP client configured via `mcp config`) exposes 8 MCP tools plus `/dsh` slash commands:

| MCP Tool | Purpose |
|---|---|
| `dsh_session_run` | Create/continue sessions (supports `/plan`, `/goal`, `/compact`, `/permission`, multimodal images) |
| `dsh_session_manage` | List/inspect sessions, switch cwd, toggle `supervised`/`delegated`, cancel one isolated session |
| `dsh_job_status` / `dsh_job_result` | Inspect the shared cross-host job pool and retrieve results |
| `dsh_pending_respond` | List and resolve pending approvals or questions (records human rationale into habits) |
| `dsh_plugin_manage` | Manage `dsh plugin --profile sdk` plugins |
| `dsh_habits` | Read, refresh, upsert, or remove global and workspace habits |
| `dsh_review` | Read-only standard or adversarial code review |

In Hermes chat channels, reply naturally to pending cards or use `/dsh status`, `/dsh mode supervised|delegated`, `/dsh approve <id> [note]`, `/dsh reject <id> [note]`, `/dsh answer <id> <text>`, `/dsh habits`, and `/dsh cancel <job-id>`.

The repository itself is the plugin root:

```text
agent-plugin-dsh/
├── .agents/plugins/marketplace.json
├── .claude-plugin/{marketplace.json,plugin.json}
├── .codex-plugin/plugin.json
├── .hermes-plugin/{plugin.yaml,__init__.py,bridge.py}
├── .pi/extensions/dsh.ts
├── agents/
├── commands/
├── hooks/
├── prompts/
├── scripts/{dsh-companion.mjs,dsh-daemon.mjs,dsh-mcp-server.mjs,stop-review-gate-hook.mjs,lib/}
├── skills/
└── tests/
```

## Models and permissions

```sh
node scripts/dsh-companion.mjs models
node scripts/dsh-companion.mjs task --wait --model deepseek-v4-pro "..."
node scripts/dsh-companion.mjs mode delegated
node scripts/dsh-companion.mjs --help
```

- `flash` and `pro` are aliases for `deepseek-v4-flash` and `deepseek-v4-pro`; omitting `--model` preserves DSH's default route.
- **Read-only hard gate**: `review`, `stop-review-gate`, `--analyze` research passes, and CLI/pi tasks without `--write` enforce `readOnly: true` at the daemon protocol layer, rejecting mutating approval requests. Note that this is protocol-level approval enforcement rather than an OS filesystem sandbox; use `DSH_PERMISSION_MODE=read-only` or `workspace-write` for OS-level isolation.
- **Governance boundaries**: In default `supervised` mode, high-risk approvals (outside-workspace paths, symlink escapes, sensitive files like `.env`/keys, compound shell operators, `git push`, plugin mutations) and critical decisions (such as `/plan` sign-off) pause in `waiting_human` (foreground CLI exits with code `2`; resume via `respond --wait`). In `delegated` mode, Hermes exercises 100% autonomous decision authority guided by two-layer project habits; enable it only when you trust the workspace habits and model setup.

Common environment variables:

| Variable | Purpose |
|---|---|
| `DSH_CODEX_DSH_BIN` | Select the `dsh` executable |
| `DSH_CODEX_MODEL` / `DSH_CODEX_PROVIDER` / `DSH_CODEX_EFFORT` | Default execution model |
| `DSH_CODEX_ANALYZE_MODEL` / `DSH_CODEX_ANALYZE_PROVIDER` / `DSH_CODEX_ANALYZE_EFFORT` | Default analysis model |
| `DSH_COMPANION_DATA` | Control-plane and state root (default `~/.dsh-companion`) |
| `DSH_HOME` | DSH home directory |
| `DSH_PERMISSION_MODE` | DSH sandbox policy |

## Troubleshooting

Start with:

```sh
node scripts/dsh-companion.mjs setup --json
node scripts/dsh-companion.mjs models --json
```

Keep these constraints in mind:

- A cancelled job may not flush its session log and cannot be resumed.
- Reviews enable the daemon's read-only hard gate by default (rejecting mutating approvals at the protocol layer); OS-level filesystem enforcement still comes from the DSH sandbox (`DSH_PERMISSION_MODE`).
- `transfer` is a bounded transcript handoff, not a native session import, and does not accept `.jsonl.zst`.
- `dsh --profile sdk` distinguishes `completed`, `aborted`, and `blocked` (CLI `--json` emits both `stopReason` and exact `sdkStopReason`, exiting non-zero for non-completed turns).
- `models` reads configured SDK routes without creating an empty session; the Stop review gate runs ephemerally and never replaces a user's resumable task.
- pi exposes no slash commands of its own: use the `dsh_*` tools, or the `/skill:dsh-*` commands pi generates.
- Session handoff (`transfer`) is not implemented for pi sessions; `transfer` accepts only Codex and Claude Code JSONL.
- A DSH task aborted from pi can be stopped cleanly via `dsh_jobs` (`cancel`), terminating only that session's isolated `dsh --profile sdk` process tree.
- pi project-local extensions and skills require project trust: `pi list` shows the installed sources, and `/reload` reloads extensions and skills inside a session.

## Development

```sh
npm test
npm run setup
```

When changing the version, update all five locations: `package.json`, both `plugin.json` files, the Claude marketplace plugin version, and `.hermes-plugin/plugin.yaml`. Tests enforce that they stay in sync.

## License

MIT
