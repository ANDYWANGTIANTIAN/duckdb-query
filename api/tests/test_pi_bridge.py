"""Tests for PiBridge RPC subprocess translation, UI approval flow, abort, and sessions."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import List

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from core.services import ai_agent_tools, pi_bridge
from core.services.ai_agent_tools import AgentRunCtx, ExecutedQuery
from routers import ai as ai_router
from routers import ai_internal_tools


_MOCK_RPC_STREAM_SCRIPT = r"""
import json, sys

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    mtype = msg.get("type")
    if mtype == "prompt":
        run_id = msg.get("run_id")
        print(json.dumps({"type": "thinking_delta", "run_id": run_id, "delta": "Checking ledger..."}), flush=True)
        print(json.dumps({"type": "tool_execution_start", "run_id": run_id, "toolCallId": "tc1", "toolName": "propose_sql_edit", "args": {"target": "selection"}}), flush=True)
        print(json.dumps({
            "type": "tool_execution_end",
            "run_id": run_id,
            "toolCallId": "tc1",
            "toolName": "propose_sql_edit",
            "ok": True,
            "result": {
                "details": {
                    "event": "sql_edit_proposal",
                    "proposal_id": "prop_1",
                    "target": "selection",
                    "sql": "SELECT 1 AS ok",
                    "summary": "Fix selection",
                    "validated": True,
                    "ui_summary": "proposed validated SQL",
                }
            },
        }), flush=True)
        print(json.dumps({"type": "text_delta", "run_id": run_id, "delta": "Hello "}), flush=True)
        print(json.dumps({"type": "text_delta", "run_id": run_id, "delta": "CPA!"}), flush=True)
        print(json.dumps({"type": "agent_end", "run_id": run_id, "steps": 2}), flush=True)
"""

_MOCK_RPC_UI_APPROVAL_SCRIPT = r"""
import json, sys

active_run = None
for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    mtype = msg.get("type")
    if mtype == "prompt":
        active_run = msg.get("run_id")
        print(json.dumps({
            "type": "extension_ui_request",
            "id": "ui_req_1",
            "run_id": active_run,
            "method": "confirm",
            "title": "Confirm Save Table",
            "message": "Save table work_tb?",
            "payload": {
                "action": "save_table",
                "table_name": "work_tb",
                "sql": "SELECT 1 AS a",
            },
        }), flush=True)
    elif mtype == "extension_ui_response":
        token = msg.get("approval_token", "")
        confirmed = msg.get("confirmed", False)
        print(json.dumps({
            "type": "text_delta",
            "run_id": active_run,
            "delta": f"confirmed={confirmed},token_len={len(token)}",
        }), flush=True)
        print(json.dumps({"type": "agent_end", "run_id": active_run, "steps": 1}), flush=True)
"""

_MOCK_RPC_CRASH_SCRIPT = r"""
import sys
sys.stdin.readline()
sys.exit(1)
"""


def test_build_launch_command_and_env_enforce_offline_fail_closed() -> None:
    bridge = pi_bridge.PiBridge()
    cmd = bridge.build_launch_command()
    assert "--mode" in cmd and "rpc" in cmd
    assert "--offline" in cmd
    assert "-nbt" in cmd
    assert "-ne" in cmd
    assert "--no-mcp" in cmd
    assert "--no-approve" in cmd
    assert "--agent-dir" in cmd
    assert "--session-dir" in cmd
    assert "-e" in cmd
    assert "--skill" in cmd

    env = bridge.build_launch_env()
    assert env["PI_OFFLINE"] == "1"
    assert env["DUCKQUERY_INTERNAL_TOKEN"] == ai_internal_tools.get_internal_token()
    assert env["DUCKQUERY_PORT"]


def test_pi_bridge_streams_deltas_proposals_and_grounding(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(pi_bridge, "_get_sessions_dir", lambda: tmp_path)
    bridge = pi_bridge.PiBridge(
        command_override=[sys.executable, "-u", "-c", _MOCK_RPC_STREAM_SCRIPT]
    )
    ctx = AgentRunCtx(
        run_id="run_stream_1",
        authorized_aliases=[],
        attach_configs=[],
        provider="p1",
        model="qwen",
        session_id="sess_stream_1",
    )
    ctx.executed_queries["q1"] = ExecutedQuery(
        query_id="q1",
        sql="SELECT * FROM gl_entries",
        tables=("gl_entries",),
    )

    async def _collect() -> List[dict]:
        events: List[dict] = []
        try:
            async for ev in bridge.stream_run(
                ctx,
                mode="data_qa",
                inp={"messages": [{"role": "user", "content": "Analyze gl_entries"}]},
                context={"tables": ["gl_entries"]},
                messages=[{"role": "user", "content": "Analyze gl_entries"}],
            ):
                events.append(ev)
        finally:
            await bridge.shutdown_async()
        return events

    events = asyncio.run(_collect())
    event_names = [e["event"] for e in events]
    assert event_names[0] == "run_started"
    assert "thinking_delta" in event_names
    assert "tool_started" in event_names
    assert "tool_completed" in event_names
    assert "sql_edit_proposal" in event_names
    assert "text_delta" in event_names
    assert "answer" in event_names
    assert event_names[-1] == "done"

    answer_ev = next(e for e in events if e["event"] == "answer")
    assert answer_ev["result"]["content"] == "Hello CPA!"
    assert answer_ev["result"]["sql"] == "SELECT * FROM gl_entries"
    assert answer_ev["result"]["evidence"] == ["gl_entries"]

    # Session JSONL was recorded with provenance
    saved = pi_bridge.get_session("sess_stream_1", sessions_dir=tmp_path)
    assert saved is not None
    assert len(saved["entries"]) == 2
    assert saved["entries"][1]["sql"] == "SELECT * FROM gl_entries"


def test_pi_bridge_ui_request_mints_save_table_approval_token(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(pi_bridge, "_get_sessions_dir", lambda: tmp_path)
    bridge = pi_bridge.PiBridge(
        command_override=[sys.executable, "-u", "-c", _MOCK_RPC_UI_APPROVAL_SCRIPT]
    )
    ctx = AgentRunCtx(
        run_id="run_ui_1",
        authorized_aliases=[],
        attach_configs=[],
        session_id="sess_ui_1",
    )

    async def _run_with_confirm() -> List[dict]:
        events: List[dict] = []
        try:
            async for ev in bridge.stream_run(
                ctx,
                mode="data_qa",
                inp={"messages": [{"role": "user", "content": "Save table"}]},
                context={},
                messages=[{"role": "user", "content": "Save table"}],
            ):
                events.append(ev)
                if ev["event"] == "ui_request":
                    accepted = await bridge.submit_ui_response(
                        ev["run_id"],
                        ev["request_id"],
                        confirmed=True,
                    )
                    assert accepted is True
        finally:
            await bridge.shutdown_async()
        return events

    events = asyncio.run(_run_with_confirm())
    answer_ev = next(e for e in events if e["event"] == "answer")
    assert "confirmed=True" in answer_ev["result"]["content"]
    assert "token_len=0" not in answer_ev["result"]["content"]


def test_pi_bridge_handles_subprocess_crash_and_abort(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(pi_bridge, "_get_sessions_dir", lambda: tmp_path)
    interrupted: List[str] = []
    monkeypatch.setattr(ai_agent_tools, "interrupt_run", interrupted.append)

    bridge = pi_bridge.PiBridge(
        command_override=[sys.executable, "-u", "-c", _MOCK_RPC_CRASH_SCRIPT]
    )
    ctx = AgentRunCtx(run_id="run_crash_1", authorized_aliases=[], attach_configs=[])

    async def _run() -> List[dict]:
        events: List[dict] = []
        try:
            async for ev in bridge.stream_run(
                ctx,
                mode="data_qa",
                inp={"messages": [{"role": "user", "content": "Trigger crash"}]},
                context={},
                messages=[{"role": "user", "content": "Trigger crash"}],
            ):
                events.append(ev)
            await bridge.abort_run("run_crash_1")
        finally:
            await bridge.shutdown_async()
        return events

    events = asyncio.run(_run())
    assert any(e["event"] == "error" for e in events)
    assert events[-1]["event"] == "done"
    assert "run_crash_1" in interrupted


def test_session_jsonl_crud_and_fork_and_router_endpoints(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(pi_bridge, "_get_sessions_dir", lambda: tmp_path)

    # Create a session with two turns
    pi_bridge._append_session_turn(  # pylint: disable=protected-access
        "sess_alpha",
        user_text="Question 1",
        assistant_text="Answer 1",
        sql="SELECT 1",
        evidence=["tb_2025"],
        sessions_dir=tmp_path,
    )
    pi_bridge._append_session_turn(  # pylint: disable=protected-access
        "sess_alpha",
        user_text="Question 2",
        assistant_text="Answer 2",
        sessions_dir=tmp_path,
    )

    app = FastAPI()
    app.include_router(ai_router.router)
    client = TestClient(app)

    # List sessions
    r_list = client.get("/api/ai/sessions")
    assert r_list.status_code == 200
    items = r_list.json()["data"]["items"]
    assert len(items) == 1
    assert items[0]["session_id"] == "sess_alpha"
    assert items[0]["message_count"] == 4

    # Get session
    r_get = client.get("/api/ai/sessions/sess_alpha")
    assert r_get.status_code == 200
    entries = r_get.json()["data"]["entries"]
    assert len(entries) == 4
    second_entry_id = entries[1]["id"]

    # Fork at second entry
    r_fork = client.post(
        "/api/ai/sessions/sess_alpha/fork",
        json={"entry_id": second_entry_id, "title": "Branch 1"},
    )
    assert r_fork.status_code == 200
    forked_id = r_fork.json()["data"]["session_id"]
    assert r_fork.json()["data"]["parent_session_id"] == "sess_alpha"

    r_forked_detail = client.get(f"/api/ai/sessions/{forked_id}")
    assert r_forked_detail.status_code == 200
    assert len(r_forked_detail.json()["data"]["entries"]) == 2

    # Invalid session_id rejected
    r_bad = client.get("/api/ai/sessions/bad..id")
    assert r_bad.status_code == 400

    # Delete forked session
    r_del = client.delete(f"/api/ai/sessions/{forked_id}")
    assert r_del.status_code == 200
    assert r_del.json()["data"]["deleted"] is True

    # Unknown ui-response returns 404
    r_ui = client.post(
        "/api/ai/agent/ui-response",
        json={"run_id": "missing", "request_id": "missing", "confirmed": True},
    )
    assert r_ui.status_code == 404


def test_resolve_engine_falls_back_to_builtin_when_pi_not_installed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ai_router, "_is_pi_plugin_ready", lambda: False)
    req = ai_router.AgentRequest(mode="data_qa", input={"messages": [{"role": "user", "content": "hi"}]})
    assert ai_router._resolve_engine({"engine": "pi"}, req) == "builtin"  # pylint: disable=protected-access

    monkeypatch.setattr(ai_router, "_is_pi_plugin_ready", lambda: True)
    assert ai_router._resolve_engine({"engine": "pi"}, req) == "pi"  # pylint: disable=protected-access


_MOCK_RPC_MULTI_TURN_SCRIPT = r"""
import json, sys

sessions_reset = 0
for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    mtype = msg.get("type")
    if mtype == "new_session":
        sessions_reset += 1
        continue
    if mtype == "prompt":
        run_id = msg.get("run_id")
        # Turn 1: tool call with structured partialResult + tool_end with result.isError=True
        print(json.dumps({"type": "tool_execution_start", "toolCallId": "tc1", "toolName": "validate_sql", "args": {"sql": "BAD"}}), flush=True)
        print(json.dumps({"type": "tool_execution_update", "toolCallId": "tc1", "toolName": "validate_sql", "partialResult": {"summary": "Checking syntax..."}}), flush=True)
        print(json.dumps({"type": "tool_execution_end", "toolCallId": "tc1", "toolName": "validate_sql", "result": {"isError": True, "details": {"ui_summary": "validation failed: syntax"}}}), flush=True)
        print(json.dumps({"type": "turn_end"}), flush=True)
        # Turn 2: manage_sql_tab & write_markdown_page + agent_end with fallback text
        print(json.dumps({
            "type": "tool_execution_end",
            "toolCallId": "tc2",
            "toolName": "manage_sql_tab",
            "ok": True,
            "result": {
                "details": {
                    "event": "sql_tab_action",
                    "action_id": "act_1",
                    "operation": "update",
                    "tab_id": "sql-1",
                    "title": "SQL 1",
                    "sql": "SELECT 1",
                    "summary": "Updated SQL 1",
                    "validated": True,
                    "safe": True,
                    "auto_execute": True,
                    "ui_summary": "update & run SQL 1",
                }
            },
        }), flush=True)
        print(json.dumps({
            "type": "tool_execution_end",
            "toolCallId": "tc3",
            "toolName": "write_markdown_page",
            "ok": True,
            "result": {
                "details": {
                    "event": "markdown_page_action",
                    "action_id": "md_1",
                    "operation": "create",
                    "tab_id": None,
                    "title": "Report",
                    "content": "# Done",
                    "mode": "replace",
                    "summary": "Created report",
                    "ui_summary": "create markdown 'Report'",
                }
            },
        }), flush=True)
        print(json.dumps({"type": "turn_end"}), flush=True)
        print(json.dumps({
            "type": "agent_end",
            "messages": [
                {"role": "assistant", "content": [{"type": "text", "text": f"resets={sessions_reset}"}]}
            ],
        }), flush=True)
"""

_MOCK_RPC_ERROR_RESPONSE_SCRIPT = r"""
import json, sys

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    if msg.get("type") == "prompt":
        print(json.dumps({"type": "response", "command": "prompt", "success": False, "error": "provider overloaded"}), flush=True)
"""


def test_pi_bridge_multi_turn_does_not_stop_on_turn_end_and_emits_workbench_actions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(pi_bridge, "_get_sessions_dir", lambda: tmp_path)
    bridge = pi_bridge.PiBridge(
        command_override=[sys.executable, "-u", "-c", _MOCK_RPC_MULTI_TURN_SCRIPT]
    )

    async def _run_two_sessions():
        ev1: List[dict] = []
        ev2: List[dict] = []
        try:
            ctx1 = AgentRunCtx(run_id="run_mt_1", authorized_aliases=[], attach_configs=[], session_id="sess_a")
            async for ev in bridge.stream_run(
                ctx1,
                mode="data_qa",
                inp={"messages": [{"role": "user", "content": "turn1"}]},
                context={},
                messages=[{"role": "user", "content": "turn1"}],
            ):
                ev1.append(ev)

            ctx2 = AgentRunCtx(run_id="run_mt_2", authorized_aliases=[], attach_configs=[], session_id="sess_b")
            async for ev in bridge.stream_run(
                ctx2,
                mode="data_qa",
                inp={"messages": [{"role": "user", "content": "turn2"}]},
                context={},
                messages=[{"role": "user", "content": "turn2"}],
            ):
                ev2.append(ev)
        finally:
            await bridge.shutdown_async()
        return ev1, ev2

    ev1, ev2 = asyncio.run(_run_two_sessions())
    tool_upd = next(e for e in ev1 if e["event"] == "tool_update")
    assert tool_upd["summary"] == "Checking syntax..."

    tc1_end = next(e for e in ev1 if e["event"] == "tool_completed" and e["tool_call_id"] == "tc1")
    assert tc1_end["ok"] is False

    sql_act = next(e for e in ev1 if e["event"] == "sql_tab_action")
    assert sql_act["tab_id"] == "sql-1" and sql_act["auto_execute"] is True

    md_act = next(e for e in ev1 if e["event"] == "markdown_page_action")
    assert md_act["title"] == "Report" and md_act["content"] == "# Done"

    ans1 = next(e for e in ev1 if e["event"] == "answer")
    assert ans1["result"]["content"] == "resets=1"
    done1 = ev1[-1]
    assert done1["usage"]["steps"] == 2
    assert done1["usage"]["llm_calls"] == 2

    # Second run with different session_id sent another new_session
    ans2 = next(e for e in ev2 if e["event"] == "answer")
    assert ans2["result"]["content"] == "resets=2"


def test_pi_bridge_handles_rpc_error_response_and_server_port_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(pi_bridge, "_get_sessions_dir", lambda: tmp_path)
    monkeypatch.delenv("DUCKQUERY_PORT", raising=False)
    monkeypatch.delenv("PORT", raising=False)

    bridge = pi_bridge.PiBridge(
        command_override=[sys.executable, "-u", "-c", _MOCK_RPC_ERROR_RESPONSE_SCRIPT]
    )
    bridge.set_server_port(8123)
    assert bridge.build_launch_env()["DUCKQUERY_PORT"] == "8123"

    ctx = AgentRunCtx(run_id="run_rpc_err", authorized_aliases=[], attach_configs=[])

    async def _run() -> List[dict]:
        events: List[dict] = []
        try:
            async for ev in bridge.stream_run(
                ctx,
                mode="data_qa",
                inp={"messages": [{"role": "user", "content": "fail"}]},
                context={},
                messages=[{"role": "user", "content": "fail"}],
            ):
                events.append(ev)
        finally:
            await bridge.shutdown_async()
        return events

    events = asyncio.run(_run())
    err_ev = next(e for e in events if e["event"] == "error")
    assert "provider overloaded" in err_ev["message"]
    assert events[-1]["event"] == "done"


def test_abort_run_ignores_non_current_run_id(monkeypatch: pytest.MonkeyPatch) -> None:
    bridge = pi_bridge.PiBridge()
    interrupted: List[str] = []
    sent: List[dict] = []

    monkeypatch.setattr(ai_agent_tools, "interrupt_run", interrupted.append)
    monkeypatch.setattr(bridge, "is_running", lambda: True)

    async def _fake_send(payload: dict) -> None:
        sent.append(payload)

    monkeypatch.setattr(bridge, "_send_json_line", _fake_send)
    bridge._current_run_id = "active-run"  # pylint: disable=protected-access

    asyncio.run(bridge.abort_run("other-run"))
    assert interrupted == ["other-run"]
    assert sent == []

    asyncio.run(bridge.abort_run("active-run"))
    assert interrupted == ["other-run", "active-run"]
    assert sent == [{"type": "abort", "run_id": "active-run"}]
