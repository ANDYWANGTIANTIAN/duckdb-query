"""SQL lexical and fullwidth-punctuation diagnostics for user-friendly validation errors."""

from __future__ import annotations

import hashlib
from typing import Any, Optional

FULLWIDTH_PUNCTUATION_MAP: dict[str, tuple[str, str, str]] = {
    "\uff0c": (",", "U+FF0C", "Fullwidth Comma"),
    "\u201c": ('"', "U+201C", "Left Double Quotation Mark"),
    "\u201d": ('"', "U+201D", "Right Double Quotation Mark"),
    "\u2018": ("'", "U+2018", "Left Single Quotation Mark"),
    "\u2019": ("'", "U+2019", "Right Single Quotation Mark"),
    "\uff1b": (";", "U+FF1B", "Fullwidth Semicolon"),
    "\uff08": ("(", "U+FF08", "Fullwidth Left Parenthesis"),
    "\uff09": (")", "U+FF09", "Fullwidth Right Parenthesis"),
    "\uff1a": (":", "U+FF1A", "Fullwidth Colon"),
    "\u3002": (".", "U+3002", "Ideographic Full Stop"),
    "\uff0e": (".", "U+FF0E", "Fullwidth Full Stop"),
    "\u3001": (",", "U+3001", "Ideographic Comma"),
    "\uff1d": ("=", "U+FF1D", "Fullwidth Equals Sign"),
    "\uff1c": ("<", "U+FF1C", "Fullwidth Less-Than Sign"),
    "\uff1e": (">", "U+FF1E", "Fullwidth Greater-Than Sign"),
    "\uff01": ("!", "U+FF01", "Fullwidth Exclamation Mark"),
    "\uff1f": ("?", "U+FF1F", "Fullwidth Question Mark"),
    "\uff0b": ("+", "U+FF0B", "Fullwidth Plus Sign"),
    "\uff0d": ("-", "U+FF0D", "Fullwidth Hyphen-Minus"),
    "\uff0a": ("*", "U+FF0A", "Fullwidth Asterisk"),
    "\uff0f": ("/", "U+FF0F", "Fullwidth Solidus"),
    "\u3010": ("[", "U+3010", "Left Black Lenticular Bracket"),
    "\u3011": ("]", "U+3011", "Right Black Lenticular Bracket"),
    "\uff3b": ("[", "U+FF3B", "Fullwidth Left Square Bracket"),
    "\uff3d": ("]", "U+FF3D", "Fullwidth Right Square Bracket"),
    "\uff5b": ("{", "U+FF5B", "Fullwidth Left Curly Bracket"),
    "\uff5d": ("}", "U+FF5D", "Fullwidth Right Curly Bracket"),
    "\uff02": ('"', "U+FF02", "Fullwidth Quotation Mark"),
    "\uff07": ("'", "U+FF07", "Fullwidth Apostrophe"),
    "\u3000": (" ", "U+3000", "Ideographic Space"),
}

_DOUBLE_CURLY_QUOTES = frozenset({"\u201c", "\u201d", "\uff02"})
_SINGLE_CURLY_QUOTES = frozenset({"\u2018", "\u2019", "\uff07"})


def _utf16_len(value: str) -> int:
    return len(value.encode("utf-16-le")) // 2


def _utf16_units(char: str) -> int:
    return 2 if ord(char) >= 0x10000 else 1


def location_from_char_range(sql: str, start: int, end_inclusive: int) -> dict[str, int]:
    """Convert 0-based inclusive character indices into 1-based UTF-16 editor coordinates."""
    clamped_start = max(0, min(start, len(sql)))
    clamped_end = max(clamped_start, min(end_inclusive + 1, len(sql)))
    prefix = sql[:clamped_start]
    token_slice = sql[clamped_start:clamped_end]

    line = prefix.count("\n") + 1
    line_prefix = prefix.rsplit("\n", 1)[-1]
    column = _utf16_len(line_prefix) + 1
    if "\n" in token_slice:
        end_column = column + 1
    else:
        end_column = column + max(1, _utf16_len(token_slice))
    return {"line": line, "column": column, "end_column": end_column}


def _find_closing_single_quote(sql: str, open_index: int) -> int:
    i = open_index + 1
    length = len(sql)
    while i < length:
        if sql[i] == "'":
            if i + 1 < length and sql[i + 1] == "'":
                i += 2
                continue
            return i
        i += 1
    return -1


def _is_separator_before_opening_quote(ch: Optional[str]) -> bool:
    if not ch:
        return False
    if ch.isspace() or ch in ",;([=+*/<>!-|&":
        return True
    return ch in FULLWIDTH_PUNCTUATION_MAP and ch not in _DOUBLE_CURLY_QUOTES


def _is_identifier_start_after_opening_quote(ch: Optional[str]) -> bool:
    if not ch or ch.isspace():
        return False
    if ord(ch) <= 0x7F:
        return ch.isalnum() or ch in ("_", "$")
    return ch not in FULLWIDTH_PUNCTUATION_MAP


def _looks_like_next_opening_quote(sql: str, quote_index: int) -> bool:
    prev_ch = sql[quote_index - 1] if quote_index > 0 else None
    next_ch = sql[quote_index + 1] if quote_index + 1 < len(sql) else None
    return _is_separator_before_opening_quote(prev_ch) and _is_identifier_start_after_opening_quote(
        next_ch
    )


def _scan_double_quote(sql: str, open_index: int) -> tuple[str, int]:
    i = open_index + 1
    length = len(sql)
    first_curly_on_line = -1

    while i < length:
        ch = sql[i]
        if ch in ("\n", "\r"):
            break
        if ch == '"':
            if i + 1 < length and sql[i + 1] == '"':
                i += 2
                continue
            if first_curly_on_line >= 0 and _looks_like_next_opening_quote(sql, i):
                return ("curly_broken", first_curly_on_line)
            return ("closed", i)
        if first_curly_on_line < 0 and ch in _DOUBLE_CURLY_QUOTES:
            first_curly_on_line = i
        i += 1

    line_end = i
    scan = line_end
    while scan < length:
        if sql[scan] == '"':
            if scan + 1 < length and sql[scan + 1] == '"':
                scan += 2
                continue
            if not _looks_like_next_opening_quote(sql, scan):
                return ("closed", scan)
            break
        scan += 1

    if first_curly_on_line >= 0:
        return ("curly_broken", first_curly_on_line)
    return ("unterminated", line_end)


def _find_closing_dollar_quote(sql: str, open_index: int) -> int:
    i = open_index + 2
    length = len(sql)
    while i + 1 < length:
        if sql[i] == "$" and sql[i + 1] == "$":
            return i + 1
        i += 1
    return -1


def find_fullwidth_punctuation_issues(sql: str) -> list[dict[str, Any]]:
    """Find misused fullwidth/Chinese punctuation outside valid SQL literals and comments."""
    if not sql:
        return []

    issues: list[dict[str, Any]] = []
    line = 1
    column = 1
    length = len(sql)

    def _record(ch: str, issue_line: int, issue_col: int) -> None:
        spec = FULLWIDTH_PUNCTUATION_MAP.get(ch)
        if spec is None:
            return
        suggested, codepoint, en_name = spec
        issues.append(
            {
                "char": ch,
                "codepoint": codepoint,
                "suggested": suggested,
                "name": en_name,
                "line": issue_line,
                "column": issue_col,
                "end_column": issue_col + 1,
            }
        )

    i = 0
    while i < length:
        ch = sql[i]
        nxt = sql[i + 1] if i + 1 < length else ""

        if ch == "\n":
            line += 1
            column = 1
            i += 1
            continue

        if ch == "-" and nxt == "-":
            while i < length and sql[i] != "\n":
                column += _utf16_units(sql[i])
                i += 1
            continue

        if ch == "/" and nxt == "*":
            depth = 1
            i += 2
            column += 2
            while i < length and depth > 0:
                if sql[i] == "\n":
                    line += 1
                    column = 1
                    i += 1
                    continue
                if sql[i] == "/" and i + 1 < length and sql[i + 1] == "*":
                    depth += 1
                    i += 2
                    column += 2
                    continue
                if sql[i] == "*" and i + 1 < length and sql[i + 1] == "/":
                    depth -= 1
                    i += 2
                    column += 2
                    continue
                column += _utf16_units(sql[i])
                i += 1
            continue

        if ch == "$" and nxt == "$":
            close_idx = _find_closing_dollar_quote(sql, i)
            limit = close_idx + 1 if close_idx >= 0 else length
            while i < limit:
                if sql[i] == "\n":
                    line += 1
                    column = 1
                else:
                    column += _utf16_units(sql[i])
                i += 1
            continue

        if ch == "'":
            close_idx = _find_closing_single_quote(sql, i)
            if close_idx >= 0:
                while i <= close_idx:
                    if sql[i] == "\n":
                        line += 1
                        column = 1
                    else:
                        column += _utf16_units(sql[i])
                    i += 1
            else:
                i += 1
                column += 1
                broken_by_curly = False
                while i < length:
                    inner = sql[i]
                    if inner == "\n":
                        line += 1
                        column = 1
                        i += 1
                        continue
                    if inner in _SINGLE_CURLY_QUOTES:
                        _record(inner, line, column)
                        broken_by_curly = True
                    elif broken_by_curly and inner in FULLWIDTH_PUNCTUATION_MAP:
                        _record(inner, line, column)
                    column += _utf16_units(inner)
                    i += 1
            continue

        if ch == '"':
            kind, idx = _scan_double_quote(sql, i)
            if kind == "closed":
                while i <= idx:
                    if sql[i] == "\n":
                        line += 1
                        column = 1
                    else:
                        column += _utf16_units(sql[i])
                    i += 1
            elif kind == "curly_broken":
                curly_col = column + _utf16_len(sql[i:idx])
                _record(sql[idx], line, curly_col)
                column = curly_col + _utf16_units(sql[idx])
                i = idx + 1
            else:
                column += _utf16_len(sql[i:idx])
                i = idx
            continue

        if ch in FULLWIDTH_PUNCTUATION_MAP:
            _record(ch, line, column)

        column += _utf16_units(ch)
        i += 1

    return issues


def scan_sql_lexical_issue(sql: str) -> Optional[dict[str, Any]]:
    """Identify the primary lexical or fullwidth-punctuation cause in malformed SQL."""
    if not sql:
        return None

    fullwidth_issues = find_fullwidth_punctuation_issues(sql)
    if fullwidth_issues:
        first = fullwidth_issues[0]
        return {
            "kind": "fullwidth_punctuation",
            "message": (
                f'SQL syntax error: unexpected Chinese/fullwidth punctuation "{first["char"]}" '
                f'({first["codepoint"]}) at line {first["line"]}, column {first["column"]}. '
                f'Replace with ASCII "{first["suggested"]}".'
            ),
            "location": {
                "line": first["line"],
                "column": first["column"],
                "end_column": first["end_column"],
            },
            "fullwidth_issues": fullwidth_issues,
        }

    line = 1
    column = 1
    i = 0
    length = len(sql)
    while i < length:
        ch = sql[i]
        nxt = sql[i + 1] if i + 1 < length else ""

        if ch == "\n":
            line += 1
            column = 1
            i += 1
            continue

        if ch == "-" and nxt == "-":
            while i < length and sql[i] != "\n":
                column += _utf16_units(sql[i])
                i += 1
            continue

        if ch == "/" and nxt == "*":
            start_line, start_col = line, column
            depth = 1
            i += 2
            column += 2
            while i < length and depth > 0:
                if sql[i] == "\n":
                    line += 1
                    column = 1
                    i += 1
                    continue
                if sql[i] == "/" and i + 1 < length and sql[i + 1] == "*":
                    depth += 1
                    i += 2
                    column += 2
                    continue
                if sql[i] == "*" and i + 1 < length and sql[i + 1] == "/":
                    depth -= 1
                    i += 2
                    column += 2
                    continue
                column += _utf16_units(sql[i])
                i += 1
            if depth > 0:
                return {
                    "kind": "unterminated_block_comment",
                    "message": (
                        "SQL syntax error: unterminated block comment (/*) starting at "
                        f"line {start_line}, column {start_col}."
                    ),
                    "location": {
                        "line": start_line,
                        "column": start_col,
                        "end_column": start_col + 2,
                    },
                }
            continue

        if ch == "$" and nxt == "$":
            start_line, start_col = line, column
            close_idx = _find_closing_dollar_quote(sql, i)
            if close_idx < 0:
                return {
                    "kind": "unterminated_dollar_quote",
                    "message": (
                        "SQL syntax error: unterminated dollar-quoted string ($$) starting at "
                        f"line {start_line}, column {start_col}."
                    ),
                    "location": {
                        "line": start_line,
                        "column": start_col,
                        "end_column": start_col + 2,
                    },
                }
            while i <= close_idx:
                if sql[i] == "\n":
                    line += 1
                    column = 1
                else:
                    column += _utf16_units(sql[i])
                i += 1
            continue

        if ch == "'":
            start_line, start_col = line, column
            close_idx = _find_closing_single_quote(sql, i)
            if close_idx < 0:
                return {
                    "kind": "unterminated_single_quote",
                    "message": (
                        "SQL syntax error: unterminated single-quoted string (') starting at "
                        f"line {start_line}, column {start_col}."
                    ),
                    "location": {
                        "line": start_line,
                        "column": start_col,
                        "end_column": start_col + 1,
                    },
                }
            while i <= close_idx:
                if sql[i] == "\n":
                    line += 1
                    column = 1
                else:
                    column += _utf16_units(sql[i])
                i += 1
            continue

        if ch == '"':
            start_line, start_col = line, column
            close_idx = -1
            scan = i + 1
            while scan < length:
                if sql[scan] == '"':
                    if scan + 1 < length and sql[scan + 1] == '"':
                        scan += 2
                        continue
                    close_idx = scan
                    break
                scan += 1
            if close_idx < 0:
                return {
                    "kind": "unterminated_double_quote",
                    "message": (
                        'SQL syntax error: unterminated double-quoted identifier (") starting at '
                        f"line {start_line}, column {start_col}. "
                        "Check for missing or duplicate double quotes."
                    ),
                    "location": {
                        "line": start_line,
                        "column": start_col,
                        "end_column": start_col + 1,
                    },
                }
            while i <= close_idx:
                if sql[i] == "\n":
                    line += 1
                    column = 1
                else:
                    column += _utf16_units(sql[i])
                i += 1
            continue

        column += _utf16_units(ch)
        i += 1

    return None


def build_validation_error_details(
    sql: str,
    *,
    location: Optional[dict[str, int]] = None,
    error_kind: str,
    fullwidth_issues: Optional[list[dict[str, Any]]] = None,
) -> dict[str, Any]:
    """Build standard error details envelope matching sql_error_location.build_sql_error_details."""
    raw_sql = str(sql or "")
    details: dict[str, Any] = {
        "sql_identity": {
            "sha256": hashlib.sha256(raw_sql.encode("utf-8")).hexdigest(),
        },
        "error_kind": error_kind,
    }
    if location:
        details["sql_location"] = location
    if fullwidth_issues:
        details["fullwidth_punctuation"] = fullwidth_issues
    return details


def enrich_duckdb_error_with_punctuation_hint(
    message: str,
    details: dict[str, Any],
    original_sql: str,
) -> str:
    """Attach fullwidth-punctuation hints and fallback location to DuckDB execution errors."""
    issues = find_fullwidth_punctuation_issues(original_sql or "")
    if not issues:
        return message

    details["fullwidth_punctuation"] = issues
    first = issues[0]
    if "sql_location" not in details:
        details["sql_location"] = {
            "line": first["line"],
            "column": first["column"],
            "end_column": first["end_column"],
        }

    hint = (
        f'(Hint: found Chinese/fullwidth punctuation "{first["char"]}" '
        f'[{first["codepoint"]}] at line {first["line"]}, column {first["column"]}; '
        f'replace with ASCII "{first["suggested"]}")'
    )
    if "Chinese/fullwidth punctuation" in message:
        return message
    return f"{message} {hint}"
