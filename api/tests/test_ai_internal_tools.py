"""Tests for internal Pi Agent tool callback router (ai_internal_tools.py)."""

from __future__ import annotations

import uuid
from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from core.database.duckdb_engine import with_duckdb_connection
from core.services import ai_sql_guard
from core.services.ai_agent_tools import AgentRunCtx
from routers import ai_internal_tools


@pytest.fixture()
def internal_client():
    app = FastAPI()
    app.include_router(ai_internal_tools.router)
    return TestClient(app)


@pytest.fixture()
def sample_table():
    tname = f"pi_test_ledger_{uuid.uuid4().hex[:8]}"
    with with_duckdb_connection() as con:
        con.execute(
            f'CREATE TABLE "{tname}" ("科目编码" VARCHAR, "借方金额" DECIMAL(18,2), "贷方金额" DECIMAL(18,2))'
        )
        con.execute(
            f"INSERT INTO \"{tname}\" VALUES ('1001', 1000.50, 0.00), ('1002', 2500.00, 500.00), ('6001', 0.00, 3000.50)"
        )
    yield tname
    with with_duckdb_connection() as con:
        con.execute(f'DROP TABLE IF EXISTS "{tname}"')


def _headers() -> dict[str, str]:
    return {"X-Internal-Token": ai_internal_tools.get_internal_token()}


def test_internal_tools_reject_missing_or_wrong_token(internal_client: TestClient) -> None:
    resp_missing = internal_client.post(
        "/api/ai/internal/tools/search-tables",
        json={"run_id": "run_1", "query": ""},
    )
    assert resp_missing.status_code == 403

    resp_wrong = internal_client.post(
        "/api/ai/internal/tools/search-tables",
        headers={"X-Internal-Token": "wrong-token"},
        json={"run_id": "run_1", "query": ""},
    )
    assert resp_wrong.status_code == 403


def test_internal_tools_reject_non_loopback_host(
    internal_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(ai_internal_tools, "_is_loopback_client", lambda _req: False)
    resp = internal_client.post(
        "/api/ai/internal/tools/search-tables",
        headers=_headers(),
        json={"run_id": "run_1", "query": ""},
    )
    assert resp.status_code == 403
    assert resp.json()["error"]["code"] == "FORBIDDEN"


def test_internal_tools_reject_inactive_run_id(internal_client: TestClient) -> None:
    resp = internal_client.post(
        "/api/ai/internal/tools/search-tables",
        headers=_headers(),
        json={"run_id": "run_not_registered", "query": ""},
    )
    assert resp.status_code == 403
    assert resp.json()["error"]["code"] == "INVALID_RUN_CONTEXT"


def test_internal_read_tools_profile_validate_and_run_query(
    internal_client: TestClient, sample_table: str
) -> None:
    run_id = f"run_{uuid.uuid4().hex[:8]}"
    ctx = AgentRunCtx(
        run_id=run_id,
        authorized_aliases=[],
        attach_configs=[],
        scope_limits=ai_sql_guard.ScopeLimits(local_tables=[sample_table]),
    )
    ai_internal_tools.register_active_run(ctx, max_sql_calls=5)
    try:
        # search-tables
        r_search = internal_client.post(
            "/api/ai/internal/tools/search-tables",
            headers=_headers(),
            json={"run_id": run_id, "query": sample_table},
        )
        assert r_search.status_code == 200
        assert sample_table in r_search.json()["data"]["model_text"]

        # describe-tables
        r_desc = internal_client.post(
            "/api/ai/internal/tools/describe-tables",
            headers=_headers(),
            json={"run_id": run_id, "tables": [sample_table]},
        )
        assert r_desc.status_code == 200
        assert "科目编码" in r_desc.json()["data"]["model_text"]

        # profile-table
        r_prof = internal_client.post(
            "/api/ai/internal/tools/profile-table",
            headers=_headers(),
            json={"run_id": run_id, "table": sample_table, "max_columns": 10},
        )
        assert r_prof.status_code == 200
        prof_data = r_prof.json()["data"]
        assert prof_data["ok"] is True
        assert prof_data["columns_profiled"] == 3
        assert len(prof_data["stats"]) == 3

        # validate-sql (valid SELECT)
        sql = f'SELECT "科目编码", SUM("借方金额") AS total_debit FROM "{sample_table}" GROUP BY 1'
        r_val = internal_client.post(
            "/api/ai/internal/tools/validate-sql",
            headers=_headers(),
            json={"run_id": run_id, "sql": sql},
        )
        assert r_val.status_code == 200
        assert r_val.json()["data"]["valid"] is True
        assert sample_table in r_val.json()["data"]["tables"]

        # validate-sql (rejects DDL)
        r_bad = internal_client.post(
            "/api/ai/internal/tools/validate-sql",
            headers=_headers(),
            json={"run_id": run_id, "sql": f'DROP TABLE "{sample_table}"'},
        )
        assert r_bad.status_code == 200
        assert r_bad.json()["data"]["valid"] is False

        # run-query
        r_run = internal_client.post(
            "/api/ai/internal/tools/run-query",
            headers=_headers(),
            json={"run_id": run_id, "sql": sql, "query_id": "q_ledger"},
        )
        assert r_run.status_code == 200
        run_data = r_run.json()["data"]
        assert run_data["ok"] is True
        assert run_data["query_id"] == "q_ledger"
        assert "1001" in run_data["model_text"]
        assert "q_ledger" in ctx.executed_queries
    finally:
        ai_internal_tools.unregister_active_run(run_id)


def test_save_table_requires_one_time_approval_token_and_creates_table(
    internal_client: TestClient, sample_table: str
) -> None:
    run_id = f"run_{uuid.uuid4().hex[:8]}"
    target_table = f"pi_saved_{uuid.uuid4().hex[:8]}"
    sql = f'SELECT "科目编码", "借方金额" FROM "{sample_table}" WHERE "借方金额" > 0'
    ctx = AgentRunCtx(run_id=run_id, authorized_aliases=[], attach_configs=[])
    ai_internal_tools.register_active_run(ctx, max_sql_calls=5)
    try:
        # Missing approval token -> 403
        r_no_tok = internal_client.post(
            "/api/ai/internal/tools/save-table",
            headers=_headers(),
            json={
                "run_id": run_id,
                "sql": sql,
                "table_name": target_table,
                "approval_token": "",
            },
        )
        assert r_no_tok.status_code == 403
        assert r_no_tok.json()["error"]["code"] == "APPROVAL_REQUIRED"

        # Mint valid one-time token -> 200 and table created
        token = ai_internal_tools.mint_save_table_approval(run_id, target_table, sql)
        r_ok = internal_client.post(
            "/api/ai/internal/tools/save-table",
            headers=_headers(),
            json={
                "run_id": run_id,
                "sql": sql,
                "table_name": target_table,
                "approval_token": token,
            },
        )
        assert r_ok.status_code == 200
        assert r_ok.json()["data"]["table_name"] == target_table
        assert r_ok.json()["data"]["row_count"] == 2

        # Replay of same token -> 403
        r_replay = internal_client.post(
            "/api/ai/internal/tools/save-table",
            headers=_headers(),
            json={
                "run_id": run_id,
                "sql": sql,
                "table_name": target_table,
                "approval_token": token,
            },
        )
        assert r_replay.status_code == 403

        # Existing table with new token and overwrite=False -> 409 TABLE_EXISTS
        token2 = ai_internal_tools.mint_save_table_approval(run_id, target_table, sql)
        r_dup = internal_client.post(
            "/api/ai/internal/tools/save-table",
            headers=_headers(),
            json={
                "run_id": run_id,
                "sql": sql,
                "table_name": target_table,
                "approval_token": token2,
                "overwrite": False,
            },
        )
        assert r_dup.status_code == 409
        assert r_dup.json()["error"]["code"] == "TABLE_EXISTS"
    finally:
        ai_internal_tools.unregister_active_run(run_id)
        with with_duckdb_connection() as con:
            con.execute(f'DROP TABLE IF EXISTS "{target_table}"')


def test_empty_run_id_falls_back_to_current_pi_run_and_rejects_unknown_non_empty(
    internal_client: TestClient, sample_table: str
) -> None:
    run_id = f"run_pi_{uuid.uuid4().hex[:8]}"
    ctx = AgentRunCtx(
        run_id=run_id,
        authorized_aliases=[],
        attach_configs=[],
        workbench_tabs=[
            {"id": "sql-1", "title": "SQL 1", "kind": "sql", "active": True, "content": f'SELECT * FROM "{sample_table}"'}
        ],
        active_tab_id="sql-1",
    )
    ai_internal_tools.register_active_run(ctx, max_sql_calls=5)
    ai_internal_tools.set_current_pi_run_id(run_id)
    try:
        # Empty run_id -> falls back to active locked Pi run
        r_search = internal_client.post(
            "/api/ai/internal/tools/search-tables",
            headers=_headers(),
            json={"run_id": "", "query": sample_table},
        )
        assert r_search.status_code == 200
        assert sample_table in r_search.json()["data"]["model_text"]

        # Omitted run_id -> also falls back
        r_val = internal_client.post(
            "/api/ai/internal/tools/validate-sql",
            headers=_headers(),
            json={"sql": f'SELECT count(*) FROM "{sample_table}"'},
        )
        assert r_val.status_code == 200
        assert r_val.json()["data"]["valid"] is True

        # Non-empty unknown run_id -> STILL rejected with 403 INVALID_RUN_CONTEXT
        r_unknown = internal_client.post(
            "/api/ai/internal/tools/search-tables",
            headers=_headers(),
            json={"run_id": "run_unknown_xyz", "query": ""},
        )
        assert r_unknown.status_code == 403
        assert r_unknown.json()["error"]["code"] == "INVALID_RUN_CONTEXT"

        # sql-tab-action & markdown-page-action endpoints with empty run_id
        r_tab = internal_client.post(
            "/api/ai/internal/tools/sql-tab-action",
            headers=_headers(),
            json={"operation": "execute", "title": "SQL1"},
        )
        assert r_tab.status_code == 200
        tab_data = r_tab.json()["data"]["data"]
        assert tab_data["tab_id"] == "sql-1"
        assert tab_data["safe"] is True
        assert tab_data["validated"] is True
        assert tab_data["auto_execute"] is True

        r_md = internal_client.post(
            "/api/ai/internal/tools/markdown-page-action",
            headers=_headers(),
            json={"operation": "create", "title": "Audit Memo", "content": "# Summary"},
        )
        assert r_md.status_code == 200
        assert r_md.json()["data"]["data"]["title"] == "Audit Memo"
    finally:
        ai_internal_tools.clear_current_pi_run_id(run_id)
        ai_internal_tools.unregister_active_run(run_id)

    # After clearing, empty run_id must be rejected
    r_after = internal_client.post(
        "/api/ai/internal/tools/search-tables",
        headers=_headers(),
        json={"run_id": "", "query": ""},
    )
    assert r_after.status_code == 403
    assert r_after.json()["error"]["code"] == "INVALID_RUN_CONTEXT"


def test_prepare_save_table_and_boolean_confirm_approval_consumption(
    internal_client: TestClient, sample_table: str
) -> None:
    run_id = f"run_save_{uuid.uuid4().hex[:8]}"
    target_table = f"pi_saved_bool_{uuid.uuid4().hex[:8]}"
    sql = f'SELECT "科目编码", "借方金额" FROM "{sample_table}" WHERE "借方金额" > 0'
    ctx = AgentRunCtx(run_id=run_id, authorized_aliases=[], attach_configs=[])
    ai_internal_tools.register_active_run(ctx, max_sql_calls=5)
    ai_internal_tools.set_current_pi_run_id(run_id)
    try:
        r_prep = internal_client.post(
            "/api/ai/internal/tools/prepare-save-table",
            headers=_headers(),
            json={"table_name": target_table, "sql": sql},
        )
        assert r_prep.status_code == 200
        assert r_prep.json()["data"]["valid"] is True
        pending = ai_internal_tools.peek_pending_save_table(run_id)
        assert pending is not None and pending["table_name"] == target_table

        # Simulate user clicking Confirm in UI -> mints approval on backend
        ai_internal_tools.mint_save_table_approval(run_id, target_table, sql)

        # Real Pi ctx.ui.confirm returns boolean true (no approval_token string)
        r_save = internal_client.post(
            "/api/ai/internal/tools/save-table",
            headers=_headers(),
            json={"table_name": target_table, "sql": sql, "approval_token": ""},
        )
        assert r_save.status_code == 200
        assert r_save.json()["data"]["table_name"] == target_table

        # Replay without another user confirmation -> 403 APPROVAL_REQUIRED
        r_replay = internal_client.post(
            "/api/ai/internal/tools/save-table",
            headers=_headers(),
            json={"table_name": target_table, "sql": sql, "approval_token": "", "overwrite": True},
        )
        assert r_replay.status_code == 403
        assert r_replay.json()["error"]["code"] == "APPROVAL_REQUIRED"
    finally:
        ai_internal_tools.clear_current_pi_run_id(run_id)
        ai_internal_tools.unregister_active_run(run_id)
        with with_duckdb_connection() as con:
            con.execute(f'DROP TABLE IF EXISTS "{target_table}"')
