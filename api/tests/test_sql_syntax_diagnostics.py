"""Regression tests for SQL lexical and Chinese/fullwidth punctuation diagnostics (2026-12-13)."""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from core.common.sql_syntax_diagnostics import (
    enrich_duckdb_error_with_punctuation_hint,
    find_fullwidth_punctuation_issues,
    scan_sql_lexical_issue,
)


def test_find_fullwidth_punctuation_ignores_valid_comments_strings_and_closed_identifiers():
    """Valid CJK column names and text inside literals/comments must not trigger false positives."""
    sql = (
        "-- 备注，这里有中文标点；和“引号”\n"
        "/* 块注释：说明（测试） */\n"
        'SELECT "你好", "金额（元）", "你好，世界", "包含“中文”引号", '
        '"他说：“测试”，备注；", "全角\u3000空格", "带""引号""和，符号", '
        "'含税，已审；' AS note, $$任意，符号$$ AS raw_txt "
        'FROM "表（一）"\n'
        'SELECT "第一行，\n第二行；" FROM t\n'
        'SELECT "第一行：“你好”\n第二行，结束" FROM t'
    )
    assert find_fullwidth_punctuation_issues(sql) == []


def test_find_fullwidth_punctuation_detects_misused_symbols_with_utf16_columns():
    """Detect misplaced Chinese punctuation with exact 1-based UTF-16 coordinates."""
    sql = "SELECT 金额，数量\nFROM “科目余额表”"
    issues = find_fullwidth_punctuation_issues(sql)
    assert [(i["char"], i["suggested"], i["line"], i["column"]) for i in issues] == [
        ("，", ",", 1, 10),
        ("“", '"', 2, 6),
        ("”", '"', 2, 12),
    ]


def test_find_fullwidth_punctuation_flags_curly_quotes_closing_unclosed_identifiers_or_strings():
    """Curly closing quotes in broken literals/identifiers are flagged cleanly."""
    ident_issues = find_fullwidth_punctuation_issues('SELECT "业务域”，b FROM t')
    assert [(i["char"], i["column"]) for i in ident_issues] == [
        ("”", 12),
        ("，", 13),
    ]

    followed_ident_issues = find_fullwidth_punctuation_issues('SELECT "业务域”，"科目编码" FROM t')
    assert [(i["char"], i["column"]) for i in followed_ident_issues] == [
        ("”", 12),
        ("，", 13),
    ]

    double_broken_issues = find_fullwidth_punctuation_issues('SELECT "金额（元）”，"科目编码” FROM t')
    assert [(i["char"], i["column"]) for i in double_broken_issues] == [
        ("”", 14),
        ("，", 15),
        ("”", 21),
    ]

    inner_curly_issues = find_fullwidth_punctuation_issues('SELECT "列1“A”"，"列2" FROM t')
    assert [(i["char"], i["line"], i["column"]) for i in inner_curly_issues] == [("，", 1, 15)]

    multiline_broken = find_fullwidth_punctuation_issues('SELECT "业务域”\nSELECT "科目编码" FROM t')
    assert [(i["char"], i["line"], i["column"]) for i in multiline_broken] == [("”", 1, 12)]

    str_issues = find_fullwidth_punctuation_issues("SELECT 'abc’ FROM t")
    assert [(i["char"], i["column"]) for i in str_issues] == [("’", 12)]


def test_scan_sql_lexical_issue_classifies_unterminated_quotes_and_comments():
    """Lexical scanner distinguishes unterminated quotes/comments and Chinese punctuation."""
    dup_quote = scan_sql_lexical_issue('SELECT "业务域"" ,"" FROM "Knot"')
    assert dup_quote is not None
    assert dup_quote["kind"] == "unterminated_double_quote"
    assert "unterminated double-quoted identifier" in dup_quote["message"]

    unclosed_single = scan_sql_lexical_issue("SELECT 'unterminated")
    assert unclosed_single is not None
    assert unclosed_single["kind"] == "unterminated_single_quote"
    assert unclosed_single["location"] == {"line": 1, "column": 8, "end_column": 9}

    unclosed_block = scan_sql_lexical_issue("SELECT 1 /* unclosed")
    assert unclosed_block is not None
    assert unclosed_block["kind"] == "unterminated_block_comment"
    assert unclosed_block["location"] == {"line": 1, "column": 10, "end_column": 12}

    unclosed_dollar = scan_sql_lexical_issue("SELECT $$unclosed")
    assert unclosed_dollar is not None
    assert unclosed_dollar["kind"] == "unterminated_dollar_quote"
    assert unclosed_dollar["location"] == {"line": 1, "column": 8, "end_column": 10}


def test_enrich_duckdb_error_with_punctuation_hint_appends_hint_and_details():
    """DuckDB errors on queries with Chinese commas receive actionable hints and details."""
    details: dict = {}
    enriched = enrich_duckdb_error_with_punctuation_hint(
        'Binder Error: Referenced column "aaa，bbb" not found',
        details,
        "SELECT aaa，bbb FROM t",
    )
    assert 'Chinese/fullwidth punctuation "，"' in enriched
    assert 'U+FF0C' in enriched
    assert 'replace with ASCII ","' in enriched
    assert details["fullwidth_punctuation"][0]["char"] == "，"
    assert details["sql_location"] == {"line": 1, "column": 11, "end_column": 12}
