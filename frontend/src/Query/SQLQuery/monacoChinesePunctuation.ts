/**
 * SQL 编辑器中文/全角标点误用检测与 Monaco 黄色方框高亮工具。
 * - 仅扫描 SQL 语法区，跳过注释（--、/* *\/）、$$...$$、正常闭合的 '...' 字符串与单行闭合的 "..." 标识符（如 "金额（元）"）。
 * - 若引号未闭合且遇到弯引号/全角引号（如 "业务域” 或 'abc’），也会标出有问题的符号及后续误用标点。
 */
import type * as Monaco from 'monaco-editor/editor/editor.api';

export interface ChinesePunctuationSpec {
  suggested: string;
  codepoint: string;
  zhName: string;
  enName: string;
}

export interface ChinesePunctuationIssue extends ChinesePunctuationSpec {
  line: number;
  column: number;
  endColumn: number;
  char: string;
}

export const CHINESE_PUNCTUATION_CLASS_NAME = 'dq-sql-fullwidth-punct';

export const CHINESE_PUNCTUATION_MAP: Record<string, ChinesePunctuationSpec> = {
  '，': { suggested: ',', codepoint: 'U+FF0C', zhName: '全角逗号', enName: 'Fullwidth Comma' },
  '“': { suggested: '"', codepoint: 'U+201C', zhName: '中文左双引号', enName: 'Left Double Quotation Mark' },
  '”': { suggested: '"', codepoint: 'U+201D', zhName: '中文右双引号', enName: 'Right Double Quotation Mark' },
  '‘': { suggested: "'", codepoint: 'U+2018', zhName: '中文左单引号', enName: 'Left Single Quotation Mark' },
  '’': { suggested: "'", codepoint: 'U+2019', zhName: '中文右单引号', enName: 'Right Single Quotation Mark' },
  '；': { suggested: ';', codepoint: 'U+FF1B', zhName: '全角分号', enName: 'Fullwidth Semicolon' },
  '（': { suggested: '(', codepoint: 'U+FF08', zhName: '全角左括号', enName: 'Fullwidth Left Parenthesis' },
  '）': { suggested: ')', codepoint: 'U+FF09', zhName: '全角右括号', enName: 'Fullwidth Right Parenthesis' },
  '：': { suggested: ':', codepoint: 'U+FF1A', zhName: '全角冒号', enName: 'Fullwidth Colon' },
  '。': { suggested: '.', codepoint: 'U+3002', zhName: '中文句号', enName: 'Ideographic Full Stop' },
  '．': { suggested: '.', codepoint: 'U+FF0E', zhName: '全角句号', enName: 'Fullwidth Full Stop' },
  '、': { suggested: ',', codepoint: 'U+3001', zhName: '中文顿号', enName: 'Ideographic Comma' },
  '＝': { suggested: '=', codepoint: 'U+FF1D', zhName: '全角等号', enName: 'Fullwidth Equals Sign' },
  '＜': { suggested: '<', codepoint: 'U+FF1C', zhName: '全角小于号', enName: 'Fullwidth Less-Than Sign' },
  '＞': { suggested: '>', codepoint: 'U+FF1E', zhName: '全角大于号', enName: 'Fullwidth Greater-Than Sign' },
  '！': { suggested: '!', codepoint: 'U+FF01', zhName: '全角感叹号', enName: 'Fullwidth Exclamation Mark' },
  '？': { suggested: '?', codepoint: 'U+FF1F', zhName: '全角问号', enName: 'Fullwidth Question Mark' },
  '＋': { suggested: '+', codepoint: 'U+FF0B', zhName: '全角加号', enName: 'Fullwidth Plus Sign' },
  '－': { suggested: '-', codepoint: 'U+FF0D', zhName: '全角减号', enName: 'Fullwidth Hyphen-Minus' },
  '＊': { suggested: '*', codepoint: 'U+FF0A', zhName: '全角星号', enName: 'Fullwidth Asterisk' },
  '／': { suggested: '/', codepoint: 'U+FF0F', zhName: '全角斜杠', enName: 'Fullwidth Solidus' },
  '【': { suggested: '[', codepoint: 'U+3010', zhName: '中文左方括号', enName: 'Left Black Lenticular Bracket' },
  '】': { suggested: ']', codepoint: 'U+3011', zhName: '中文右方括号', enName: 'Right Black Lenticular Bracket' },
  '［': { suggested: '[', codepoint: 'U+FF3B', zhName: '全角左方括号', enName: 'Fullwidth Left Square Bracket' },
  '］': { suggested: ']', codepoint: 'U+FF3D', zhName: '全角右方括号', enName: 'Fullwidth Right Square Bracket' },
  '｛': { suggested: '{', codepoint: 'U+FF5B', zhName: '全角左花括号', enName: 'Fullwidth Left Curly Bracket' },
  '｝': { suggested: '}', codepoint: 'U+FF5D', zhName: '全角右花括号', enName: 'Fullwidth Right Curly Bracket' },
  '＂': { suggested: '"', codepoint: 'U+FF02', zhName: '全角双引号', enName: 'Fullwidth Quotation Mark' },
  '＇': { suggested: "'", codepoint: 'U+FF07', zhName: '全角单引号', enName: 'Fullwidth Apostrophe' },
  '　': { suggested: ' ', codepoint: 'U+3000', zhName: '全角空格', enName: 'Ideographic Space' },
};

const DOUBLE_CURLY_QUOTES = new Set(['“', '”', '＂']);
const SINGLE_CURLY_QUOTES = new Set(['‘', '’', '＇']);

function findClosingSingleQuote(sql: string, openIndex: number): number {
  for (let i = openIndex + 1; i < sql.length; i += 1) {
    if (sql[i] === "'") {
      if (sql[i + 1] === "'") {
        i += 1;
        continue;
      }
      return i;
    }
  }
  return -1;
}

type DoubleQuoteScanResult =
  | { kind: 'closed'; closeIndex: number }
  | { kind: 'curly_broken'; curlyIndex: number }
  | { kind: 'unterminated'; endIndex: number };

function isSeparatorBeforeOpeningQuote(ch: string | undefined): boolean {
  if (!ch) return false;
  if (/\s/.test(ch)) return true;
  if (',;([=+*/<>!-|&'.includes(ch)) return true;
  return Boolean(CHINESE_PUNCTUATION_MAP[ch]) && !DOUBLE_CURLY_QUOTES.has(ch);
}

function isIdentifierStartAfterOpeningQuote(ch: string | undefined): boolean {
  if (!ch) return false;
  if (/\s/.test(ch)) return false;
  if (ch.charCodeAt(0) <= 0x7f) {
    return /[A-Za-z0-9_$]/.test(ch);
  }
  return !CHINESE_PUNCTUATION_MAP[ch];
}

function looksLikeNextOpeningQuote(sql: string, quoteIndex: number): boolean {
  return (
    isSeparatorBeforeOpeningQuote(sql[quoteIndex - 1]) &&
    isIdentifierStartAfterOpeningQuote(sql[quoteIndex + 1])
  );
}

function scanDoubleQuote(sql: string, openIndex: number): DoubleQuoteScanResult {
  let i = openIndex + 1;
  let firstCurlyOnLine = -1;

  // Pass 1: scan remainder of current line
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '\n' || ch === '\r') {
      break;
    }
    if (ch === '"') {
      if (sql[i + 1] === '"') {
        i += 2;
        continue;
      }
      if (firstCurlyOnLine >= 0 && looksLikeNextOpeningQuote(sql, i)) {
        return { kind: 'curly_broken', curlyIndex: firstCurlyOnLine };
      }
      return { kind: 'closed', closeIndex: i };
    }
    if (firstCurlyOnLine < 0 && DOUBLE_CURLY_QUOTES.has(ch)) {
      firstCurlyOnLine = i;
    }
    i += 1;
  }

  const lineEnd = i;

  // Pass 2: check for a genuine closing ASCII double quote on a later line
  let scan = lineEnd;
  while (scan < sql.length) {
    if (sql[scan] === '"') {
      if (sql[scan + 1] === '"') {
        scan += 2;
        continue;
      }
      if (!looksLikeNextOpeningQuote(sql, scan)) {
        return { kind: 'closed', closeIndex: scan };
      }
      break;
    }
    scan += 1;
  }

  // Pass 3: unterminated
  if (firstCurlyOnLine >= 0) {
    return { kind: 'curly_broken', curlyIndex: firstCurlyOnLine };
  }
  return { kind: 'unterminated', endIndex: lineEnd };
}

function findClosingDollarQuote(sql: string, openIndex: number): number {
  for (let i = openIndex + 2; i < sql.length; i += 1) {
    if (sql[i] === '$' && sql[i + 1] === '$') {
      return i + 1;
    }
  }
  return -1;
}

export function findChinesePunctuationIssues(sql: string): ChinesePunctuationIssue[] {
  if (!sql) return [];

  const issues: ChinesePunctuationIssue[] = [];
  let line = 1;
  let column = 1;

  const pushIssue = (ch: string, issueLine: number, issueColumn: number) => {
    const spec = CHINESE_PUNCTUATION_MAP[ch];
    if (!spec) return;
    issues.push({
      ...spec,
      char: ch,
      line: issueLine,
      column: issueColumn,
      endColumn: issueColumn + 1,
    });
  };

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === '\n') {
      line += 1;
      column = 1;
      i += 1;
      continue;
    }

    // 单行注释 -- ...
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') {
        i += 1;
        column += 1;
      }
      continue;
    }

    // 块注释 /* ... */（支持嵌套）
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      column += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '\n') {
          line += 1;
          column = 1;
          i += 1;
          continue;
        }
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
          column += 2;
          continue;
        }
        if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
          column += 2;
          continue;
        }
        i += 1;
        column += 1;
      }
      continue;
    }

    // $$...$$ 美元字符串
    if (ch === '$' && next === '$') {
      const closeIdx = findClosingDollarQuote(sql, i);
      const limit = closeIdx >= 0 ? closeIdx + 1 : sql.length;
      while (i < limit) {
        if (sql[i] === '\n') {
          line += 1;
          column = 1;
        } else {
          column += 1;
        }
        i += 1;
      }
      continue;
    }

    // 单引号字符串 '...'
    if (ch === "'") {
      const closeIdx = findClosingSingleQuote(sql, i);
      if (closeIdx >= 0) {
        while (i <= closeIdx) {
          if (sql[i] === '\n') {
            line += 1;
            column = 1;
          } else {
            column += 1;
          }
          i += 1;
        }
      } else {
        i += 1;
        column += 1;
        let brokenByCurly = false;
        while (i < sql.length) {
          const inner = sql[i];
          if (inner === '\n') {
            line += 1;
            column = 1;
            i += 1;
            continue;
          }
          if (SINGLE_CURLY_QUOTES.has(inner)) {
            pushIssue(inner, line, column);
            brokenByCurly = true;
          } else if (brokenByCurly && CHINESE_PUNCTUATION_MAP[inner]) {
            pushIssue(inner, line, column);
          }
          i += 1;
          column += 1;
        }
      }
      continue;
    }

    // 双引号标识符 "..."（闭合引号内允许中文标点，若遇弯双引号破坏定界则标出误用符号）
    if (ch === '"') {
      const scan = scanDoubleQuote(sql, i);
      if (scan.kind === 'closed') {
        while (i <= scan.closeIndex) {
          if (sql[i] === '\n') {
            line += 1;
            column = 1;
          } else {
            column += 1;
          }
          i += 1;
        }
      } else if (scan.kind === 'curly_broken') {
        const curlyCol = column + (scan.curlyIndex - i);
        pushIssue(sql[scan.curlyIndex], line, curlyCol);
        i = scan.curlyIndex + 1;
        column = curlyCol + 1;
      } else {
        column += scan.endIndex - i;
        i = scan.endIndex;
      }
      continue;
    }

    if (CHINESE_PUNCTUATION_MAP[ch]) {
      pushIssue(ch, line, column);
    }

    i += 1;
    column += 1;
  }

  return issues;
}

export function buildChinesePunctuationDecorations(
  monacoApi: {
    Range: typeof Monaco.Range;
    editor?: { OverviewRulerLane?: { Right?: number } };
  },
  issues: readonly ChinesePunctuationIssue[],
  options: {
    formatHover: (issue: ChinesePunctuationIssue) => string;
    overviewColor: string;
  }
): Monaco.editor.IModelDeltaDecoration[] {
  const lane = monacoApi.editor?.OverviewRulerLane?.Right ?? 4;
  return issues.map((issue) => ({
    range: new monacoApi.Range(issue.line, issue.column, issue.line, issue.endColumn),
    options: {
      className: CHINESE_PUNCTUATION_CLASS_NAME,
      hoverMessage: { value: options.formatHover(issue) },
      overviewRuler: {
        color: options.overviewColor,
        position: lane,
      },
    },
  }));
}
