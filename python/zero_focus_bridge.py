"""Zero-dependency Python >= 3.9 bridge for Zero-Focus Agent Kit.

Invokes `bin/zero-focus.ts` over JSON stdio with strict argv arrays (`shell=False`),
never reading secret Chrome cookies or agent-autoloop key files.
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional


class ZeroFocusBridgeError(RuntimeError):
    """Raised when the Node Zero-Focus CLI exits with a non-zero error status."""


class ZeroFocusBridge:
    def __init__(
        self,
        cli_path: Optional[str] = None,
        node_binary: str = "node",
        env: Optional[Dict[str, str]] = None,
        timeout: float = 60.0,
    ) -> None:
        default_cli = Path(__file__).resolve().parent.parent / "bin" / "zero-focus.ts"
        self.cli_path = str(Path(cli_path) if cli_path else default_cli)
        self.node_binary = node_binary
        self.env = env
        self.timeout = timeout

    def _invoke(
        self,
        args: List[str],
        stdin_payload: Optional[Dict[str, Any]] = None,
        allow_exit_codes: tuple[int, ...] = (0,),
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        cmd = [
            self.node_binary,
            "--disable-warning=ExperimentalWarning",
            self.cli_path,
            *args,
        ]
        stdin_text = json.dumps(stdin_payload) if stdin_payload is not None else None
        effective_timeout = timeout if timeout is not None else self.timeout
        try:
            proc = subprocess.run(
                cmd,
                input=stdin_text,
                text=True,
                capture_output=True,
                env=self.env if self.env is not None else os.environ.copy(),
                timeout=effective_timeout,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise ZeroFocusBridgeError(
                f"zero-focus {' '.join(args)} timed out after {effective_timeout}s"
            ) from exc
        if proc.returncode not in allow_exit_codes:
            raise ZeroFocusBridgeError(
                f"zero-focus {' '.join(args)} failed (exit {proc.returncode}): {proc.stderr.strip()}"
            )
        return json.loads(proc.stdout)

    def doctor(self, strict: bool = False) -> Dict[str, Any]:
        args = ["doctor", "--json"]
        if strict:
            args.append("--strict")
        return self._invoke(args, allow_exit_codes=(0, 1))

    def classify(
        self,
        action: Dict[str, Any],
        snapshot: Dict[str, Any],
        access: str = "edit",
        approved_fingerprints: Optional[List[Dict[str, str]]] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "action": action,
            "snapshot": snapshot,
            "access": access,
        }
        if approved_fingerprints:
            payload["approvedFingerprints"] = approved_fingerprints
        return self._invoke(["classify"], stdin_payload=payload)

    def preflight(self, domains: List[str]) -> Dict[str, Any]:
        args = ["preflight"]
        for domain in domains:
            args.extend(["--domain", domain])
        return self._invoke(args, allow_exit_codes=(0, 1))

    def run_steps(
        self,
        steps: List[Dict[str, Any]],
        app: Optional[str] = None,
        window_id: Optional[str] = None,
        surface: Optional[str] = None,
        interactive_only: Optional[bool] = None,
        compact: Optional[bool] = None,
        skeleton: Optional[bool] = None,
        session: Optional[str] = None,
        snapshot: Optional[Dict[str, Any]] = None,
        access: str = "edit",
        approved_fingerprints: Optional[List[Dict[str, str]]] = None,
        verify_final_snapshot: Optional[bool] = None,
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"access": access, "steps": steps}
        if app is not None:
            payload["app"] = app
        if window_id is not None:
            payload["windowId"] = window_id
        if surface is not None:
            payload["surface"] = surface
        if interactive_only is not None:
            payload["interactiveOnly"] = interactive_only
        if compact is not None:
            payload["compact"] = compact
        if skeleton is not None:
            payload["skeleton"] = skeleton
        if session is not None:
            payload["session"] = session
        if snapshot is not None:
            payload["snapshot"] = snapshot
        if approved_fingerprints is not None:
            payload["approvedFingerprints"] = approved_fingerprints
        if verify_final_snapshot is not None:
            payload["verifyFinalSnapshot"] = verify_final_snapshot
        return self._invoke(["run-steps"], stdin_payload=payload, allow_exit_codes=(0, 1), timeout=timeout)

    def run_turn(
        self,
        plan_path: str,
        context_path: Optional[str] = None,
        access: str = "edit",
    ) -> Dict[str, Any]:
        args = ["run-turn", "--plan", plan_path, "--access", access, "--json"]
        if context_path:
            args.extend(["--context", context_path])
        return self._invoke(args, allow_exit_codes=(0, 1))
