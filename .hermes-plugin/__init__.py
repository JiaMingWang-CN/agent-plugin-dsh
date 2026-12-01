"""Hermes plugin entry point for agent-plugin-dsh."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

from .bridge import DaemonEventBridge

REPO_ROOT = Path(__file__).resolve().parent.parent
COMPANION_SCRIPT = REPO_ROOT / "scripts" / "dsh-companion.mjs"
SKILLS_DIR = REPO_ROOT / "skills"


def register(ctx: Any) -> None:
    """Register shared skills, /dsh command, hermes dsh CLI, and daemon SSE bridge."""
    if hasattr(ctx, "register_skill") and SKILLS_DIR.exists():
        for skill_dir in sorted(SKILLS_DIR.iterdir()):
            skill_md = skill_dir / "SKILL.md"
            if skill_md.exists():
                ctx.register_skill(skill_dir.name, skill_md)

    bridge = DaemonEventBridge(ctx)

    def handle_slash_dsh(args: str = "", **meta: Any) -> str:
        return bridge.handle_dsh_command(
            args,
            session_key=meta.get("session_key"),
            platform=meta.get("platform"),
            chat_id=meta.get("chat_id"),
            cwd=meta.get("cwd"),
        )

    if hasattr(ctx, "register_command"):
        ctx.register_command(
            "dsh",
            handle_slash_dsh,
            description="Control DSH SDK jobs, governance mode, pending approvals, and habits.",
        )

    def _setup_dsh_cli(subparser: Any) -> None:
        subparser.add_argument(
            "args", nargs="*", help="Arguments passed to the DSH companion CLI (default: setup --hermes)")

    def _dsh_cli_command(args: Any) -> int:
        argv = list(getattr(args, "args", None) or ["setup", "--hermes"])
        if argv and argv[0] == "setup" and "--hermes" not in argv:
            argv = ["setup", "--hermes", *argv[1:]]
        proc = subprocess.run(["node", str(COMPANION_SCRIPT), *argv], check=False)
        return int(proc.returncode)

    if hasattr(ctx, "register_cli_command"):
        ctx.register_cli_command(
            "dsh",
            "Run the DSH companion CLI (`hermes dsh setup`)",
            setup_fn=_setup_dsh_cli,
            handler_fn=_dsh_cli_command,
            description="Configure and inspect DSH MCP & daemon integration.",
        )

    bridge.start()
