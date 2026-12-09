import { describe, expect, it } from 'vitest';
import {
  extractSelectionSql,
  extractSqlToExecute,
  findStatementAtOffset,
  offsetToLineColumn,
  splitExecutableStatements,
  splitSqlStatementsWithOffsets,
} from '../sqlStatementAtCursor';

function createOffsetApi(sql: string) {
  const getOffsetAt = (pos: { lineNumber: number; column: number }) => {
    const lines = sql.split('\n');
    let offset = 0;
    for (let i = 0; i < pos.lineNumber - 1; i += 1) {
      offset += (lines[i] ?? '').length + 1;
    }
    return offset + pos.column - 1;
  };

  const getPositionAt = (offset: number) => {
    const clamped = Math.max(0, Math.min(offset, sql.length));
    const lines = sql.slice(0, clamped).split('\n');
    return {
      lineNumber: lines.length,
      column: (lines[lines.length - 1] ?? '').length + 1,
    };
  };

  const getValueInRange = (range: {
    startLineNumber: number;
    startColumn: number;
    endLineNumber: number;
    endColumn: number;
  }) => {
    const start = getOffsetAt({
      lineNumber: range.startLineNumber,
      column: range.startColumn,
    });
    const end = getOffsetAt({
      lineNumber: range.endLineNumber,
      column: range.endColumn,
    });
    return sql.slice(start, end);
  };

  return { getOffsetAt, getPositionAt, getValueInRange };
}

describe('sqlStatementAtCursor', () => {
  it('splits statements safely while ignoring semicolons in comments, quotes, and $$ blocks', () => {
    const sql = [
      "-- header; comment",
      "SELECT 'a;b' AS str, \"col;name\" FROM t1;",
      "/* outer /* inner; comment */ still comment */",
      "SELECT $$hello; world$$ AS d;",
    ].join('\n');

    const spans = splitSqlStatementsWithOffsets(sql);
    expect(spans).toHaveLength(2);
    expect(spans[0].sql).toContain("SELECT 'a;b' AS str");
    expect(spans[1].sql).toContain('SELECT $$hello; world$$ AS d');
  });

  it('locates statement at cursor and falls back to preceding statement after trailing semicolon', () => {
    const sql = 'SELECT 111 AS a;\nSELECT 222 AS b;';
    const spans = splitSqlStatementsWithOffsets(sql);
    expect(spans).toHaveLength(2);

    // Cursor inside first statement
    expect(findStatementAtOffset(sql, 4)?.sql).toBe('SELECT 111 AS a');
    // Cursor right after trailing ';' on line 1
    expect(findStatementAtOffset(sql, 16)?.sql).toBe('SELECT 111 AS a');
    // Cursor inside second statement on line 2
    expect(findStatementAtOffset(sql, sql.indexOf('222'))?.sql).toBe('SELECT 222 AS b');
    // Cursor at very end after final ';'
    expect(findStatementAtOffset(sql, sql.length)?.sql).toBe('SELECT 222 AS b');
  });

  it('prefers non-empty selection and computes exact line/column diagnostic offsets', () => {
    const sql = 'SELECT 1;\n  SELECT broken FROM t2;\nSELECT 3;';
    const api = createOffsetApi(sql);

    // Non-empty selection including leading spaces before SELECT
    const selectedReq = extractSqlToExecute({
      fullText: sql,
      selection: {
        isEmpty: () => false,
        startLineNumber: 2,
        startColumn: 1,
        endLineNumber: 2,
        endColumn: 24,
      },
      ...api,
    });
    expect(selectedReq).toEqual({
      sql: 'SELECT broken FROM t2',
      isPartial: true,
      startLineNumber: 2,
      startColumn: 3,
    });

    // Empty selection -> uses cursor position on statement 2
    const cursorReq = extractSqlToExecute({
      fullText: sql,
      selection: {
        isEmpty: () => true,
        startLineNumber: 2,
        startColumn: 10,
        endLineNumber: 2,
        endColumn: 10,
      },
      position: { lineNumber: 2, column: 10 },
      ...api,
    });
    expect(cursorReq).toEqual({
      sql: 'SELECT broken FROM t2',
      isPartial: true,
      startLineNumber: 2,
      startColumn: 3,
    });

    // Single statement returns full text with isPartial: false
    const singleSql = 'SELECT 1;';
    const singleApi = createOffsetApi(singleSql);
    expect(
      extractSqlToExecute({
        fullText: singleSql,
        selection: {
          isEmpty: () => true,
          startLineNumber: 1,
          startColumn: 5,
          endLineNumber: 1,
          endColumn: 5,
        },
        position: { lineNumber: 1, column: 5 },
        ...singleApi,
      })
    ).toEqual({
      sql: singleSql,
      isPartial: false,
      startLineNumber: 1,
      startColumn: 1,
    });
  });

  it('converts offsets to 1-based line/column coordinates and returns null for whitespace-only selections', () => {
    const text = 'SELECT 1;\r\n  SELECT 2;';
    expect(offsetToLineColumn(text, 0)).toEqual({ lineNumber: 1, column: 1 });
    expect(offsetToLineColumn(text, text.indexOf('SELECT 2'))).toEqual({
      lineNumber: 2,
      column: 3,
    });

    const api = createOffsetApi('SELECT 1;\n   \nSELECT 2;');
    expect(
      extractSelectionSql({
        fullText: 'SELECT 1;\n   \nSELECT 2;',
        selection: {
          isEmpty: () => false,
          startLineNumber: 2,
          startColumn: 1,
          endLineNumber: 2,
          endColumn: 4,
        },
        getValueInRange: api.getValueInRange,
      })
    ).toBeNull();
  });

  it('splits executable semicolon-separated statements with shifted line/column bases', () => {
    const selectionText = "  SELECT 'a;b';\n  -- skip; comment\n  SELECT 2;";
    const items = splitExecutableStatements(selectionText, 4, 3);
    expect(items).toEqual([
      {
        sql: "SELECT 'a;b'",
        startLineNumber: 4,
        startColumn: 5,
      },
      {
        sql: '-- skip; comment\n  SELECT 2',
        startLineNumber: 5,
        startColumn: 3,
      },
    ]);
  });
});
