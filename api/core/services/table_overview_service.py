"""Zero-scan table overview service for local DuckDB and external databases."""

from __future__ import annotations

import logging
import re
from datetime import datetime
from typing import Any, Dict, List, Optional

from core.common.exceptions import ResourceNotFoundError
from core.common.sql_identifiers import quote_identifier
from core.common.timezone_utils import format_storage_time_for_response

logger = logging.getLogger(__name__)


def _format_timestamp(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, datetime):
        return format_storage_time_for_response(value)
    text = str(value).strip()
    return text or None


def build_fallback_ddl(
    table_name: str,
    columns: List[Dict[str, Any]],
    schema: Optional[str] = None,
    table_type: str = "TABLE",
) -> str:
    """Synthesize a readable CREATE TABLE statement when native DDL is unavailable."""
    normalized_type = str(table_type or "TABLE").upper()
    target = (
        f"{quote_identifier(schema)}.{quote_identifier(table_name)}"
        if schema
        else quote_identifier(table_name)
    )
    if not columns:
        return f"CREATE TABLE {target} ();"

    col_lines: List[str] = []
    for col in columns:
        col_name = str(col.get("name") or col.get("column_name") or "").strip()
        if not col_name:
            continue
        col_type = str(col.get("type") or col.get("data_type") or "VARCHAR").strip() or "VARCHAR"
        nullable = col.get("nullable")
        null_flag = str(col.get("null") or "").strip().upper()
        not_null = nullable is False or null_flag == "NO"
        suffix = " NOT NULL" if not_null else ""
        col_lines.append(f"  {quote_identifier(col_name)} {col_type}{suffix}")

    if not col_lines:
        return f"CREATE TABLE {target} ();"

    header = f"-- {normalized_type} {target}\n" if "VIEW" in normalized_type else ""
    body = ",\n".join(col_lines)
    return f"{header}CREATE TABLE {target} (\n{body}\n);"


def normalize_overview_column(col: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize heterogeneous column metadata into the unified overview column shape."""
    name = str(col.get("name") or col.get("column_name") or "").strip()
    col_type = str(col.get("type") or col.get("data_type") or "unknown").strip() or "unknown"
    raw_nullable = col.get("nullable")
    raw_null = col.get("null")
    if isinstance(raw_nullable, bool):
        nullable: Optional[bool] = raw_nullable
    elif raw_null is not None and str(raw_null).strip() != "":
        nullable = str(raw_null).strip().upper() != "NO"
    else:
        nullable = None

    raw_comment = col.get("comment")
    comment = str(raw_comment) if raw_comment not in (None, "") else None
    raw_key = col.get("key")
    key = str(raw_key) if raw_key not in (None, "") else None
    raw_default = col.get("default")
    default = str(raw_default) if raw_default is not None else None

    return {
        "name": name,
        "type": col_type,
        "nullable": nullable,
        "key": key,
        "default": default,
        "comment": comment,
    }


def _collect_duckdb_storage_metrics(
    con: Any,
    database_name: Optional[str],
    schema_name: str,
    table_name: str,
) -> tuple[Optional[int], Optional[int]]:
    """Read row-group count and persistent storage size from DuckDB metadata without scanning data."""
    try:
        db_size_rows = con.execute("PRAGMA database_size").fetchall()
        block_size = 0
        for row in db_size_rows:
            row_db = str(row[0]) if row and row[0] is not None else ""
            if database_name:
                if row_db == database_name:
                    block_size = int(row[2]) if len(row) > 2 and row[2] else 0
                    break
            elif row_db != "memory":
                block_size = int(row[2]) if len(row) > 2 and row[2] else 0
                break
        if block_size <= 0 and len(db_size_rows) == 1 and db_size_rows[0][2]:
            block_size = int(db_size_rows[0][2])

        target = (
            f"{quote_identifier(database_name)}.{quote_identifier(schema_name)}.{quote_identifier(table_name)}"
            if database_name
            else quote_identifier(table_name)
        )
        storage_rows = con.execute(
            "SELECT row_group_id, persistent, block_id, additional_block_ids "
            "FROM pragma_storage_info(?)",
            [target],
        ).fetchall()

        row_groups = {row[0] for row in storage_rows if row[0] is not None}
        persistent_blocks = set()
        for _rg_id, persistent, block_id, additional_block_ids in storage_rows:
            if not persistent:
                continue
            if isinstance(block_id, int) and block_id >= 0:
                persistent_blocks.add(block_id)
            if isinstance(additional_block_ids, (list, tuple)):
                for extra_id in additional_block_ids:
                    if isinstance(extra_id, int) and extra_id >= 0:
                        persistent_blocks.add(extra_id)

        row_group_count = len(row_groups)
        storage_size_bytes = (
            len(persistent_blocks) * block_size
            if block_size > 0 and persistent_blocks
            else None
        )
        return storage_size_bytes, row_group_count
    except Exception as exc:  # pylint: disable=broad-exception-caught
        logger.debug("Unable to collect DuckDB storage info for %s: %s", table_name, exc)
        return None, None


def get_duckdb_catalog_overview(
    con: Any,
    table_name: str,
    *,
    database_name: Optional[str] = None,
    schema_name: str = "main",
    source_type: str = "duckdb",
    engine: str = "DuckDB",
    created_at: Optional[str] = None,
) -> Dict[str, Any]:
    """Assemble zero-scan TableOverview from DuckDB catalog tables and storage metadata."""
    db_predicate = "database_name = ?" if database_name else "database_name = current_database()"
    base_params: List[Any] = [database_name] if database_name else []

    table_row = con.execute(
        f"""
        SELECT database_name, schema_name, table_name, comment, estimated_size,
               column_count, sql
        FROM duckdb_tables()
        WHERE NOT internal AND {db_predicate} AND schema_name = ? AND table_name = ?
        """,
        [*base_params, schema_name, table_name],
    ).fetchone()

    table_type = "TABLE"
    actual_db = database_name or "memory"
    actual_schema = schema_name
    table_comment: Optional[str] = None
    row_count: Optional[int] = None
    row_count_estimated = False
    native_sql: Optional[str] = None

    if table_row:
        actual_db = str(table_row[0] or actual_db)
        actual_schema = str(table_row[1] or schema_name)
        table_comment = str(table_row[3]) if table_row[3] not in (None, "") else None
        row_count = int(table_row[4]) if table_row[4] is not None else None
        row_count_estimated = row_count is not None
        native_sql = str(table_row[6]).strip() if table_row[6] else None
    else:
        view_row = con.execute(
            f"""
            SELECT database_name, schema_name, view_name, comment, column_count, sql
            FROM duckdb_views()
            WHERE NOT internal AND {db_predicate} AND schema_name = ? AND view_name = ?
            """,
            [*base_params, schema_name, table_name],
        ).fetchone()
        if not view_row:
            raise ResourceNotFoundError("Table", table_name)
        table_type = "VIEW"
        actual_db = str(view_row[0] or actual_db)
        actual_schema = str(view_row[1] or schema_name)
        table_comment = str(view_row[3]) if view_row[3] not in (None, "") else None
        native_sql = str(view_row[5]).strip() if view_row[5] else None

    col_rows = con.execute(
        """
        SELECT column_name, data_type, is_nullable, column_default, comment
        FROM duckdb_columns()
        WHERE database_name = ? AND schema_name = ? AND table_name = ?
        ORDER BY column_index
        """,
        [actual_db, actual_schema, table_name],
    ).fetchall()

    columns: List[Dict[str, Any]] = []
    if col_rows:
        for col_name, data_type, is_nullable, col_default, col_comment in col_rows:
            columns.append(
                normalize_overview_column(
                    {
                        "name": col_name,
                        "type": data_type,
                        "nullable": bool(is_nullable) if is_nullable is not None else None,
                        "default": col_default,
                        "comment": col_comment,
                    }
                )
            )
    else:
        target = (
            f"{quote_identifier(database_name)}.{quote_identifier(actual_schema)}.{quote_identifier(table_name)}"
            if database_name
            else quote_identifier(table_name)
        )
        desc_rows = con.execute(f"DESCRIBE {target}").fetchall()
        for row in desc_rows:
            columns.append(
                normalize_overview_column(
                    {
                        "name": row[0],
                        "type": row[1],
                        "null": row[2] if len(row) > 2 else None,
                        "key": row[3] if len(row) > 3 else None,
                        "default": row[4] if len(row) > 4 else None,
                    }
                )
            )

    storage_size_bytes: Optional[int] = None
    row_group_count: Optional[int] = None
    if table_type == "TABLE" and source_type in ("duckdb", "sqlite"):
        storage_size_bytes, row_group_count = _collect_duckdb_storage_metrics(
            con, database_name, actual_schema, table_name
        )

    ddl = native_sql or build_fallback_ddl(
        table_name,
        columns,
        schema=None if actual_schema == "main" else actual_schema,
        table_type=table_type,
    )

    return {
        "table_name": table_name,
        "schema": actual_schema,
        "database": actual_db,
        "source_type": source_type,
        "table_type": table_type,
        "table_comment": table_comment,
        "column_count": len(columns),
        "columns": columns,
        "row_count": row_count,
        "row_count_estimated": row_count_estimated,
        "storage_size_bytes": storage_size_bytes,
        "data_size_bytes": storage_size_bytes,
        "index_size_bytes": None,
        "row_group_count": row_group_count,
        "created_at": created_at,
        "updated_at": None,
        "engine": engine,
        "ddl": ddl,
        "partitions": [],
        "partition_note": "duckdb_row_groups" if source_type == "duckdb" else None,
    }


def parse_human_size_to_bytes(raw: Any) -> Optional[int]:
    """Parse size strings such as '12.5 MB' or '1024 B' into integer bytes."""
    if raw is None:
        return None
    if isinstance(raw, (int, float)):
        return int(raw)
    text = str(raw).strip()
    if not text:
        return None
    match = re.match(r"^([0-9]+(?:\.[0-9]+)?)\s*([KMGTPE]?I?B)?$", text, re.IGNORECASE)
    if not match:
        return None
    value = float(match.group(1))
    unit = (match.group(2) or "B").upper()
    multipliers = {
        "B": 1,
        "KB": 1024,
        "KIB": 1024,
        "MB": 1024**2,
        "MIB": 1024**2,
        "GB": 1024**3,
        "GIB": 1024**3,
        "TB": 1024**4,
        "TIB": 1024**4,
        "PB": 1024**5,
        "PIB": 1024**5,
    }
    return int(value * multipliers.get(unit, 1))
