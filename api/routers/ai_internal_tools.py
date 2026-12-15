"""Internal local-only tool callback router for the Pi Agent extension.

Security boundary:
- Strictly accepts loopback requests (127.0.0.1 / ::1 / localhost) carrying the
  process-random ``X-Internal-Token`` header; otherwise returns 403.
- Every call must bind to an active ``run_id`` registered by PiBridge so
  ``authorized_aliases``, ``attach_configs``, and ``ScopeLimits`` are enforced.
- ``save-table`` additionally requires a one-time approval token minted only
  when the user explicitly clicks Confirm in ``POST /api/ai/agent/ui-response``.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import secrets
import threading
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

import duckdb
from fastapi import APIRouter, Request
from pydantic import BaseModel

from core.common.sql_error_location import duckdb_error_message, structured_duckdb_errors
from core.common.sql_identifiers import quote_identifier
from core.common.timezone_utils import get_current_time_iso
from core.data.excel_import_manager import sanitize_identifier
from core.data.file_datasource_manager import (
    build_table_metadata_snapshot,
    file_datasource_manager,
)
from core.database.duckdb_engine import validate_query_syntax, with_duckdb_connection
from core.database.duckdb_pool import interruptible_connection
from core.database.federated_attach import (
    attach_databases_on_connection,
    create_ordered_query_staging_table,
    detach_databases_on_connection,
    drop_query_staging_table,
    duckdb_attach_configs,
    finalize_query_if_not_cancelled,
    format_qualified_table_reference,
    publish_query_staging_table,
)
from core.services import ai_agent_tools, ai_sql_guard
from core.services.ai_agent_tools import (
    AgentRunCtx,
    DescribeTablesArgs,
    InspectTableArgs,
    RunQueryArgs,
    SearchTablesArgs,
)
from core.services.ai_sql_validation import is_select_only
from utils.response_helpers import (
    MessageCode,
    create_success_response,
    error_json_response,
)

logger = logging.getLogger(__name__)
router = APIRouter(tags=["AI-Internal"])

_INTERNAL_TOKEN: str = secrets.token_urlsafe(32)
_LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost"}
_PROFILE_COL_CAP = 30
_PROFILE_TIMEOUT_S = 15
_SAVE_TABLE_TIMEOUT_S = 60
_APPROVAL_TTL_S = 300.0
_DEFAULT_PI_MAX_SQL_CALLS = 12


@dataclass
class _ActiveRunEntry:
    ctx: AgentRunCtx
    max_sql_calls: int


@dataclass
class _ApprovalEntry:
    run_id: str
    table_name: str
    sql_hash: str
    expires_at: float


_RUN_LOCK = threading.Lock()
_ACTIVE_RUNS: Dict[str, _ActiveRunEntry] = {}
_APPROVAL_TOKENS: Dict[str, _ApprovalEntry] = {}


def get_internal_token() -> str:
    """Return the process-random internal authentication token."""
    return _INTERNAL_TOKEN


def register_active_run(
    ctx: AgentRunCtx,
    max_sql_calls: int = _DEFAULT_PI_MAX_SQL_CALLS,
) -> None:
    """Register an active Pi run context for internal tool callbacks."""
    with _RUN_LOCK:
        _ACTIVE_RUNS[ctx.run_id] = _ActiveRunEntry(
            ctx=ctx,
            max_sql_calls=max(1, int(max_sql_calls)),
        )


def unregister_active_run(run_id: str) -> None:
    """Remove an active run context and purge any unused approval tokens for it."""
    with _RUN_LOCK:
        _ACTIVE_RUNS.pop(run_id, None)
        stale = [tok for tok, entry in _APPROVAL_TOKENS.items() if entry.run_id == run_id]
        for tok in stale:
            _APPROVAL_TOKENS.pop(tok, None)


def get_active_run(run_id: str) -> Optional[AgentRunCtx]:
    """Look up the active AgentRunCtx for ``run_id``."""
    with _RUN_LOCK:
        entry = _ACTIVE_RUNS.get(run_id)
        return entry.ctx if entry else None


def _get_active_run_entry(run_id: str) -> Optional[_ActiveRunEntry]:
    with _RUN_LOCK:
        return _ACTIVE_RUNS.get(run_id)


def _hash_sql(sql: str) -> str:
    normalized = sql.strip().rstrip(";")
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def mint_save_table_approval(run_id: str, table_name: str, sql: str) -> str:
    """Mint a one-time approval token after user confirms a save-table UI request."""
    token = secrets.token_urlsafe(24)
    now = time.monotonic()
    entry = _ApprovalEntry(
        run_id=run_id,
        table_name=table_name.strip(),
        sql_hash=_hash_sql(sql),
        expires_at=now + _APPROVAL_TTL_S,
    )
    with _RUN_LOCK:
        expired = [k for k, v in _APPROVAL_TOKENS.items() if v.expires_at < now]
        for key in expired:
            _APPROVAL_TOKENS.pop(key, None)
        _APPROVAL_TOKENS[token] = entry
    return token


def consume_save_table_approval(
    run_id: str,
    token: str,
    table_name: str,
    sql: str,
) -> bool:
    """Verify and atomically consume a one-time save-table approval token."""
    if not token:
        return False
    now = time.monotonic()
    with _RUN_LOCK:
        entry = _APPROVAL_TOKENS.get(token)
        if entry is None:
            return False
        if entry.expires_at < now:
            _APPROVAL_TOKENS.pop(token, None)
            return False
        if (
            entry.run_id != run_id
            or entry.table_name != table_name.strip()
            or entry.sql_hash != _hash_sql(sql)
        ):
            return False
        _APPROVAL_TOKENS.pop(token, None)
        return True


def _is_loopback_client(request: Request) -> bool:
    host = request.client.host if request.client else ""
    if host in _LOOPBACK_HOSTS:
        return True
    if host == "testclient" and os.getenv("PYTEST_CURRENT_TEST"):
        return True
    return False


def _authorize_internal_request(
    request: Request,
    run_id: str,
) -> Tuple[Optional[_ActiveRunEntry], Optional[Any]]:
    """Validate loopback origin, X-Internal-Token, and active run_id."""
    if not _is_loopback_client(request):
        return None, error_json_response(
            403,
            "FORBIDDEN",
            "Internal tool endpoints only accept loopback requests",
        )
    token = request.headers.get("X-Internal-Token") or ""
    if not token or not secrets.compare_digest(token, _INTERNAL_TOKEN):
        return None, error_json_response(
            403,
            "FORBIDDEN",
            "Invalid or missing internal authentication token",
        )
    entry = _get_active_run_entry(run_id)
    if entry is None:
        return None, error_json_response(
            403,
            "INVALID_RUN_CONTEXT",
            f"Run context is not active: {run_id}",
        )
    return entry, None


class _SearchTablesBody(BaseModel):
    run_id: str
    query: str = ""


class _DescribeTablesBody(BaseModel):
    run_id: str
    tables: List[str] = []


class _InspectTableBody(BaseModel):
    run_id: str
    table: str


class _ProfileTableBody(BaseModel):
    run_id: str
    table: str
    max_columns: int = _PROFILE_COL_CAP


class _ValidateSqlBody(BaseModel):
    run_id: str
    sql: str


class _RunQueryBody(BaseModel):
    run_id: str
    sql: str
    query_id: Optional[str] = None


class _SaveTableBody(BaseModel):
    run_id: str
    sql: str
    table_name: str
    approval_token: str = ""
    overwrite: bool = False


def _tool_result_payload(result: ai_agent_tools.ToolResult) -> Dict[str, Any]:
    return {
        "ok": result.ok,
        "model_text": result.model_text,
        "ui_summary": result.ui_summary,
        "truncated": result.truncated,
        "elapsed_ms": result.elapsed_ms,
        "data": result.data,
    }


@router.post("/api/ai/internal/tools/search-tables")
async def internal_search_tables(body: _SearchTablesBody, request: Request):
    """Search local and authorized attached tables for an active Pi run."""
    entry, err = _authorize_internal_request(request, body.run_id)
    if err is not None:
        return err
    registry = ai_agent_tools.build_registry()
    handler = registry["search_tables"].handler
    result = await asyncio.to_thread(
        handler,
        entry.ctx,
        SearchTablesArgs(query=body.query),
    )
    return create_success_response(
        data=_tool_result_payload(result),
        message_code=MessageCode.OPERATION_SUCCESS,
    )


@router.post("/api/ai/internal/tools/describe-tables")
async def internal_describe_tables(body: _DescribeTablesBody, request: Request):
    """Describe column schemas for multiple tables in an active Pi run."""
    entry, err = _authorize_internal_request(request, body.run_id)
    if err is not None:
        return err
    registry = ai_agent_tools.build_registry()
    handler = registry["describe_tables"].handler
    result = await asyncio.to_thread(
        handler,
        entry.ctx,
        DescribeTablesArgs(tables=body.tables),
    )
    return create_success_response(
        data=_tool_result_payload(result),
        message_code=MessageCode.OPERATION_SUCCESS,
    )


@router.post("/api/ai/internal/tools/inspect-table")
async def internal_inspect_table(body: _InspectTableBody, request: Request):
    """Inspect schema and bounded sample rows for a table in an active Pi run."""
    entry, err = _authorize_internal_request(request, body.run_id)
    if err is not None:
        return err
    registry = ai_agent_tools.build_registry()
    handler = registry["inspect_table"].handler
    result = await asyncio.to_thread(
        handler,
        entry.ctx,
        InspectTableArgs(table=body.table),
    )
    return create_success_response(
        data=_tool_result_payload(result),
        message_code=MessageCode.OPERATION_SUCCESS,
    )


def _check_table_access(ctx: AgentRunCtx, table_name: str) -> Optional[str]:
    """Check alias authorization, system table block, and ScopeLimits for one table."""
    cleaned = table_name.strip()
    if not cleaned:
        return "Table name is required"
    if "/" in cleaned or "\\" in cleaned or "://" in cleaned:
        return "File path or URL relation is not allowed"
    parts = [p.strip().strip('"') for p in cleaned.split(".") if p.strip()]
    if not parts:
        return "Invalid table name"
    leaf = parts[-1]
    if leaf.lower().startswith("system_"):
        return f"System table is not allowed: {leaf}"
    limits = ctx.scope_limits
    if len(parts) >= 2:
        alias = parts[0].lower()
        authorized = {a.lower() for a in ctx.authorized_aliases}
        if alias not in {"main", "main_db", "memory"} and alias not in authorized:
            return f"Alias '{alias}' is not authorized in this conversation"
        if limits is not None and alias not in {"main", "main_db", "memory"}:
            scoped = ".".join(parts[1:])
            if not limits.alias_allowed(alias, scoped) and not limits.alias_allowed(alias, leaf):
                return f"Table is outside the selected scope: {cleaned}"
    elif limits is not None and not limits.local_allowed(leaf):
        return f"Table is outside the selected scope: {cleaned}"
    return None


def _profile_table_sync(
    ctx: AgentRunCtx,
    table_name: str,
    max_columns: int,
    deadline_monotonic: float,
) -> Dict[str, Any]:
    """Run bounded SUMMARIZE profiling on a table inside an interruptible connection."""
    t0 = time.time()
    cap = max(1, min(int(max_columns), _PROFILE_COL_CAP))
    ref = format_qualified_table_reference(table_name)
    is_alias = "." in table_name.strip()

    with interruptible_connection(ctx.run_id, f"SUMMARIZE {ref}") as con:
        attached: List[str] = []
        try:
            if is_alias and ctx.attach_configs:
                attached = attach_databases_on_connection(
                    con,
                    duckdb_attach_configs(ctx.attach_configs),
                    deadline_monotonic=deadline_monotonic,
                    query_id=ctx.run_id,
                )
            with structured_duckdb_errors(con):
                desc_rows = con.execute(f"DESCRIBE {ref}").fetchall()
                total_cols = len(desc_rows)
                selected_cols = [str(row[0]) for row in desc_rows[:cap]]
                if not selected_cols:
                    return {
                        "ok": False,
                        "model_text": f"error: table {table_name} has no columns",
                        "ui_summary": f"profile {table_name} failed",
                        "stats": [],
                        "columns_profiled": 0,
                        "total_columns": 0,
                        "truncated": False,
                        "elapsed_ms": int((time.time() - t0) * 1000),
                    }
                col_expr = ", ".join(quote_identifier(col) for col in selected_cols)
                cursor = con.execute(f"SUMMARIZE SELECT {col_expr} FROM {ref}")
                col_names = [d[0] for d in (cursor.description or [])]
                raw_rows = cursor.fetchall()
            finalize_query_if_not_cancelled(ctx.run_id)
        finally:
            if attached:
                detach_databases_on_connection(con, attached)

    stats: List[Dict[str, Any]] = []
    lines = [
        "column\ttype\tcount\tnull_pct\tapprox_unique\tmin\tmax\tavg",
    ]
    for row in raw_rows:
        rec = dict(zip(col_names, row))
        item = {
            "column_name": str(rec.get("column_name", "")),
            "column_type": str(rec.get("column_type", "")),
            "count": rec.get("count"),
            "null_percentage": rec.get("null_percentage"),
            "approx_unique": rec.get("approx_unique"),
            "min": None if rec.get("min") is None else str(rec.get("min"))[:120],
            "max": None if rec.get("max") is None else str(rec.get("max"))[:120],
            "avg": None if rec.get("avg") is None else str(rec.get("avg"))[:60],
        }
        stats.append(item)
        lines.append(
            "\t".join(
                str(item[k]) if item[k] is not None else "NULL"
                for k in (
                    "column_name",
                    "column_type",
                    "count",
                    "null_percentage",
                    "approx_unique",
                    "min",
                    "max",
                    "avg",
                )
            )
        )
    truncated = total_cols > len(selected_cols)
    if truncated:
        lines.append(
            f"(profiled first {len(selected_cols)} of {total_cols} columns)"
        )
    return {
        "ok": True,
        "model_text": "\n".join(lines),
        "ui_summary": f"profiled {table_name} ({len(selected_cols)}/{total_cols} columns)",
        "stats": stats,
        "columns_profiled": len(selected_cols),
        "total_columns": total_cols,
        "truncated": truncated,
        "elapsed_ms": int((time.time() - t0) * 1000),
    }


@router.post("/api/ai/internal/tools/profile-table")
async def internal_profile_table(body: _ProfileTableBody, request: Request):
    """Profile table column statistics via bounded SUMMARIZE."""
    entry, err = _authorize_internal_request(request, body.run_id)
    if err is not None:
        return err
    denied = _check_table_access(entry.ctx, body.table)
    if denied:
        return create_success_response(
            data={
                "ok": False,
                "model_text": f"error: {denied}",
                "ui_summary": "profile rejected",
                "stats": [],
                "columns_profiled": 0,
                "total_columns": 0,
                "truncated": False,
                "elapsed_ms": 0,
            },
            message_code=MessageCode.OPERATION_SUCCESS,
        )
    deadline = time.monotonic() + _PROFILE_TIMEOUT_S
    task = asyncio.create_task(
        asyncio.to_thread(
            _profile_table_sync,
            entry.ctx,
            body.table.strip(),
            body.max_columns,
            deadline,
        )
    )
    try:
        payload = await asyncio.wait_for(asyncio.shield(task), timeout=_PROFILE_TIMEOUT_S)
    except asyncio.TimeoutError:
        ai_agent_tools.interrupt_run(entry.ctx.run_id)
        payload = {
            "ok": False,
            "model_text": f"error: profile_table exceeded {_PROFILE_TIMEOUT_S}s and was interrupted",
            "ui_summary": "profile timed out",
            "stats": [],
            "columns_profiled": 0,
            "total_columns": 0,
            "truncated": False,
            "elapsed_ms": _PROFILE_TIMEOUT_S * 1000,
        }
    except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
        payload = {
            "ok": False,
            "model_text": f"error: {duckdb_error_message(exc)[:300]}",
            "ui_summary": "profile failed",
            "stats": [],
            "columns_profiled": 0,
            "total_columns": 0,
            "truncated": False,
            "elapsed_ms": 0,
        }
    return create_success_response(
        data=payload,
        message_code=MessageCode.OPERATION_SUCCESS,
    )


def _validate_sql_sync(ctx: AgentRunCtx, sql: str) -> Dict[str, Any]:
    """Run read-only guard, federated ATTACH, and EXPLAIN dry-run validation."""
    t0 = time.time()
    cleaned = sql.strip().rstrip(";")
    if not cleaned:
        return {
            "ok": False,
            "valid": False,
            "error": "SQL statement is empty",
            "tables": [],
            "elapsed_ms": 0,
        }
    if not is_select_only(cleaned):
        return {
            "ok": False,
            "valid": False,
            "error": "Only a single read-only SELECT statement is allowed",
            "tables": [],
            "elapsed_ms": int((time.time() - t0) * 1000),
        }
    allowed, reason = ai_sql_guard.check_sql(
        cleaned, ctx.authorized_aliases, ctx.scope_limits
    )
    if not allowed:
        return {
            "ok": False,
            "valid": False,
            "error": reason,
            "tables": [],
            "elapsed_ms": int((time.time() - t0) * 1000),
        }

    with with_duckdb_connection() as con:
        attached: List[str] = []
        try:
            if ctx.attach_configs:
                attached = attach_databases_on_connection(
                    con, duckdb_attach_configs(ctx.attach_configs)
                )
            with structured_duckdb_errors(con):
                ok, syntax_err = validate_query_syntax(cleaned, con=con)
        finally:
            if attached:
                detach_databases_on_connection(con, attached)

    if not ok:
        return {
            "ok": False,
            "valid": False,
            "error": duckdb_error_message(syntax_err)[:400],
            "tables": [],
            "elapsed_ms": int((time.time() - t0) * 1000),
        }
    tables = ai_sql_guard.extract_physical_tables(cleaned)
    return {
        "ok": True,
        "valid": True,
        "sql": cleaned,
        "tables": tables,
        "error": None,
        "elapsed_ms": int((time.time() - t0) * 1000),
    }


@router.post("/api/ai/internal/tools/validate-sql")
async def internal_validate_sql(body: _ValidateSqlBody, request: Request):
    """Validate SQL through ai_sql_guard + federated ATTACH + EXPLAIN dry run."""
    entry, err = _authorize_internal_request(request, body.run_id)
    if err is not None:
        return err
    payload = await asyncio.to_thread(_validate_sql_sync, entry.ctx, body.sql)
    return create_success_response(
        data=payload,
        message_code=MessageCode.OPERATION_SUCCESS,
    )


@router.post("/api/ai/internal/tools/run-query")
async def internal_run_query(body: _RunQueryBody, request: Request):
    """Execute a bounded, guarded, interruptible SELECT query for an active Pi run."""
    entry, err = _authorize_internal_request(request, body.run_id)
    if err is not None:
        return err
    qid = (body.query_id or "").strip() or f"q{len(entry.ctx.executed_queries) + 1}"
    result = await ai_agent_tools.run_query_async(
        entry.ctx,
        RunQueryArgs(sql=body.sql),
        entry.max_sql_calls,
        query_id=qid,
    )
    executed = entry.ctx.executed_queries.get(qid)
    payload = _tool_result_payload(result)
    payload["query_id"] = qid
    payload["sql"] = executed.sql if executed else body.sql.strip().rstrip(";")
    payload["tables"] = list(executed.tables) if executed else []
    return create_success_response(
        data=payload,
        message_code=MessageCode.OPERATION_SUCCESS,
    )


def _save_table_sync(
    ctx: AgentRunCtx,
    sql: str,
    table_name: str,
    overwrite: bool,
    deadline_monotonic: float,
) -> Tuple[Optional[Dict[str, Any]], Optional[Tuple[int, str, str]]]:
    """Materialize a guarded SELECT query into a DuckDB table using staging semantics."""
    t0 = time.time()
    save_sql = sql.strip().rstrip(";")
    with interruptible_connection(ctx.run_id, f"CREATE TABLE {table_name}") as con:
        attached: List[str] = []
        staging_name: Optional[str] = None
        try:
            if ctx.attach_configs:
                attached = attach_databases_on_connection(
                    con,
                    duckdb_attach_configs(ctx.attach_configs),
                    deadline_monotonic=deadline_monotonic,
                    query_id=ctx.run_id,
                )
            existing = con.execute(
                "SELECT 1 FROM duckdb_tables() "
                "WHERE NOT internal AND database_name = current_database() "
                "AND schema_name = 'main' AND lower(table_name) = lower(?)",
                [table_name],
            ).fetchone()
            if existing and not overwrite:
                return None, (
                    409,
                    "TABLE_EXISTS",
                    f"Table '{table_name}' already exists; pass overwrite=true to replace",
                )
            with structured_duckdb_errors(con):
                staging_name, order_column = create_ordered_query_staging_table(
                    con, save_sql
                )
                con.execute(
                    f"ALTER TABLE {quote_identifier(staging_name)} "
                    f"DROP COLUMN {quote_identifier(order_column)}"
                )
                snapshot = build_table_metadata_snapshot(con, staging_name)
                publish_query_staging_table(
                    con, staging_name, table_name, query_id=ctx.run_id
                )
                staging_name = None
            finalize_query_if_not_cancelled(ctx.run_id)
        except duckdb.InterruptException:
            drop_query_staging_table(con, staging_name)
            return None, (499, "QUERY_CANCELLED", "Table creation was cancelled")
        except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
            drop_query_staging_table(con, staging_name)
            return None, (
                400,
                "SAVE_TABLE_FAILED",
                f"Failed to save table '{table_name}': {duckdb_error_message(exc)[:280]}",
            )
        finally:
            if attached:
                detach_databases_on_connection(con, attached)

    try:
        file_datasource_manager.save_file_datasource(
            {
                "source_id": table_name,
                "filename": "ai_agent_result",
                "file_path": f"duckdb://{table_name}",
                "file_type": "duckdb_sql_query",
                "created_at": get_current_time_iso(),
                "source_sql": save_sql,
                "schema_version": 2,
                **snapshot,
            }
        )
    except Exception as meta_exc:  # noqa: BLE001  # pylint: disable=broad-except
        logger.warning("Failed to record metadata for AI saved table %s: %s", table_name, meta_exc)

    return (
        {
            "ok": True,
            "table_name": table_name,
            "row_count": snapshot.get("row_count", 0),
            "columns": snapshot.get("columns", []),
            "elapsed_ms": int((time.time() - t0) * 1000),
        },
        None,
    )


@router.post("/api/ai/internal/tools/save-table")
async def internal_save_table(body: _SaveTableBody, request: Request):
    """Save a guarded SELECT query result as a DuckDB table after explicit UI approval."""
    entry, err = _authorize_internal_request(request, body.run_id)
    if err is not None:
        return err

    cleaned_sql = body.sql.strip().rstrip(";")
    if not cleaned_sql or not is_select_only(cleaned_sql):
        return error_json_response(
            400,
            MessageCode.VALIDATION_ERROR,
            "Only a single read-only SELECT statement can be materialized as a table",
        )
    allowed, reason = ai_sql_guard.check_sql(
        cleaned_sql, entry.ctx.authorized_aliases, entry.ctx.scope_limits
    )
    if not allowed:
        return error_json_response(403, "SQL_GUARD_REJECTED", reason)

    raw_name = body.table_name.strip()
    safe_name = sanitize_identifier(raw_name, allow_leading_digit=False, prefix="t_")
    if not safe_name or safe_name.lower().startswith("system_"):
        return error_json_response(
            400,
            MessageCode.VALIDATION_ERROR,
            "Invalid target table name",
        )

    if not consume_save_table_approval(
        body.run_id, body.approval_token, raw_name, cleaned_sql
    ):
        return error_json_response(
            403,
            "APPROVAL_REQUIRED",
            "Missing, expired, or invalid one-time user confirmation token for save-table",
        )

    deadline = time.monotonic() + _SAVE_TABLE_TIMEOUT_S
    data, save_err = await asyncio.to_thread(
        _save_table_sync,
        entry.ctx,
        cleaned_sql,
        safe_name,
        body.overwrite,
        deadline,
    )
    if save_err is not None:
        status_code, code, message = save_err
        return error_json_response(status_code, code, message)
    return create_success_response(
        data=data,
        message_code=MessageCode.TABLE_CREATED,
    )
