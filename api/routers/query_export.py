"""同步查询结果服务端导出（Parquet / CSV / Excel）。"""

from __future__ import annotations

import asyncio
from codecs import BOM_UTF8
import logging
import os
import shutil
import threading
import time
import uuid
from contextlib import contextmanager
from tempfile import TemporaryDirectory
from typing import List, Literal, Optional

import duckdb
from core.common.config_manager import config_manager
from core.common.exceptions import ValidationError as APIValidationError
from core.common.exceptions import BaseAPIException
from core.common.sql_capabilities import is_read_only_sql
from core.data.financial_excel_export import (
    FinancialExcelWorkbookWriter,
    XlsxRowLimitError,
    check_query_xlsx_row_limit,
)
from core.database.duckdb_engine import with_duckdb_connection
from core.database.duckdb_pool import interruptible_connection
from core.database.federated_attach import (
    duckdb_attach_configs,
    attach_databases_on_connection,
    detach_databases_on_connection,
    finalize_query_if_not_cancelled,
    resolve_attach_configs,
)
from core.database.connection_registry import connection_registry
from core.database.federated_execution import federated_execution_scope
from core.common.sql_error_location import (
    duckdb_error_message,
    structured_duckdb_errors,
)
from core.database.query_metrics import log_query_duration
from core.services.quack_service import QuackError
from fastapi import APIRouter, Header
from fastapi.responses import FileResponse
from models.query_models import AttachDatabase
from pydantic import BaseModel, Field
from utils.local_export import desktop_local_export_enabled, validate_local_target_path
from utils.response_helpers import (
    MessageCode,
    create_success_response,
    error_json_response,
)
from utils.safe_filename import safe_filename_base

logger = logging.getLogger(__name__)

router = APIRouter()

_EXPORT_EXTENSIONS = ("parquet", "csv", "xlsx")
_EXPORT_MEDIA_TYPES = {
    "parquet": "application/octet-stream",
    "csv": "text/csv",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}


def _ensure_read_only(sql: str) -> None:
    """Reject writes, multi-statements and session/external side effects."""
    if not is_read_only_sql(sql):
        raise APIValidationError(
            "Only read-only SELECT queries are allowed for export"
        )


class ExcelSheetExportSpec(BaseModel):
    """Single worksheet specification for multi-sheet financial Excel export."""

    sheet_name: str = Field(..., min_length=1, max_length=100)
    sql: str = Field(..., min_length=1)
    attach_databases: Optional[List[AttachDatabase]] = None
    quack_service_id: Optional[str] = Field(default=None, min_length=1)
    doris_native: bool = True
    apply_row_limit: bool = False


class QueryResultExportRequest(BaseModel):
    sql: Optional[str] = Field(default=None, min_length=1)
    format: Literal["parquet", "csv", "xlsx"] = "parquet"
    attach_databases: Optional[List[AttachDatabase]] = None
    quack_service_id: Optional[str] = Field(default=None, min_length=1)
    doris_native: bool = True
    # 行数范围最终选择:False(默认)=移除页面最外层 LIMIT;True=保留或补默认 LIMIT。
    apply_row_limit: bool = False
    sheet_name: Optional[str] = Field(default=None, max_length=100)
    sheets: Optional[List[ExcelSheetExportSpec]] = Field(default=None, max_length=20)


@contextmanager
def _export_execution_context(
    request,
    sql_query,
    query_id,
    deadline,
    *,
    export_format: Optional[str] = None,
):
    """Keep remote source execution separate from the existing federated pool."""
    resolved_format = export_format or getattr(request, "format", "parquet")
    if request.quack_service_id:
        from core.services.quack_service import quack_query_context
        from core.services.quack_results import quack_parquet_projection

        with TemporaryDirectory(
            prefix="quack-export-", dir=config_manager.get_exports_dir()
        ) as directory:
            with quack_query_context(
                request.quack_service_id, sql_query, query_id
            ) as (connection, remote_sql):
                if resolved_format == "parquet":
                    remote_sql, _columns = quack_parquet_projection(
                        connection, remote_sql, directory
                    )
                yield connection, remote_sql
        return

    from routers.query_sql_utils import prepare_query_for_embedding

    embedded_sql = prepare_query_for_embedding(sql_query)
    with interruptible_connection(query_id, sql_query) as connection:
        attached_aliases = []
        try:
            attach_configs = resolve_attach_configs(request.attach_databases)
            if attach_configs:
                attached_aliases = attach_databases_on_connection(
                    connection,
                    duckdb_attach_configs(attach_configs),
                    deadline_monotonic=deadline,
                    query_id=query_id,
                )
            with structured_duckdb_errors(connection):
                with federated_execution_scope(
                    connection, embedded_sql, attach_configs, query_id,
                    materialize_result=False,
                    **({"doris_native": True} if request.doris_native and len(duckdb_attach_configs(attach_configs)) != len(attach_configs) else {}),
                ) as execution:
                    yield connection, execution.sql
        finally:
            if attached_aliases:
                detach_databases_on_connection(connection, attached_aliases)


@router.post("/api/query-results/export", tags=["Query Export"])
def export_query_results(
    request: QueryResultExportRequest,
    x_request_id: Optional[str] = Header(None, alias="X-Request-ID"),
):
    """将 SQL 查询结果导出为 Parquet、CSV 或财务级 Excel（单表 / 多 Sheet）。"""
    from routers.query_sql_utils import (
        apply_federated_row_limit_choice,
        prepare_query_for_embedding,
    )

    if request.sheets is not None:
        if request.format != "xlsx":
            raise APIValidationError("Multi-sheet export is only supported for xlsx format")
        if len(request.sheets) == 0:
            raise APIValidationError("At least one sheet is required for multi-sheet export")
        raw_sheet_specs = request.sheets
    else:
        raw_sql = (request.sql or "").strip()
        if not raw_sql:
            raise APIValidationError("SQL cannot be empty")
        raw_sheet_specs = [
            ExcelSheetExportSpec(
                sheet_name=(request.sheet_name or "Result").strip() or "Result",
                sql=raw_sql,
                attach_databases=request.attach_databases,
                quack_service_id=request.quack_service_id,
                doris_native=request.doris_native,
                apply_row_limit=request.apply_row_limit,
            )
        ]

    prepared_sheets = []
    for spec in raw_sheet_specs:
        sql_query = apply_federated_row_limit_choice(
            spec.sql.strip().rstrip(";"),
            spec.apply_row_limit,
            spec.attach_databases,
            doris_native=spec.doris_native,
        )
        if not sql_query:
            raise APIValidationError("SQL cannot be empty")
        if not spec.quack_service_id:
            _ensure_read_only(sql_query)
        if spec.quack_service_id and spec.attach_databases:
            raise APIValidationError("Quack exports cannot include local database attachments")
        prepared_sheets.append((spec, sql_query, prepare_query_for_embedding(sql_query)))

    exports_dir = str(config_manager.get_exports_dir())
    os.makedirs(exports_dir, exist_ok=True)

    file_id = str(uuid.uuid4())
    ext = request.format
    file_path = os.path.join(exports_dir, f"{file_id}.{ext}")

    query_id = f"sync:{x_request_id}" if x_request_id else f"export:{uuid.uuid4()}"
    timeout_s = int(config_manager.get_app_config().federated_query_timeout or 300)
    deadline = time.monotonic() + timeout_s
    has_quack_sheet = any(bool(spec.quack_service_id) for spec, _, _ in prepared_sheets)

    first_spec, first_sql_query, first_embedded_sql = prepared_sheets[0]
    copy_sql = (
        f"COPY (\n{first_embedded_sql}\n) TO '{file_path}' "
        f"(FORMAT {'PARQUET' if request.format == 'parquet' else 'CSV'})"
        if request.format in ("parquet", "csv")
        else first_embedded_sql
    )
    row_count = 0
    sheet_stats: List[dict] = []
    timed_out = False

    def _on_timeout() -> None:
        nonlocal timed_out
        timed_out = True
        connection_registry.interrupt_with_remote(query_id)

    try:
        start = time.time()
        timer = threading.Timer(timeout_s, _on_timeout)
        timer.start()
        try:
            if request.format == "xlsx":
                writer = FinancialExcelWorkbookWriter()
                for spec, sheet_sql, _ in prepared_sheets:
                    if timed_out:
                        raise duckdb.InterruptException("Export timed out")
                    with _export_execution_context(
                        spec,
                        sheet_sql,
                        query_id,
                        deadline,
                        export_format="xlsx",
                    ) as (con, execution_sql):
                        if not spec.quack_service_id:
                            check_query_xlsx_row_limit(
                                con,
                                execution_sql,
                                sheet_name=spec.sheet_name,
                            )
                        cursor = con.execute(execution_sql)
                        row_count += writer.write_cursor_sheet(
                            cursor,
                            sheet_name=spec.sheet_name,
                        )
                        finalize_query_if_not_cancelled(query_id)
                sheet_stats = writer.save(file_path)
            else:
                conn_ctx = _export_execution_context(
                    first_spec,
                    first_sql_query,
                    query_id,
                    deadline,
                    export_format=request.format,
                )
                with conn_ctx as (con, execution_sql):
                    prepared_copy = (
                        f"COPY (\n{execution_sql}\n) TO '{file_path}' "
                        f"(FORMAT {'PARQUET' if request.format == 'parquet' else 'CSV'})"
                    )
                    copy_result = con.execute(prepared_copy).fetchone()
                    row_count = int(copy_result[0]) if copy_result else 0
                    if ext == "csv":
                        # DuckDB writes UTF-8 without a signature. Stream a copy so
                        # Excel can detect the encoding without loading large exports.
                        with TemporaryDirectory(dir=exports_dir) as staging_dir:
                            staged_path = os.path.join(staging_dir, "export.csv")
                            with open(file_path, "rb") as original, open(staged_path, "wb") as staged:
                                staged.write(BOM_UTF8)
                                shutil.copyfileobj(original, staged)
                            os.replace(staged_path, file_path)
                    finalize_query_if_not_cancelled(query_id)
        finally:
            timer.cancel()

        elapsed_ms = (time.time() - start) * 1000
        explain_threshold = max(
            config_manager.get_app_config().duckdb_auto_explain_threshold_ms or 0, 0
        )
        # 仅在确实需要 EXPLAIN 时才额外获取连接，避免每次导出多占一个池连接
        if (
            explain_threshold
            and elapsed_ms >= explain_threshold
            and not has_quack_sheet
            and len(prepared_sheets) == 1
        ):
            with with_duckdb_connection() as metrics_con:
                log_query_duration(
                    metrics_con,
                    copy_sql,
                    elapsed_ms,
                    row_count,
                    explain_threshold_ms=explain_threshold,
                )
        else:
            log_query_duration(
                None,
                copy_sql,
                elapsed_ms,
                row_count,
                explain_threshold_ms=explain_threshold,
            )

        download_url = f"/api/query-results/export/{file_id}/download"
        response_data = {
            "file_id": file_id,
            "download_url": download_url,
            "format": request.format,
            "row_count_estimate": row_count,
        }
        if request.format == "xlsx":
            response_data["sheet_count"] = len(sheet_stats)
            response_data["sheets"] = sheet_stats
        return create_success_response(
            data=response_data,
            message_code=MessageCode.OPERATION_SUCCESS,
            message="Export completed",
        )
    except XlsxRowLimitError as exc:
        if os.path.exists(file_path):
            os.remove(file_path)
        return error_json_response(
            400,
            MessageCode.XLSX_ROW_LIMIT_EXCEEDED,
            str(exc),
            details=exc.to_error_details(),
        )
    except QuackError as exc:
        if os.path.exists(file_path):
            os.remove(file_path)
        if timed_out and exc.code == "QUERY_CANCELLED":
            return error_json_response(504, MessageCode.QUERY_TIMEOUT, "Export timed out")
        return error_json_response(exc.status_code, exc.code, str(exc))
    except BaseAPIException:
        if os.path.exists(file_path):
            os.remove(file_path)
        raise
    except duckdb.InterruptException as exc:
        if os.path.exists(file_path):
            os.remove(file_path)
        if timed_out:
            return error_json_response(
                504,
                MessageCode.QUERY_TIMEOUT,
                f"Export exceeded {timeout_s}s and was aborted",
                details={"query_id": query_id, "timeout_s": timeout_s},
            )
        return error_json_response(
            499,
            MessageCode.QUERY_CANCELLED,
            "Export cancelled",
            details={"error": str(exc)},
        )
    except Exception as exc:
        if os.path.exists(file_path):
            os.remove(file_path)
        safe_message = duckdb_error_message(exc)
        logger.error("Query export failed: %s", safe_message, exc_info=True)
        return error_json_response(
            500,
            MessageCode.OPERATION_FAILED,
            f"Export failed: {safe_message}",
        )
    finally:
        if has_quack_sheet:
            connection_registry.forget_publication(query_id)


@router.get("/api/query-results/export/{file_id}/download", tags=["Query Export"])
def download_query_export(file_id: str, filename: Optional[str] = None):
    """下载已导出的查询结果文件。

    filename(可选):前端传入的友好下载名(通常是表名),用于 Content-Disposition,
    让用户在浏览器下载里认出文件;清洗后使用,防路径穿越/头注入。缺省回退 query_export。
    """
    if not file_id or ".." in file_id or "/" in file_id:
        raise APIValidationError("Invalid file id")

    safe_name = safe_filename_base(filename) if filename else ""

    exports_dir = str(config_manager.get_exports_dir())
    for ext in _EXPORT_EXTENSIONS:
        path = os.path.join(exports_dir, f"{file_id}.{ext}")
        if os.path.isfile(path):
            return FileResponse(
                path,
                media_type=_EXPORT_MEDIA_TYPES[ext],
                filename=f"{safe_name or 'query_export'}.{ext}",
            )

    return error_json_response(
        404,
        MessageCode.RESOURCE_NOT_FOUND,
        "Export file not found",
    )


class SaveExportToPathRequest(BaseModel):
    """桌面直写:把已导出文件拷到原生存盘对话框选定的绝对路径。"""

    target_path: str


def _find_export_file(file_id: str) -> Optional[str]:
    """按 file_id 定位 exports 目录里的导出文件(与下载端点同一查找规则)。"""
    exports_dir = str(config_manager.get_exports_dir())
    for ext in _EXPORT_EXTENSIONS:
        path = os.path.join(exports_dir, f"{file_id}.{ext}")
        if os.path.isfile(path):
            return path
    return None


@router.post("/api/query-results/export/{file_id}/save-to-path", tags=["Query Export"])
async def save_query_export_to_path(file_id: str, request: SaveExportToPathRequest):
    """桌面模式专用:把已导出的查询结果文件拷贝到用户选定的本地路径。

    门控与 async-tasks 的 export-to-path 一致(ALLOW_ARBITRARY_LOCAL_PATHS=1,
    见 utils/local_export.py);Web/Docker 一律 403,浏览器场景继续用
    GET /download 流式端点。拷贝跑线程池,不阻塞事件循环。
    """
    if not desktop_local_export_enabled():
        return error_json_response(
            403,
            MessageCode.FORBIDDEN,
            "Direct local export is only available in the desktop app; "
            "use GET /api/query-results/export/{file_id}/download instead",
            details={"file_id": file_id},
        )
    if not file_id or ".." in file_id or "/" in file_id:
        raise APIValidationError("Invalid file id")
    try:
        target = validate_local_target_path(request.target_path)
        source = _find_export_file(file_id)
        if source is None:
            return error_json_response(
                404,
                MessageCode.RESOURCE_NOT_FOUND,
                "Export file not found",
                details={"file_id": file_id},
            )
        await asyncio.to_thread(shutil.copyfile, source, target)
        return create_success_response(
            data={"path": target, "size_bytes": os.path.getsize(target)},
            message_code=MessageCode.OPERATION_SUCCESS,
        )
    except ValueError as e:
        return error_json_response(
            400, MessageCode.VALIDATION_ERROR, str(e), details={"file_id": file_id}
        )
    except Exception as e:  # pylint: disable=broad-exception-caught
        logger.error("Failed to save export to local path: %s, error: %s", file_id, e)
        return error_json_response(
            500,
            MessageCode.OPERATION_FAILED,
            f"Failed to save export to local path: {str(e)}",
            details={"file_id": file_id},
        )
