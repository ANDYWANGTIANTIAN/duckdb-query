"""Read-only DuckDB SQL autocomplete router."""

import logging
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel, Field

from core.common.exceptions import BaseAPIException
from core.database.duckdb_engine import with_duckdb_connection
from core.services.sql_autocomplete_service import get_sql_autocomplete_suggestions
from utils.response_helpers import (
    MessageCode,
    create_success_response,
    error_json_response,
)

logger = logging.getLogger(__name__)
router = APIRouter()


class SQLAutocompleteRequest(BaseModel):
    """Request payload for DuckDB SQL autocomplete."""

    sql: str = Field(default="", max_length=100_000)
    cursor_offset: Optional[int] = Field(default=None, ge=0)
    limit: int = Field(default=50, ge=1, le=200)


@router.post("/api/duckdb/autocomplete", tags=["DuckDB Query"])
def autocomplete_duckdb_sql(request: SQLAutocompleteRequest):
    """Return SQL syntax and catalog-metadata completion candidates."""
    try:
        with with_duckdb_connection() as conn:
            result = get_sql_autocomplete_suggestions(
                conn,
                sql=request.sql,
                cursor_offset=request.cursor_offset,
                limit=request.limit,
            )
        return create_success_response(
            data=result,
            message_code=MessageCode.OPERATION_SUCCESS,
        )
    except BaseAPIException:
        raise
    except Exception as exc:  # pylint: disable=broad-except
        logger.error("SQL autocomplete failed: %s", exc)
        return error_json_response(
            500,
            MessageCode.OPERATION_FAILED,
            f"SQL autocomplete failed: {exc}",
        )
