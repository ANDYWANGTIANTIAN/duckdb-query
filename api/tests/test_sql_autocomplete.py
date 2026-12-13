"""Tests for POST /api/duckdb/autocomplete and sql_autocomplete_service."""

from __future__ import annotations

import os
import sys
from unittest.mock import patch

import duckdb
from fastapi.testclient import TestClient
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from core.database.duckdb_engine import with_duckdb_connection
from core.services import sql_autocomplete_service
from main import app

client = TestClient(app, raise_server_exceptions=False)


@pytest.fixture(scope="module", autouse=True)
def _close_test_client():
    """Release the module-scoped TestClient before shared DB teardown."""
    yield
    client.close()


@pytest.fixture(scope="module")
def sample_tables():
    """Create English and Chinese CPA audit tables and a view in DuckDB main."""
    with with_duckdb_connection() as con:
        con.execute('DROP VIEW IF EXISTS "v_voucher_summary"')
        con.execute('DROP TABLE IF EXISTS "voucher_ledger"')
        con.execute('DROP TABLE IF EXISTS "科目余额表"')
        con.execute(
            'CREATE TABLE "voucher_ledger" ('
            '"voucher_no" VARCHAR, '
            '"debit_amount" DECIMAL(18,2), '
            '"credit_amount" DECIMAL(18,2)'
            ")"
        )
        con.execute(
            "INSERT INTO voucher_ledger VALUES ('V-001', 100.50, 0.00)"
        )
        con.execute(
            'CREATE TABLE "科目余额表" ('
            '"科目编码" VARCHAR, '
            '"科目名称" VARCHAR, '
            '"借方发生额" DECIMAL(18,2)'
            ")"
        )
        con.execute(
            "INSERT INTO \"科目余额表\" VALUES ('1001', '库存现金', 5000.00)"
        )
        con.execute(
            'CREATE VIEW "v_voucher_summary" AS '
            'SELECT voucher_no, debit_amount FROM voucher_ledger'
        )
    try:
        yield
    finally:
        with with_duckdb_connection() as con:
            con.execute('DROP VIEW IF EXISTS "v_voucher_summary"')
            con.execute('DROP TABLE IF EXISTS "voucher_ledger"')
            con.execute('DROP TABLE IF EXISTS "科目余额表"')


@pytest.fixture(scope="module")
def ensure_native_autocomplete_installed():
    """Install DuckDB's autocomplete extension into the isolated pytest directory."""
    with with_duckdb_connection() as con:
        if sql_autocomplete_service.ensure_autocomplete_loaded(con):
            return True
        try:
            con.execute("INSTALL autocomplete")
            con.execute("LOAD autocomplete")
            return True
        except Exception as exc:  # pylint: disable=broad-except
            pytest.skip(f"DuckDB autocomplete extension unavailable for native test: {exc}")
            return False


def _post_autocomplete(
    sql: str,
    *,
    cursor_offset: int | None = None,
    limit: int = 50,
):
    payload: dict = {"sql": sql, "limit": limit}
    if cursor_offset is not None:
        payload["cursor_offset"] = cursor_offset
    return client.post("/api/duckdb/autocomplete", json=payload)


def _utf16_len(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def test_native_keyword_function_and_empty_sql(
    sample_tables, ensure_native_autocomplete_installed
):
    """Native sql_auto_complete returns SQL keywords and built-in functions."""
    del sample_tables, ensure_native_autocomplete_installed

    resp = _post_autocomplete("SEL")
    assert resp.status_code == 200
    body = resp.json()
    assert body["success"] is True
    assert body["messageCode"] == "OPERATION_SUCCESS"
    assert isinstance(body["timestamp"], str) and body["timestamp"].endswith("Z")

    data = body["data"]
    assert data["available"] is True
    assert data["total"] == len(data["items"])
    assert data["cursor_offset"] == 3
    select_item = next(
        (item for item in data["items"] if item["suggestion"].upper() == "SELECT"),
        None,
    )
    assert select_item is not None
    assert select_item["suggestion_start"] == 0
    assert select_item["suggestion_type"] == "keyword"
    assert select_item["extra_char"] == " "

    empty_resp = _post_autocomplete("")
    assert empty_resp.status_code == 200
    empty_data = empty_resp.json()["data"]
    assert empty_data["available"] is True
    assert empty_data["total"] > 0

    fn_resp = _post_autocomplete("SELECT strft")
    assert fn_resp.status_code == 200
    fn_items = fn_resp.json()["data"]["items"]
    strftime_item = next(
        (item for item in fn_items if item["suggestion"].lower() == "strftime"),
        None,
    )
    assert strftime_item is not None
    assert strftime_item["suggestion_start"] == 7
    assert strftime_item["suggestion_type"] == "scalar_function"


def test_cte_name_and_alias_column_completion(
    sample_tables, ensure_native_autocomplete_installed
):
    """Completes CTE names after FROM and CTE columns via table alias dot."""
    del sample_tables, ensure_native_autocomplete_installed

    cte_sql = "WITH audit_cte AS (SELECT 1 AS amt) SELECT * FROM aud"
    resp = _post_autocomplete(cte_sql)
    assert resp.status_code == 200
    items = resp.json()["data"]["items"]
    cte_item = next(
        (item for item in items if item["suggestion"] == "audit_cte"),
        None,
    )
    assert cte_item is not None
    assert cte_item["suggestion_type"] == "cte"
    assert cte_item["suggestion_start"] == cte_sql.rindex("aud")

    dot_sql = "WITH audit_cte AS (SELECT 1 AS amt) SELECT c. FROM audit_cte c"
    cursor = dot_sql.index("c.") + 2
    dot_resp = _post_autocomplete(dot_sql, cursor_offset=cursor)
    assert dot_resp.status_code == 200
    dot_items = dot_resp.json()["data"]["items"]
    amt_item = next((item for item in dot_items if item["suggestion"] == "amt"), None)
    assert amt_item is not None
    assert amt_item["suggestion_type"] == "column"
    assert amt_item["table_name"] == "audit_cte"
    assert amt_item["suggestion_start"] == cursor


def test_table_view_and_column_metadata_enrichment(
    sample_tables, ensure_native_autocomplete_installed
):
    """Tables, views, and columns carry real DuckDB metadata and types."""
    del sample_tables, ensure_native_autocomplete_installed

    tbl_resp = _post_autocomplete("SELECT * FROM vouch")
    assert tbl_resp.status_code == 200
    tbl_items = tbl_resp.json()["data"]["items"]
    ledger_item = next(
        (item for item in tbl_items if item["suggestion"] == "voucher_ledger"),
        None,
    )
    assert ledger_item is not None
    assert ledger_item["suggestion_type"] == "table"
    assert ledger_item["table_name"] == "voucher_ledger"
    assert ledger_item["columns"] == [
        {"name": "voucher_no", "type": "VARCHAR"},
        {"name": "debit_amount", "type": "DECIMAL(18,2)"},
        {"name": "credit_amount", "type": "DECIMAL(18,2)"},
    ]
    assert "3 cols" in ledger_item["detail"]

    view_resp = _post_autocomplete("SELECT * FROM v_vouch")
    assert view_resp.status_code == 200
    view_items = view_resp.json()["data"]["items"]
    view_item = next(
        (item for item in view_items if item["suggestion"] == "v_voucher_summary"),
        None,
    )
    assert view_item is not None
    assert view_item["suggestion_type"] == "view"

    col_resp = _post_autocomplete("SELECT * FROM voucher_ledger WHERE deb")
    assert col_resp.status_code == 200
    col_items = col_resp.json()["data"]["items"]
    debit_item = next(
        (item for item in col_items if item["suggestion"] == "debit_amount"),
        None,
    )
    assert debit_item is not None
    assert debit_item["suggestion_type"] == "column"
    assert debit_item["table_name"] == "voucher_ledger"
    assert debit_item["data_type"] == "DECIMAL(18,2)"
    assert debit_item["suggestion_start"] == len("SELECT * FROM voucher_ledger WHERE ")


def test_alias_dot_and_forward_from_column_completion(
    sample_tables, ensure_native_autocomplete_installed
):
    """Resolves alias.column and forward-FROM column names when FROM is after cursor."""
    del sample_tables, ensure_native_autocomplete_installed

    sql_before_from = "SELECT v. FROM voucher_ledger AS v"
    cursor = sql_before_from.index("v.") + 2
    resp = _post_autocomplete(sql_before_from, cursor_offset=cursor)
    assert resp.status_code == 200
    items = resp.json()["data"]["items"]
    names = {item["suggestion"]: item for item in items}
    assert {"voucher_no", "debit_amount", "credit_amount"}.issubset(names.keys())
    assert names["debit_amount"]["data_type"] == "DECIMAL(18,2)"
    assert names["debit_amount"]["table_name"] == "voucher_ledger"
    assert names["debit_amount"]["suggestion_start"] == cursor

    sql_after_from = "SELECT v.voucher_no FROM voucher_ledger v WHERE v."
    resp2 = _post_autocomplete(sql_after_from)
    assert resp2.status_code == 200
    items2 = resp2.json()["data"]["items"]
    names2 = {item["suggestion"]: item for item in items2}
    assert "credit_amount" in names2
    assert names2["credit_amount"]["suggestion_start"] == len(sql_after_from)

    forward_sql = "SELECT deb FROM voucher_ledger"
    forward_cursor = forward_sql.index("deb") + 3
    fwd_resp = _post_autocomplete(forward_sql, cursor_offset=forward_cursor)
    assert fwd_resp.status_code == 200
    fwd_items = fwd_resp.json()["data"]["items"]
    assert fwd_items[0]["suggestion"] == "debit_amount"
    assert fwd_items[0]["data_type"] == "DECIMAL(18,2)"
    assert fwd_items[0]["suggestion_start"] == forward_sql.index("deb")


def test_cjk_identifiers_and_utf16_offset_alignment(
    sample_tables, ensure_native_autocomplete_installed
):
    """Chinese CPA table/column names return exact UTF-16 replacement offsets."""
    del sample_tables, ensure_native_autocomplete_installed

    sql_select = "SELECT 科目编码, 借 FROM 科目余额表"
    cursor = _utf16_len("SELECT 科目编码, 借")
    resp = _post_autocomplete(sql_select, cursor_offset=cursor)
    assert resp.status_code == 200
    items = resp.json()["data"]["items"]
    target = next(
        (item for item in items if item["suggestion"] == "借方发生额"),
        None,
    )
    assert target is not None
    assert target["table_name"] == "科目余额表"
    assert target["data_type"] == "DECIMAL(18,2)"
    s = target["suggestion_start"]
    assert sql_select[:s] + target["suggestion"] + sql_select[cursor:] == (
        "SELECT 科目编码, 借方发生额 FROM 科目余额表"
    )

    sql_where = "SELECT * FROM 科目余额表 WHERE 借"
    where_resp = _post_autocomplete(sql_where)
    assert where_resp.status_code == 200
    where_items = where_resp.json()["data"]["items"]
    where_target = next(
        (item for item in where_items if item["suggestion"] == "借方发生额"),
        None,
    )
    assert where_target is not None
    ws = where_target["suggestion_start"]
    assert sql_where[:ws] + where_target["suggestion"] == (
        "SELECT * FROM 科目余额表 WHERE 借方发生额"
    )

    sql_dot = "SELECT 科目余额表.借 FROM 科目余额表"
    dot_cursor = _utf16_len("SELECT 科目余额表.借")
    dot_resp = _post_autocomplete(sql_dot, cursor_offset=dot_cursor)
    assert dot_resp.status_code == 200
    dot_items = dot_resp.json()["data"]["items"]
    dot_target = next(
        (item for item in dot_items if item["suggestion"] == "借方发生额"),
        None,
    )
    assert dot_target is not None
    ds = dot_target["suggestion_start"]
    assert sql_dot[:ds] + dot_target["suggestion"] + sql_dot[dot_cursor:] == (
        "SELECT 科目余额表.借方发生额 FROM 科目余额表"
    )


def test_multistatement_and_schema_qualification(
    sample_tables, ensure_native_autocomplete_installed
):
    """Second statement after semicolon maps suggestion_start in full SQL."""
    del sample_tables, ensure_native_autocomplete_installed

    sql = "SELECT 1; SELECT * FROM vouch"
    resp = _post_autocomplete(sql)
    assert resp.status_code == 200
    items = resp.json()["data"]["items"]
    ledger = next(
        (item for item in items if item["suggestion"] == "voucher_ledger"),
        None,
    )
    assert ledger is not None
    assert sql[: ledger["suggestion_start"]] + ledger["suggestion"] == (
        "SELECT 1; SELECT * FROM voucher_ledger"
    )

    schema_sql = "SELECT * FROM main."
    schema_resp = _post_autocomplete(schema_sql)
    assert schema_resp.status_code == 200
    schema_names = {item["suggestion"] for item in schema_resp.json()["data"]["items"]}
    assert "voucher_ledger" in schema_names


def test_read_only_safety_and_filesystem_suppression(
    sample_tables, ensure_native_autocomplete_installed
):
    """Mutating SQL payloads never execute and host filesystem paths are suppressed."""
    del sample_tables, ensure_native_autocomplete_installed

    for dangerous in (
        "DROP TABLE voucher_ledger",
        "DELETE FROM voucher_ledger",
        "SELECT 1'); DROP TABLE voucher_ledger; --",
    ):
        resp = _post_autocomplete(dangerous)
        assert resp.status_code == 200

    with with_duckdb_connection() as con:
        count = con.execute("SELECT COUNT(*) FROM voucher_ledger").fetchone()[0]
    assert count == 1

    for fs_sql in (
        "SELECT * FROM '/",
        "SELECT * FROM '/etc/",
        "SELECT * FROM './",
    ):
        fs_resp = _post_autocomplete(fs_sql)
        assert fs_resp.status_code == 200
        fs_items = fs_resp.json()["data"]["items"]
        assert fs_items == []


def test_offline_degradation_without_autocomplete_extension(
    sample_tables, tmp_path
):
    """Without autocomplete extension, SQL keywords/functions and metadata still work."""
    del sample_tables

    with patch.object(
        sql_autocomplete_service, "ensure_autocomplete_loaded", return_value=False
    ):
        kw_resp = _post_autocomplete("SEL")
        assert kw_resp.status_code == 200
        kw_data = kw_resp.json()["data"]
        assert kw_data["available"] is False
        assert any(item["suggestion"] == "SELECT" for item in kw_data["items"])

        fn_resp = _post_autocomplete("SELECT strft")
        assert fn_resp.status_code == 200
        fn_items = fn_resp.json()["data"]["items"]
        assert any(item["suggestion"] == "strftime" for item in fn_items)

        dot_sql = "SELECT v. FROM voucher_ledger v"
        dot_resp = _post_autocomplete(dot_sql, cursor_offset=dot_sql.index("v.") + 2)
        assert dot_resp.status_code == 200
        dot_names = {item["suggestion"] for item in dot_resp.json()["data"]["items"]}
        assert {"voucher_no", "debit_amount", "credit_amount"}.issubset(dot_names)

    # Also verify directly against a fresh offline DuckDB connection with empty extension dir
    con = duckdb.connect(
        ":memory:",
        config={
            "extension_directory": str(tmp_path),
            "autoinstall_known_extensions": "false",
        },
    )
    try:
        con.execute("CREATE TABLE audit_entries(entry_id VARCHAR, amount DECIMAL(18,2))")
        result = sql_autocomplete_service.get_sql_autocomplete_suggestions(
            con,
            sql="SELECT a. FROM audit_entries a",
            cursor_offset=len("SELECT a."),
            limit=20,
        )
        assert result["available"] is False
        names = {item["suggestion"] for item in result["items"]}
        assert {"entry_id", "amount"}.issubset(names)
    finally:
        con.close()


def test_validation_errors_and_limit_bounds(sample_tables):
    """Out-of-range parameters return standard 422 VALIDATION_ERROR without detail."""
    del sample_tables

    for bad_payload in (
        {"sql": "SELECT 1", "limit": 0},
        {"sql": "SELECT 1", "limit": 201},
        {"sql": "SELECT 1", "cursor_offset": -1},
        {"sql": "x" * 100_001},
    ):
        resp = client.post("/api/duckdb/autocomplete", json=bad_payload)
        assert resp.status_code == 422
        body = resp.json()
        assert body["success"] is False
        assert body["error"]["code"] == "VALIDATION_ERROR"
        assert "detail" not in body

    limited_resp = _post_autocomplete("", limit=3)
    assert limited_resp.status_code == 200
    limited_data = limited_resp.json()["data"]
    assert len(limited_data["items"]) <= 3
    assert limited_data["total"] == len(limited_data["items"])


def test_quoted_chinese_column_completion_suppresses_keywords_and_operators(
    sample_tables, ensure_native_autocomplete_installed
):
    """2026-12-13: typing inside double quotes must suggest quoted identifiers without operators/keywords."""
    del sample_tables, ensure_native_autocomplete_installed

    for sql, expected_col in (
        ('SELECT "', '"科目编码"'),
        ('SELECT "借', '"借方发生额"'),
        ('SELECT "科目编码", "', '"借方发生额"'),
    ):
        resp = _post_autocomplete(sql)
        assert resp.status_code == 200
        items = resp.json()["data"]["items"]
        assert not any(
            item.get("suggestion_type") in ("keyword", "scalar_function", "table_function")
            or item["suggestion"] in ("!", "!=", "!~", "!~*")
            for item in items
        )
        matched = next((item for item in items if item["suggestion"] == expected_col), None)
        assert matched is not None
        assert matched["suggestion_start"] == sql.rindex('"')

