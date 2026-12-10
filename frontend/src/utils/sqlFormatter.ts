/**
 * SQL 格式化工具
 * 使用 sql-formatter 库实现 DataGrip 风格的专业 SQL 格式化
 * 
 * @module sqlFormatter
 */

import { format, type FormatOptionsWithLanguage } from 'sql-formatter';

/**
 * DataGrip 风格 SQL 格式化配置
 * - 使用 DuckDB 方言（sql-formatter 原生支持）
 * - SELECT 列表每列一行
 * - JOIN 条件正确对齐
 * - 关键字大写
 */
const DATAGRIP_FORMAT_OPTIONS: FormatOptionsWithLanguage = {
  language: 'duckdb',  // sql-formatter 原生支持 DuckDB
  tabWidth: 4,
  useTabs: false,
  keywordCase: 'upper',
  identifierCase: 'preserve',
  dataTypeCase: 'upper',
  functionCase: 'upper',
  linesBetweenQueries: 2,
  denseOperators: false,
  newlineBeforeSemicolon: false,
  indentStyle: 'standard',
  logicalOperatorNewline: 'before',
  expressionWidth: 50,
};

/**
 * 紧凑格式化配置（单行）
 */
const COMPACT_FORMAT_OPTIONS: FormatOptionsWithLanguage = {
  language: 'duckdb',
  keywordCase: 'upper',
  identifierCase: 'preserve',
};

/**
 * 格式化 SQL（DataGrip 风格）
 * 
 * 特性：
 * - SELECT 列表每列一行
 * - JOIN 条件正确对齐
 * - 关键字大写
 * - 保留注释和字符串字面量
 * 
 * 降级策略：
 * - 格式化失败时返回原始 SQL
 * - 格式化结果异常时返回原始 SQL
 * 
 * @param sql - 要格式化的 SQL 语句
 * @returns 格式化后的 SQL，失败时返回原始 SQL
 * 
 * @example
 * ```ts
 * const formatted = formatSQLDataGrip('select a,b from t where x=1');
 * // 返回:
 * // SELECT
 * //     a,
 * //     b
 * // FROM
 * //     t
 * // WHERE
 * //     x = 1
 * ```
 */
export function formatSQLDataGrip(sql: string): string {
  if (!sql.trim()) return sql;
  
  try {
    const formatted = format(sql, DATAGRIP_FORMAT_OPTIONS);
    
    // 降级检查：格式化结果异常时返回原始 SQL
    // 如果格式化后长度比原始短超过 50%，认为格式化异常
    if (formatted.length < sql.length * 0.5) {
      console.warn('[sqlFormatter] 格式化结果异常，返回原始 SQL');
      return sql;
    }
    
    return formatted;
  } catch (error) {
    console.error('[sqlFormatter] SQL 格式化失败:', error);
    // 格式化失败时返回原始 SQL
    return sql;
  }
}

/**
 * 紧凑格式化 SQL（单行）
 * 
 * 将 SQL 压缩为单行，移除多余空白，保留关键字大写
 * 
 * @param sql - 要格式化的 SQL 语句
 * @returns 紧凑格式化后的 SQL
 * 
 * @example
 * ```ts
 * const compact = formatSQLCompact('SELECT\n  a,\n  b\nFROM t');
 * // 返回: "SELECT a, b FROM t"
 * ```
 */
export function formatSQLCompact(sql: string): string {
  if (!sql.trim()) return sql;
  
  try {
    // 先用 sql-formatter 处理关键字大写
    const formatted = format(sql, COMPACT_FORMAT_OPTIONS);
    // 然后压缩为单行
    return formatted.replace(/\s+/g, ' ').trim();
  } catch {
    // 格式化失败时简单压缩
    return sql.replace(/\s+/g, ' ').trim();
  }
}

/**
 * 检查 SQL 是否包含 DuckDB 特有语法
 * 
 * sql-formatter 使用 PostgreSQL 方言，部分 DuckDB 特有语法可能不支持：
 * - EXCLUDE/REPLACE 列
 * - PIVOT/UNPIVOT
 * - QUALIFY 子句
 * - SAMPLE 子句
 * 
 * @param sql - 要检查的 SQL 语句
 * @returns 是否包含 DuckDB 特有语法
 */
export function hasDuckDBSpecificSyntax(sql: string): boolean {
  const upperSQL = sql.toUpperCase();
  const duckdbKeywords = [
    /\bEXCLUDE\s*\(/,
    /\bREPLACE\s*\(/,
    /\bPIVOT\b/,
    /\bUNPIVOT\b/,
    /\bQUALIFY\b/,
    /\bSAMPLE\b/,
  ];
  
  return duckdbKeywords.some(pattern => pattern.test(upperSQL));
}

function expandCompactCreateTableDDL(sql: string): string {
  const trimmed = sql.trim();
  if (!trimmed) return sql;

  // Locate statement start skipping leading comments/whitespace
  let pos = 0;
  while (pos < trimmed.length) {
    if (/\s/.test(trimmed[pos])) {
      pos += 1;
      continue;
    }
    if (trimmed.startsWith('--', pos)) {
      const nl = trimmed.indexOf('\n', pos);
      pos = nl === -1 ? trimmed.length : nl + 1;
      continue;
    }
    if (trimmed.startsWith('/*', pos)) {
      const endComment = trimmed.indexOf('*/', pos + 2);
      pos = endComment === -1 ? trimmed.length : endComment + 2;
      continue;
    }
    break;
  }

  const head = trimmed.slice(pos);
  if (!/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?TABLE\b/i.test(head)) {
    return sql;
  }

  // Scan for the outer column-definition (...) block outside quotes/comments
  let quote: "'" | '"' | '`' | null = null;
  let inLineComment = false;
  let inBlockComment = false;
  let openParen = -1;
  let closeParen = -1;
  let depth = 0;

  for (let i = pos; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    const next = trimmed[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\' && quote === "'") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (next === quote) {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }

    if (ch === '(') {
      if (depth === 0) {
        const beforeParen = trimmed.slice(pos, i);
        if (/\bAS\s*$/i.test(beforeParen)) {
          return sql;
        }
        openParen = i;
      }
      depth += 1;
    } else if (ch === ')' && depth > 0) {
      depth -= 1;
      if (depth === 0) {
        closeParen = i;
        break;
      }
    }
  }

  if (openParen < 0 || closeParen < 0) {
    return sql;
  }

  const inner = trimmed.slice(openParen + 1, closeParen);
  if (!inner.trim() || inner.includes('\n')) {
    return sql;
  }

  const rawSuffix = trimmed.slice(closeParen + 1);
  if (/^\s*AS\b/i.test(rawSuffix)) {
    return sql;
  }

  // Split inner column/constraint definitions at depth 0 commas
  const items: string[] = [];
  let itemStart = 0;
  let innerDepth = 0;
  quote = null;
  inLineComment = false;
  inBlockComment = false;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    const next = inner[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\' && quote === "'") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (next === quote) {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }

    if (ch === '(') {
      innerDepth += 1;
    } else if (ch === ')' && innerDepth > 0) {
      innerDepth -= 1;
    } else if (ch === ',' && innerDepth === 0) {
      const part = inner.slice(itemStart, i).trim();
      if (part) items.push(part);
      itemStart = i + 1;
    }
  }

  const tailItem = inner.slice(itemStart).trim();
  if (tailItem) items.push(tailItem);
  if (items.length === 0) {
    return sql;
  }

  const prefix = trimmed.slice(0, openParen).trimEnd();
  const suffixTrimmed = rawSuffix.trimStart();
  const formattedSuffix =
    !suffixTrimmed || suffixTrimmed.startsWith(';')
      ? suffixTrimmed
      : ` ${suffixTrimmed}`;

  return `${prefix} (\n${items.map((item) => `    ${item}`).join(',\n')}\n)${formattedSuffix}`;
}

/**
 * 生成默认格式化后的表预览/复制 SELECT 语句。
 */
export function buildFormattedTableSelectSQL(
  qualifiedName: string,
  limit: number
): string {
  return formatSQLDataGrip(`SELECT * FROM ${qualifiedName} LIMIT ${limit};`);
}

/**
 * 格式化建表/视图 DDL 语句（支持 DuckDB 方言与外部库 DDL 兜底）。
 */
export function formatTableDDL(ddl: string): string {
  if (!ddl.trim()) return ddl;

  let formatted: string | null = null;
  try {
    formatted = format(ddl, DATAGRIP_FORMAT_OPTIONS);
  } catch {
    try {
      formatted = format(ddl, { ...DATAGRIP_FORMAT_OPTIONS, language: 'sql' });
    } catch (error) {
      console.error('[sqlFormatter] DDL 格式化失败:', error);
      return ddl;
    }
  }

  if (!formatted || formatted.length < ddl.length * 0.5) {
    return ddl;
  }

  return expandCompactCreateTableDDL(formatted);
}

