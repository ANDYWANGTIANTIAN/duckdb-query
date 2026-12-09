/**
 * 光标/选区 SQL 语句提取工具。
 * 供 Monaco `Ctrl/Cmd + Enter` 与 `F8` 执行当前光标所在语句或高亮选区使用，
 * 并保持单行/嵌套块注释、单双引号字面量与 `$$` 美元定界字符串内的 `;` 不被误切。
 */

export interface SQLExecuteRequest {
  /** 提取到的待执行 SQL */
  sql: string;
  /** 是否属于多语句或选区局部执行（此时不应覆盖整篇草稿） */
  isPartial: boolean;
  /** 提取 SQL 起始行（1-based），用于校正后端报错诊断行号 */
  startLineNumber: number;
  /** 提取 SQL 起始列（1-based UTF-16），用于校正第一行诊断列号 */
  startColumn: number;
}

export interface SQLStatementSpan {
  /** 去除首尾空白后的语句文本 */
  sql: string;
  /** 语句首个非空白字符的 0-based UTF-16 偏移 */
  startOffset: number;
  /** 语句末尾（不含尾随空白）的 0-based UTF-16 偏移 */
  endOffset: number;
  /** 该语句归属片段的末尾（含分号后非空前的所有偏移），供光标落点判断 */
  segmentEndOffset: number;
}

function skipLineComment(sql: string, startIndex: number): number {
  let idx = startIndex + 2;
  while (idx < sql.length && sql[idx] !== '\n') {
    idx += 1;
  }
  return idx;
}

function skipNestedBlockComment(sql: string, startIndex: number): number {
  let idx = startIndex + 2;
  let depth = 1;
  while (idx < sql.length && depth > 0) {
    if (sql[idx] === '/' && sql[idx + 1] === '*') {
      depth += 1;
      idx += 2;
      continue;
    }
    if (sql[idx] === '*' && sql[idx + 1] === '/') {
      depth -= 1;
      idx += 2;
      continue;
    }
    idx += 1;
  }
  return idx;
}

function skipQuoted(sql: string, startIndex: number, quoteChar: string): number {
  let idx = startIndex + 1;
  while (idx < sql.length) {
    if (sql[idx] === quoteChar) {
      if (sql[idx + 1] === quoteChar) {
        idx += 2;
        continue;
      }
      return idx + 1;
    }
    idx += 1;
  }
  return sql.length;
}

function matchDollarDelimiter(sql: string, index: number): string | null {
  if (sql[index] !== '$') return null;
  const slice = sql.slice(index);
  const match = slice.match(/^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/);
  return match ? match[0] : null;
}

function skipDollarQuoted(sql: string, startIndex: number, delimiter: string): number {
  const end = sql.indexOf(delimiter, startIndex + delimiter.length);
  return end < 0 ? sql.length : end + delimiter.length;
}

function hasExecutableTokens(segment: string): boolean {
  let idx = 0;
  while (idx < segment.length) {
    const ch = segment[idx];
    if (/\s/.test(ch)) {
      idx += 1;
      continue;
    }
    if (ch === '-' && segment[idx + 1] === '-') {
      idx = skipLineComment(segment, idx);
      continue;
    }
    if (ch === '/' && segment[idx + 1] === '*') {
      idx = skipNestedBlockComment(segment, idx);
      continue;
    }
    return true;
  }
  return false;
}

function trimSpan(sql: string, rawStart: number, rawEnd: number, segmentEnd: number): SQLStatementSpan | null {
  let start = rawStart;
  let end = rawEnd;
  while (start < end && /\s/.test(sql[start])) {
    start += 1;
  }
  while (end > start && /\s/.test(sql[end - 1])) {
    end -= 1;
  }
  const text = sql.slice(start, end);
  if (!text || !hasExecutableTokens(text)) {
    return null;
  }
  return {
    sql: text,
    startOffset: start,
    endOffset: end,
    segmentEndOffset: segmentEnd,
  };
}

/**
 * 按词法安全边界（`;`）切分 SQL 文本并返回每条语句的 UTF-16 起止偏移。
 */
export function splitSqlStatementsWithOffsets(sql: string): SQLStatementSpan[] {
  const spans: SQLStatementSpan[] = [];
  let stmtStart = 0;
  let idx = 0;

  while (idx < sql.length) {
    const ch = sql[idx];

    if (ch === '-' && sql[idx + 1] === '-') {
      idx = skipLineComment(sql, idx);
      continue;
    }
    if (ch === '/' && sql[idx + 1] === '*') {
      idx = skipNestedBlockComment(sql, idx);
      continue;
    }
    if (ch === "'" || ch === '"') {
      idx = skipQuoted(sql, idx, ch);
      continue;
    }
    if (ch === '$') {
      const delimiter = matchDollarDelimiter(sql, idx);
      if (delimiter) {
        idx = skipDollarQuoted(sql, idx, delimiter);
        continue;
      }
    }
    if (ch === ';') {
      const span = trimSpan(sql, stmtStart, idx, idx + 1);
      if (span) {
        spans.push(span);
      }
      stmtStart = idx + 1;
      idx += 1;
      continue;
    }

    idx += 1;
  }

  const tailSpan = trimSpan(sql, stmtStart, sql.length, sql.length);
  if (tailSpan) {
    spans.push(tailSpan);
  }

  return spans;
}

/**
 * 定位光标 UTF-16 偏移对应的 SQL 语句；光标停在末尾分号之后时自动回退上一条语句。
 */
export function findStatementAtOffset(sql: string, cursorOffset: number): SQLStatementSpan | null {
  const spans = splitSqlStatementsWithOffsets(sql);
  if (spans.length === 0) {
    return null;
  }

  const clamped = Math.max(0, Math.min(cursorOffset, sql.length));

  if (clamped <= spans[0].startOffset) {
    return spans[0];
  }

  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (clamped <= span.segmentEndOffset) {
      return span;
    }
    const next = spans[i + 1];
    if (next && clamped < next.startOffset) {
      // 光标位于两条语句之间的空白/注释区：紧贴上一条分号则执行上一条，否则若靠近下一条则进入下一条
      const betweenText = sql.slice(span.segmentEndOffset, clamped);
      return betweenText.includes('\n') ? next : span;
    }
  }

  return spans[spans.length - 1];
}

export interface ExtractSqlSelectionLike {
  isEmpty: () => boolean;
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export interface ExtractSqlParams {
  fullText: string;
  selection?: ExtractSqlSelectionLike | null;
  getValueInRange?: (range: ExtractSqlSelectionLike) => string;
  position?: { lineNumber: number; column: number } | null;
  getOffsetAt?: (position: { lineNumber: number; column: number }) => number;
  getPositionAt?: (offset: number) => { lineNumber: number; column: number };
}

/**
 * 将 0-based UTF-16 字符偏移转换为 1-based 行列坐标。
 */
export function offsetToLineColumn(
  text: string,
  offset: number
): { lineNumber: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let lineNumber = 1;
  let column = 1;
  for (let i = 0; i < clamped; i += 1) {
    if (text[i] === '\n') {
      lineNumber += 1;
      column = 1;
    } else if (text[i] !== '\r') {
      column += 1;
    }
  }
  return { lineNumber, column };
}

function advancePositionByText(
  startLineNumber: number,
  startColumn: number,
  leadingWhitespace: string
): { lineNumber: number; column: number } {
  let lineNumber = startLineNumber;
  let column = startColumn;
  for (let i = 0; i < leadingWhitespace.length; i += 1) {
    if (leadingWhitespace[i] === '\n') {
      lineNumber += 1;
      column = 1;
    } else if (leadingWhitespace[i] !== '\r') {
      column += 1;
    }
  }
  return { lineNumber, column };
}

/**
 * 仅提取当前非空高亮选区对应的 SQL 与起止位置；未选中或仅空白时返回 null。
 */
export function extractSelectionSql(
  params: Pick<ExtractSqlParams, 'fullText' | 'selection' | 'getValueInRange'>
): SQLExecuteRequest | null {
  const { fullText, selection, getValueInRange } = params;
  if (!selection || selection.isEmpty() || !getValueInRange) {
    return null;
  }

  const rawSelected = getValueInRange(selection);
  const leadingMatch = rawSelected.match(/^\s*/);
  const leadingWs = leadingMatch ? leadingMatch[0] : '';
  const trimmed = rawSelected.trim();
  if (!trimmed) {
    return null;
  }

  const startPos = advancePositionByText(
    selection.startLineNumber,
    selection.startColumn,
    leadingWs
  );
  return {
    sql: trimmed,
    isPartial: trimmed !== fullText.trim(),
    startLineNumber: startPos.lineNumber,
    startColumn: startPos.column,
  };
}

export interface ExecutableStatementItem {
  sql: string;
  startLineNumber: number;
  startColumn: number;
}

/**
 * 按 `;` 切分为多条可执行语句，并换算每条语句在编辑器中的绝对起始行列（1-based）。
 */
export function splitExecutableStatements(
  text: string,
  baseStartLine = 1,
  baseStartColumn = 1
): ExecutableStatementItem[] {
  const spans = splitSqlStatementsWithOffsets(text);
  return spans.map((span) => {
    const localPos = offsetToLineColumn(text, span.startOffset);
    return {
      sql: span.sql,
      startLineNumber: baseStartLine + (localPos.lineNumber - 1),
      startColumn:
        localPos.lineNumber === 1
          ? baseStartColumn + (localPos.column - 1)
          : localPos.column,
    };
  });
}

/**
 * 从当前编辑器状态提取要执行的 SQL（选区优先 -> 多语句光标定位 -> 全文）。
 */
export function extractSqlToExecute(params: ExtractSqlParams): SQLExecuteRequest {
  const { fullText, position, getOffsetAt, getPositionAt } = params;

  const selected = extractSelectionSql(params);
  if (selected) {
    return selected;
  }

  if (position && getOffsetAt && getPositionAt) {
    const spans = splitSqlStatementsWithOffsets(fullText);
    if (spans.length > 1) {
      const activeSpan = findStatementAtOffset(fullText, getOffsetAt(position));
      if (activeSpan) {
        const startPos = getPositionAt(activeSpan.startOffset);
        return {
          sql: activeSpan.sql,
          isPartial: true,
          startLineNumber: startPos.lineNumber,
          startColumn: startPos.column,
        };
      }
    }
  }

  return {
    sql: fullText,
    isPartial: false,
    startLineNumber: 1,
    startColumn: 1,
  };
}
