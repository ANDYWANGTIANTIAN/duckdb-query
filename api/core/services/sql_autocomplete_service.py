"""Read-only DuckDB SQL autocomplete combining native syntax and catalog metadata."""

from __future__ import annotations

from dataclasses import dataclass, field
import logging
import threading
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import duckdb
import sqlglot
from sqlglot import exp

from core.common.sql_identifiers import quote_identifier
from core.database.duckdb_engine import _autoinstall_toggle_lock

logger = logging.getLogger(__name__)

_DEFAULT_RESERVED_KEYWORDS = frozenset(
    {
        "all",
        "analyse",
        "analyze",
        "and",
        "any",
        "array",
        "as",
        "asc",
        "asymmetric",
        "both",
        "case",
        "cast",
        "check",
        "collate",
        "column",
        "constraint",
        "create",
        "default",
        "deferrable",
        "desc",
        "describe",
        "distinct",
        "do",
        "else",
        "end",
        "except",
        "false",
        "fetch",
        "for",
        "foreign",
        "from",
        "grant",
        "group",
        "having",
        "in",
        "initially",
        "intersect",
        "into",
        "leading",
        "limit",
        "not",
        "null",
        "offset",
        "on",
        "only",
        "or",
        "order",
        "pivot",
        "placing",
        "primary",
        "references",
        "returning",
        "select",
        "show",
        "some",
        "summarize",
        "symmetric",
        "table",
        "then",
        "to",
        "trailing",
        "true",
        "union",
        "unique",
        "unpivot",
        "using",
        "variadic",
        "when",
        "where",
        "window",
        "with",
    }
)

_STATEMENT_START_KEYWORDS = (
    "SELECT",
    "WITH",
    "FROM",
    "DESCRIBE",
    "SUMMARIZE",
    "SHOW",
    "EXPLAIN",
    "CREATE",
    "PIVOT",
    "UNPIVOT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "COPY",
    "CALL",
)

_NON_ALIAS_SQL_KEYWORDS = frozenset(
    {
        "anti",
        "approx",
        "asof",
        "by",
        "cross",
        "except",
        "fetch",
        "for",
        "from",
        "full",
        "group",
        "having",
        "inner",
        "intersect",
        "into",
        "join",
        "left",
        "limit",
        "lock",
        "natural",
        "offset",
        "on",
        "order",
        "outer",
        "pivot",
        "positional",
        "qualify",
        "returning",
        "right",
        "select",
        "semi",
        "set",
        "union",
        "unpivot",
        "using",
        "values",
        "where",
        "window",
        "with",
    }
)

_COLUMN_CLAUSE_KEYWORDS = frozenset(
    {
        "all",
        "and",
        "between",
        "by",
        "case",
        "distinct",
        "else",
        "filter",
        "having",
        "ilike",
        "in",
        "is",
        "like",
        "not",
        "on",
        "or",
        "over",
        "partition",
        "qualify",
        "returning",
        "select",
        "set",
        "similar",
        "then",
        "when",
        "where",
    }
)

_TABLE_CLAUSE_KEYWORDS = frozenset(
    {
        "describe",
        "from",
        "into",
        "join",
        "pivot",
        "summarize",
        "table",
        "unpivot",
        "update",
    }
)

_CLAUSE_STOP_KEYWORDS = frozenset(
    {
        "asof",
        "cross",
        "except",
        "fetch",
        "for",
        "from",
        "full",
        "group",
        "having",
        "inner",
        "intersect",
        "into",
        "join",
        "left",
        "limit",
        "natural",
        "offset",
        "on",
        "order",
        "outer",
        "pivot",
        "positional",
        "qualify",
        "returning",
        "right",
        "select",
        "semi",
        "anti",
        "set",
        "union",
        "unpivot",
        "using",
        "values",
        "where",
        "window",
        "with",
    }
)

_EXPRESSION_PREFIX_OPS = frozenset({"(", ",", "=", "!=", "<>", "<", "<=", ">", ">=", "+", "-", "*", "/", "||", "::"})
_SUPPRESSED_SUGGESTION_TYPES = frozenset({"file_name", "directory"})
_IDENTIFIER_TYPES = frozenset({"table", "view", "column", "schema", "catalog", "cte"})
_MAX_METADATA_COLUMNS_PREVIEW = 50
_RESERVED_CACHE_LOCK = threading.Lock()
_CACHED_RESERVED_KEYWORDS: Optional[frozenset[str]] = None
_CACHED_ALL_KEYWORDS: Optional[Tuple[str, ...]] = None


@dataclass(frozen=True)
class ColumnMetadata:
    """Column metadata read from DuckDB catalog or inferred from a CTE."""

    name: str
    data_type: str = ""


@dataclass(frozen=True)
class TableMetadata:
    """Table, view, or CTE metadata for autocomplete enrichment."""

    schema_name: str
    table_name: str
    object_type: str
    columns: Tuple[ColumnMetadata, ...] = field(default_factory=tuple)

    def columns_preview(self) -> List[Dict[str, str]]:
        return [
            {"name": col.name, "type": col.data_type}
            for col in self.columns[:_MAX_METADATA_COLUMNS_PREVIEW]
        ]

    def summary_detail(self) -> str:
        if self.object_type == "cte":
            if self.columns:
                return f"CTE ({len(self.columns)} cols)"
            return "CTE"
        return f"{self.object_type} ({len(self.columns)} cols)"


@dataclass
class SessionCatalogMetadata:
    """In-session tables, views, schemas, and column lookups."""

    tables: List[TableMetadata] = field(default_factory=list)
    by_schema_table: Dict[Tuple[str, str], TableMetadata] = field(default_factory=dict)
    by_name: Dict[str, TableMetadata] = field(default_factory=dict)
    schemas: List[str] = field(default_factory=list)
    columns_by_name: Dict[str, List[Tuple[str, ColumnMetadata]]] = field(default_factory=dict)


@dataclass(frozen=True)
class TableReference:
    """Parsed table/CTE reference and optional alias inside a SQL statement."""

    schema_name: Optional[str]
    table_name: str
    alias: Optional[str] = None


@dataclass(frozen=True)
class SqlToken:
    """Lightweight SQL token preserving original offsets."""

    kind: str  # word, quoted_word, string, op, punct
    text: str
    value: str
    start: int
    end: int


@dataclass(frozen=True)
class CursorContext:
    """Parsed cursor state inside the active SQL statement."""

    stmt_text: str
    stmt_start_char: int
    stmt_prefix: str
    in_string_or_comment: bool
    qualifiers: Tuple[str, ...]
    partial: str
    quoted_partial: bool
    replace_start_utf16: int
    clause_kind: str  # statement_start, table, column, dotted, general


def utf16_length(text: str) -> int:
    """Return length of string in UTF-16 code units (matching JS/Monaco)."""
    return len(text.encode("utf-16-le")) // 2


def utf16_offset_to_char_index(text: str, utf16_offset: Optional[int]) -> Tuple[int, int]:
    """Convert a 0-based UTF-16 offset to a valid Python str index and clamped offset."""
    total_utf16 = utf16_length(text)
    if utf16_offset is None or utf16_offset >= total_utf16:
        return len(text), total_utf16
    if utf16_offset <= 0:
        return 0, 0

    accumulated = 0
    for index, char in enumerate(text):
        units = 2 if ord(char) >= 0x10000 else 1
        if accumulated + units > utf16_offset:
            return index, accumulated
        accumulated += units
        if accumulated == utf16_offset:
            return index + 1, accumulated
    return len(text), total_utf16


def utf8_byte_offset_to_utf16(text: str, utf8_offset: int) -> int:
    """Convert DuckDB's UTF-8 byte offset within ``text`` into a UTF-16 offset."""
    if utf8_offset <= 0:
        return 0
    encoded = text.encode("utf-8")
    pos = min(utf8_offset, len(encoded))
    while pos > 0:
        try:
            prefix = encoded[:pos].decode("utf-8")
            return utf16_length(prefix)
        except UnicodeDecodeError:
            pos -= 1
    return 0


def _load_keyword_sets(connection: Any) -> Tuple[frozenset[str], Tuple[str, ...]]:
    """Load reserved and full DuckDB keyword lists once per process."""
    global _CACHED_RESERVED_KEYWORDS, _CACHED_ALL_KEYWORDS  # pylint: disable=global-statement
    with _RESERVED_CACHE_LOCK:
        if _CACHED_RESERVED_KEYWORDS is not None and _CACHED_ALL_KEYWORDS is not None:
            return _CACHED_RESERVED_KEYWORDS, _CACHED_ALL_KEYWORDS

    reserved = set(_DEFAULT_RESERVED_KEYWORDS)
    all_keywords: List[str] = sorted(_DEFAULT_RESERVED_KEYWORDS)
    try:
        rows = connection.execute(
            "SELECT keyword_name, keyword_category FROM duckdb_keywords()"
        ).fetchall()
        fetched_all: List[str] = []
        for name, category in rows:
            kw_str = str(name or "").strip()
            if not kw_str:
                continue
            fetched_all.append(kw_str.upper())
            if str(category or "").lower() == "reserved":
                reserved.add(kw_str.lower())
        if fetched_all:
            all_keywords = sorted(set(fetched_all))
    except Exception as exc:  # pylint: disable=broad-except
        logger.debug("Falling back to static DuckDB reserved keywords: %s", exc)

    frozen_reserved = frozenset(reserved)
    tuple_all = tuple(all_keywords)
    with _RESERVED_CACHE_LOCK:
        _CACHED_RESERVED_KEYWORDS = frozen_reserved
        _CACHED_ALL_KEYWORDS = tuple_all
    return frozen_reserved, tuple_all


def _is_safe_unquoted_identifier(name: str, reserved_keywords: frozenset[str]) -> bool:
    """Return True when ``name`` is valid in DuckDB SQL without double quotes."""
    if not name:
        return False
    first = name[0]
    if not (first == "_" or first.isalpha()):
        return False
    if not all(ch == "_" or ch.isalnum() for ch in name[1:]):
        return False
    return name.lower() not in reserved_keywords


def _format_identifier_suggestion(
    raw_name: str,
    *,
    quoted_partial: bool,
    reserved_keywords: frozenset[str],
) -> str:
    """Format an identifier for insertion matching user quote state."""
    if quoted_partial or not _is_safe_unquoted_identifier(raw_name, reserved_keywords):
        return quote_identifier(raw_name)
    return raw_name


def _unquote_identifier(token: str) -> str:
    """Strip surrounding SQL double quotes and unescape doubled quotes."""
    stripped = token.strip()
    if len(stripped) >= 2 and stripped.startswith('"') and stripped.endswith('"'):
        return stripped[1:-1].replace('""', '"')
    return stripped


def ensure_autocomplete_loaded(connection: Any) -> bool:
    """Load DuckDB's autocomplete extension offline-only without network access.

    Checks ``duckdb_extensions()`` first; if not loaded, attempts ``LOAD autocomplete``
    under ``autoinstall_known_extensions=false``. Never triggers ``INSTALL`` or network IO.
    """
    try:
        row = connection.execute(
            "SELECT installed, loaded FROM duckdb_extensions() "
            "WHERE lower(extension_name) = 'autocomplete'"
        ).fetchone()
    except Exception as exc:  # pylint: disable=broad-except
        logger.debug("Failed to inspect DuckDB autocomplete extension status: %s", exc)
        return False

    if row and bool(row[1]):
        return True
    if not row or not bool(row[0]):
        return False

    with _autoinstall_toggle_lock:
        previous_autoinstall = True
        try:
            setting_row = connection.execute(
                "SELECT current_setting('autoinstall_known_extensions')"
            ).fetchone()
            if setting_row:
                previous_autoinstall = bool(setting_row[0])
        except Exception:  # pylint: disable=broad-except
            previous_autoinstall = True

        try:
            connection.execute("SET autoinstall_known_extensions=false")
            connection.execute("LOAD autocomplete")
            return True
        except Exception as exc:  # pylint: disable=broad-except
            logger.debug(
                "DuckDB autocomplete extension is not available locally: %s", exc
            )
            return False
        finally:
            try:
                connection.execute(
                    f"SET autoinstall_known_extensions={'true' if previous_autoinstall else 'false'}"
                )
            except Exception as restore_exc:  # pylint: disable=broad-except
                logger.warning(
                    "Failed to restore autoinstall_known_extensions setting: %s",
                    restore_exc,
                )


def load_session_catalog_metadata(connection: Any) -> SessionCatalogMetadata:
    """Read local tables, views, and column types without scanning row data."""
    catalog = SessionCatalogMetadata()
    columns_map: Dict[Tuple[str, str], List[ColumnMetadata]] = {}

    try:
        col_rows = connection.execute(
            "SELECT schema_name, table_name, column_name, data_type "
            "FROM duckdb_columns() "
            "WHERE database_name = current_database() AND NOT internal "
            "ORDER BY schema_name, table_name, column_index"
        ).fetchall()
        for schema_name, table_name, column_name, data_type in col_rows:
            key = (str(schema_name).lower(), str(table_name).lower())
            columns_map.setdefault(key, []).append(
                ColumnMetadata(name=str(column_name), data_type=str(data_type))
            )
    except Exception as exc:  # pylint: disable=broad-except
        logger.debug("Failed to read duckdb_columns() metadata: %s", exc)

    table_specs: List[Tuple[str, str, str]] = []
    try:
        for schema_name, table_name in connection.execute(
            "SELECT schema_name, table_name FROM duckdb_tables() "
            "WHERE database_name = current_database() AND NOT internal "
            "ORDER BY schema_name, table_name"
        ).fetchall():
            table_specs.append((str(schema_name), str(table_name), "table"))
    except Exception as exc:  # pylint: disable=broad-except
        logger.debug("Failed to read duckdb_tables() metadata: %s", exc)

    try:
        for schema_name, view_name in connection.execute(
            "SELECT schema_name, view_name FROM duckdb_views() "
            "WHERE database_name = current_database() AND NOT internal "
            "ORDER BY schema_name, view_name"
        ).fetchall():
            table_specs.append((str(schema_name), str(view_name), "view"))
    except Exception as exc:  # pylint: disable=broad-except
        logger.debug("Failed to read duckdb_views() metadata: %s", exc)

    seen_schemas = set()
    for schema_name, table_name, object_type in table_specs:
        key = (schema_name.lower(), table_name.lower())
        cols = tuple(columns_map.get(key, ()))
        meta = TableMetadata(
            schema_name=schema_name,
            table_name=table_name,
            object_type=object_type,
            columns=cols,
        )
        catalog.tables.append(meta)
        catalog.by_schema_table[key] = meta
        existing = catalog.by_name.get(table_name.lower())
        if existing is None or (
            existing.schema_name.lower() != "main" and schema_name.lower() == "main"
        ):
            catalog.by_name[table_name.lower()] = meta
        if schema_name.lower() not in seen_schemas:
            seen_schemas.add(schema_name.lower())
            catalog.schemas.append(schema_name)
        for col in cols:
            catalog.columns_by_name.setdefault(col.name.lower(), []).append(
                (table_name, col)
            )

    return catalog


def _scan_statement_slice(sql: str, cursor_char_index: int) -> Tuple[str, int, str, bool]:
    """Return ``(stmt_text, stmt_start_char, stmt_prefix, in_string_or_comment)``."""
    length = len(sql)
    index = 0
    stmt_start = 0
    stmt_end: Optional[int] = None
    in_single = False
    in_double = False
    in_line_comment = False
    block_depth = 0
    cursor_in_literal_or_comment = False

    while index < length:
        if index == cursor_char_index:
            cursor_in_literal_or_comment = in_single or in_line_comment or block_depth > 0

        ch = sql[index]
        nxt = sql[index + 1] if index + 1 < length else ""

        if in_line_comment:
            if ch == "\n":
                in_line_comment = False
            index += 1
            continue

        if block_depth > 0:
            if ch == "/" and nxt == "*":
                block_depth += 1
                index += 2
                continue
            if ch == "*" and nxt == "/":
                block_depth -= 1
                index += 2
                continue
            index += 1
            continue

        if in_single:
            if ch == "'" and nxt == "'":
                index += 2
                continue
            if ch == "'":
                in_single = False
            index += 1
            continue

        if in_double:
            if ch == '"' and nxt == '"':
                index += 2
                continue
            if ch == '"':
                in_double = False
            index += 1
            continue

        if ch == "-" and nxt == "-":
            in_line_comment = True
            index += 2
            continue
        if ch == "/" and nxt == "*":
            block_depth = 1
            index += 2
            continue
        if ch == "'":
            in_single = True
            index += 1
            continue
        if ch == '"':
            in_double = True
            index += 1
            continue

        if ch == ";":
            if index < cursor_char_index:
                stmt_start = index + 1
            elif stmt_end is None:
                stmt_end = index
                break
        index += 1

    if cursor_char_index >= length:
        cursor_in_literal_or_comment = in_single or in_line_comment or block_depth > 0

    resolved_end = stmt_end if stmt_end is not None else length
    stmt_text = sql[stmt_start:resolved_end]
    stmt_prefix = sql[stmt_start:cursor_char_index]
    return stmt_text, stmt_start, stmt_prefix, cursor_in_literal_or_comment


def _tokenize_sql(sql: str) -> List[SqlToken]:
    """Tokenize SQL into words, quoted identifiers, strings, and punctuation."""
    tokens: List[SqlToken] = []
    length = len(sql)
    index = 0

    while index < length:
        ch = sql[index]
        nxt = sql[index + 1] if index + 1 < length else ""

        if ch.isspace():
            index += 1
            continue

        if ch == "-" and nxt == "-":
            index += 2
            while index < length and sql[index] != "\n":
                index += 1
            continue

        if ch == "/" and nxt == "*":
            depth = 1
            index += 2
            while index < length and depth > 0:
                if sql[index] == "/" and index + 1 < length and sql[index + 1] == "*":
                    depth += 1
                    index += 2
                elif sql[index] == "*" and index + 1 < length and sql[index + 1] == "/":
                    depth -= 1
                    index += 2
                else:
                    index += 1
            continue

        if ch == "'":
            start = index
            index += 1
            while index < length:
                if sql[index] == "'" and index + 1 < length and sql[index + 1] == "'":
                    index += 2
                    continue
                if sql[index] == "'":
                    index += 1
                    break
                index += 1
            tokens.append(SqlToken("string", sql[start:index], "", start, index))
            continue

        if ch == '"':
            start = index
            index += 1
            chars: List[str] = []
            while index < length:
                if sql[index] == '"' and index + 1 < length and sql[index + 1] == '"':
                    chars.append('"')
                    index += 2
                    continue
                if sql[index] == '"':
                    index += 1
                    break
                chars.append(sql[index])
                index += 1
            tokens.append(SqlToken("quoted_word", sql[start:index], "".join(chars), start, index))
            continue

        if ch == "_" or ch.isalpha() or ch.isdigit():
            start = index
            index += 1
            while index < length and (sql[index] == "_" or sql[index].isalnum() or sql[index] == "$"):
                index += 1
            word = sql[start:index]
            tokens.append(SqlToken("word", word, word, start, index))
            continue

        two_char = ch + nxt
        if two_char in ("!=", "<>", "<=", ">=", "||", "::"):
            tokens.append(SqlToken("op", two_char, two_char, index, index + 2))
            index += 2
            continue

        kind = "punct" if ch in (".", ",", ";", "(", ")") else "op"
        tokens.append(SqlToken(kind, ch, ch, index, index + 1))
        index += 1

    return tokens


def _extract_trailing_identifier_chain(
    stmt_prefix: str,
    stmt_start_utf16: int,
) -> Tuple[Tuple[str, ...], str, bool, int, str]:
    """Parse trailing ``[q1.[q2.]]partial`` before cursor and return replace start."""
    length = len(stmt_prefix)
    pos = length

    # Detect unclosed quoted partial e.g. `..."col`
    quoted_partial = False
    partial = ""
    partial_start = pos

    in_unclosed_quote = False
    scan_i = 0
    quote_start = -1
    in_single = False
    in_line_comment = False
    block_depth = 0
    while scan_i < length:
        c = stmt_prefix[scan_i]
        nxt = stmt_prefix[scan_i + 1] if scan_i + 1 < length else ""
        if in_line_comment:
            if c == "\n":
                in_line_comment = False
            scan_i += 1
            continue
        if block_depth > 0:
            if c == "/" and nxt == "*":
                block_depth += 1
                scan_i += 2
                continue
            if c == "*" and nxt == "/":
                block_depth -= 1
                scan_i += 2
                continue
            scan_i += 1
            continue
        if not in_single and not in_unclosed_quote:
            if c == "-" and nxt == "-":
                in_line_comment = True
                scan_i += 2
                continue
            if c == "/" and nxt == "*":
                block_depth = 1
                scan_i += 2
                continue
        if not in_unclosed_quote and c == "'":
            if in_single and nxt == "'":
                scan_i += 2
                continue
            in_single = not in_single
        elif not in_single and c == '"':
            if in_unclosed_quote and nxt == '"':
                scan_i += 2
                continue
            if in_unclosed_quote:
                in_unclosed_quote = False
                quote_start = -1
            else:
                in_unclosed_quote = True
                quote_start = scan_i
        scan_i += 1

    if in_unclosed_quote and quote_start >= 0:
        quoted_partial = True
        partial_start = quote_start
        partial = stmt_prefix[quote_start + 1 :].replace('""', '"')
        pos = quote_start
    else:
        while pos > 0 and (stmt_prefix[pos - 1] == "_" or stmt_prefix[pos - 1].isalnum() or stmt_prefix[pos - 1] == "$"):
            pos -= 1
        partial_start = pos
        partial = stmt_prefix[partial_start:length]

    qualifiers: List[str] = []
    scan_pos = pos
    while scan_pos > 0 and stmt_prefix[scan_pos - 1] == ".":
        dot_pos = scan_pos - 1
        qual_end = dot_pos
        if qual_end > 0 and stmt_prefix[qual_end - 1] == '"':
            q_start = qual_end - 2
            while q_start >= 0:
                if stmt_prefix[q_start] == '"':
                    if q_start > 0 and stmt_prefix[q_start - 1] == '"':
                        q_start -= 2
                        continue
                    break
                q_start -= 1
            if q_start >= 0 and stmt_prefix[q_start] == '"':
                qualifiers.append(stmt_prefix[q_start + 1 : qual_end - 1].replace('""', '"'))
                scan_pos = q_start
                continue
        q_start = qual_end
        while q_start > 0 and (
            stmt_prefix[q_start - 1] == "_" or stmt_prefix[q_start - 1].isalnum() or stmt_prefix[q_start - 1] == "$"
        ):
            q_start -= 1
        if q_start < qual_end:
            qualifiers.append(stmt_prefix[q_start:qual_end])
            scan_pos = q_start
        else:
            break

    qualifiers.reverse()
    replace_start_utf16 = stmt_start_utf16 + utf16_length(stmt_prefix[:partial_start])
    prefix_before_chain = stmt_prefix[:scan_pos]
    return tuple(qualifiers), partial, quoted_partial, replace_start_utf16, prefix_before_chain


def _classify_clause(prefix_before_chain: str, qualifiers: Sequence[str]) -> str:
    """Classify expected completion category from preceding SQL tokens."""
    if qualifiers:
        return "dotted"

    tokens = _tokenize_sql(prefix_before_chain)
    if not tokens:
        return "statement_start"

    last = tokens[-1]
    if last.kind == "word":
        upper = last.value.lower()
        if upper == "as":
            return "general"
        if upper in _TABLE_CLAUSE_KEYWORDS:
            return "table"
        if upper in _COLUMN_CLAUSE_KEYWORDS:
            return "column"

    if last.text == ",":
        for token in reversed(tokens[:-1]):
            if token.kind == "word":
                low = token.value.lower()
                if low in ("from", "join"):
                    return "table"
                if low in ("select", "by", "returning", "set"):
                    return "column"
                if low in _CLAUSE_STOP_KEYWORDS:
                    break
        return "column"

    if last.text in _EXPRESSION_PREFIX_OPS:
        return "column"

    return "general"


def _analyze_cursor(sql: str, cursor_char_index: int) -> CursorContext:
    """Build statement-scoped cursor context for SQL completion."""
    stmt_text, stmt_start_char, stmt_prefix, in_literal_or_comment = _scan_statement_slice(
        sql, cursor_char_index
    )
    stmt_start_utf16 = utf16_length(sql[:stmt_start_char])
    if in_literal_or_comment:
        return CursorContext(
            stmt_text=stmt_text,
            stmt_start_char=stmt_start_char,
            stmt_prefix=stmt_prefix,
            in_string_or_comment=True,
            qualifiers=(),
            partial="",
            quoted_partial=False,
            replace_start_utf16=stmt_start_utf16 + utf16_length(stmt_prefix),
            clause_kind="general",
        )

    qualifiers, partial, quoted_partial, replace_start_utf16, prefix_before_chain = (
        _extract_trailing_identifier_chain(stmt_prefix, stmt_start_utf16)
    )
    clause_kind = _classify_clause(prefix_before_chain, qualifiers)
    return CursorContext(
        stmt_text=stmt_text,
        stmt_start_char=stmt_start_char,
        stmt_prefix=stmt_prefix,
        in_string_or_comment=False,
        qualifiers=qualifiers,
        partial=partial,
        quoted_partial=quoted_partial,
        replace_start_utf16=replace_start_utf16,
        clause_kind=clause_kind,
    )


def _infer_projection_columns(
    tokens: Sequence[SqlToken],
    catalog: SessionCatalogMetadata,
) -> List[ColumnMetadata]:
    """Infer simple projected column names from a CTE body's SELECT list."""
    select_idx = next(
        (i for i, tok in enumerate(tokens) if tok.kind == "word" and tok.value.lower() == "select"),
        None,
    )
    if select_idx is None:
        return []

    depth = 0
    from_idx = None
    for idx in range(select_idx + 1, len(tokens)):
        tok = tokens[idx]
        if tok.text == "(":
            depth += 1
        elif tok.text == ")":
            depth = max(0, depth - 1)
        elif depth == 0 and tok.kind == "word" and tok.value.lower() in (
            "from",
            "where",
            "union",
            "intersect",
            "except",
        ):
            from_idx = idx
            break

    select_tokens = tokens[select_idx + 1 : from_idx if from_idx is not None else len(tokens)]
    items: List[List[SqlToken]] = []
    current: List[SqlToken] = []
    depth = 0
    for tok in select_tokens:
        if tok.text == "(":
            depth += 1
        elif tok.text == ")":
            depth = max(0, depth - 1)
        elif tok.text == "," and depth == 0:
            if current:
                items.append(current)
                current = []
            continue
        current.append(tok)
    if current:
        items.append(current)

    if len(items) == 1 and len(items[0]) == 1 and items[0][0].text == "*":
        inner_refs = _extract_table_refs_from_tokens(tokens[from_idx or len(tokens) :])
        if len(inner_refs) == 1:
            ref = inner_refs[0]
            meta = _resolve_table_meta(ref, catalog, {})
            if meta is not None:
                return list(meta.columns)

    inferred: List[ColumnMetadata] = []
    for expr_tokens in items:
        if not expr_tokens:
            continue
        if len(expr_tokens) >= 3 and expr_tokens[-2].kind == "word" and expr_tokens[-2].value.lower() == "as":
            alias_tok = expr_tokens[-1]
            if alias_tok.kind in ("word", "quoted_word"):
                inferred.append(ColumnMetadata(name=alias_tok.value))
                continue
        if len(expr_tokens) == 1 and expr_tokens[0].kind in ("word", "quoted_word"):
            inferred.append(ColumnMetadata(name=expr_tokens[0].value))
            continue
        if (
            len(expr_tokens) == 3
            and expr_tokens[1].text == "."
            and expr_tokens[2].kind in ("word", "quoted_word")
        ):
            inferred.append(ColumnMetadata(name=expr_tokens[2].value))
    return inferred


def _extract_ctes(statement: str, catalog: SessionCatalogMetadata) -> Dict[str, TableMetadata]:
    """Extract CTE definitions from ``WITH ...`` even when trailing SQL is incomplete."""
    ctes: Dict[str, TableMetadata] = {}
    tokens = _tokenize_sql(statement)
    if not tokens or tokens[0].kind != "word" or tokens[0].value.lower() != "with":
        return ctes

    idx = 1
    if idx < len(tokens) and tokens[idx].kind == "word" and tokens[idx].value.lower() == "recursive":
        idx += 1

    while idx < len(tokens):
        name_tok = tokens[idx]
        if name_tok.kind not in ("word", "quoted_word"):
            break
        cte_name = name_tok.value
        idx += 1

        explicit_cols: List[ColumnMetadata] = []
        if idx < len(tokens) and tokens[idx].text == "(":
            idx += 1
            while idx < len(tokens) and tokens[idx].text != ")":
                if tokens[idx].kind in ("word", "quoted_word"):
                    explicit_cols.append(ColumnMetadata(name=tokens[idx].value))
                idx += 1
            if idx < len(tokens) and tokens[idx].text == ")":
                idx += 1

        while idx < len(tokens) and tokens[idx].kind == "word" and tokens[idx].value.lower() in (
            "using",
            "key",
        ):
            idx += 1
            if idx < len(tokens) and tokens[idx].text == "(":
                depth = 1
                idx += 1
                while idx < len(tokens) and depth > 0:
                    if tokens[idx].text == "(":
                        depth += 1
                    elif tokens[idx].text == ")":
                        depth -= 1
                    idx += 1

        if idx >= len(tokens) or tokens[idx].kind != "word" or tokens[idx].value.lower() != "as":
            break
        idx += 1

        while idx < len(tokens) and tokens[idx].kind == "word" and tokens[idx].value.lower() in (
            "not",
            "materialized",
        ):
            idx += 1

        if idx >= len(tokens) or tokens[idx].text != "(":
            break

        body_start = idx + 1
        depth = 1
        idx += 1
        while idx < len(tokens) and depth > 0:
            if tokens[idx].text == "(":
                depth += 1
            elif tokens[idx].text == ")":
                depth -= 1
            idx += 1
        body_end = idx - 1 if depth == 0 else idx
        body_tokens = tokens[body_start:body_end]

        inferred_cols = explicit_cols or _infer_projection_columns(body_tokens, catalog)
        ctes[cte_name.lower()] = TableMetadata(
            schema_name="",
            table_name=cte_name,
            object_type="cte",
            columns=tuple(inferred_cols),
        )

        if idx < len(tokens) and tokens[idx].text == ",":
            idx += 1
            continue
        break

    return ctes


def _parse_single_table_item(tokens: Sequence[SqlToken], start: int) -> Tuple[Optional[TableReference], int]:
    """Parse ``[schema.]table [[AS] alias]`` starting at ``start``."""
    idx = start
    if idx >= len(tokens):
        return None, idx
    if tokens[idx].kind not in ("word", "quoted_word"):
        return None, idx

    # Skip table functions like read_csv(...) or sql_auto_complete(...)
    if idx + 1 < len(tokens) and tokens[idx + 1].text == "(":
        return None, idx + 1

    first = tokens[idx]
    idx += 1
    schema_name: Optional[str] = None
    table_name = first.value

    if idx + 1 < len(tokens) and tokens[idx].text == "." and tokens[idx + 1].kind in ("word", "quoted_word"):
        if idx + 2 < len(tokens) and tokens[idx + 2].text == "(":
            return None, idx + 2
        schema_name = first.value
        table_name = tokens[idx + 1].value
        idx += 2

    alias: Optional[str] = None
    if idx < len(tokens) and tokens[idx].kind == "word" and tokens[idx].value.lower() == "as":
        if idx + 1 < len(tokens) and tokens[idx + 1].kind in ("word", "quoted_word"):
            alias = tokens[idx + 1].value
            idx += 2
    elif idx < len(tokens) and tokens[idx].kind in ("word", "quoted_word"):
        cand = tokens[idx]
        if cand.kind == "quoted_word" or cand.value.lower() not in _NON_ALIAS_SQL_KEYWORDS:
            alias = cand.value
            idx += 1

    return TableReference(schema_name=schema_name, table_name=table_name, alias=alias), idx


def _extract_table_refs_from_tokens(tokens: Sequence[SqlToken]) -> List[TableReference]:
    """Extract table references and aliases across partial or complete SQL tokens."""
    refs: List[TableReference] = []
    idx = 0
    in_from_list = False
    from_depth = 0
    depth = 0

    while idx < len(tokens):
        tok = tokens[idx]
        if tok.text == "(":
            depth += 1
            idx += 1
            continue
        if tok.text == ")":
            depth = max(0, depth - 1)
            if in_from_list and depth < from_depth:
                in_from_list = False
            idx += 1
            continue

        if tok.kind == "word":
            low = tok.value.lower()
            if low in ("from", "join"):
                in_from_list = True
                from_depth = depth
                ref, next_idx = _parse_single_table_item(tokens, idx + 1)
                if ref is not None:
                    refs.append(ref)
                idx = max(idx + 1, next_idx)
                continue
            if low in ("update", "into", "describe", "summarize", "table"):
                in_from_list = False
                ref, next_idx = _parse_single_table_item(tokens, idx + 1)
                if ref is not None:
                    refs.append(ref)
                idx = max(idx + 1, next_idx)
                continue
            if in_from_list and depth == from_depth and low in _CLAUSE_STOP_KEYWORDS:
                in_from_list = False
        elif in_from_list and depth == from_depth and tok.text == ",":
            ref, next_idx = _parse_single_table_item(tokens, idx + 1)
            if ref is not None:
                refs.append(ref)
            idx = max(idx + 1, next_idx)
            continue

        idx += 1

    return refs


def _extract_table_references(statement: str) -> Tuple[List[TableReference], Dict[str, TableReference]]:
    """Extract all table references and alias mappings from ``statement``."""
    refs: List[TableReference] = []
    alias_map: Dict[str, TableReference] = {}

    try:
        tree = sqlglot.parse_one(statement, read="duckdb")
        if tree is not None:
            for table_node in tree.find_all(exp.Table):
                t_name = str(table_node.name or "").strip()
                if not t_name:
                    continue
                schema_name = str(table_node.db or "").strip() or None
                alias_name = str(table_node.alias or "").strip() or None
                ref = TableReference(schema_name=schema_name, table_name=t_name, alias=alias_name)
                refs.append(ref)
                if alias_name:
                    alias_map[alias_name.lower()] = ref
    except Exception:  # pylint: disable=broad-except
        pass

    token_refs = _extract_table_refs_from_tokens(_tokenize_sql(statement))
    seen = {(r.schema_name or "", r.table_name.lower(), (r.alias or "").lower()) for r in refs}
    for ref in token_refs:
        key = (ref.schema_name or "", ref.table_name.lower(), (ref.alias or "").lower())
        if key not in seen:
            refs.append(ref)
            seen.add(key)
        if ref.alias and ref.alias.lower() not in alias_map:
            alias_map[ref.alias.lower()] = ref

    return refs, alias_map


def _resolve_table_meta(
    ref: TableReference,
    catalog: SessionCatalogMetadata,
    ctes: Dict[str, TableMetadata],
) -> Optional[TableMetadata]:
    """Resolve a ``TableReference`` against CTEs first, then session catalog."""
    if not ref.schema_name and ref.table_name.lower() in ctes:
        return ctes[ref.table_name.lower()]
    if ref.schema_name:
        return catalog.by_schema_table.get((ref.schema_name.lower(), ref.table_name.lower()))
    return catalog.by_name.get(ref.table_name.lower())


def _resolve_dotted_target(
    qualifiers: Sequence[str],
    catalog: SessionCatalogMetadata,
    ctes: Dict[str, TableMetadata],
    alias_map: Dict[str, TableReference],
) -> Tuple[Optional[TableMetadata], Optional[str]]:
    """Resolve ``qualifiers`` (e.g. ``('v',)`` or ``('main', 'tbl')``) to table or schema."""
    if len(qualifiers) == 1:
        q_low = qualifiers[0].lower()
        if q_low in alias_map:
            meta = _resolve_table_meta(alias_map[q_low], catalog, ctes)
            if meta is not None:
                return meta, None
        if q_low in ctes:
            return ctes[q_low], None
        if q_low in catalog.by_name:
            return catalog.by_name[q_low], None
        for schema_name in catalog.schemas:
            if schema_name.lower() == q_low:
                return None, schema_name
        return None, None

    schema_q = qualifiers[-2].lower()
    table_q = qualifiers[-1].lower()
    return catalog.by_schema_table.get((schema_q, table_q)), None


def _query_native_autocomplete(
    connection: Any,
    stmt_prefix: str,
    fetch_limit: int,
) -> List[Tuple[str, int, Optional[str], Optional[int], str]]:
    """Call DuckDB's parameterized ``sql_auto_complete(?)`` safely without file listing."""
    sql_named = (
        "SELECT * FROM sql_auto_complete(?, "
        "max_suggestion_count := ?, "
        "max_file_suggestion_count := 0)"
    )
    try:
        cursor = connection.execute(sql_named, [stmt_prefix, fetch_limit])
    except duckdb.Error:
        cursor = connection.execute(
            "SELECT * FROM sql_auto_complete(?) LIMIT ?",
            [stmt_prefix, fetch_limit],
        )

    col_names = [str(desc[0]).lower() for desc in (cursor.description or ())]
    rows = cursor.fetchall()
    parsed: List[Tuple[str, int, Optional[str], Optional[int], str]] = []
    idx_suggestion = col_names.index("suggestion") if "suggestion" in col_names else 0
    idx_start = col_names.index("suggestion_start") if "suggestion_start" in col_names else 1
    idx_type = col_names.index("suggestion_type") if "suggestion_type" in col_names else None
    idx_score = col_names.index("suggestion_score") if "suggestion_score" in col_names else None
    idx_extra = col_names.index("extra_char") if "extra_char" in col_names else None

    for row in rows:
        raw_suggestion = str(row[idx_suggestion] or "")
        raw_start = int(row[idx_start] or 0)
        s_type = str(row[idx_type]).lower() if idx_type is not None and row[idx_type] is not None else None
        score = int(row[idx_score]) if idx_score is not None and row[idx_score] is not None else None
        extra_char = str(row[idx_extra]) if idx_extra is not None and row[idx_extra] is not None else ""
        parsed.append((raw_suggestion, raw_start, s_type, score, extra_char))
    return parsed


def _normalize_native_row(
    raw_suggestion: str,
    raw_start: int,
    suggestion_type: Optional[str],
    score: Optional[int],
    extra_char: str,
    *,
    ctx: CursorContext,
    stmt_start_utf16: int,
    reserved_keywords: frozenset[str],
) -> Optional[Dict[str, Any]]:
    """Convert one DuckDB ``sql_auto_complete`` row into normalized UTF-16 API item."""
    if suggestion_type in _SUPPRESSED_SUGGESTION_TYPES:
        return None
    if not raw_suggestion.strip():
        return None

    start_utf16 = stmt_start_utf16 + utf8_byte_offset_to_utf16(ctx.stmt_prefix, raw_start)
    cleaned = raw_suggestion
    resolved_extra = extra_char

    if resolved_extra and cleaned.endswith(resolved_extra) and len(cleaned) > len(resolved_extra):
        cleaned = cleaned[: -len(resolved_extra)]
    elif not resolved_extra and suggestion_type == "keyword" and cleaned.endswith(" "):
        cleaned = cleaned.rstrip(" ")
        resolved_extra = " "

    cleaned = cleaned.strip()
    if not cleaned:
        return None

    if ctx.quoted_partial:
        if suggestion_type in ("keyword", "scalar_function", "table_function"):
            return None
        if suggestion_type is None and not any(
            ch == "_" or ch.isalnum() for ch in cleaned.strip('"')
        ):
            return None

    typed_fragment = ""
    if raw_start <= len(ctx.stmt_prefix.encode("utf-8")):
        try:
            typed_fragment = ctx.stmt_prefix.encode("utf-8")[raw_start:].decode("utf-8", errors="ignore")
        except Exception:  # pylint: disable=broad-except
            typed_fragment = ""
    user_quoted = ctx.quoted_partial or typed_fragment.lstrip().startswith('"')

    if suggestion_type in _IDENTIFIER_TYPES or suggestion_type is None:
        if ctx.quoted_partial:
            if cleaned.endswith('"') and not cleaned.startswith('"'):
                cleaned = quote_identifier(cleaned[:-1].replace('""', '"'))
                start_utf16 = ctx.replace_start_utf16
            elif not (cleaned.startswith('"') and cleaned.endswith('"')):
                cleaned = quote_identifier(cleaned)
                start_utf16 = ctx.replace_start_utf16
            elif start_utf16 > ctx.replace_start_utf16:
                start_utf16 = ctx.replace_start_utf16
        elif cleaned.startswith('"') and cleaned.endswith('"'):
            unquoted = _unquote_identifier(cleaned)
            if not user_quoted and _is_safe_unquoted_identifier(unquoted, reserved_keywords):
                cleaned = unquoted

    if suggestion_type == "keyword":
        cleaned = cleaned.upper()

    return {
        "suggestion": cleaned,
        "suggestion_start": start_utf16,
        "suggestion_type": suggestion_type,
        "extra_char": resolved_extra,
        "score": score,
    }


def _enrich_item_with_metadata(
    item: Dict[str, Any],
    catalog: SessionCatalogMetadata,
    ctes: Dict[str, TableMetadata],
    referenced_metas: Sequence[TableMetadata],
) -> Dict[str, Any]:
    """Attach table/column types and previews to a suggestion when matched in catalog."""
    raw_name = _unquote_identifier(item["suggestion"])
    low = raw_name.lower()
    s_type = item.get("suggestion_type")

    if s_type == "column" or (s_type is None and any(low == c.name.lower() for m in referenced_metas for c in m.columns)):
        for meta in referenced_metas:
            for col in meta.columns:
                if col.name.lower() == low:
                    item["suggestion_type"] = "column"
                    item["table_name"] = meta.table_name
                    if col.data_type:
                        item["data_type"] = col.data_type
                        item["detail"] = f"{col.data_type} · {meta.table_name}"
                    else:
                        item["detail"] = meta.table_name
                    return item
        matches = catalog.columns_by_name.get(low)
        if matches:
            table_name, col = matches[0]
            item["suggestion_type"] = "column"
            item["table_name"] = table_name
            if col.data_type:
                item["data_type"] = col.data_type
                item["detail"] = f"{col.data_type} · {table_name}"
            else:
                item["detail"] = table_name
        return item

    if s_type in ("table", "view", "cte") or (
        s_type is None and (low in ctes or low in catalog.by_name)
    ):
        meta = ctes.get(low) or catalog.by_name.get(low)
        if meta is not None:
            item["suggestion_type"] = meta.object_type
            item["table_name"] = meta.table_name
            item["detail"] = meta.summary_detail()
            item["columns"] = meta.columns_preview()
        return item

    if s_type == "scalar_function":
        item.setdefault("detail", "function")
    elif s_type == "table_function":
        item.setdefault("detail", "table function")
    elif s_type == "keyword":
        item.setdefault("detail", "keyword")
    return item


def _make_column_item(
    col: ColumnMetadata,
    table_name: str,
    *,
    ctx: CursorContext,
    reserved_keywords: frozenset[str],
    score: int = 0,
) -> Dict[str, Any]:
    """Create a column autocomplete item enriched with table name and type."""
    suggestion = _format_identifier_suggestion(
        col.name,
        quoted_partial=ctx.quoted_partial,
        reserved_keywords=reserved_keywords,
    )
    detail = f"{col.data_type} · {table_name}" if col.data_type else table_name
    item: Dict[str, Any] = {
        "suggestion": suggestion,
        "suggestion_start": ctx.replace_start_utf16,
        "suggestion_type": "column",
        "extra_char": "",
        "score": score,
        "detail": detail,
        "table_name": table_name,
    }
    if col.data_type:
        item["data_type"] = col.data_type
    return item


def _make_table_item(
    meta: TableMetadata,
    *,
    ctx: CursorContext,
    reserved_keywords: frozenset[str],
    score: int = 0,
) -> Dict[str, Any]:
    """Create a table, view, or CTE autocomplete item with columns preview."""
    suggestion = _format_identifier_suggestion(
        meta.table_name,
        quoted_partial=ctx.quoted_partial,
        reserved_keywords=reserved_keywords,
    )
    return {
        "suggestion": suggestion,
        "suggestion_start": ctx.replace_start_utf16,
        "suggestion_type": meta.object_type,
        "extra_char": "",
        "score": score,
        "detail": meta.summary_detail(),
        "table_name": meta.table_name,
        "columns": meta.columns_preview(),
    }


def _offline_syntax_suggestions(
    connection: Any,
    ctx: CursorContext,
    all_keywords: Tuple[str, ...],
    limit: int,
) -> List[Dict[str, Any]]:
    """Provide SQL keywords and built-in functions when native extension is absent."""
    if ctx.qualifiers or ctx.quoted_partial:
        return []

    partial_low = ctx.partial.lower()
    items: List[Dict[str, Any]] = []

    if ctx.clause_kind == "statement_start":
        for kw in _STATEMENT_START_KEYWORDS:
            if not partial_low or kw.lower().startswith(partial_low):
                items.append(
                    {
                        "suggestion": kw,
                        "suggestion_start": ctx.replace_start_utf16,
                        "suggestion_type": "keyword",
                        "extra_char": " ",
                        "score": 0 if partial_low else 1,
                        "detail": "keyword",
                    }
                )
        return items[:limit]

    if partial_low:
        for kw in all_keywords:
            if kw.lower().startswith(partial_low):
                items.append(
                    {
                        "suggestion": kw,
                        "suggestion_start": ctx.replace_start_utf16,
                        "suggestion_type": "keyword",
                        "extra_char": " ",
                        "score": 1,
                        "detail": "keyword",
                    }
                )
                if len(items) >= limit:
                    break

    if partial_low and ctx.clause_kind in ("column", "table", "general"):
        try:
            fn_rows = connection.execute(
                "SELECT DISTINCT function_name, function_type, return_type "
                "FROM duckdb_functions() "
                "WHERE lower(function_name) LIKE ? "
                "ORDER BY length(function_name), function_name "
                "LIMIT ?",
                [f"{partial_low}%", limit],
            ).fetchall()
            for fn_name, fn_type, ret_type in fn_rows:
                fn_type_str = str(fn_type or "").lower()
                s_type = "table_function" if fn_type_str == "table" else "scalar_function"
                ret_str = str(ret_type or "").strip()
                items.append(
                    {
                        "suggestion": str(fn_name),
                        "suggestion_start": ctx.replace_start_utf16,
                        "suggestion_type": s_type,
                        "extra_char": "",
                        "score": 2,
                        "detail": f"{fn_type_str or 'function'} -> {ret_str}" if ret_str else (fn_type_str or "function"),
                    }
                )
        except Exception as exc:  # pylint: disable=broad-except
            logger.debug("Failed to query duckdb_functions() fallback: %s", exc)

    return items[:limit]


def _matches_partial(name: str, partial_low: str) -> Optional[int]:
    """Return match score (0 exact/prefix, 2 substring) or None if unmatched."""
    if not partial_low:
        return 0
    low = name.lower()
    if low.startswith(partial_low):
        return 0
    if partial_low in low:
        return 2
    return None


def _build_metadata_candidates(
    ctx: CursorContext,
    catalog: SessionCatalogMetadata,
    ctes: Dict[str, TableMetadata],
    referenced_metas: Sequence[TableMetadata],
    alias_map: Dict[str, TableReference],
    reserved_keywords: frozenset[str],
) -> Tuple[List[Dict[str, Any]], bool]:
    """Build metadata-driven items and indicate whether they should rank first."""
    partial_low = ctx.partial.lower()
    candidates: List[Dict[str, Any]] = []
    prioritize = False

    if ctx.qualifiers:
        target_meta, target_schema = _resolve_dotted_target(
            ctx.qualifiers, catalog, ctes, alias_map
        )
        if target_meta is not None:
            prioritize = True
            for col in target_meta.columns:
                score = _matches_partial(col.name, partial_low)
                if score is not None:
                    candidates.append(
                        _make_column_item(
                            col,
                            target_meta.table_name,
                            ctx=ctx,
                            reserved_keywords=reserved_keywords,
                            score=score,
                        )
                    )
        elif target_schema is not None:
            prioritize = True
            for meta in catalog.tables:
                if meta.schema_name.lower() == target_schema.lower():
                    score = _matches_partial(meta.table_name, partial_low)
                    if score is not None:
                        candidates.append(
                            _make_table_item(
                                meta,
                                ctx=ctx,
                                reserved_keywords=reserved_keywords,
                                score=score,
                            )
                        )
        candidates.sort(key=lambda item: (item.get("score") or 0, item["suggestion"].lower()))
        return candidates, prioritize

    if ctx.clause_kind == "table":
        for cte in ctes.values():
            score = _matches_partial(cte.table_name, partial_low)
            if score is not None:
                prioritize = True
                candidates.append(
                    _make_table_item(
                        cte,
                        ctx=ctx,
                        reserved_keywords=reserved_keywords,
                        score=score,
                    )
                )
        for meta in catalog.tables:
            score = _matches_partial(meta.table_name, partial_low)
            if score is not None:
                candidates.append(
                    _make_table_item(
                        meta,
                        ctx=ctx,
                        reserved_keywords=reserved_keywords,
                        score=score + 1,
                    )
                )
        candidates.sort(key=lambda item: (item.get("score") or 0, item["suggestion"].lower()))
        return candidates, prioritize

    if ctx.clause_kind == "column":
        if referenced_metas:
            prioritize = True
            for meta in referenced_metas:
                for col in meta.columns:
                    score = _matches_partial(col.name, partial_low)
                    if score is not None:
                        candidates.append(
                            _make_column_item(
                                col,
                                meta.table_name,
                                ctx=ctx,
                                reserved_keywords=reserved_keywords,
                                score=score,
                            )
                        )
        elif partial_low:
            for meta in catalog.tables:
                for col in meta.columns:
                    score = _matches_partial(col.name, partial_low)
                    if score is not None:
                        candidates.append(
                            _make_column_item(
                                col,
                                meta.table_name,
                                ctx=ctx,
                                reserved_keywords=reserved_keywords,
                                score=score + 2,
                            )
                        )
        candidates.sort(key=lambda item: (item.get("score") or 0, item["suggestion"].lower()))
        return candidates, prioritize

    return candidates, False


def _merge_and_deduplicate(
    primary: Iterable[Dict[str, Any]],
    secondary: Iterable[Dict[str, Any]],
    limit: int,
) -> List[Dict[str, Any]]:
    """Merge completion streams while preserving order and enriching duplicates."""
    merged: List[Dict[str, Any]] = []
    index_by_key: Dict[Tuple[str, int], int] = {}

    for item in (*primary, *secondary):
        key = (str(item["suggestion"]).lower(), int(item["suggestion_start"]))
        existing_idx = index_by_key.get(key)
        if existing_idx is None:
            if len(merged) >= limit:
                continue
            index_by_key[key] = len(merged)
            merged.append(item)
            continue

        existing = merged[existing_idx]
        for field_name in ("suggestion_type", "table_name", "data_type", "detail", "columns", "extra_char"):
            if not existing.get(field_name) and item.get(field_name):
                existing[field_name] = item[field_name]
        if existing.get("score") is None and item.get("score") is not None:
            existing["score"] = item["score"]

    return merged[:limit]


def get_sql_autocomplete_suggestions(
    connection: Any,
    *,
    sql: str = "",
    cursor_offset: Optional[int] = None,
    limit: int = 50,
) -> Dict[str, Any]:
    """Return SQL syntax and catalog-metadata completions at ``cursor_offset``."""
    raw_sql = sql or ""
    cursor_char_index, resolved_utf16 = utf16_offset_to_char_index(raw_sql, cursor_offset)
    ctx = _analyze_cursor(raw_sql, cursor_char_index)

    native_available = ensure_autocomplete_loaded(connection)
    if ctx.in_string_or_comment:
        return {
            "items": [],
            "total": 0,
            "cursor_offset": resolved_utf16,
            "available": native_available,
        }

    reserved_keywords, all_keywords = _load_keyword_sets(connection)
    catalog = load_session_catalog_metadata(connection)
    ctes = _extract_ctes(ctx.stmt_text, catalog)
    refs, alias_map = _extract_table_references(ctx.stmt_text)

    referenced_metas: List[TableMetadata] = []
    seen_meta_keys = set()
    for ref in refs:
        meta = _resolve_table_meta(ref, catalog, ctes)
        if meta is not None:
            meta_key = (meta.schema_name.lower(), meta.table_name.lower(), meta.object_type)
            if meta_key not in seen_meta_keys:
                seen_meta_keys.add(meta_key)
                referenced_metas.append(meta)

    native_items: List[Dict[str, Any]] = []
    if native_available:
        stmt_start_utf16 = utf16_length(raw_sql[: ctx.stmt_start_char])
        try:
            native_rows = _query_native_autocomplete(
                connection,
                ctx.stmt_prefix,
                min(max(limit * 2, limit), 250),
            )
            for raw_suggestion, raw_start, s_type, score, extra_char in native_rows:
                normalized = _normalize_native_row(
                    raw_suggestion,
                    raw_start,
                    s_type,
                    score,
                    extra_char,
                    ctx=ctx,
                    stmt_start_utf16=stmt_start_utf16,
                    reserved_keywords=reserved_keywords,
                )
                if normalized is not None:
                    native_items.append(
                        _enrich_item_with_metadata(normalized, catalog, ctes, referenced_metas)
                    )
        except Exception as exc:  # pylint: disable=broad-except
            logger.warning("Native sql_auto_complete call failed, degrading to metadata: %s", exc)
            native_available = False

    if not native_available:
        native_items = _offline_syntax_suggestions(connection, ctx, all_keywords, limit)

    metadata_items, prioritize_metadata = _build_metadata_candidates(
        ctx,
        catalog,
        ctes,
        referenced_metas,
        alias_map,
        reserved_keywords,
    )

    if prioritize_metadata:
        items = _merge_and_deduplicate(metadata_items, native_items, limit)
    else:
        items = _merge_and_deduplicate(native_items, metadata_items, limit)

    return {
        "items": items,
        "total": len(items),
        "cursor_offset": resolved_utf16,
        "available": native_available,
    }
