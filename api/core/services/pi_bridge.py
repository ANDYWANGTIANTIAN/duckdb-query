"""Persistent Pi Agent RPC bridge, SSE event translator, and session store.

Manages a single long-lived ``pi --mode rpc`` subprocess in strict offline /
fail-closed mode (``--offline -nbt -ne --no-mcp --no-approve`` + ``PI_OFFLINE=1``),
translates JSONL RPC streams into DuckQuery SSE events, handles blocking
``extension_ui_request`` approvals (minting one-time ``save-table`` tokens),
links cancellation to ``ai_agent_tools.interrupt_run``, and manages JSONL tree
sessions under ``<UserData>/plugins/pi/sessions/``.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import subprocess
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional, Sequence

from core.common.paths import get_user_data_dir
from core.common.timezone_utils import get_current_time_iso, get_storage_time
from core.services import ai_agent_tools, pi_config_sync
from core.services.ai_agent_tools import AgentRunCtx
from routers import ai_internal_tools

logger = logging.getLogger(__name__)

_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
_RUNS_ENGINE_COL_READY = False
_UI_REQUEST_TIMEOUT_S = 300.0
_RUN_TIMEOUT_S = 180.0
_RPC_SHUTDOWN_WAIT_S = 3.0


def _resolve_pi_paths() -> Dict[str, Path]:
    """Resolve Pi binary and isolated directories via pi_plugin_manager."""
    try:
        from core.services import (  # pylint: disable=import-outside-toplevel
            pi_plugin_manager,
        )

        pi_plugin_manager.ensure_pi_assets_seeded()
        return {
            "binary": pi_plugin_manager.get_pi_binary_path(),
            "agent_home": pi_plugin_manager.get_pi_agent_home_dir(),
            "sessions": pi_plugin_manager.get_pi_sessions_dir(),
            "ext": pi_plugin_manager.get_pi_ext_path(),
            "skills": pi_plugin_manager.get_pi_skills_dir(),
        }
    except Exception:  # noqa: BLE001  # pylint: disable=broad-except
        base = get_user_data_dir() / "plugins" / "pi"
        binary_name = "pi.exe" if os.name == "nt" else "pi"
        return {
            "binary": base / "bin" / binary_name,
            "agent_home": base / "agent-home",
            "sessions": base / "sessions",
            "ext": base / "ext" / "duckquery-cpa.ts",
            "skills": base / "skills",
        }


def _get_sessions_dir() -> Path:
    try:
        from core.services import (  # pylint: disable=import-outside-toplevel
            pi_plugin_manager,
        )

        sessions_dir = pi_plugin_manager.get_pi_sessions_dir()
    except Exception:  # noqa: BLE001  # pylint: disable=broad-except
        sessions_dir = get_user_data_dir() / "plugins" / "pi" / "sessions"
    sessions_dir.mkdir(parents=True, exist_ok=True)
    return sessions_dir


def _record_pi_run(
    ctx: AgentRunCtx,
    *,
    mode: str,
    steps: int,
    tool_calls: int,
    termination: str,
    elapsed_ms: int,
) -> None:
    """Record Pi Agent run metrics into system_agent_runs with engine='pi'."""
    global _RUNS_ENGINE_COL_READY  # pylint: disable=global-statement
    try:
        from core.database.duckdb_pool import (  # pylint: disable=import-outside-toplevel
            with_system_connection,
        )

        with with_system_connection() as conn:
            if not _RUNS_ENGINE_COL_READY:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS system_agent_runs (
                        run_id VARCHAR PRIMARY KEY, mode VARCHAR,
                        engine VARCHAR DEFAULT 'builtin',
                        provider VARCHAR, model VARCHAR,
                        steps INTEGER, llm_calls INTEGER, tool_calls INTEGER, sql_calls INTEGER,
                        sql_rejected INTEGER, json_errors INTEGER,
                        termination_reason VARCHAR, elapsed_ms BIGINT, created_at TIMESTAMP
                    )
                    """
                )
                conn.execute(
                    "ALTER TABLE system_agent_runs ADD COLUMN IF NOT EXISTS "
                    "engine VARCHAR DEFAULT 'builtin'"
                )
                _RUNS_ENGINE_COL_READY = True
            conn.execute(
                "INSERT OR REPLACE INTO system_agent_runs "
                "(run_id, mode, engine, provider, model, steps, llm_calls, tool_calls, "
                "sql_calls, sql_rejected, json_errors, termination_reason, elapsed_ms, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                [
                    ctx.run_id,
                    mode,
                    "pi",
                    ctx.provider,
                    ctx.model,
                    steps,
                    ctx.llm_calls,
                    tool_calls,
                    ctx.sql_calls_used,
                    ctx.sql_rejected,
                    0,
                    termination,
                    elapsed_ms,
                    get_storage_time(),
                ],
            )
    except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
        logger.warning("Failed to record Pi agent run metrics: %s", exc)


@dataclass
class _PendingUiRequest:
    run_id: str
    request_id: str
    method: str
    payload: Dict[str, Any]
    created_at: float
    future: asyncio.Future[Dict[str, Any]]


@dataclass
class _ActiveRunState:
    run_id: str
    ctx: AgentRunCtx
    queue: asyncio.Queue[Optional[Dict[str, Any]]]
    text_chunks: List[str] = field(default_factory=list)
    tool_calls: int = 0
    steps: int = 0
    finished: bool = False


class PiBridge:
    """Persistent manager for the Pi Agent RPC subprocess."""

    def __init__(
        self,
        *,
        command_override: Optional[Sequence[str]] = None,
        run_timeout_s: float = _RUN_TIMEOUT_S,
    ) -> None:
        self._command_override = list(command_override) if command_override else None
        self._run_timeout_s = max(1.0, float(run_timeout_s))
        self._proc: Optional[asyncio.subprocess.Process] = None
        self._reader_task: Optional[asyncio.Task[None]] = None
        self._stderr_task: Optional[asyncio.Task[None]] = None
        self._start_lock = asyncio.Lock()
        self._write_lock = asyncio.Lock()
        self._run_lock = asyncio.Lock()
        self._active_runs: Dict[str, _ActiveRunState] = {}
        self._current_run_id: Optional[str] = None
        self._last_session_id: Optional[str] = None
        self._server_port: Optional[int] = None
        self._pending_ui: Dict[str, _PendingUiRequest] = {}

    def set_server_port(self, port: Optional[int]) -> None:
        """Record the active HTTP server port as DUCKQUERY_PORT fallback when env is unset."""
        if port and int(port) > 0:
            self._server_port = int(port)

    def is_running(self) -> bool:
        """Return True if the managed Pi RPC subprocess is currently alive."""
        return self._proc is not None and self._proc.returncode is None

    def build_launch_command(self) -> List[str]:
        """Build the strict offline/fail-closed Pi RPC launch command."""
        if self._command_override is not None:
            return list(self._command_override)
        paths = _resolve_pi_paths()
        paths["agent_home"].mkdir(parents=True, exist_ok=True)
        paths["sessions"].mkdir(parents=True, exist_ok=True)
        paths["skills"].mkdir(parents=True, exist_ok=True)
        return [
            str(paths["binary"]),
            "--mode",
            "rpc",
            "--offline",
            "-nbt",
            "-ne",
            "--no-mcp",
            "--no-approve",
            "--agent-dir",
            str(paths["agent_home"]),
            "--session-dir",
            str(paths["sessions"]),
            "-e",
            str(paths["ext"]),
            "--skill",
            str(paths["skills"]),
        ]

    def build_launch_env(self) -> Dict[str, str]:
        """Build subprocess environment with PI_OFFLINE and internal callback creds."""
        env = dict(os.environ)
        env["PI_OFFLINE"] = "1"
        env["DUCKQUERY_INTERNAL_TOKEN"] = ai_internal_tools.get_internal_token()
        fallback_port = str(self._server_port) if self._server_port else "48001"
        env["DUCKQUERY_PORT"] = str(
            os.getenv("DUCKQUERY_PORT") or os.getenv("PORT") or fallback_port
        )
        return env

    async def ensure_started(self) -> None:
        """Lazily start the persistent Pi RPC subprocess if not already running."""
        async with self._start_lock:
            if self.is_running():
                return
            if self._command_override is None:
                pi_config_sync.sync_pi_config_best_effort()
            cmd = self.build_launch_command()
            env = self.build_launch_env()
            logger.info("Starting Pi RPC subprocess: %s", cmd[0])
            kwargs: Dict[str, Any] = {
                "stdin": asyncio.subprocess.PIPE,
                "stdout": asyncio.subprocess.PIPE,
                "stderr": asyncio.subprocess.PIPE,
                "env": env,
            }
            if os.name == "nt":
                kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            self._proc = await asyncio.create_subprocess_exec(*cmd, **kwargs)
            self._last_session_id = None
            self._reader_task = asyncio.create_task(self._read_stdout_loop())
            self._stderr_task = asyncio.create_task(self._read_stderr_loop())

    async def _send_json_line(self, payload: Dict[str, Any]) -> None:
        if not self.is_running() or self._proc is None or self._proc.stdin is None:
            raise RuntimeError("Pi RPC subprocess is not running")
        line = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        async with self._write_lock:
            self._proc.stdin.write(line)
            await self._proc.stdin.drain()

    async def _read_stderr_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        try:
            while True:
                raw = await proc.stderr.readline()
                if not raw:
                    break
                text = raw.decode("utf-8", errors="replace").rstrip()
                if text:
                    logger.debug("pi-rpc stderr: %s", text[:400])
        except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
            logger.debug("pi-rpc stderr reader stopped: %s", exc)

    async def _read_stdout_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return
        try:
            while True:
                raw = await proc.stdout.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    logger.debug("Ignoring non-JSON line from Pi RPC stdout: %s", line[:120])
                    continue
                if isinstance(msg, dict):
                    await self._handle_rpc_message(msg)
        except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
            logger.warning("Pi RPC stdout reader error: %s", exc)
        finally:
            self._fail_all_active_runs("Pi RPC subprocess exited unexpectedly")

    def _fail_all_active_runs(self, message: str) -> None:
        for run_id, state in list(self._active_runs.items()):
            if not state.finished:
                state.finished = True
                state.queue.put_nowait(
                    {
                        "event": "error",
                        "run_id": run_id,
                        "termination_reason": "provider_error",
                        "message": message,
                    }
                )
                state.queue.put_nowait(None)
        for req_id, pending in list(self._pending_ui.items()):
            if not pending.future.done():
                pending.future.set_result({"cancelled": True})
            self._pending_ui.pop(req_id, None)

    def _resolve_target_run(self, msg: Dict[str, Any]) -> Optional[_ActiveRunState]:
        run_id = msg.get("run_id") or self._current_run_id
        if not run_id:
            return None
        return self._active_runs.get(str(run_id))

    async def _handle_rpc_message(self, msg: Dict[str, Any]) -> None:
        msg_type = str(msg.get("type") or msg.get("event") or "").strip()
        state = self._resolve_target_run(msg)
        if state is None:
            return
        run_id = state.run_id

        if msg_type == "response":
            if msg.get("success") is False:
                cmd_name = str(msg.get("command") or "")
                if cmd_name == "new_session":
                    logger.debug("Pi RPC new_session returned error: %s", msg.get("error"))
                    return
                err_msg = str(
                    msg.get("error") or msg.get("message") or "Pi RPC command failed"
                )[:300]
                if not state.finished:
                    state.finished = True
                    await state.queue.put(
                        {
                            "event": "error",
                            "run_id": run_id,
                            "termination_reason": "provider_error",
                            "message": err_msg,
                        }
                    )
                    await state.queue.put(None)
            return

        if msg_type == "turn_end":
            # In Pi RPC, turn_end fires after EVERY LLM turn (e.g. after tool calls,
            # before the next model turn). Never terminate the run on turn_end.
            state.steps += 1
            state.ctx.llm_calls += 1
            return

        if msg_type in ("text_delta", "message_update"):
            delta = self._extract_text_delta(msg)
            if delta:
                state.text_chunks.append(delta)
                await state.queue.put(
                    {"event": "text_delta", "run_id": run_id, "delta": delta}
                )
            thinking = self._extract_thinking_delta(msg)
            if thinking:
                await state.queue.put(
                    {"event": "thinking_delta", "run_id": run_id, "delta": thinking}
                )
            return

        if msg_type == "thinking_delta":
            delta = str(msg.get("delta") or "")
            if delta:
                await state.queue.put(
                    {"event": "thinking_delta", "run_id": run_id, "delta": delta}
                )
            return

        if msg_type in ("tool_execution_start", "tool_started"):
            state.tool_calls += 1
            tcid = str(msg.get("toolCallId") or msg.get("tool_call_id") or f"t{state.tool_calls}")
            tool_name = str(msg.get("toolName") or msg.get("tool") or "tool")
            args_val = msg.get("args") or msg.get("args_summary") or ""
            args_summary = (
                args_val
                if isinstance(args_val, str)
                else json.dumps(args_val, ensure_ascii=False)[:160]
            )
            await state.queue.put(
                {
                    "event": "tool_started",
                    "run_id": run_id,
                    "tool_call_id": tcid,
                    "tool": tool_name,
                    "args_summary": args_summary,
                }
            )
            return

        if msg_type in ("tool_execution_update", "tool_update"):
            tcid = str(msg.get("toolCallId") or msg.get("tool_call_id") or "")
            tool_name = str(msg.get("toolName") or msg.get("tool") or "tool")
            summary = self._extract_tool_update_summary(msg)
            await state.queue.put(
                {
                    "event": "tool_update",
                    "run_id": run_id,
                    "tool_call_id": tcid,
                    "tool": tool_name,
                    "summary": summary,
                }
            )
            return

        if msg_type in ("tool_execution_end", "tool_completed"):
            await self._handle_tool_end(state, msg)
            return

        if msg_type == "sql_edit_proposal":
            await state.queue.put(
                {
                    "event": "sql_edit_proposal",
                    "run_id": run_id,
                    "proposal_id": str(msg.get("proposal_id") or uuid.uuid4().hex[:10]),
                    "target": str(msg.get("target") or "full"),
                    "sql": str(msg.get("sql") or ""),
                    "summary": str(msg.get("summary") or ""),
                    "validated": bool(msg.get("validated", False)),
                }
            )
            return

        if msg_type == "sql_tab_action":
            safe = bool(msg.get("safe", False))
            validated = bool(msg.get("validated", False))
            await state.queue.put(
                {
                    "event": "sql_tab_action",
                    "run_id": run_id,
                    "action_id": str(msg.get("action_id") or uuid.uuid4().hex[:10]),
                    "operation": str(msg.get("operation") or "create"),
                    "tab_id": msg.get("tab_id"),
                    "title": str(msg.get("title") or "AI SQL"),
                    "sql": str(msg.get("sql") or ""),
                    "summary": str(msg.get("summary") or ""),
                    "validated": validated,
                    "safe": safe,
                    "auto_execute": bool(msg.get("auto_execute", False)) and safe and validated,
                }
            )
            return

        if msg_type == "markdown_page_action":
            await state.queue.put(
                {
                    "event": "markdown_page_action",
                    "run_id": run_id,
                    "action_id": str(msg.get("action_id") or uuid.uuid4().hex[:10]),
                    "operation": str(msg.get("operation") or "create"),
                    "tab_id": msg.get("tab_id"),
                    "title": str(msg.get("title") or "AI Report"),
                    "content": str(msg.get("content") or ""),
                    "mode": str(msg.get("mode") or "replace"),
                    "summary": str(msg.get("summary") or ""),
                }
            )
            return

        if msg_type == "chart_proposal":
            await state.queue.put(
                {
                    "event": "chart_proposal",
                    "run_id": run_id,
                    "spec": msg.get("spec") or {},
                    "query_id": str(msg.get("query_id") or ""),
                }
            )
            return

        if msg_type in ("extension_ui_request", "ui_request"):
            await self._handle_ui_request(state, msg)
            return

        if msg_type in ("agent_end", "final", "answer"):
            await self._handle_run_complete(state, msg)
            return

        if msg_type == "error":
            state.finished = True
            await state.queue.put(
                {
                    "event": "error",
                    "run_id": run_id,
                    "termination_reason": str(
                        msg.get("termination_reason") or "provider_error"
                    ),
                    "message": str(msg.get("message") or msg.get("error") or "Pi agent error")[:300],
                }
            )
            await state.queue.put(None)

    @staticmethod
    def _extract_tool_update_summary(msg: Dict[str, Any]) -> str:
        raw_summary = msg.get("summary")
        if isinstance(raw_summary, str) and raw_summary.strip():
            return raw_summary.strip()[:200]
        partial = msg.get("partialResult")
        if isinstance(partial, str):
            return partial.strip()[:200]
        if isinstance(partial, dict):
            if isinstance(partial.get("summary"), str) and partial["summary"].strip():
                return partial["summary"].strip()[:200]
            details = partial.get("details")
            if isinstance(details, dict):
                for key in ("summary", "ui_summary"):
                    val = details.get(key)
                    if isinstance(val, str) and val.strip():
                        return val.strip()[:200]
            content = partial.get("content")
            if isinstance(content, list):
                for item in content:
                    if isinstance(item, dict) and isinstance(item.get("text"), str):
                        text = item["text"].strip()
                        if text:
                            return text[:200]
        return ""

    @staticmethod
    def _extract_text_delta(msg: Dict[str, Any]) -> str:
        if isinstance(msg.get("delta"), str):
            return msg["delta"]
        nested = msg.get("assistantMessageEvent")
        if isinstance(nested, dict) and nested.get("type") == "text_delta":
            return str(nested.get("delta") or "")
        return ""

    @staticmethod
    def _extract_thinking_delta(msg: Dict[str, Any]) -> str:
        nested = msg.get("assistantMessageEvent")
        if isinstance(nested, dict) and nested.get("type") == "thinking_delta":
            return str(nested.get("delta") or "")
        return ""

    async def _handle_tool_end(
        self, state: _ActiveRunState, msg: Dict[str, Any]
    ) -> None:
        run_id = state.run_id
        tcid = str(msg.get("toolCallId") or msg.get("tool_call_id") or "")
        tool_name = str(msg.get("toolName") or msg.get("tool") or "tool")
        result_obj = msg.get("result") if isinstance(msg.get("result"), dict) else {}
        details = (
            result_obj.get("details")
            if isinstance(result_obj.get("details"), dict)
            else {}
        )
        is_error = bool(msg.get("isError", False) or result_obj.get("isError", False))
        ok = False if is_error else bool(msg.get("ok", True))
        ui_summary = str(
            msg.get("ui_summary")
            or details.get("ui_summary")
            or ("completed" if ok else "failed")
        )[:200]
        await state.queue.put(
            {
                "event": "tool_completed",
                "run_id": run_id,
                "tool_call_id": tcid,
                "tool": tool_name,
                "ok": ok,
                "ui_summary": ui_summary,
                "truncated": bool(msg.get("truncated", details.get("truncated", False))),
                "elapsed_ms": int(msg.get("elapsed_ms", details.get("elapsed_ms", 0)) or 0),
            }
        )
        # Emit structured proposal / workbench action events embedded in tool details
        detail_event = details.get("event")
        if detail_event == "sql_edit_proposal" and details.get("sql"):
            await state.queue.put(
                {
                    "event": "sql_edit_proposal",
                    "run_id": run_id,
                    "proposal_id": str(details.get("proposal_id") or uuid.uuid4().hex[:10]),
                    "target": str(details.get("target") or "full"),
                    "sql": str(details["sql"]),
                    "summary": str(details.get("summary") or ""),
                    "validated": bool(details.get("validated", False)),
                }
            )
        elif detail_event == "sql_tab_action":
            safe = bool(details.get("safe", False))
            validated = bool(details.get("validated", False))
            await state.queue.put(
                {
                    "event": "sql_tab_action",
                    "run_id": run_id,
                    "action_id": str(details.get("action_id") or uuid.uuid4().hex[:10]),
                    "operation": str(details.get("operation") or "create"),
                    "tab_id": details.get("tab_id"),
                    "title": str(details.get("title") or "AI SQL"),
                    "sql": str(details.get("sql") or ""),
                    "summary": str(details.get("summary") or ""),
                    "validated": validated,
                    "safe": safe,
                    "auto_execute": bool(details.get("auto_execute", False)) and safe and validated,
                }
            )
        elif detail_event == "markdown_page_action":
            await state.queue.put(
                {
                    "event": "markdown_page_action",
                    "run_id": run_id,
                    "action_id": str(details.get("action_id") or uuid.uuid4().hex[:10]),
                    "operation": str(details.get("operation") or "create"),
                    "tab_id": details.get("tab_id"),
                    "title": str(details.get("title") or "AI Report"),
                    "content": str(details.get("content") or ""),
                    "mode": str(details.get("mode") or "replace"),
                    "summary": str(details.get("summary") or ""),
                }
            )
        elif detail_event == "chart_proposal" and details.get("spec"):
            await state.queue.put(
                {
                    "event": "chart_proposal",
                    "run_id": run_id,
                    "spec": details["spec"],
                    "query_id": str(details.get("query_id") or ""),
                }
            )

    async def _handle_ui_request(
        self, state: _ActiveRunState, msg: Dict[str, Any]
    ) -> None:
        req_id = str(msg.get("id") or msg.get("request_id") or uuid.uuid4().hex[:10])
        method = str(msg.get("method") or "confirm")
        title = str(msg.get("title") or "Confirmation Required")
        message = str(msg.get("message") or "")
        options = msg.get("options") if isinstance(msg.get("options"), list) else None
        payload = dict(msg.get("payload")) if isinstance(msg.get("payload"), dict) else {}

        # Real Pi ctx.ui.confirm(title, message) does not forward custom payload fields;
        # enrich confirm requests with the backend-registered pending save-table metadata.
        if method == "confirm" and payload.get("action") != "save_table":
            pending_save = ai_internal_tools.peek_pending_save_table(state.run_id)
            if pending_save:
                payload = {**pending_save, **payload}

        loop = asyncio.get_running_loop()
        pending = _PendingUiRequest(
            run_id=state.run_id,
            request_id=req_id,
            method=method,
            payload=payload,
            created_at=time.monotonic(),
            future=loop.create_future(),
        )
        self._pending_ui[req_id] = pending

        event: Dict[str, Any] = {
            "event": "ui_request",
            "run_id": state.run_id,
            "request_id": req_id,
            "method": method,
            "title": title,
            "message": message,
        }
        if options is not None:
            event["options"] = options
        if payload:
            event["payload"] = payload
        await state.queue.put(event)

    async def submit_ui_response(
        self,
        run_id: str,
        request_id: str,
        *,
        confirmed: Optional[bool] = None,
        value: Optional[str] = None,
        cancelled: bool = False,
    ) -> bool:
        """Resolve a pending extension_ui_request and write response to Pi stdin."""
        pending = self._pending_ui.get(request_id)
        if pending is None or pending.run_id != run_id:
            return False
        self._pending_ui.pop(request_id, None)

        rpc_reply: Dict[str, Any] = {
            "type": "extension_ui_response",
            "id": request_id,
            "cancelled": bool(cancelled),
        }
        if confirmed is not None:
            rpc_reply["confirmed"] = bool(confirmed)
        if value is not None:
            rpc_reply["value"] = value

        # Mint one-time save-table approval token ONLY when user explicitly confirmed
        if confirmed is True and not cancelled:
            payload = pending.payload or ai_internal_tools.peek_pending_save_table(run_id) or {}
            table_name = str(payload.get("table_name") or "").strip()
            sql = str(payload.get("sql") or "").strip()
            if payload.get("action") == "save_table" and table_name and sql:
                rpc_reply["approval_token"] = ai_internal_tools.mint_save_table_approval(
                    run_id, table_name, sql
                )
        else:
            ai_internal_tools.clear_pending_save_table(run_id)

        if not pending.future.done():
            pending.future.set_result(rpc_reply)

        if self.is_running():
            try:
                await self._send_json_line(rpc_reply)
            except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
                logger.warning("Failed to send extension_ui_response to Pi RPC: %s", exc)
                return False
        return True

    @staticmethod
    def _extract_agent_end_assistant_info(
        msg: Dict[str, Any],
    ) -> tuple[str, Optional[str]]:
        """Extract fallback assistant text and optional provider error from agent_end.messages."""
        raw_messages = msg.get("messages")
        if not isinstance(raw_messages, list):
            return "", None
        for entry in reversed(raw_messages):
            if not isinstance(entry, dict) or entry.get("role") != "assistant":
                continue
            stop_reason = str(entry.get("stopReason") or "").strip().lower()
            err_msg = str(entry.get("errorMessage") or "").strip()
            text_parts: List[str] = []
            raw_content = entry.get("content")
            if isinstance(raw_content, str):
                text_parts.append(raw_content)
            elif isinstance(raw_content, list):
                for block in raw_content:
                    if isinstance(block, dict) and block.get("type") == "text":
                        text_val = block.get("text")
                        if isinstance(text_val, str) and text_val:
                            text_parts.append(text_val)
            extracted = "".join(text_parts).strip()
            if stop_reason == "error" or (err_msg and not extracted):
                return extracted, (err_msg or "Pi agent stopped with error")
            return extracted, None
        return "", None

    async def _handle_run_complete(
        self, state: _ActiveRunState, msg: Dict[str, Any]
    ) -> None:
        if state.finished:
            return
        state.finished = True
        state.steps = max(state.steps, int(msg.get("steps", 1) or 1))
        content = (
            str(msg.get("content") or "")
            if msg.get("content") is not None
            else "".join(state.text_chunks)
        )
        if not content and isinstance(msg.get("result"), dict):
            content = str(msg["result"].get("content") or "")

        fallback_text, assistant_error = self._extract_agent_end_assistant_info(msg)
        if assistant_error and not content:
            await state.queue.put(
                {
                    "event": "error",
                    "run_id": state.run_id,
                    "termination_reason": "provider_error",
                    "message": assistant_error[:300],
                }
            )
            await state.queue.put(None)
            return
        if not content and fallback_text:
            content = fallback_text

        # Authoritative grounding from executed_queries recorded by internal run-query
        executed_list = list(state.ctx.executed_queries.values())
        last_sql = executed_list[-1].sql if executed_list else None
        evidence: List[str] = []
        seen_tables: set[str] = set()
        for eq in executed_list:
            for tbl in eq.tables:
                key = tbl.lower()
                if key not in seen_tables:
                    seen_tables.add(key)
                    evidence.append(tbl)

        result_payload: Dict[str, Any] = {
            "content": content,
            "sql": last_sql,
            "evidence": evidence,
        }
        await state.queue.put(
            {
                "event": "answer",
                "run_id": state.run_id,
                "result": result_payload,
                "termination_reason": str(msg.get("termination_reason") or "completed"),
            }
        )
        await state.queue.put(None)

    async def abort_run(self, run_id: str) -> None:
        """Abort an active Pi run and interrupt any in-flight DuckDB/federated query."""
        ai_agent_tools.interrupt_run(run_id)
        if self.is_running() and self._current_run_id == run_id:
            try:
                await self._send_json_line({"type": "abort", "run_id": run_id})
            except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
                logger.warning("Failed to send abort to Pi RPC: %s", exc)

    def _build_prompt_message(
        self,
        mode: str,
        inp: Dict[str, Any],
        context: Dict[str, Any],
        messages: Optional[List[Dict[str, str]]],
        ctx: Optional[AgentRunCtx] = None,
    ) -> str:
        """Compose the user prompt including catalog, open tabs, referenced tables, selection, and skill."""
        parts: List[str] = []
        skill = str(context.get("skill") or "").strip()
        if skill:
            parts.append(f"/skill:{skill}")

        # Inject compact catalog, attached aliases/tables, [Open Workbench Tabs], [User-Referenced Tables]
        if ctx is not None:
            try:
                from core.services import (  # pylint: disable=import-outside-toplevel
                    ai_profiles,
                )

                workspace_ctx = ai_profiles.build_data_qa_context_text(context, ctx)
                if workspace_ctx:
                    parts.append(workspace_ctx)
            except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
                logger.warning("PiBridge failed to build workspace context: %s", exc)
        else:
            from core.services import ai_context  # pylint: disable=import-outside-toplevel

            ref_block = ai_context.format_referenced_tables_text(
                context.get("referenced_tables")
            )
            if ref_block:
                parts.append(ref_block)
            tabs_block = ai_context.format_workbench_tabs_text(
                context.get("workbench_tabs"),
                active_tab_id=context.get("active_tab_id"),
            )
            if tabs_block:
                parts.append(tabs_block)

        selection = context.get("selection")
        if isinstance(selection, dict) and selection.get("sql"):
            parts.append(
                f"[Selected SQL (lines {selection.get('start_line')}-{selection.get('end_line')})]\n"
                f"```sql\n{selection['sql']}\n```"
            )
        elif ctx is None and context.get("current_sql"):
            parts.append(f"[Current Editor SQL]\n```sql\n{context['current_sql']}\n```")

        last_exec = context.get("last_execution")
        if isinstance(last_exec, dict) and last_exec.get("sql"):
            status = last_exec.get("status", "unknown")
            summary = f"[Last Query Execution: status={status}]"
            if last_exec.get("error_message"):
                summary += f"\nError: {last_exec['error_message']}"
            if last_exec.get("row_count") is not None:
                summary += f"\nRows: {last_exec['row_count']}"
            parts.append(summary)

        user_request = self._extract_user_request_text(mode, inp, messages)
        if user_request:
            parts.append(user_request)

        return "\n\n".join(p for p in parts if p)

    @staticmethod
    def _extract_user_request_text(
        mode: str,
        inp: Dict[str, Any],
        messages: Optional[List[Dict[str, str]]],
    ) -> str:
        if mode == "data_qa" and messages:
            return next(
                (
                    str(m.get("content") or "").strip()
                    for m in reversed(messages)
                    if m.get("role") == "user" and str(m.get("content") or "").strip()
                ),
                "",
            )
        if mode == "generate_sql":
            return f"Generate a DuckDB SELECT SQL query for: {inp.get('question', '')}"
        if mode == "repair_sql":
            return (
                f"Repair this DuckDB SQL:\n```sql\n{inp.get('sql', '')}\n```\n"
                f"Error: {inp.get('error', '')}"
            )
        if mode == "explain_sql":
            return f"Explain this DuckDB SQL:\n```sql\n{inp.get('sql', '')}\n```"
        return json.dumps(inp, ensure_ascii=False)

    async def stream_run(
        self,
        ctx: AgentRunCtx,
        *,
        mode: str,
        inp: Dict[str, Any],
        context: Dict[str, Any],
        messages: Optional[List[Dict[str, str]]] = None,
        max_sql_calls: int = 12,
        server_port: Optional[int] = None,
    ) -> AsyncIterator[Dict[str, Any]]:
        """Execute one agent turn via the persistent Pi RPC subprocess and yield SSE events."""
        if server_port:
            self.set_server_port(server_port)
        start = time.monotonic()
        session_id = ctx.session_id or f"pi_{uuid.uuid4().hex[:12]}"
        ctx.session_id = session_id

        state = _ActiveRunState(
            run_id=ctx.run_id,
            ctx=ctx,
            queue=asyncio.Queue(),
        )
        termination = "internal_error"
        final_answer: Optional[Dict[str, Any]] = None
        user_history_text = self._extract_user_request_text(mode, inp, messages)
        prompt_text = user_history_text

        yield {
            "event": "run_started",
            "run_id": ctx.run_id,
            "session_id": session_id,
            "engine": "pi",
            "limits": {
                "steps": 12,
                "sql_calls": max_sql_calls,
                "seconds": int(self._run_timeout_s),
                "llm_calls": 16,
            },
        }

        async with self._run_lock:
            ai_internal_tools.register_active_run(ctx, max_sql_calls=max_sql_calls)
            ai_internal_tools.set_current_pi_run_id(ctx.run_id)
            self._active_runs[ctx.run_id] = state
            self._current_run_id = ctx.run_id

            try:
                prompt_text = await asyncio.to_thread(
                    self._build_prompt_message, mode, inp, context, messages, ctx
                )
                await self.ensure_started()
                if self._last_session_id != session_id:
                    await self._send_json_line({"type": "new_session"})
                    self._last_session_id = session_id

                await self._send_json_line(
                    {
                        "type": "prompt",
                        "id": ctx.run_id,
                        "run_id": ctx.run_id,
                        "session_id": session_id,
                        "mode": mode,
                        "locale": ctx.locale,
                        "message": prompt_text,
                        "context": {
                            "run_id": ctx.run_id,
                            "tables": context.get("tables") or [],
                            "authorized_aliases": ctx.authorized_aliases,
                            "current_sql": context.get("current_sql") or "",
                            "selection": context.get("selection"),
                            "last_execution": context.get("last_execution"),
                            "skill": context.get("skill"),
                            "workbench_tabs": ctx.workbench_tabs,
                            "active_tab_id": ctx.active_tab_id,
                            "referenced_tables": ctx.referenced_tables,
                        },
                    }
                )

                deadline = time.monotonic() + self._run_timeout_s
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        termination = "budget_time"
                        await self.abort_run(ctx.run_id)
                        yield {
                            "event": "error",
                            "run_id": ctx.run_id,
                            "termination_reason": "budget_time",
                            "message": f"Pi agent run exceeded {int(self._run_timeout_s)}s time budget",
                        }
                        break
                    try:
                        ev = await asyncio.wait_for(state.queue.get(), timeout=remaining)
                    except asyncio.TimeoutError:
                        termination = "budget_time"
                        await self.abort_run(ctx.run_id)
                        yield {
                            "event": "error",
                            "run_id": ctx.run_id,
                            "termination_reason": "budget_time",
                            "message": f"Pi agent run exceeded {int(self._run_timeout_s)}s time budget",
                        }
                        break
                    if ev is None:
                        break
                    if ev.get("event") == "answer":
                        termination = str(ev.get("termination_reason") or "completed")
                        final_answer = ev.get("result")
                    elif ev.get("event") == "error":
                        termination = str(ev.get("termination_reason") or "provider_error")
                    yield ev
            except asyncio.CancelledError:
                termination = "cancelled"
                await self.abort_run(ctx.run_id)
                raise
            except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
                logger.error("PiBridge run %s failed: %s", ctx.run_id, exc, exc_info=True)
                termination = "internal_error"
                yield {
                    "event": "error",
                    "run_id": ctx.run_id,
                    "termination_reason": "internal_error",
                    "message": str(exc)[:300],
                }
            finally:
                self._active_runs.pop(ctx.run_id, None)
                if self._current_run_id == ctx.run_id:
                    self._current_run_id = None
                ai_internal_tools.clear_current_pi_run_id(ctx.run_id)
                ai_internal_tools.unregister_active_run(ctx.run_id)
                elapsed_ms = int((time.monotonic() - start) * 1000)
                _record_pi_run(
                    ctx,
                    mode=mode,
                    steps=max(state.steps, 1),
                    tool_calls=state.tool_calls,
                    termination=termination,
                    elapsed_ms=elapsed_ms,
                )
                if final_answer is not None and mode == "data_qa":
                    _append_session_turn(
                        session_id,
                        user_text=user_history_text or prompt_text,
                        assistant_text=str(final_answer.get("content") or ""),
                        sql=final_answer.get("sql"),
                        evidence=final_answer.get("evidence") or [],
                    )

        yield {
            "event": "done",
            "run_id": ctx.run_id,
            "session_id": session_id,
            "usage": {
                "steps": max(state.steps, 1),
                "llm_calls": max(ctx.llm_calls, 1),
                "tool_calls": state.tool_calls,
                "sql_calls": ctx.sql_calls_used,
                "elapsed_ms": int((time.monotonic() - start) * 1000),
            },
        }

    async def shutdown_async(self) -> None:
        """Gracefully terminate the managed Pi RPC subprocess."""
        proc = self._proc
        self._proc = None
        if proc is not None and proc.returncode is None:
            try:
                if proc.stdin is not None:
                    proc.stdin.close()
                await asyncio.wait_for(proc.wait(), timeout=_RPC_SHUTDOWN_WAIT_S)
            except asyncio.TimeoutError:
                proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    proc.kill()
            except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
                logger.warning("Error during Pi RPC async shutdown: %s", exc)
                try:
                    proc.kill()
                except Exception:  # noqa: BLE001  # pylint: disable=broad-except
                    pass
        for task in (self._reader_task, self._stderr_task):
            if task is not None and not task.done():
                task.cancel()
        self._reader_task = None
        self._stderr_task = None
        self._fail_all_active_runs("Pi RPC subprocess shut down")

    def shutdown_sync(self) -> None:
        """Synchronously terminate the managed Pi RPC subprocess (for watchdog/atexit)."""
        proc = self._proc
        self._proc = None
        if proc is not None and proc.returncode is None:
            try:
                proc.terminate()
            except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
                logger.warning("Failed to terminate Pi RPC subprocess: %s", exc)
                try:
                    proc.kill()
                except Exception:  # noqa: BLE001  # pylint: disable=broad-except
                    pass
        self._fail_all_active_runs("Pi RPC subprocess shut down")


# ---------------------------------------------------------------------------
# JSONL Tree Session Management (stores conversation & SQL provenance only)
# ---------------------------------------------------------------------------

def _validate_session_id(session_id: str) -> str:
    cleaned = (session_id or "").strip()
    if not _SESSION_ID_RE.match(cleaned):
        raise ValueError("Invalid session_id format")
    return cleaned


def _session_file(session_id: str, sessions_dir: Optional[Path] = None) -> Path:
    safe_id = _validate_session_id(session_id)
    root = sessions_dir if sessions_dir is not None else _get_sessions_dir()
    root.mkdir(parents=True, exist_ok=True)
    return root / f"{safe_id}.jsonl"


def _read_session_lines(path: Path) -> List[Dict[str, Any]]:
    if not path.exists():
        return []
    entries: List[Dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                entries.append(obj)
        except json.JSONDecodeError:
            continue
    return entries


def _append_session_turn(
    session_id: str,
    *,
    user_text: str,
    assistant_text: str,
    sql: Optional[str] = None,
    evidence: Optional[List[str]] = None,
    sessions_dir: Optional[Path] = None,
) -> None:
    """Append user + assistant provenance entries to a session JSONL file."""
    try:
        path = _session_file(session_id, sessions_dir=sessions_dir)
    except ValueError:
        return
    existing = _read_session_lines(path)
    now = get_current_time_iso()
    to_write: List[Dict[str, Any]] = []
    if not existing:
        title = (user_text.splitlines()[0] if user_text else session_id)[:80]
        to_write.append(
            {
                "type": "session_meta",
                "session_id": session_id,
                "title": title,
                "created_at": now,
                "parent_session_id": None,
            }
        )
    last_entry_id = next(
        (str(e.get("id")) for e in reversed(existing) if e.get("type") == "message" and e.get("id")),
        None,
    )
    user_id = f"e_{uuid.uuid4().hex[:10]}"
    asst_id = f"e_{uuid.uuid4().hex[:10]}"
    to_write.append(
        {
            "type": "message",
            "id": user_id,
            "parent_id": last_entry_id,
            "role": "user",
            "content": user_text,
            "timestamp": now,
        }
    )
    asst_entry: Dict[str, Any] = {
        "type": "message",
        "id": asst_id,
        "parent_id": user_id,
        "role": "assistant",
        "content": assistant_text,
        "timestamp": now,
    }
    if sql:
        asst_entry["sql"] = sql
    if evidence:
        asst_entry["evidence"] = list(evidence)
    to_write.append(asst_entry)

    try:
        with open(path, "a", encoding="utf-8") as handle:
            for item in to_write:
                handle.write(json.dumps(item, ensure_ascii=False) + "\n")
    except OSError as exc:
        logger.warning("Failed to append Pi session %s: %s", session_id, exc)


def list_sessions(sessions_dir: Optional[Path] = None) -> List[Dict[str, Any]]:
    """List Pi JSONL sessions sorted by updated_at descending."""
    root = sessions_dir if sessions_dir is not None else _get_sessions_dir()
    if not root.exists():
        return []
    items: List[Dict[str, Any]] = []
    for path in root.glob("*.jsonl"):
        entries = _read_session_lines(path)
        if not entries:
            continue
        meta = next((e for e in entries if e.get("type") == "session_meta"), {})
        msgs = [e for e in entries if e.get("type") == "message"]
        created_at = str(meta.get("created_at") or (msgs[0].get("timestamp") if msgs else ""))
        updated_at = str(msgs[-1].get("timestamp") if msgs else created_at)
        items.append(
            {
                "session_id": path.stem,
                "title": str(meta.get("title") or path.stem),
                "created_at": created_at,
                "updated_at": updated_at,
                "message_count": len(msgs),
                "parent_session_id": meta.get("parent_session_id"),
            }
        )
    items.sort(key=lambda item: item.get("updated_at") or "", reverse=True)
    return items


def get_session(
    session_id: str, sessions_dir: Optional[Path] = None
) -> Optional[Dict[str, Any]]:
    """Read one Pi session JSONL including all message entries."""
    path = _session_file(session_id, sessions_dir=sessions_dir)
    if not path.exists():
        return None
    entries = _read_session_lines(path)
    meta = next((e for e in entries if e.get("type") == "session_meta"), {})
    msgs = [e for e in entries if e.get("type") == "message"]
    created_at = str(meta.get("created_at") or (msgs[0].get("timestamp") if msgs else ""))
    updated_at = str(msgs[-1].get("timestamp") if msgs else created_at)
    return {
        "session_id": path.stem,
        "title": str(meta.get("title") or path.stem),
        "created_at": created_at,
        "updated_at": updated_at,
        "parent_session_id": meta.get("parent_session_id"),
        "entries": msgs,
    }


def fork_session(
    session_id: str,
    *,
    entry_id: Optional[str] = None,
    title: Optional[str] = None,
    sessions_dir: Optional[Path] = None,
) -> Optional[Dict[str, Any]]:
    """Fork a session JSONL at ``entry_id`` (or latest entry) into a new session."""
    source = get_session(session_id, sessions_dir=sessions_dir)
    if source is None:
        return None
    msgs = source["entries"]
    if entry_id:
        cut_idx = next((i for i, m in enumerate(msgs) if m.get("id") == entry_id), None)
        if cut_idx is None:
            raise KeyError(f"Entry '{entry_id}' not found in session '{session_id}'")
        copied_msgs = msgs[: cut_idx + 1]
    else:
        copied_msgs = list(msgs)

    new_id = f"pi_{uuid.uuid4().hex[:12]}"
    now = get_current_time_iso()
    new_title = (title or "").strip() or f"{source['title']} (fork)"
    new_path = _session_file(new_id, sessions_dir=sessions_dir)
    meta = {
        "type": "session_meta",
        "session_id": new_id,
        "title": new_title,
        "created_at": now,
        "parent_session_id": session_id,
        "forked_from_entry_id": entry_id or (copied_msgs[-1].get("id") if copied_msgs else None),
    }
    with open(new_path, "w", encoding="utf-8") as handle:
        handle.write(json.dumps(meta, ensure_ascii=False) + "\n")
        for msg in copied_msgs:
            handle.write(json.dumps(msg, ensure_ascii=False) + "\n")

    return {
        "session_id": new_id,
        "parent_session_id": session_id,
        "forked_from_entry_id": meta["forked_from_entry_id"],
        "title": new_title,
        "created_at": now,
    }


def delete_session(session_id: str, sessions_dir: Optional[Path] = None) -> bool:
    """Delete a Pi session JSONL file; returns True if deleted."""
    path = _session_file(session_id, sessions_dir=sessions_dir)
    if not path.exists():
        return False
    path.unlink()
    return True


# ---------------------------------------------------------------------------
# Module-level singleton & helpers (coordinated with pi_plugin_manager)
# ---------------------------------------------------------------------------

_BRIDGE_SINGLETON: Optional[PiBridge] = None


def get_pi_bridge() -> PiBridge:
    """Return the process-wide PiBridge singleton."""
    global _BRIDGE_SINGLETON  # pylint: disable=global-statement
    if _BRIDGE_SINGLETON is None:
        _BRIDGE_SINGLETON = PiBridge()
    return _BRIDGE_SINGLETON


def is_running() -> bool:
    """Return True if the global PiBridge subprocess is currently running."""
    return _BRIDGE_SINGLETON is not None and _BRIDGE_SINGLETON.is_running()


async def shutdown_async() -> None:
    """Asynchronously shut down the global PiBridge subprocess if active."""
    if _BRIDGE_SINGLETON is not None:
        await _BRIDGE_SINGLETON.shutdown_async()


def shutdown_sync() -> None:
    """Synchronously shut down the global PiBridge subprocess if active."""
    if _BRIDGE_SINGLETON is not None:
        _BRIDGE_SINGLETON.shutdown_sync()
