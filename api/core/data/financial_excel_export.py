"""CPA-grade financial Excel (.xlsx) streaming exporter built on openpyxl.

Avoids DuckDB's native COPY ... FORMAT XLSX implicit DOUBLE downgrades by writing
DECIMAL values natively with thousand-separator formats, forcing leading-zero /
long numeric codes (>15 digits) / identifier columns to explicit text cells ('@'),
auto-fitting CJK-aware column widths, freezing headers, and rejecting worksheets
that exceed Excel's 1,048,576-row limit (1,048,575 data rows + 1 header row).
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, time
from decimal import Decimal
import json
import logging
import math
import os
import re
import tempfile
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple
import unicodedata

import duckdb
from openpyxl import Workbook
from openpyxl.cell import WriteOnlyCell
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

from core.common.sql_identifiers import quote_identifier
from core.data.ingestion_precision import is_identifier_column_name

logger = logging.getLogger(__name__)

XLSX_MAX_SHEET_ROWS = 1_048_576
XLSX_MAX_DATA_ROWS = XLSX_MAX_SHEET_ROWS - 1
EXCEL_MAX_SAFE_SIGNIFICANT_DIGITS = 15
RECOMMENDED_LARGE_EXPORT_FORMATS = ("csv", "parquet")

DEFAULT_BATCH_SIZE = 2000
WIDTH_SAMPLE_ROWS = 2000
MIN_COL_WIDTH = 10.0
MAX_COL_WIDTH = 50.0
HEADER_COL_PADDING = 3.0
EXCEL_MAX_SHEET_NAME_LEN = 31

_DECIMAL_TYPE_RE = re.compile(r"^(?:DECIMAL|NUMERIC)\(\s*\d+\s*,\s*(\d+)\s*\)$", re.IGNORECASE)
_INVALID_SHEET_CHARS_RE = re.compile(r"[:\\/?*\[\]]")

_HEADER_FONT = Font(bold=True, color="1F2937")
_HEADER_FILL = PatternFill(fill_type="solid", fgColor="F2F4F7")
_HEADER_BORDER = Border(bottom=Side(style="thin", color="D0D5DD"))
_HEADER_ALIGNMENT = Alignment(vertical="center")


class XlsxRowLimitError(ValueError):
    """Raised when an XLSX worksheet would exceed Excel's maximum row capacity."""

    def __init__(
        self,
        row_count: int,
        *,
        max_data_rows: int = XLSX_MAX_DATA_ROWS,
        sheet_name: Optional[str] = None,
        exact: bool = True,
    ) -> None:
        self.row_count = int(row_count)
        self.max_data_rows = int(max_data_rows)
        self.sheet_name = sheet_name
        self.exact = exact

        count_desc = f"{self.row_count:,}" if exact else f"at least {self.row_count:,}"
        sheet_clause = f" for sheet '{sheet_name}'" if sheet_name else ""
        message = (
            f"Excel (.xlsx) supports at most {self.max_data_rows:,} data rows "
            f"({self.max_data_rows + 1:,} total rows including header){sheet_clause}; "
            f"result contains {count_desc} rows. Please export as CSV or Parquet instead."
        )
        super().__init__(message)

    def to_error_details(self, extra: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        details: Dict[str, Any] = {
            "row_count": self.row_count,
            "max_data_rows": self.max_data_rows,
            "max_sheet_rows": self.max_data_rows + 1,
            "exact": self.exact,
            "recommended_formats": list(RECOMMENDED_LARGE_EXPORT_FORMATS),
        }
        if self.sheet_name:
            details["sheet_name"] = self.sheet_name
        if extra:
            details.update(extra)
        return details


@dataclass(frozen=True)
class _ColumnSpec:
    name: str
    duckdb_type: str
    is_identifier: bool
    decimal_scale: Optional[int]


def validate_xlsx_row_count(
    row_count: Any,
    *,
    max_data_rows: int = XLSX_MAX_DATA_ROWS,
    sheet_name: Optional[str] = None,
) -> None:
    """Validate known row count against Excel worksheet capacity."""
    if row_count is None:
        return
    try:
        normalized_count = int(row_count)
    except (TypeError, ValueError):
        return
    if normalized_count > max_data_rows:
        raise XlsxRowLimitError(
            normalized_count,
            max_data_rows=max_data_rows,
            sheet_name=sheet_name,
            exact=True,
        )


def check_query_xlsx_row_limit(
    connection: Any,
    sql: str,
    *,
    max_data_rows: int = XLSX_MAX_DATA_ROWS,
    sheet_name: Optional[str] = None,
) -> None:
    """Run a bounded row-cap check before streaming rows into an XLSX sheet."""
    cap = max_data_rows + 1
    probe_sql = f"SELECT COUNT(*) FROM (SELECT 1 FROM (\n{sql}\n) AS _xlsx_src LIMIT {cap}) AS _xlsx_cap"
    try:
        row = connection.execute(probe_sql).fetchone()
    except duckdb.Error as exc:
        logger.debug(
            "XLSX row-limit subquery precheck skipped; falling back to streaming check: %s",
            exc,
        )
        return

    observed = int(row[0]) if row and row[0] is not None else 0
    if observed > max_data_rows:
        raise XlsxRowLimitError(
            observed,
            max_data_rows=max_data_rows,
            sheet_name=sheet_name,
            exact=False,
        )


def sanitize_excel_sheet_name(
    raw_name: Optional[str],
    used_lower: set[str],
    fallback_index: int = 1,
) -> str:
    """Normalize a worksheet name to valid Excel constraints (<=31 chars, unique)."""
    cleaned = _INVALID_SHEET_CHARS_RE.sub("_", str(raw_name or "")).strip().strip("'")
    if not cleaned:
        cleaned = f"Sheet{fallback_index}"
    base = cleaned[:EXCEL_MAX_SHEET_NAME_LEN].strip("'") or f"Sheet{fallback_index}"

    candidate = base
    suffix_num = 2
    while candidate.lower() in used_lower:
        suffix = f"_{suffix_num}"
        prefix_len = max(1, EXCEL_MAX_SHEET_NAME_LEN - len(suffix))
        candidate = f"{base[:prefix_len]}{suffix}"
        suffix_num += 1

    used_lower.add(candidate.lower())
    return candidate


def _sanitize_xml_text(text: str) -> str:
    return ILLEGAL_CHARACTERS_RE.sub("", text)


def _display_width(text: str) -> float:
    if not text:
        return 0.0
    max_line_width = 0.0
    for line in text.splitlines():
        width = 0.0
        for ch in line:
            width += 2.0 if unicodedata.east_asian_width(ch) in ("W", "F") else 1.0
        if width > max_line_width:
            max_line_width = width
    return max_line_width


def _parse_decimal_scale(type_name: str) -> Optional[int]:
    match = _DECIMAL_TYPE_RE.match((type_name or "").strip())
    if not match:
        return None
    return int(match.group(1))


def _decimal_exceeds_excel_precision(value: Decimal) -> bool:
    plain = format(value, "f").lstrip("-+")
    int_part = plain.split(".", 1)[0]
    sig_digits = plain.replace(".", "").strip("0")
    return (
        len(sig_digits) > EXCEL_MAX_SAFE_SIGNIFICANT_DIGITS
        or len(int_part) > EXCEL_MAX_SAFE_SIGNIFICANT_DIGITS
    )


def _decimal_number_format(value: Decimal, declared_scale: Optional[int]) -> str:
    if declared_scale is not None:
        scale = declared_scale
    else:
        exp = value.as_tuple().exponent
        scale = max(0, -exp) if isinstance(exp, int) else 2
    if scale <= 0:
        return "#,##0"
    capped_scale = min(scale, 10)
    return f"#,##0.{'0' * capped_scale}"


def _build_column_specs(
    description: Optional[Sequence[Any]],
    column_types: Optional[Sequence[str]] = None,
) -> List[_ColumnSpec]:
    if not description:
        return []
    specs: List[_ColumnSpec] = []
    for idx, col_meta in enumerate(description):
        col_name = str(col_meta[0]) if col_meta[0] is not None else f"col_{idx + 1}"
        raw_type = ""
        if column_types and idx < len(column_types) and column_types[idx]:
            raw_type = str(column_types[idx])
        elif len(col_meta) > 1 and col_meta[1] is not None:
            raw_type = str(col_meta[1])
        duckdb_type = raw_type.upper()
        specs.append(
            _ColumnSpec(
                name=col_name,
                duckdb_type=duckdb_type,
                is_identifier=is_identifier_column_name(col_name),
                decimal_scale=_parse_decimal_scale(duckdb_type),
            )
        )
    return specs


def _make_text_cell(ws: Any, text: str) -> WriteOnlyCell:
    cell = WriteOnlyCell(ws)
    cell.value = _sanitize_xml_text(text)
    cell.data_type = "s"
    cell.number_format = "@"
    return cell


def _format_cell(ws: Any, value: Any, spec: _ColumnSpec) -> Any:
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, Decimal):
        if not value.is_finite():
            return None
        if spec.is_identifier or _decimal_exceeds_excel_precision(value):
            return _make_text_cell(ws, format(value, "f"))
        cell = WriteOnlyCell(ws, value=value)
        cell.number_format = _decimal_number_format(value, spec.decimal_scale)
        return cell
    if isinstance(value, int):
        if spec.is_identifier or len(str(abs(value))) > EXCEL_MAX_SAFE_SIGNIFICANT_DIGITS:
            return _make_text_cell(ws, str(value))
        cell = WriteOnlyCell(ws, value=value)
        cell.number_format = "#,##0"
        return cell
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        if spec.is_identifier:
            return _make_text_cell(ws, str(value))
        return WriteOnlyCell(ws, value=value)
    if isinstance(value, str):
        return _make_text_cell(ws, value)
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            return _make_text_cell(ws, value.isoformat(sep=" "))
        cell = WriteOnlyCell(ws, value=value)
        cell.number_format = "yyyy-mm-dd hh:mm:ss"
        return cell
    if isinstance(value, date):
        cell = WriteOnlyCell(ws, value=value)
        cell.number_format = "yyyy-mm-dd"
        return cell
    if isinstance(value, time):
        if value.tzinfo is not None:
            return _make_text_cell(ws, value.isoformat())
        cell = WriteOnlyCell(ws, value=value)
        cell.number_format = "hh:mm:ss"
        return cell
    if isinstance(value, (dict, list, tuple)):
        return _make_text_cell(ws, json.dumps(value, ensure_ascii=False, default=str))
    if isinstance(value, (bytes, bytearray, memoryview)):
        return _make_text_cell(ws, bytes(value).hex())
    return _make_text_cell(ws, str(value))


def _estimate_value_display_text(value: Any, spec: _ColumnSpec) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, Decimal):
        if not value.is_finite():
            return ""
        if spec.is_identifier or _decimal_exceeds_excel_precision(value):
            return format(value, "f")
        scale = spec.decimal_scale
        if scale is None:
            exp = value.as_tuple().exponent
            scale = max(0, -exp) if isinstance(exp, int) else 2
        if scale <= 0:
            return f"{value:,.0f}"
        return f"{value:,.{min(scale, 10)}f}"
    if isinstance(value, int):
        if spec.is_identifier or len(str(abs(value))) > EXCEL_MAX_SAFE_SIGNIFICANT_DIGITS:
            return str(value)
        return f"{value:,}"
    if isinstance(value, float):
        if not math.isfinite(value):
            return ""
        return str(value)
    if isinstance(value, datetime):
        return value.isoformat(sep=" ") if value.tzinfo is not None else value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, date):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, time):
        return value.isoformat() if value.tzinfo is not None else value.strftime("%H:%M:%S")
    if isinstance(value, (dict, list, tuple)):
        return json.dumps(value, ensure_ascii=False, default=str)
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).hex()
    return str(value)


def _compute_column_widths(
    specs: Sequence[_ColumnSpec],
    sample_rows: Sequence[Sequence[Any]],
) -> List[float]:
    widths: List[float] = []
    for col_idx, spec in enumerate(specs):
        best = _display_width(spec.name)
        for row in sample_rows:
            if col_idx >= len(row):
                continue
            rendered = _estimate_value_display_text(row[col_idx], spec)
            w = _display_width(rendered)
            if w > best:
                best = w
        clamped = max(MIN_COL_WIDTH, min(MAX_COL_WIDTH, best + HEADER_COL_PADDING))
        widths.append(round(clamped, 1))
    return widths


def _make_header_row(ws: Any, specs: Sequence[_ColumnSpec]) -> List[WriteOnlyCell]:
    cells: List[WriteOnlyCell] = []
    for spec in specs:
        cell = WriteOnlyCell(ws, value=_sanitize_xml_text(spec.name))
        cell.font = _HEADER_FONT
        cell.fill = _HEADER_FILL
        cell.border = _HEADER_BORDER
        cell.alignment = _HEADER_ALIGNMENT
        cells.append(cell)
    return cells


class FinancialExcelWorkbookWriter:
    """Streaming multi-sheet financial Excel workbook builder."""

    def __init__(
        self,
        *,
        max_data_rows: int = XLSX_MAX_DATA_ROWS,
        batch_size: int = DEFAULT_BATCH_SIZE,
    ) -> None:
        self.max_data_rows = max_data_rows
        self.batch_size = batch_size
        self._wb = Workbook(write_only=True)
        self._used_names_lower: set[str] = set()
        self.sheet_stats: List[Dict[str, Any]] = []

    def write_cursor_sheet(
        self,
        cursor: Any,
        *,
        sheet_name: Optional[str] = None,
        column_types: Optional[Sequence[str]] = None,
    ) -> int:
        """Stream rows from an executed DuckDB cursor into a formatted worksheet."""
        safe_title = sanitize_excel_sheet_name(
            sheet_name,
            self._used_names_lower,
            fallback_index=len(self.sheet_stats) + 1,
        )
        specs = _build_column_specs(getattr(cursor, "description", None), column_types=column_types)

        initial_rows = cursor.fetchmany(WIDTH_SAMPLE_ROWS)
        if len(initial_rows) > self.max_data_rows:
            raise XlsxRowLimitError(
                len(initial_rows),
                max_data_rows=self.max_data_rows,
                sheet_name=safe_title,
                exact=False,
            )

        ws = self._wb.create_sheet(title=safe_title)
        ws.freeze_panes = "A2"

        if specs:
            widths = _compute_column_widths(specs, initial_rows)
            for idx, width in enumerate(widths, start=1):
                ws.column_dimensions[get_column_letter(idx)].width = width
            ws.append(_make_header_row(ws, specs))

        total_rows = 0
        if initial_rows:
            total_rows += self._append_batch(ws, initial_rows, specs, safe_title, total_rows)
            while True:
                batch = cursor.fetchmany(self.batch_size)
                if not batch:
                    break
                total_rows += self._append_batch(ws, batch, specs, safe_title, total_rows)

        self.sheet_stats.append({"sheet_name": safe_title, "row_count": total_rows})
        return total_rows

    def _append_batch(
        self,
        ws: Any,
        batch: Iterable[Sequence[Any]],
        specs: Sequence[_ColumnSpec],
        sheet_title: str,
        current_total: int,
    ) -> int:
        written = 0
        for row in batch:
            next_total = current_total + written + 1
            if next_total > self.max_data_rows:
                raise XlsxRowLimitError(
                    next_total,
                    max_data_rows=self.max_data_rows,
                    sheet_name=sheet_title,
                    exact=False,
                )
            formatted_row = [
                _format_cell(ws, row[col_idx], spec) if col_idx < len(row) else None
                for col_idx, spec in enumerate(specs)
            ]
            ws.append(formatted_row)
            written += 1
        return written

    def save(self, target_path: str) -> List[Dict[str, Any]]:
        """Atomically persist the generated workbook to target_path."""
        if not self.sheet_stats:
            raise ValueError("Cannot save Excel workbook without at least one worksheet")
        target_abs = os.path.abspath(target_path)
        parent_dir = os.path.dirname(target_abs)
        os.makedirs(parent_dir, exist_ok=True)
        fd, temp_path = tempfile.mkstemp(
            prefix=".cpa-xlsx-",
            suffix=".xlsx",
            dir=parent_dir,
        )
        os.close(fd)
        try:
            self._wb.save(temp_path)
            os.replace(temp_path, target_abs)
        except Exception:
            if os.path.exists(temp_path):
                os.remove(temp_path)
            raise
        return list(self.sheet_stats)


def export_sql_to_financial_xlsx(
    connection: Any,
    sql: str,
    target_path: str,
    *,
    sheet_name: Optional[str] = None,
    max_data_rows: int = XLSX_MAX_DATA_ROWS,
    run_row_limit_precheck: bool = True,
) -> int:
    """Execute a read-only SQL query on connection and save a financial .xlsx workbook."""
    if run_row_limit_precheck:
        check_query_xlsx_row_limit(
            connection,
            sql,
            max_data_rows=max_data_rows,
            sheet_name=sheet_name,
        )
    cursor = connection.execute(sql)
    writer = FinancialExcelWorkbookWriter(max_data_rows=max_data_rows)
    row_count = writer.write_cursor_sheet(cursor, sheet_name=sheet_name)
    writer.save(target_path)
    return row_count


def export_table_to_financial_xlsx(
    connection: Any,
    table_name: str,
    target_path: str,
    *,
    sheet_name: Optional[str] = None,
    max_data_rows: int = XLSX_MAX_DATA_ROWS,
) -> int:
    """Export a persisted DuckDB table to a financial .xlsx workbook."""
    quoted_table = quote_identifier(table_name)
    count_row = connection.execute(f"SELECT COUNT(*) FROM {quoted_table}").fetchone()
    row_count = int(count_row[0]) if count_row and count_row[0] is not None else 0
    resolved_sheet = sheet_name or table_name
    validate_xlsx_row_count(row_count, max_data_rows=max_data_rows, sheet_name=resolved_sheet)

    cursor = connection.execute(f"SELECT * FROM {quoted_table}")
    writer = FinancialExcelWorkbookWriter(max_data_rows=max_data_rows)
    written_rows = writer.write_cursor_sheet(cursor, sheet_name=resolved_sheet)
    writer.save(target_path)
    return written_rows
