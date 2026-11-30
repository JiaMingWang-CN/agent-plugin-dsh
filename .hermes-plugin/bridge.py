"""Hermes gateway event bridge and /dsh command handler for agent-plugin-dsh.

Zero external pip dependencies: relies exclusively on Python 3.11+ stdlib.
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional


def resolve_data_root(explicit: Optional[str] = None) -> Path:
    if explicit:
        return Path(explicit).resolve()
    env_val = os.environ.get("DSH_COMPANION_DATA", "").strip()
    if env_val:
        return Path(env_val).resolve()
    return Path.home() / ".dsh-companion"


class DaemonEventBridge:
    """Subscribes to dsh-daemon SSE (/v1/events?hermes=1) and routes governance events."""

    def __init__(
        self,
        ctx: Any,
        data_root: Optional[str] = None,
        default_cwd: Optional[str] = None,
    ) -> None:
        self.ctx = ctx
        self.data_root = resolve_data_root(data_root)
        self.default_cwd = default_cwd or os.getcwd()
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._current_resp: Any = None

    def _read_daemon_info(self) -> Optional[Dict[str, Any]]:
        daemon_json = self.data_root / "daemon" / "daemon.json"
        if not daemon_json.exists():
            return None
        try:
            data = json.loads(daemon_json.read_text(encoding="utf-8"))
            if data.get("port") and data.get("token"):
                return data
        except Exception:
            return None
        return None

    def _is_daemon_alive(self, info: Dict[str, Any]) -> bool:
        try:
            host = info.get("host", "127.0.0.1")
            port = info["port"]
            token = info["token"]
            req = urllib.request.Request(
                f"http://{host}:{port}/v1/health",
                headers={"Authorization": f"Bearer {token}"},
                method="GET",
            )
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                return bool(data.get("ok"))
        except Exception:
            return False

    def _ensure_daemon_running(self) -> Optional[Dict[str, Any]]:
        info = self._read_daemon_info()
        if info and self._is_daemon_alive(info):
            return info
        if info:
            # Clean stale daemon.json before respawning
            daemon_json = self.data_root / "daemon" / "daemon.json"
            try:
                daemon_json.unlink(missing_ok=True)
            except Exception:
                pass
        companion = Path(__file__).resolve().parent.parent / "scripts" / "dsh-companion.mjs"
        if companion.exists():
            env = dict(os.environ)
            env["DSH_COMPANION_DATA"] = str(self.data_root)
            try:
                subprocess.run(
                    ["node", str(companion), "daemon", "start"],
                    env=env,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=15,
                    check=False,
                )
            except Exception:
                pass
        return self._read_daemon_info()

    def _request_json(
        self,
        method: str,
        route: str,
        payload: Optional[Dict[str, Any]] = None,
        timeout: float = 15.0,
        auto_start: bool = False,
    ) -> Dict[str, Any]:
        info = self._ensure_daemon_running() if auto_start else self._read_daemon_info()
        if not info:
            raise RuntimeError("dsh-daemon is not running.")
        host = info.get("host", "127.0.0.1")
        port = info["port"]
        token = info["token"]
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"Authorization": f"Bearer {token}"}
        if body is not None:
            headers["Content-Type"] = "application/json; charset=utf-8"
        req = urllib.request.Request(
            f"http://{host}:{port}{route}",
            data=body,
            headers=headers,
            method=method,
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._run_loop, name="dsh-hermes-sse", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        resp = self._current_resp
        if resp is not None:
            try:
                resp.close()
            except Exception:
                pass
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=2.0)

    def _run_loop(self) -> None:
        backoff = 0.2
        while not self._stop_event.is_set():
            info = self._read_daemon_info()
            if not info:
                self._stop_event.wait(min(backoff, 5.0))
                backoff = min(backoff * 2.0, 5.0)
                continue
            host = info.get("host", "127.0.0.1")
            port = info["port"]
            token = info["token"]
            req = urllib.request.Request(
                f"http://{host}:{port}/v1/events?hermes=1",
                headers={"Authorization": f"Bearer {token}", "Accept": "text/event-stream"},
                method="GET",
            )
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    self._current_resp = resp
                    backoff = 0.2
                    event_name = "message"
                    data_lines = []
                    for raw_line in resp:
                        if self._stop_event.is_set():
                            break
                        line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                        if not line:
                            if data_lines:
                                self._dispatch_event(event_name, "\n".join(data_lines))
                            event_name = "message"
                            data_lines = []
                            continue
                        if line.startswith(":"):
                            continue
                        if line.startswith("event:"):
                            event_name = line[len("event:") :].strip()
                        elif line.startswith("data:"):
                            data_lines.append(line[len("data:") :].strip())
            except Exception:
                pass
            finally:
                self._current_resp = None
            if not self._stop_event.is_set():
                self._stop_event.wait(min(backoff, 5.0))
                backoff = min(backoff * 2.0, 5.0)

    def _dispatch_event(self, event_name: str, raw_data: str) -> None:
        try:
            payload = json.loads(raw_data)
        except Exception:
            return
        if event_name == "interaction.delegate_hermes":
            threading.Thread(target=self._handle_delegate, args=(payload,), daemon=True).start()
        elif event_name == "interaction.waiting_human":
            threading.Thread(target=self._handle_waiting_human, args=(payload,), daemon=True).start()
        elif event_name == "interaction.resolved":
            threading.Thread(target=self._handle_resolved, args=(payload,), daemon=True).start()
        elif event_name in ("job.completed", "job.failed"):
            threading.Thread(target=self._handle_job_finished, args=(event_name, payload), daemon=True).start()

    def _get_habits_digest(self, workspace_root: str) -> str:
        try:
            q = urllib.parse.quote(workspace_root, safe="")
            snap = self._request_json("GET", f"/v1/habits?cwd={q}")
            return str(snap.get("promptDigest", ""))
        except Exception:
            return ""

    def _get_binding_session_key(self, workspace_root: str) -> Optional[str]:
        try:
            res = self._request_json("POST", "/v1/hermes/bind", {"cwd": workspace_root})
            binding = res.get("binding") or {}
            return binding.get("sessionKey")
        except Exception:
            return None

    def _handle_delegate(self, item: Dict[str, Any]) -> None:
        workspace_root = item.get("workspaceRoot") or self.default_cwd
        interaction_id = item.get("interactionId")
        kind = item.get("kind")
        digest = self._get_habits_digest(workspace_root)

        system_prompt = (
            "You are Hermes acting as the autonomous governance delegate for DeepSeek Harness (DSH).\n"
            "Follow these user and workspace habits strictly when making decisions:\n\n"
            f"{digest or '(no habits recorded yet)'}\n\n"
            "Return concise structured JSON matching the requested schema."
        )
        user_prompt = json.dumps(item, ensure_ascii=False, indent=2)

        llm = getattr(self.ctx, "llm", None)
        if llm is None or not hasattr(llm, "complete_structured"):
            self._degrade_to_human(interaction_id, "ctx.llm.complete_structured unavailable")
            return

        try:
            if kind == "approval":
                res = llm.complete_structured(system_prompt, user_prompt)
                if not isinstance(res, dict):
                    raise ValueError("LLM returned non-object response")
                decision = res.get("decision", "rejected")
                if decision not in ("allowed-once", "rejected", "cancelled"):
                    decision = "rejected"
                rationale = str(res.get("rationale", "Decided by Hermes"))
                self._request_json(
                    "POST",
                    f"/v1/interactions/{interaction_id}/respond",
                    {
                        "cwd": workspace_root,
                        "outcome": decision,
                        "rationale": rationale,
                        "resolvedBy": "hermes",
                    },
                )
            else:
                res = llm.complete_structured(system_prompt, user_prompt)
                if not isinstance(res, dict):
                    raise ValueError("LLM returned non-object response")
                answers = res.get("answers", [])
                rationale = str(res.get("rationale", "Answered by Hermes"))
                self._request_json(
                    "POST",
                    f"/v1/interactions/{interaction_id}/respond",
                    {
                        "cwd": workspace_root,
                        "answers": answers,
                        "rationale": rationale,
                        "resolvedBy": "hermes",
                    },
                )
        except Exception as exc:
            self._degrade_to_human(interaction_id, f"Hermes LLM failed: {exc}")

    def _degrade_to_human(self, interaction_id: str, reason: str) -> None:
        try:
            self._request_json(
                "POST",
                f"/v1/interactions/{urllib.parse.quote(str(interaction_id), safe='')}/degrade",
                {"reason": reason},
            )
        except Exception:
            pass

    def _handle_waiting_human(self, item: Dict[str, Any]) -> None:
        workspace_root = item.get("workspaceRoot") or self.default_cwd
        interaction_id = item.get("interactionId", "")
        kind = item.get("kind", "approval")
        session_key = self._get_binding_session_key(workspace_root)

        if kind == "approval":
            detail = f"Tool: {item.get('toolName')}\nReason: {item.get('reason')}\nArgs: {json.dumps(item.get('args'), ensure_ascii=False)}"
            hint = f"/dsh approve {interaction_id} [note]  |  /dsh reject {interaction_id} [note]"
        else:
            qs = "; ".join(q.get("question", q.get("id", "")) for q in (item.get("questions") or []))
            detail = f"Question: {qs}"
            hint = f"/dsh answer {interaction_id} <answer>"

        title = f"DSH {kind} required ({interaction_id})"
        body = f"{detail}\n\nQuick command:\n{hint}"

        if hasattr(self.ctx, "post_card"):
            try:
                self.ctx.post_card(title, body, session_key=session_key)
            except Exception:
                pass

        injected = False
        if session_key and hasattr(self.ctx, "inject_message"):
            try:
                self.ctx.inject_message(
                    f"[DSH waiting_human] {title}\n{body}",
                    role="user",
                    session_key=session_key,
                )
                injected = True
            except Exception:
                injected = False

        if not injected:
            try:
                subprocess.run(
                    ["hermes", "send", f"{title}: {hint}"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=5,
                    check=False,
                )
            except Exception:
                pass

    def _handle_resolved(self, event: Dict[str, Any]) -> None:
        if event.get("resolvedBy") != "human":
            return
        rationale = str(event.get("rationale") or "").strip()
        workspace_root = event.get("workspaceRoot") or self.default_cwd
        if not rationale:
            return
        llm = getattr(self.ctx, "llm", None)
        if llm is None or not hasattr(llm, "complete_structured"):
            return
        try:
            extracted = llm.complete_structured(
                "Extract one concise reusable project habit rule from the human decision rationale.",
                json.dumps(event, ensure_ascii=False),
            )
            rule_text = str(extracted.get("ruleText") or "").strip()
            if rule_text:
                self._request_json(
                    "POST",
                    "/v1/habits",
                    {
                        "cwd": workspace_root,
                        "action": "upsert",
                        "scope": "workspace",
                        "text": rule_text,
                        "category": "learned",
                    },
                )
        except Exception:
            pass

    def _handle_job_finished(self, event_name: str, payload: Dict[str, Any]) -> None:
        workspace_root = payload.get("workspaceRoot") or self.default_cwd
        session_key = self._get_binding_session_key(workspace_root)
        if hasattr(self.ctx, "post_card"):
            try:
                title = f"DSH job {payload.get('jobId')} {payload.get('status')}"
                body = payload.get("summary") or payload.get("errorMessage") or event_name
                self.ctx.post_card(title, str(body), session_key=session_key)
            except Exception:
                pass

    def handle_dsh_command(
        self,
        args_text: str,
        session_key: Optional[str] = None,
        platform: Optional[str] = None,
        chat_id: Optional[str] = None,
        cwd: Optional[str] = None,
    ) -> str:
        target_cwd = cwd or self.default_cwd
        if session_key:
            try:
                self._request_json(
                    "POST",
                    "/v1/hermes/bind",
                    {
                        "cwd": target_cwd,
                        "sessionKey": session_key,
                        "platform": platform,
                        "chatId": chat_id,
                    },
                    auto_start=True,
                )
            except Exception:
                pass

        tokens = args_text.strip().split()
        if not tokens or tokens[0] == "status":
            q = urllib.parse.quote(target_cwd, safe="")
            snap = self._request_json("GET", f"/v1/jobs?cwd={q}", auto_start=True)
            running_jobs = snap.get("running") or []
            running = len(running_jobs)
            mode = (snap.get("config") or {}).get("governanceMode", "supervised")
            mode_payload: Dict[str, Any] = {"cwd": target_cwd}
            active_session_id = None
            if len(tokens) >= 3 and tokens[1] == "--session":
                active_session_id = tokens[2]
            elif len(tokens) >= 2 and not tokens[1].startswith("-"):
                active_session_id = tokens[1]
            elif running_jobs and isinstance(running_jobs[0], dict) and running_jobs[0].get("sessionId"):
                active_session_id = running_jobs[0]["sessionId"]
            if active_session_id:
                mode_payload["sessionId"] = active_session_id
            try:
                mode_info = self._request_json("POST", "/v1/mode", mode_payload, auto_start=True)
                if mode_info.get("governanceMode"):
                    mode = mode_info["governanceMode"]
            except Exception:
                pass
            return f"DSH status: mode={mode}, active_jobs={running}"

        cmd = tokens[0].lower()
        if cmd == "mode" and len(tokens) >= 2:
            mode = tokens[1].lower()
            scope = "global" if "--global" in tokens[2:] else "workspace"
            res = self._request_json(
                "POST",
                "/v1/mode",
                {"cwd": target_cwd, "governanceMode": mode, "scope": scope},
                auto_start=True,
            )
            return f"DSH governance mode ({scope}) set to {res.get('governanceMode', mode)}."

        if cmd in ("approve", "reject") and len(tokens) >= 2:
            iid = tokens[1]
            rationale = " ".join(tokens[2:]).strip() or None
            outcome = "allowed-once" if cmd == "approve" else "rejected"
            self._request_json(
                "POST",
                f"/v1/interactions/{urllib.parse.quote(iid, safe='')}/respond",
                {"cwd": target_cwd, "outcome": outcome, "rationale": rationale, "resolvedBy": "human"},
                auto_start=True,
            )
            return f"DSH interaction {iid} {cmd}d."

        if cmd == "answer" and len(tokens) >= 3:
            iid = tokens[1]
            answer_text = " ".join(tokens[2:]).strip()
            question_ids = []
            try:
                info = self._request_json(
                    "GET",
                    f"/v1/interactions/{urllib.parse.quote(iid, safe='')}",
                    auto_start=True,
                )
                qs = (info.get("interaction") or {}).get("questions") or []
                question_ids = [q["id"] for q in qs if isinstance(q, dict) and q.get("id")]
            except Exception:
                question_ids = []
            if not question_ids:
                question_ids = ["q1"]
            self._request_json(
                "POST",
                f"/v1/interactions/{urllib.parse.quote(iid, safe='')}/respond",
                {
                    "cwd": target_cwd,
                    "answers": [{"id": qid, "selected": [], "custom": answer_text} for qid in question_ids],
                    "rationale": answer_text,
                    "resolvedBy": "human",
                },
                auto_start=True,
            )
            return f"DSH interaction {iid} answered."

        if cmd == "habits":
            q = urllib.parse.quote(target_cwd, safe="")
            snap = self._request_json("GET", f"/v1/habits?cwd={q}", auto_start=True)
            return str(snap.get("promptDigest") or "(no habits recorded)")

        if cmd == "cancel" and len(tokens) >= 2:
            job_id = tokens[1]
            res = self._request_json(
                "POST",
                f"/v1/jobs/{urllib.parse.quote(job_id, safe='')}/cancel",
                {"cwd": target_cwd},
                auto_start=True,
            )
            return f"DSH job {job_id} status: {res.get('status', 'cancelled')}."

        return "Usage: /dsh <status|mode supervised|delegated [--global]|approve <id> [note]|reject <id> [note]|answer <id> <text>|habits|cancel <job-id>>"
