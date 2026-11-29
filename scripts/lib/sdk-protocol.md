# DSH SDK & Resident Control-Plane Protocol Contract

This repository drives DeepSeek Harness (`dsh --profile sdk`) using line-delimited JSON-RPC 2.0 frames over stdio (`@deepseek-ai/dsh-sdk-protocol` v0.0.1).

## Core Methods

- `initialize({ cwd, provider, model, reasoningEffort?, maxTokens?, approvalRequests?, capabilities?: { userQuestions? } })`
  - Single-use per SDK process; binds the process-wide `(provider, model, reasoningEffort)` route.
- `session/prompt({ sessionId, contentBlocks, timeZone? })` → `{ messageId }`
- `session/query({ sessionId, contentBlocks, timeZone? })` → `{ kind: "prompt", messageId } | { kind: "command", execution }`
  - Recognizes native slash commands (`/plan`, `/goal`, `/compact`, `/permission`).
- `session/resume({ sessionId, permissionMode? })` → `{}`
- `session/wait({ sessionId })` → `{}` (waits for root session and spawned in-process subagents to go idle)
- `session/working-directory/get` / `session/working-directory/set`
- `shutdown` → `{}` (graceful drain and exit 0)

## Server-to-Client Requests & Notifications

- `approval/request({ sessionId, toolName, callId?, reason? })` → `{ outcome: "allowed-once" | "rejected" | "cancelled" }`
- `user-question/ask({ requestId, sessionId, questions })` → `{ answers: [{ id, selected, custom? }] } | { cancelled: true }`
- Notifications: `session.event`, `session.status`, `session.query.completed`, `subagent.started`, `subagent.finished`, `user-question.cancelled`

## Stop Reason Mapping

- `completed` → `stopReason: "end_turn"`, `exitStatus: 0`
- `max-tokens` → `stopReason: "max_tokens"`, `exitStatus: maxTokensAsSuccess ? 0 : 1`
- `aborted` / `blocked` / `error` → preserved verbatim, `exitStatus: 1`
- `cancelled` → `stopReason: "cancelled"`, `exitStatus: 1`
