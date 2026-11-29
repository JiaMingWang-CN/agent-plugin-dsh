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
                ctx.register_skill(str(skill_md))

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

    def handle_cli_dsh(argv: list[str] | None = None) -> int:
        sub = argv or ["setup", "--hermes"]
        if sub and sub[0] == "setup" and "--hermes" not in sub:
            sub = ["setup", "--hermes", *sub[1:]]
        proc = subprocess.run(["node", str(COMPANION_SCRIPT), *sub], check=False)
        return int(proc.returncode)

    if hasattr(ctx, "register_cli_command"):
        ctx.register_cli_command(
            "dsh",
            handle_cli_dsh,
            description="Run DSH companion CLI (`hermes dsh setup`).",
        )

    bridge.start()
