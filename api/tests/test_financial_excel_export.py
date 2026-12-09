"""CPA-grade financial Excel (.xlsx) export, precision guard, and row-limit tests."""

from datetime import date, datetime, timezone
from decimal import Decimal
import io
import os
from pathlib import Path
from types import SimpleNamespace
import uuid

import duckdb
from fastapi.testclient import TestClient
import openpyxl
import pytest

pytest.importorskip("httpx")

from core.common.config_manager import config_manager
from core.data.excel_import_manager import cleanup_pending_excel
from core.data.financial_excel_export import (
    FinancialExcelWorkbookWriter,
    XLSX_MAX_DATA_ROWS,
    XlsxRowLimitError,
    export_sql_to_financial_xlsx,
    sanitize_excel_sheet_name,
)
from core.data.ingestion_precision import is_identifier_column_name
from core.database.duckdb_engine import with_duckdb_connection
from core.services.task_manager import AsyncTask, TaskStatus
from core.common.timezone_utils import get_storage_time
from main import app
import routers.async_tasks as async_tasks

client = TestClient(app)


def _exports_dir() -> str:
    return str(config_manager.get_exports_dir())


def _cleanup_export(file_id: str) -> None:
    for ext in ("parquet", "csv", "xlsx"):
        target = os.path.join(_exports_dir(), f"{file_id}.{ext}")
        if os.path.exists(target):
            os.remove(target)


def test_cpa_identifier_column_classification():
    assert is_identifier_column_name("凭证号")
    assert is_identifier_column_name("发票号")
    assert is_identifier_column_name("税号")
    assert is_identifier_column_name("科目编码")
    assert is_identifier_column_name("科目代码")
    assert is_identifier_column_name("voucher_no")
    assert is_identifier_column_name("tax_id")
    assert is_identifier_column_name("银行账号")
    assert not is_identifier_column_name("科目余额")
    assert not is_identifier_column_name("voucher_amount")
    assert not is_identifier_column_name("debit_amount")


def test_financial_excel_preserves_decimal_formats_text_codes_and_widths(tmp_path):
    target = tmp_path / "financial_sample.xlsx"
    con = duckdb.connect(":memory:")
    try:
        sql = """
            SELECT
                '001001'::VARCHAR AS 科目编码,
                '6222021234567890123'::VARCHAR AS 银行账号,
                '110101199001011234'::VARCHAR AS 身份证号,
                100023::BIGINT AS 凭证号,
                987654321098765432::HUGEINT AS voucher_no,
                1234567.89::DECIMAL(18,2) AS 借方金额,
                0.0050::DECIMAL(18,4) AS tax_rate,
                0.1234567890123456789::DECIMAL(38,19) AS high_precision_amt,
                '=SUM(A1:A2)'::VARCHAR AS formula_text,
                DATE '2026-12-31' AS bill_date,
                TIMESTAMP '2026-12-31 09:30:00' AS created_at,
                TIMESTAMPTZ '2026-12-31 09:30:00+00' AS utc_ts,
                'NaN'::DOUBLE AS bad_float,
                [1, 2]::INTEGER[] AS arr_val,
                {'code': 'A01'} AS struct_val,
                ('hi' || chr(7) || 'world')::VARCHAR AS clean_ctrl
        """
        written = export_sql_to_financial_xlsx(con, sql, str(target), sheet_name="试算平衡表")
        assert written == 1
    finally:
        con.close()

    wb = openpyxl.load_workbook(target)
    ws = wb["试算平衡表"]

    assert ws.freeze_panes == "A2"
    assert ws["A1"].font.bold is True
    assert ws["A1"].fill.fgColor.rgb == "00F2F4F7"

    # CJK-aware width clamped within [10.0, 50.0]
    for col_idx in range(1, ws.max_column + 1):
        col_letter = openpyxl.utils.get_column_letter(col_idx)
        width = ws.column_dimensions[col_letter].width
        assert width is not None
        assert 10.0 <= width <= 50.0
    # 银行账号 column width accommodates 19 digits + padding (~22)
    assert ws.column_dimensions["B"].width >= 20.0

    # Leading zeros & >15-digit codes forced to explicit text '@'
    assert ws["A2"].value == "001001"
    assert ws["A2"].data_type == "s"
    assert ws["A2"].number_format == "@"

    assert ws["B2"].value == "6222021234567890123"
    assert ws["B2"].data_type == "s"
    assert ws["B2"].number_format == "@"

    assert ws["C2"].value == "110101199001011234"
    assert ws["C2"].data_type == "s"
    assert ws["C2"].number_format == "@"

    # Identifier columns (凭证号, voucher_no) forced to text even when numeric in DuckDB
    assert ws["D2"].value == "100023"
    assert ws["D2"].data_type == "s"
    assert ws["D2"].number_format == "@"

    assert ws["E2"].value == "987654321098765432"
    assert ws["E2"].data_type == "s"
    assert ws["E2"].number_format == "@"

    # Monetary DECIMAL written numerically with thousand-separator scale format
    assert float(ws["F2"].value) == pytest.approx(1234567.89)
    assert ws["F2"].data_type == "n"
    assert ws["F2"].number_format == "#,##0.00"

    assert float(ws["G2"].value) == pytest.approx(0.005)
    assert ws["G2"].number_format == "#,##0.0000"

    # >15 significant digits DECIMAL forced to text so IEEE-754 cannot round
    assert ws["H2"].value == "0.1234567890123456789"
    assert ws["H2"].data_type == "s"
    assert ws["H2"].number_format == "@"

    # Formula-like string preserved as literal text '@'
    assert ws["I2"].value == "=SUM(A1:A2)"
    assert ws["I2"].data_type == "s"
    assert ws["I2"].number_format == "@"

    # Dates, naive timestamps, tz-aware timestamps, NaN, nested values, control chars
    assert isinstance(ws["J2"].value, (date, datetime))
    assert ws["J2"].number_format == "yyyy-mm-dd"
    assert isinstance(ws["K2"].value, datetime)
    assert ws["K2"].number_format == "yyyy-mm-dd hh:mm:ss"
    assert ws["L2"].data_type == "s"
    assert "2026-12-31" in str(ws["L2"].value)
    assert ws["M2"].value is None
    assert ws["N2"].value == "[1, 2]"
    assert '"code": "A01"' in str(ws["O2"].value)
    assert ws["P2"].value == "hiworld"


def test_sheet_name_sanitization_truncates_and_deduplicates():
    used: set[str] = set()
    first = sanitize_excel_sheet_name("2026:Q4/Audit*[科目]_'Summary'_ExtraLongName", used, 1)
    second = sanitize_excel_sheet_name("2026:Q4/Audit*[科目]_'Summary'_ExtraLongName", used, 2)
    replaced = sanitize_excel_sheet_name("///", used, 3)
    fallback = sanitize_excel_sheet_name("  '''  ", used, 4)

    assert len(first) <= 31
    assert len(second) <= 31
    assert first.lower() != second.lower()
    assert not any(ch in first for ch in ":\\/?*[]")
    assert replaced == "___"
    assert fallback == "Sheet4"


def test_streaming_row_limit_raises_and_cleans_temp_file(tmp_path):
    target = tmp_path / "too_many.xlsx"
    con = duckdb.connect(":memory:")
    try:
        cursor = con.execute("SELECT i FROM range(6) AS t(i)")
        writer = FinancialExcelWorkbookWriter(max_data_rows=5, batch_size=2)
        with pytest.raises(XlsxRowLimitError) as exc_info:
            writer.write_cursor_sheet(cursor, sheet_name="BigSheet")
        assert exc_info.value.max_data_rows == 5
        assert exc_info.value.sheet_name == "BigSheet"
        assert not target.exists()
    finally:
        con.close()


def test_query_export_endpoint_single_and_multi_sheet_and_save_to_path(monkeypatch, tmp_path):
    resp = client.post(
        "/api/query-results/export",
        json={
            "format": "xlsx",
            "sheets": [
                {
                    "sheet_name": "科目余额表/2026",
                    "sql": "SELECT '001001' AS 科目编码, 12345.67::DECIMAL(18,2) AS 余额",
                },
                {
                    "sheet_name": "科目余额表/2026",
                    "sql": "SELECT '6222021234567890123' AS 银行账号, 9999999999999999::BIGINT AS big_int",
                },
            ],
        },
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    file_id = data["file_id"]
    try:
        assert data["format"] == "xlsx"
        assert data["sheet_count"] == 2
        assert data["row_count_estimate"] == 2

        download = client.get(f"{data['download_url']}?filename=audit_workpaper")
        assert download.status_code == 200
        assert (
            download.headers["content-type"]
            == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        )

        wb = openpyxl.load_workbook(io.BytesIO(download.content))
        assert len(wb.sheetnames) == 2
        ws1 = wb[wb.sheetnames[0]]
        ws2 = wb[wb.sheetnames[1]]
        assert ws1["A2"].value == "001001"
        assert ws1["A2"].data_type == "s"
        assert float(ws1["B2"].value) == pytest.approx(12345.67)
        assert ws1["B2"].number_format == "#,##0.00"
        assert ws2["A2"].value == "6222021234567890123"
        assert ws2["A2"].data_type == "s"
        assert ws2["B2"].value == "9999999999999999"
        assert ws2["B2"].data_type == "s"
        assert ws2["B2"].number_format == "@"

        monkeypatch.setenv("ALLOW_ARBITRARY_LOCAL_PATHS", "1")
        local_out = tmp_path / "saved_workpaper.xlsx"
        save_resp = client.post(
            f"/api/query-results/export/{file_id}/save-to-path",
            json={"target_path": str(local_out)},
        )
        assert save_resp.status_code == 200, save_resp.text
        assert local_out.is_file()
        assert save_resp.json()["data"]["size_bytes"] == local_out.stat().st_size
    finally:
        _cleanup_export(file_id)


def test_query_export_over_1048576_rows_intercepted_before_export():
    resp = client.post(
        "/api/query-results/export",
        json={
            "format": "xlsx",
            "sql": f"SELECT i FROM range({XLSX_MAX_DATA_ROWS + 1}) AS t(i)",
        },
    )
    assert resp.status_code == 400
    body = resp.json()
    assert body["success"] is False
    assert body["error"]["code"] == "XLSX_ROW_LIMIT_EXCEEDED"
    assert body["error"]["details"]["recommended_formats"] == ["csv", "parquet"]


def test_async_xlsx_export_uses_openpyxl_and_intercepts_row_limit(monkeypatch):
    task_id = uuid.uuid4().hex
    over_task = AsyncTask(
        task_id=task_id,
        status=TaskStatus.SUCCESS,
        created_at=get_storage_time(),
        query="SELECT * FROM big_tbl",
        result_info={
            "table_name": "big_tbl",
            "row_count": XLSX_MAX_DATA_ROWS + 10,
        },
    )
    monkeypatch.setattr(
        "routers.async_tasks.task_manager.get_task",
        lambda requested_id: over_task if requested_id == task_id else None,
    )
    resp = client.get(f"/api/async-tasks/{task_id}/download?format=xlsx")
    assert resp.status_code == 400
    body = resp.json()
    assert body["error"]["code"] == "XLSX_ROW_LIMIT_EXCEEDED"
    assert body["error"]["details"]["recommended_formats"] == ["csv", "parquet"]

    # Normal table async XLSX works even without DuckDB excel extension
    table_name = f"async_fin_{uuid.uuid4().hex[:8]}"
    fin_task_id = uuid.uuid4().hex
    with with_duckdb_connection() as con:
        con.execute(
            f"""
            CREATE TABLE "{table_name}" AS
            SELECT '001001'::VARCHAR AS acct_code,
                   '6222021234567890123'::VARCHAR AS bank_acct,
                   88888.50::DECIMAL(18,2) AS amt
            """
        )
    fin_task = AsyncTask(
        task_id=fin_task_id,
        status=TaskStatus.SUCCESS,
        created_at=get_storage_time(),
        query=f'SELECT * FROM "{table_name}"',
        result_info={"table_name": table_name, "row_count": 1},
    )
    monkeypatch.setattr(
        "routers.async_tasks.task_manager.get_task",
        lambda requested_id: fin_task if requested_id == fin_task_id else None,
    )
    generated_path = None
    try:
        ok_resp = client.get(f"/api/async-tasks/{fin_task_id}/download?format=xlsx")
        assert ok_resp.status_code == 200
        wb = openpyxl.load_workbook(io.BytesIO(ok_resp.content))
        ws = wb.active
        assert ws["A2"].value == "001001"
        assert ws["A2"].number_format == "@"
        assert ws["B2"].value == "6222021234567890123"
        assert ws["B2"].number_format == "@"
        assert ws["C2"].number_format == "#,##0.00"
        generated_path = fin_task.result_file_path
    finally:
        if generated_path and os.path.exists(generated_path):
            os.remove(generated_path)
        with with_duckdb_connection() as con:
            con.execute(f'DROP TABLE IF EXISTS "{table_name}"')


def test_cpa_excel_import_zero_double_preserves_leading_zeros_and_exports_cleanly(tmp_path):
    """End-to-end CPA roundtrip: Excel import (no DOUBLE) -> query -> financial .xlsx export."""
    workbook_path = Path(tmp_path) / "cpa_audit_input.xlsx"
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "TrialBalance"
    ws.append(["科目编码", "银行账号", "凭证号", "借方金额", "贷方金额"])
    ws.append(["001001", "6222021234567890123", "2026120001", "1234567.89", "0.00"])
    ws.append(["002201", "6228480012345678901", "2026120002", "0.00", "1234567.89"])
    for row_idx in (2, 3):
        for col_idx in (1, 2, 3, 4, 5):
            ws.cell(row=row_idx, column=col_idx).number_format = "@"
    wb.save(workbook_path)

    with open(workbook_path, "rb") as handle:
        upload_resp = client.post(
            "/api/upload",
            files={
                "file": (
                    "cpa_audit_input.xlsx",
                    handle,
                    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                )
            },
        )
    assert upload_resp.status_code == 200, upload_resp.text
    file_id = upload_resp.json()["data"]["pending_excel"]["file_id"]
    target_table = f"cpa_tb_{uuid.uuid4().hex[:8]}"
    export_file_id = None

    try:
        inspect_resp = client.post("/api/data-sources/excel/inspect", json={"file_id": file_id})
        assert inspect_resp.status_code == 200, inspect_resp.text

        import_resp = client.post(
            "/api/data-sources/excel/import",
            json={
                "file_id": file_id,
                "sheets": [
                    {
                        "name": "TrialBalance",
                        "target_table": target_table,
                        "mode": "replace",
                        "header_rows": 1,
                    }
                ],
            },
        )
        assert import_resp.status_code == 200, import_resp.text

        with with_duckdb_connection() as con:
            schema = {row[0]: str(row[1]).upper() for row in con.execute(f'DESCRIBE "{target_table}"').fetchall()}
            assert "DOUBLE" not in " ".join(schema.values())
            assert schema["科目编码"] == "VARCHAR"
            assert schema["银行账号"] == "VARCHAR"
            assert schema["凭证号"] == "VARCHAR"
            assert schema["借方金额"].startswith("DECIMAL(")
            assert schema["贷方金额"].startswith("DECIMAL(")

            rows = con.execute(
                f'SELECT 科目编码, 银行账号, 凭证号, 借方金额 FROM "{target_table}" ORDER BY 科目编码'
            ).fetchall()
            assert rows[0][0] == "001001"
            assert rows[0][1] == "6222021234567890123"
            assert rows[0][2] == "2026120001"
            assert rows[0][3] == Decimal("1234567.89")

        export_resp = client.post(
            "/api/query-results/export",
            json={
                "format": "xlsx",
                "sheet_name": "审计试算表",
                "sql": f'SELECT * FROM "{target_table}" ORDER BY 科目编码',
            },
        )
        assert export_resp.status_code == 200, export_resp.text
        export_data = export_resp.json()["data"]
        export_file_id = export_data["file_id"]

        dl = client.get(export_data["download_url"])
        assert dl.status_code == 200
        out_wb = openpyxl.load_workbook(io.BytesIO(dl.content))
        out_ws = out_wb["审计试算表"]
        assert out_ws["A2"].value == "001001"
        assert out_ws["A2"].data_type == "s"
        assert out_ws["A2"].number_format == "@"
        assert out_ws["B2"].value == "6222021234567890123"
        assert out_ws["B2"].data_type == "s"
        assert out_ws["C2"].value == "2026120001"
        assert out_ws["C2"].data_type == "s"
        assert float(out_ws["D2"].value) == pytest.approx(1234567.89)
        assert out_ws["D2"].number_format == "#,##0.00"
    finally:
        cleanup_pending_excel(file_id)
        if export_file_id:
            _cleanup_export(export_file_id)
        with with_duckdb_connection() as con:
            con.execute(f'DROP TABLE IF EXISTS "{target_table}"')
