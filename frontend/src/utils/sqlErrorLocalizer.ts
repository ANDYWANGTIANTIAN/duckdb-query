/**
 * 前端 SQL 运行报错中文化与排错提示引擎。
 * 后端异常遵循 AGENTS.md（pylint W9020-W9023）保持纯英文与结构化字段；
 * 前端展示层据此映射为中文摘要、分类与可执行修复建议，并保留原始英文报错供折叠查看与 AI 修复。
 */
import type { TFunction } from 'i18next';
import type { ApiError } from '@/api';

function cleanErrorMessage(message: string): string {
  if (!message) return '';
  return message
    .replace(/^Error:\s*/i, '')
    .replace(/^Exception:\s*/i, '')
    .trim();
}

export interface LocalizedSqlError {
  category?: string;
  summary: string;
  hint?: string;
  rawMessage: string;
  matched: boolean;
}

export interface LocalizeSqlErrorOptions {
  language?: string;
  t?: TFunction;
}

interface StructuredPunctuationItem {
  char?: unknown;
  suggested?: unknown;
  line?: unknown;
  column?: unknown;
}

interface ApiErrorShape {
  message?: unknown;
  code?: unknown;
  details?: {
    error_kind?: unknown;
    sql_location?: {
      line?: unknown;
      column?: unknown;
    };
    fullwidth_punctuation?: StructuredPunctuationItem[];
  };
}

const BOILERPLATE_PREFIX_RE =
  /^(?:Query execution failed|Federated query execution failed|SQL execution failed|Error|Exception)\s*:\s*/i;

const LINE_BLOCK_RE = /\r?\n\s*LINE\s+(\d+)\s*:[\s\S]*$/i;

function interpolate(
  template: string,
  params?: Record<string, string | number>
): string {
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) =>
    Object.prototype.hasOwnProperty.call(params, key)
      ? String(params[key])
      : `{{${key}}}`
  );
}

function resolveMsg(
  t: TFunction | undefined,
  isZh: boolean,
  key: string,
  zhDefault: string,
  enDefault: string,
  params?: Record<string, string | number>
): string {
  const fallback = interpolate(isZh ? zhDefault : enDefault, params);
  if (!t) return fallback;
  try {
    const translated = t(key, {
      defaultValue: fallback,
      ...(params ?? {}),
    } as Record<string, unknown>);
    if (
      typeof translated === 'string' &&
      translated.length > 0 &&
      translated !== key &&
      !translated.includes('{{')
    ) {
      return translated;
    }
  } catch {
    // 某些测试 mock 仅接收 string 参数，回退到内置插值结果
  }
  return fallback;
}

function stripBoilerplatePrefixes(message: string): string {
  let text = cleanErrorMessage(message).trim();
  for (let i = 0; i < 4; i += 1) {
    const next = text.replace(BOILERPLATE_PREFIX_RE, '').trim();
    if (next === text) break;
    text = next;
  }
  return text;
}

function extractLocation(
  shape: ApiErrorShape | null,
  coreMessage: string,
  fallbackLine?: number
): { line?: number; column?: number } {
  const loc = shape?.details?.sql_location;
  if (
    loc &&
    typeof loc.line === 'number' &&
    typeof loc.column === 'number'
  ) {
    return { line: loc.line, column: loc.column };
  }
  const msgLoc = coreMessage.match(/at line (\d+),\s*column (\d+)/i);
  if (msgLoc) {
    return { line: Number(msgLoc[1]), column: Number(msgLoc[2]) };
  }
  return fallbackLine !== undefined ? { line: fallbackLine } : {};
}

interface DuckDbClassSpec {
  key: string;
  zh: string;
  en: string;
}

const DUCKDB_ERROR_CLASSES: Record<string, DuckDbClassSpec> = {
  parser: { key: 'parserError', zh: 'SQL 解析错误', en: 'SQL Parser Error' },
  syntax: { key: 'syntaxError', zh: 'SQL 语法错误', en: 'SQL Syntax Error' },
  binder: { key: 'binderError', zh: '语义绑定错误', en: 'Binder Error' },
  catalog: { key: 'catalogError', zh: '对象目录错误', en: 'Catalog Error' },
  conversion: { key: 'conversionError', zh: '类型转换错误', en: 'Conversion Error' },
  'out of range': { key: 'outOfRangeError', zh: '数值越界错误', en: 'Out of Range Error' },
  'invalid input': { key: 'invalidInputError', zh: '输入无效', en: 'Invalid Input Error' },
  constraint: { key: 'constraintError', zh: '约束冲突错误', en: 'Constraint Error' },
  io: { key: 'ioError', zh: '文件读写错误', en: 'IO Error' },
  http: { key: 'httpError', zh: '网络请求错误', en: 'HTTP Error' },
  'out of memory': { key: 'outOfMemoryError', zh: '内存不足', en: 'Out of Memory Error' },
  transactioncontext: {
    key: 'transactionError',
    zh: '事务上下文错误',
    en: 'Transaction Error',
  },
  'not implemented': {
    key: 'notImplementedError',
    zh: '功能暂不支持',
    en: 'Not Implemented Error',
  },
  serialization: {
    key: 'serializationError',
    zh: '序列化错误',
    en: 'Serialization Error',
  },
  invalid: { key: 'invalidError', zh: '参数无效', en: 'Invalid Error' },
};

export function localizeSqlError(
  error: Error | ApiError | string | null | undefined,
  options?: LocalizeSqlErrorOptions
): LocalizedSqlError {
  const isZh = (options?.language ?? 'zh').toLowerCase().startsWith('zh');
  const t = options?.t;

  const shape: ApiErrorShape | null =
    error && typeof error === 'object' ? (error as ApiErrorShape) : null;
  const rawInput =
    typeof error === 'string'
      ? error
      : typeof shape?.message === 'string'
        ? shape.message
        : '';

  const rawMessage = cleanErrorMessage(rawInput);
  if (!rawMessage) {
    return { summary: '', rawMessage: '', matched: false };
  }

  if (!isZh) {
    return { summary: rawMessage, rawMessage, matched: false };
  }

  const normalizedBody = stripBoilerplatePrefixes(rawMessage);
  const lineMatch = normalizedBody.match(LINE_BLOCK_RE);
  const snippetLine = lineMatch ? Number(lineMatch[1]) : undefined;
  const coreMessage = normalizedBody.replace(LINE_BLOCK_RE, '').trim();

  const msg = (
    key: string,
    zhDefault: string,
    enDefault: string,
    params?: Record<string, string | number>
  ) => resolveMsg(t, isZh, key, zhDefault, enDefault, params);

  const cat = (key: string, zhDefault: string, enDefault: string) =>
    msg(`query.sqlErrors.categories.${key}`, zhDefault, enDefault);

  const errCode = typeof shape?.code === 'string' ? shape.code : '';
  const errorKind =
    typeof shape?.details?.error_kind === 'string' ? shape.details.error_kind : '';

  // ---------- Tier 1：结构化 error_kind / 错误码 / 后端特定校验信息 ----------
  const punctFromMsg = coreMessage.match(
    /unexpected Chinese\/fullwidth punctuation "([^"]+)" \([^)]+\) at line (\d+), column (\d+)\.\s*Replace with ASCII "([^"]+)"/i
  );
  if (errorKind === 'fullwidth_punctuation' || punctFromMsg) {
    const firstPunct = Array.isArray(shape?.details?.fullwidth_punctuation)
      ? shape?.details?.fullwidth_punctuation[0]
      : undefined;
    const ch =
      firstPunct && typeof firstPunct.char === 'string'
        ? firstPunct.char
        : (punctFromMsg?.[1] ?? '，');
    const suggested =
      firstPunct && typeof firstPunct.suggested === 'string'
        ? firstPunct.suggested
        : (punctFromMsg?.[4] ?? ',');
    const loc = extractLocation(shape, coreMessage, snippetLine);
    const line =
      firstPunct && typeof firstPunct.line === 'number'
        ? firstPunct.line
        : (loc.line ?? (punctFromMsg ? Number(punctFromMsg[2]) : 1));
    const column =
      firstPunct && typeof firstPunct.column === 'number'
        ? firstPunct.column
        : (loc.column ?? (punctFromMsg ? Number(punctFromMsg[3]) : 1));
    return {
      category: cat('fullwidthPunctuation', '中文/全角符号误用', 'Fullwidth Punctuation'),
      summary: msg(
        'query.sqlErrors.messages.fullwidthPunctuation',
        '第 {{line}} 行第 {{column}} 列疑似误用了中文/全角符号「{{char}}」，请替换为英文符号「{{suggested}}」',
        'Unexpected fullwidth punctuation "{{char}}" at line {{line}}, column {{column}}; replace with "{{suggested}}"',
        { line, column, char: ch, suggested }
      ),
      hint: msg(
        'query.sqlErrors.hints.fullwidthPunctuation',
        'SQL 语法中的逗号、引号、括号、分号必须使用英文半角符号；若需在文本或列名中保留中文符号，请用英文引号 "" 或 \'\' 包裹。',
        'Use ASCII punctuation in SQL syntax, or wrap Chinese identifiers/text in ASCII quotes.'
      ),
      rawMessage,
      matched: true,
    };
  }

  if (
    errorKind === 'unterminated_double_quote' ||
    /unterminated double-quoted identifier/i.test(coreMessage)
  ) {
    const loc = extractLocation(shape, coreMessage, snippetLine);
    return {
      category: cat('unclosedQuote', '引号未闭合', 'Unclosed Quote'),
      summary:
        loc.line !== undefined && loc.column !== undefined
          ? msg(
              'query.sqlErrors.messages.unterminatedDoubleQuoteAt',
              '第 {{line}} 行第 {{column}} 列的双引号（"）未正确闭合',
              'Unterminated double quote (") at line {{line}}, column {{column}}',
              { line: loc.line, column: loc.column }
            )
          : msg(
              'query.sqlErrors.messages.unterminatedDoubleQuote',
              '双引号标识符（"）未正确闭合',
              'Unterminated double-quoted identifier (")'
            ),
      hint: msg(
        'query.sqlErrors.hints.unterminatedDoubleQuote',
        '请检查是否缺少配对的英文双引号，或存在多余重复的双引号（如 ""列名""）。',
        'Check for a missing closing ASCII double quote or duplicate double quotes.'
      ),
      rawMessage,
      matched: true,
    };
  }

  if (
    errorKind === 'unterminated_single_quote' ||
    /unterminated single-quoted string/i.test(coreMessage)
  ) {
    const loc = extractLocation(shape, coreMessage, snippetLine);
    return {
      category: cat('unclosedQuote', '引号未闭合', 'Unclosed Quote'),
      summary:
        loc.line !== undefined && loc.column !== undefined
          ? msg(
              'query.sqlErrors.messages.unterminatedSingleQuoteAt',
              '第 {{line}} 行第 {{column}} 列的单引号（\'）未正确闭合',
              'Unterminated single quote (\') at line {{line}}, column {{column}}',
              { line: loc.line, column: loc.column }
            )
          : msg(
              'query.sqlErrors.messages.unterminatedSingleQuote',
              '单引号字符串（\'）未正确闭合',
              'Unterminated single-quoted string (\')'
            ),
      hint: msg(
        'query.sqlErrors.hints.unterminatedSingleQuote',
        '字符串必须使用成对的英文单引号包裹；若字符串内包含单引号请写成两个单引号（\'\'）。',
        'Wrap strings in matching ASCII single quotes; escape inner single quotes as \'\'.'
      ),
      rawMessage,
      matched: true,
    };
  }

  if (
    errorKind === 'unterminated_block_comment' ||
    /unterminated block comment/i.test(coreMessage)
  ) {
    const loc = extractLocation(shape, coreMessage, snippetLine);
    return {
      category: cat('unclosedComment', '注释未闭合', 'Unclosed Comment'),
      summary:
        loc.line !== undefined && loc.column !== undefined
          ? msg(
              'query.sqlErrors.messages.unterminatedBlockCommentAt',
              '第 {{line}} 行第 {{column}} 列的块注释（/*）缺少结束标记 */',
              'Unterminated block comment (/*) at line {{line}}, column {{column}}',
              { line: loc.line, column: loc.column }
            )
          : msg(
              'query.sqlErrors.messages.unterminatedBlockComment',
              '块注释（/*）缺少结束标记 */',
              'Unterminated block comment (/*)'
            ),
      hint: msg(
        'query.sqlErrors.hints.unterminatedBlockComment',
        '请在注释末尾补全 */。',
        'Close the block comment with */.'
      ),
      rawMessage,
      matched: true,
    };
  }

  if (
    errorKind === 'unterminated_dollar_quote' ||
    /unterminated dollar-quoted string/i.test(coreMessage)
  ) {
    const loc = extractLocation(shape, coreMessage, snippetLine);
    return {
      category: cat('unclosedString', '字符串未闭合', 'Unclosed String'),
      summary:
        loc.line !== undefined && loc.column !== undefined
          ? msg(
              'query.sqlErrors.messages.unterminatedDollarQuoteAt',
              '第 {{line}} 行第 {{column}} 列的美元引号字符串（$$）未闭合',
              'Unterminated dollar-quoted string ($$) at line {{line}}, column {{column}}',
              { line: loc.line, column: loc.column }
            )
          : msg(
              'query.sqlErrors.messages.unterminatedDollarQuote',
              '美元引号字符串（$$）未闭合',
              'Unterminated dollar-quoted string ($$)'
            ),
      hint: msg(
        'query.sqlErrors.hints.unterminatedDollarQuote',
        '请在字符串末尾补全 $$。',
        'Close the dollar-quoted string with $$.'
      ),
      rawMessage,
      matched: true,
    };
  }

  if (
    errorKind === 'multiple_statements' ||
    /Multiple SQL statements cannot be executed in a single request/i.test(coreMessage)
  ) {
    return {
      category: cat('multipleStatements', '多语句限制', 'Multiple Statements'),
      summary: msg(
        'query.sqlErrors.messages.multipleStatements',
        '单次请求不支持同时执行多条 SQL 语句',
        'Multiple SQL statements cannot be executed in a single request'
      ),
      hint: msg(
        'query.sqlErrors.hints.multipleStatements',
        '请使用分号分隔后通过「运行全部」串行执行，或划选单条语句执行。',
        'Separate statements with semicolons and run via Execute All or select a single statement.'
      ),
      rawMessage,
      matched: true,
    };
  }

  const starterMatch = coreMessage.match(
    /SQL syntax error near "([^"]+)" at line (\d+), column (\d+):\s*unrecognized statement starter/i
  );
  if (errorKind === 'unrecognized_statement_starter' || starterMatch) {
    const loc = extractLocation(shape, coreMessage, snippetLine);
    const token = starterMatch?.[1] ?? '';
    const line = loc.line ?? (starterMatch ? Number(starterMatch[2]) : 1);
    const column = loc.column ?? (starterMatch ? Number(starterMatch[3]) : 1);
    return {
      category: cat('syntaxError', '语法错误', 'Syntax Error'),
      summary: token
        ? msg(
            'query.sqlErrors.messages.unrecognizedStarter',
            '第 {{line}} 行第 {{column}} 列附近的语句开头「{{token}}」无法识别',
            'Unrecognized statement starter "{{token}}" at line {{line}}, column {{column}}',
            { line, column, token }
          )
        : msg(
            'query.sqlErrors.messages.unrecognizedStarterGeneric',
            '第 {{line}} 行第 {{column}} 列附近的 SQL 语句开头无法识别',
            'Unrecognized statement starter at line {{line}}, column {{column}}',
            { line, column }
          ),
      hint: msg(
        'query.sqlErrors.hints.unrecognizedStarter',
        '请检查 SQL 关键字拼写（支持 SELECT、WITH、FROM、DESCRIBE、SHOW、SUMMARIZE、EXPLAIN、PIVOT、CREATE TABLE 等）。',
        'Check SQL keyword spelling (SELECT, WITH, FROM, DESCRIBE, SHOW, SUMMARIZE, EXPLAIN, PIVOT, CREATE TABLE).'
      ),
      rawMessage,
      matched: true,
    };
  }

  if (/Only queries and direct CREATE TABLE operations are supported on this endpoint\./i.test(coreMessage)) {
    return {
      category: cat('operationRestricted', '操作受限', 'Operation Restricted'),
      summary: msg(
        'query.sqlErrors.messages.operationRestricted',
        '当前查询窗口仅支持只读查询（SELECT/WITH/SHOW/DESCRIBE 等）和直接建表（CREATE TABLE）操作',
        'Only read-only queries and direct CREATE TABLE statements are supported'
      ),
      hint: msg(
        'query.sqlErrors.hints.operationRestricted',
        '不支持 DROP、DELETE、UPDATE、INSERT、ALTER、PRAGMA 等数据修改或会话控制语句。',
        'Statements such as DROP, DELETE, UPDATE, INSERT, ALTER, and PRAGMA are not permitted here.'
      ),
      rawMessage,
      matched: true,
    };
  }

  if (
    errCode === 'QUERY_CANCELLED' ||
    /Interrupt Error|Query cancelled/i.test(coreMessage)
  ) {
    return {
      category: cat('cancelled', '查询已取消', 'Query Cancelled'),
      summary: msg(
        'query.sqlErrors.messages.queryCancelled',
        '查询已被取消',
        'Query was cancelled'
      ),
      rawMessage,
      matched: true,
    };
  }

  if (
    errCode === 'QUERY_TIMEOUT' ||
    /query.*timed?\s*out|statement timeout/i.test(coreMessage)
  ) {
    return {
      category: cat('timeout', '查询超时', 'Query Timeout'),
      summary: msg(
        'query.sqlErrors.messages.queryTimeout',
        '查询执行超时，已自动中断',
        'Query execution timed out'
      ),
      hint: msg(
        'query.sqlErrors.hints.queryTimeout',
        '建议添加 WHERE 过滤条件或 LIMIT 限制行数，大表查询请使用「异步执行」。',
        'Add WHERE filters or LIMIT rows, or run large queries asynchronously.'
      ),
      rawMessage,
      matched: true,
    };
  }

  if (errCode === 'XLSX_ROW_LIMIT_EXCEEDED') {
    return {
      category: cat('exportLimit', '导出超限', 'Export Limit Exceeded'),
      summary: msg(
        'query.sqlErrors.messages.xlsxRowLimit',
        '单表超过 Excel 最大行数限制（1,048,576 行），请改用 CSV 或 Parquet 格式导出',
        'Result exceeds the Excel row limit (1,048,576 rows); export as CSV or Parquet instead'
      ),
      rawMessage,
      matched: true,
    };
  }

  // ---------- Tier 2：DuckDB 2.0 高频报错与常见 SQL 引擎模式 ----------

  // 1. 字段不存在
  const colNotFound = coreMessage.match(/Referenced column "([^"]+)" not found/i);
  if (colNotFound) {
    return {
      category: cat('columnNotFound', '字段不存在', 'Column Not Found'),
      summary: msg(
        'query.sqlErrors.messages.columnNotFound',
        '找不到字段「{{column}}」（当前查询引用的表中不包含该列）',
        'Column "{{column}}" not found',
        { column: colNotFound[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.columnNotFound',
        '请检查列名拼写与大小写；中文或含特殊字符的列名请用英文双引号 "" 包裹。',
        'Check column spelling and case; wrap non-ASCII or special column names in ASCII double quotes.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 2. 表或别名不存在（如 x.id FROM t）
  const refTableNotFound = coreMessage.match(/Referenced table "([^"]+)" not found!/i);
  if (refTableNotFound) {
    const candMatch = coreMessage.match(/Candidate tables:\s*([^\r\n]+)/i);
    const candidates = candMatch?.[1]?.trim();
    return {
      category: cat('tableAliasNotFound', '表或别名不存在', 'Table Not Found'),
      summary: msg(
        'query.sqlErrors.messages.referencedTableNotFound',
        '找不到表或别名「{{table}}」',
        'Referenced table or alias "{{table}}" not found',
        { table: refTableNotFound[1] }
      ),
      hint: candidates
        ? msg(
            'query.sqlErrors.hints.referencedTableCandidates',
            '当前查询中可用的表或别名：{{candidates}}。',
            'Available tables or aliases: {{candidates}}.',
            { candidates }
          )
        : msg(
            'query.sqlErrors.hints.referencedTableNotFound',
            '请检查 FROM / JOIN 中的表名或别名拼写是否正确。',
            'Check the table or alias spelling in FROM / JOIN.'
          ),
      rawMessage,
      matched: true,
    };
  }

  // 3. Schema 不存在导致表找不到
  const tableSchemaMissing = coreMessage.match(
    /Table with name "([^"]+)" does not exist because schema "([^"]+)" does not exist/i
  );
  if (tableSchemaMissing) {
    return {
      category: cat('schemaNotFound', 'Schema 不存在', 'Schema Not Found'),
      summary: msg(
        'query.sqlErrors.messages.tableSchemaNotFound',
        '找不到 Schema「{{schema}}」，无法解析表「{{table}}」',
        'Schema "{{schema}}" does not exist for table "{{table}}"',
        { table: tableSchemaMissing[1], schema: tableSchemaMissing[2] }
      ),
      hint: msg(
        'query.sqlErrors.hints.tableSchemaNotFound',
        '如查询外部数据库表，请确认连接已在左侧建立并按「连接别名.库名.表名」书写。',
        'For external tables, ensure the connection is active and qualify as alias.schema.table.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 4. Schema 不存在
  const schemaMissing = coreMessage.match(/Schema with name "?([^"\s!]+)"? does not exist/i);
  if (schemaMissing) {
    return {
      category: cat('schemaNotFound', 'Schema 不存在', 'Schema Not Found'),
      summary: msg(
        'query.sqlErrors.messages.schemaNotFound',
        '找不到 Schema「{{schema}}」',
        'Schema "{{schema}}" does not exist',
        { schema: schemaMissing[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.schemaNotFound',
        '请确认数据源或 Schema 名称拼写正确并已连接。',
        'Verify the schema name and connection.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 5. 表不存在
  const tableMissing = coreMessage.match(/Table with name "?([^"\s!]+)"? does not exist!/i);
  if (tableMissing) {
    return {
      category: cat('tableNotFound', '表不存在', 'Table Not Found'),
      summary: msg(
        'query.sqlErrors.messages.tableNotFound',
        '找不到表「{{table}}」',
        'Table "{{table}}" does not exist',
        { table: tableMissing[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.tableNotFound',
        '请检查表名拼写，确认表已导入本地 DuckDB 或外部数据源已正确连接。',
        'Verify the table name and confirm it is loaded or attached.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 6. 视图不存在
  const viewMissing = coreMessage.match(/View with name "?([^"\s!]+)"? does not exist!/i);
  if (viewMissing) {
    return {
      category: cat('viewNotFound', '视图不存在', 'View Not Found'),
      summary: msg(
        'query.sqlErrors.messages.viewNotFound',
        '找不到视图「{{view}}」',
        'View "{{view}}" does not exist',
        { view: viewMissing[1] }
      ),
      rawMessage,
      matched: true,
    };
  }

  // 7. 表已存在
  const tableExists = coreMessage.match(/Table with name "([^"]+)" already exists!/i);
  if (tableExists) {
    return {
      category: cat('tableAlreadyExists', '表已存在', 'Table Already Exists'),
      summary: msg(
        'query.sqlErrors.messages.tableAlreadyExists',
        '表「{{name}}」已存在',
        'Table "{{name}}" already exists',
        { name: tableExists[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.tableAlreadyExists',
        '请更换表名，或改用 CREATE OR REPLACE TABLE 覆盖已有表。',
        'Choose another name or use CREATE OR REPLACE TABLE.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 8. 列名重复
  const columnExists = coreMessage.match(/Column with name "([^"]+)" already exists!/i);
  if (columnExists) {
    return {
      category: cat('duplicateColumn', '列名重复', 'Duplicate Column'),
      summary: msg(
        'query.sqlErrors.messages.columnAlreadyExists',
        '列名「{{name}}」重复定义',
        'Column "{{name}}" already exists',
        { name: columnExists[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.columnAlreadyExists',
        '请为重复列指定不同的别名（AS 新列名）。',
        'Assign distinct column aliases with AS.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 9. 字段引用歧义
  const ambiguousCol = coreMessage.match(
    /Ambiguous reference to column name "([^"]+)"(?:\s*\(use:\s*([^)]+)\))?/i
  );
  if (ambiguousCol) {
    const colOptions = ambiguousCol[2]?.trim();
    return {
      category: cat('ambiguousColumn', '字段引用歧义', 'Ambiguous Column'),
      summary: msg(
        'query.sqlErrors.messages.ambiguousColumn',
        '字段「{{column}}」在多张表中同时存在，引用不明确',
        'Ambiguous reference to column "{{column}}"',
        { column: ambiguousCol[1] }
      ),
      hint: colOptions
        ? msg(
            'query.sqlErrors.hints.ambiguousColumnWithUse',
            '请加上表名或别名前缀以消除歧义（例如：{{options}}）。',
            'Qualify the column with a table or alias (e.g., {{options}}).',
            { options: colOptions }
          )
        : msg(
            'query.sqlErrors.hints.ambiguousColumn',
            '请使用「表名.列名」或「别名.列名」明确指定来源表。',
            'Qualify the column as table.column or alias.column.'
          ),
      rawMessage,
      matched: true,
    };
  }

  // 10. 表别名重复
  const duplicateAlias = coreMessage.match(
    /Ambiguous reference to table "([^"]+)"\s*\(duplicate alias "([^"]+)"/i
  );
  if (duplicateAlias) {
    return {
      category: cat('duplicateAlias', '表别名重复', 'Duplicate Alias'),
      summary: msg(
        'query.sqlErrors.messages.duplicateAlias',
        '表别名「{{alias}}」重复，无法区分来源表',
        'Duplicate table alias "{{alias}}"',
        { alias: duplicateAlias[2] }
      ),
      hint: msg(
        'query.sqlErrors.hints.duplicateAlias',
        '请为 JOIN 中的同名表分别指定不同的别名（例如 AS t1、AS t2）。',
        'Give each joined table a unique alias (e.g., AS t1, AS t2).'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 11. GROUP BY 缺失
  const groupByMissing = coreMessage.match(
    /column "([^"]+)" must appear in the GROUP BY clause or (?:must be part of|be used in) an aggregate function/i
  );
  if (groupByMissing) {
    return {
      category: cat('groupByError', '分组聚合错误', 'GROUP BY Error'),
      summary: msg(
        'query.sqlErrors.messages.groupByMissing',
        '字段「{{column}}」未出现在 GROUP BY 中，也未参与聚合函数计算',
        'Column "{{column}}" must appear in GROUP BY or be used in an aggregate function',
        { column: groupByMissing[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.groupByMissing',
        '请将「{{column}}」加入 GROUP BY 子句，或改用 SUM / MAX / MIN / ANY_VALUE 等聚合函数包裹。',
        'Add "{{column}}" to GROUP BY or wrap it with an aggregate such as SUM/MAX/MIN/ANY_VALUE.',
        { column: groupByMissing[1] }
      ),
      rawMessage,
      matched: true,
    };
  }

  // 12. WHERE 中包含聚合函数
  if (/WHERE clause cannot contain aggregates!/i.test(coreMessage)) {
    return {
      category: cat('clauseError', '子句位置错误', 'Invalid Clause'),
      summary: msg(
        'query.sqlErrors.messages.aggregateInWhere',
        'WHERE 子句中不能直接使用聚合函数（如 SUM、COUNT、AVG）',
        'WHERE clause cannot contain aggregate functions'
      ),
      hint: msg(
        'query.sqlErrors.hints.aggregateInWhere',
        '请将聚合过滤条件移至 GROUP BY 之后的 HAVING 子句中。',
        'Move aggregate filters to a HAVING clause after GROUP BY.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 13. WHERE 中包含窗口函数
  if (/WHERE clause cannot contain window functions!/i.test(coreMessage)) {
    return {
      category: cat('clauseError', '子句位置错误', 'Invalid Clause'),
      summary: msg(
        'query.sqlErrors.messages.windowInWhere',
        'WHERE 子句中不能直接使用窗口函数（如 ROW_NUMBER() OVER (...)）',
        'WHERE clause cannot contain window functions'
      ),
      hint: msg(
        'query.sqlErrors.hints.windowInWhere',
        'DuckDB 支持使用 QUALIFY 子句过滤窗口函数结果，或改用子查询 / CTE 在外层过滤。',
        'Use QUALIFY to filter window results in DuckDB, or wrap in a CTE/subquery.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 14. 函数不存在
  const funcMissing = coreMessage.match(
    /(?:Scalar|Table|Aggregate|Macro)\s+Function with name "?([^"\s!]+)"? does not exist!/i
  );
  if (funcMissing) {
    const didMean = coreMessage.match(/Did you mean "([^"]+)"/i);
    return {
      category: cat('functionNotFound', '函数不存在', 'Function Not Found'),
      summary: msg(
        'query.sqlErrors.messages.functionNotFound',
        '找不到函数「{{func}}」',
        'Function "{{func}}" does not exist',
        { func: funcMissing[1] }
      ),
      hint: didMean
        ? msg(
            'query.sqlErrors.hints.functionNotFoundSuggestion',
            '您是否想调用「{{suggestion}}」？请检查函数名拼写或确认对应扩展已加载。',
            'Did you mean "{{suggestion}}"? Verify the function spelling or loaded extensions.',
            { suggestion: didMean[1] }
          )
        : msg(
            'query.sqlErrors.hints.functionNotFound',
            '请检查 DuckDB 函数名拼写，或确认对应扩展已启用。',
            'Verify the DuckDB function name or confirm the extension is loaded.'
          ),
      rawMessage,
      matched: true,
    };
  }

  // 15. 函数参数不匹配
  const funcMismatch = coreMessage.match(
    /No function matches the given name and argument types '([^']+)'/i
  );
  if (funcMismatch) {
    return {
      category: cat('functionArgMismatch', '函数参数不匹配', 'Function Argument Mismatch'),
      summary: msg(
        'query.sqlErrors.messages.functionArgMismatch',
        '函数调用「{{signature}}」的参数数量或类型不匹配',
        'No matching overload for function call "{{signature}}"',
        { signature: funcMismatch[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.functionArgMismatch',
        '请核对参数个数与数据类型，必要时使用 CAST(列 AS 类型) 或 TRY_CAST 进行显式转换。',
        'Check argument count and types; use CAST or TRY_CAST when needed.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 16. 操作符或函数参数类型不兼容
  const bestCandidateFail = coreMessage.match(
    /Could not choose a best candidate function for the function call "([^"]+)"/i
  );
  if (bestCandidateFail) {
    return {
      category: cat('typeMismatch', '数据类型不匹配', 'Type Mismatch'),
      summary: msg(
        'query.sqlErrors.messages.typeMismatch',
        '表达式或函数「{{signature}}」的参数类型不兼容',
        'Incompatible argument types for "{{signature}}"',
        { signature: bestCandidateFail[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.typeMismatch',
        '文本与数值/日期运算时请使用 CAST 或 TRY_CAST 统一类型（例如将文本金额转为 DECIMAL）。',
        'Align text and numeric/date types with CAST or TRY_CAST.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 17. 数据类型不存在
  const typeMissing = coreMessage.match(/Type with name "?([^"\s!]+)"? does not exist!/i);
  if (typeMissing) {
    return {
      category: cat('typeNotFound', '数据类型不存在', 'Type Not Found'),
      summary: msg(
        'query.sqlErrors.messages.typeNotFound',
        '不支持的数据类型「{{type}}」',
        'Unsupported data type "{{type}}"',
        { type: typeMissing[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.typeNotFound',
        '常用类型包括 VARCHAR、BIGINT、DECIMAL(18,2)、DATE、TIMESTAMP、BOOLEAN 等。',
        'Common types include VARCHAR, BIGINT, DECIMAL(18,2), DATE, TIMESTAMP, and BOOLEAN.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 18. 文本转数值/目标类型失败
  const convString = coreMessage.match(
    /Could not convert string (?:'([^']*)'|"([^"]*)") to ([A-Z0-9_(), ]+)/i
  );
  if (convString) {
    const val = convString[1] ?? convString[2] ?? '';
    const targetType = convString[3].trim();
    return {
      category: cat('conversionFailed', '类型转换失败', 'Conversion Error'),
      summary: msg(
        'query.sqlErrors.messages.conversionFailed',
        '无法将文本「{{value}}」转换为 {{type}} 类型',
        'Could not convert "{{value}}" to {{type}}',
        { value: val, type: targetType }
      ),
      hint: msg(
        'query.sqlErrors.hints.conversionFailed',
        '常见原因包括千分位逗号、空格、单位或非数字字符；建议先用 TRY_CAST 容错，或用 REPLACE / TRIM 清洗。',
        'Clean commas, spaces, or non-numeric characters first, or use TRY_CAST.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 19. 数值超出目标类型范围
  const rangeCast =
    coreMessage.match(
      /Type [A-Z0-9_]+ with value ([^\s]+) can't be cast because the value is out of range for the destination type ([A-Z0-9_(), ]+)/i
    ) ||
    coreMessage.match(/Could not cast value ([^\s]+) to ([A-Z0-9_(), ]+)/i);
  if (rangeCast) {
    return {
      category: cat('outOfRange', '数值超出范围', 'Numeric Overflow'),
      summary: msg(
        'query.sqlErrors.messages.outOfRange',
        '数值「{{value}}」超出目标类型 {{type}} 的可表示范围',
        'Value "{{value}}" is out of range for {{type}}',
        { value: rangeCast[1], type: rangeCast[2].trim() }
      ),
      hint: msg(
        'query.sqlErrors.hints.outOfRange',
        '请扩大目标类型精度（例如改用 BIGINT、HUGEINT 或更大精度的 DECIMAL(38,2)）。',
        'Use a wider target type such as BIGINT, HUGEINT, or DECIMAL(38,2).'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 20. 日期格式错误
  const invalidDateFormat = coreMessage.match(/invalid date field format:\s*"([^"]*)"/i);
  if (invalidDateFormat) {
    return {
      category: cat('invalidDateFormat', '日期格式错误', 'Invalid Date Format'),
      summary: msg(
        'query.sqlErrors.messages.invalidDateFormat',
        '日期格式无效：「{{value}}」',
        'Invalid date format: "{{value}}"',
        { value: invalidDateFormat[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.invalidDateFormat',
        '标准格式为 YYYY-MM-DD；非标准格式（如 YYYY/MM/DD、YYYYMMDD）请使用 strptime(列, \'%Y%m%d\') 解析。',
        'Expected YYYY-MM-DD; use strptime() for custom date formats.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 21. 日期值越界
  const dateOutOfRange = coreMessage.match(/date field value out of range:\s*"([^"]*)"/i);
  if (dateOutOfRange) {
    return {
      category: cat('dateOutOfRange', '日期超出范围', 'Date Out of Range'),
      summary: msg(
        'query.sqlErrors.messages.dateOutOfRange',
        '日期值无效或超出合法范围：「{{value}}」',
        'Date value out of range: "{{value}}"',
        { value: dateOutOfRange[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.dateOutOfRange',
        '请检查月份（1–12）与天数是否合法（如 2 月 30 日）。',
        'Verify month (1-12) and day of month.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 22. 时间戳格式错误
  const invalidTsFormat = coreMessage.match(/invalid timestamp field format:\s*"([^"]*)"/i);
  if (invalidTsFormat) {
    return {
      category: cat('invalidTimestampFormat', '时间格式错误', 'Invalid Timestamp'),
      summary: msg(
        'query.sqlErrors.messages.invalidTimestampFormat',
        '时间戳格式无效：「{{value}}」',
        'Invalid timestamp format: "{{value}}"',
        { value: invalidTsFormat[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.invalidTimestampFormat',
        '标准格式为 YYYY-MM-DD HH:MM:SS，非标准格式请使用 strptime() 解析。',
        'Expected YYYY-MM-DD HH:MM:SS; use strptime() for custom formats.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 23. 除零错误
  if (/Division by zero/i.test(coreMessage)) {
    return {
      category: cat('divisionByZero', '除零错误', 'Division by Zero'),
      summary: msg(
        'query.sqlErrors.messages.divisionByZero',
        '计算中出现除以 0 的情况',
        'Division by zero in expression'
      ),
      hint: msg(
        'query.sqlErrors.hints.divisionByZero',
        '建议使用 NULLIF(分母, 0) 避免除零（如 分子 / NULLIF(分母, 0)）。',
        'Wrap the divisor with NULLIF(denominator, 0).'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 24. 集合操作列数不一致
  if (/Set operations can only apply to expressions with the same number of result columns/i.test(coreMessage)) {
    return {
      category: cat('setOpColumns', '集合查询列数不一致', 'Column Count Mismatch'),
      summary: msg(
        'query.sqlErrors.messages.setOpColumns',
        'UNION / INTERSECT / EXCEPT 两侧查询返回的列数不一致',
        'Set operation branches must return the same number of columns'
      ),
      hint: msg(
        'query.sqlErrors.hints.setOpColumns',
        '请确保上下各段 SELECT 选出的字段数量一致且对应列类型兼容。',
        'Ensure all branches select the same number of compatible columns.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 25. 标量子查询列数错误
  const subqueryCols = coreMessage.match(/Subquery returns (\d+) columns - expected (\d+)/i);
  if (subqueryCols) {
    return {
      category: cat('subqueryColumns', '子查询列数错误', 'Subquery Column Count'),
      summary: msg(
        'query.sqlErrors.messages.subqueryColumns',
        '标量子查询返回了 {{actual}} 列，但此处仅允许返回 {{expected}} 列',
        'Scalar subquery returned {{actual}} columns (expected {{expected}})',
        { actual: subqueryCols[1], expected: subqueryCols[2] }
      ),
      rawMessage,
      matched: true,
    };
  }

  // 26. 标量子查询返回多行
  if (/More than one row returned by a subquery used as an expression/i.test(coreMessage)) {
    return {
      category: cat('subqueryRows', '子查询返回多行', 'Subquery Multi-Row'),
      summary: msg(
        'query.sqlErrors.messages.subqueryRows',
        '标量子查询返回了多行数据，但此处只允许返回单行',
        'Scalar subquery returned multiple rows'
      ),
      hint: msg(
        'query.sqlErrors.hints.subqueryRows',
        '请给子查询补充更精确的 WHERE 条件、使用聚合函数或加上 LIMIT 1。',
        'Add a stricter WHERE filter, aggregate, or LIMIT 1 to the subquery.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 27. ORDER BY 列序号越界
  const orderRange = coreMessage.match(
    /ORDER term out of range - should be between (\d+) and (\d+)/i
  );
  if (orderRange) {
    return {
      category: cat('orderOutOfRange', '排序列号越界', 'ORDER BY Out of Range'),
      summary: msg(
        'query.sqlErrors.messages.orderOutOfRange',
        'ORDER BY 指定的列序号超出范围（应在 {{min}} 到 {{max}} 之间）',
        'ORDER BY position out of range (must be between {{min}} and {{max}})',
        { min: orderRange[1], max: orderRange[2] }
      ),
      hint: msg(
        'query.sqlErrors.hints.orderOutOfRange',
        '请确认 ORDER BY 后的序号不超过 SELECT 返回列数，或直接写列名。',
        'Use a valid 1-based column position or order by column name.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 28. 空的双引号标识符
  if (/zero-length delimited identifier/i.test(coreMessage)) {
    return {
      category: cat('emptyIdentifier', '空标识符错误', 'Empty Identifier'),
      summary: msg(
        'query.sqlErrors.messages.zeroLengthIdentifier',
        '存在空的双引号标识符（""）',
        'Empty double-quoted identifier ("")'
      ),
      hint: msg(
        'query.sqlErrors.hints.zeroLengthIdentifier',
        '请填入有效列名或删除多余的空双引号；空字符串请使用英文单引号 \'\'。',
        'Enter a column name inside quotes, or use single quotes \'\' for an empty string.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 29. DuckDB Parser: 未闭合单引号
  if (/unterminated (?:quoted )?string(?: literal)?/i.test(coreMessage)) {
    return {
      category: cat('unclosedQuote', '引号未闭合', 'Unclosed Quote'),
      summary: msg(
        'query.sqlErrors.messages.unterminatedSingleQuote',
        '单引号字符串未正确闭合',
        'Unterminated single-quoted string'
      ),
      hint: msg(
        'query.sqlErrors.hints.parserSingleQuote',
        '请检查是否缺少配对的英文单引号（\'）。',
        'Check for a missing closing ASCII single quote (\').'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 30. DuckDB Parser: 未闭合双引号
  if (/unterminated quoted identifier/i.test(coreMessage)) {
    return {
      category: cat('unclosedQuote', '引号未闭合', 'Unclosed Quote'),
      summary: msg(
        'query.sqlErrors.messages.unterminatedDoubleQuote',
        '双引号标识符未正确闭合',
        'Unterminated double-quoted identifier'
      ),
      hint: msg(
        'query.sqlErrors.hints.parserDoubleQuote',
        '请检查是否缺少配对的英文双引号（"）。',
        'Check for a missing closing ASCII double quote (").'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 31. SELECT * 无 FROM
  if (/\* expression without FROM clause!/i.test(coreMessage)) {
    return {
      category: cat('missingFrom', '缺少 FROM 子句', 'Missing FROM Clause'),
      summary: msg(
        'query.sqlErrors.messages.missingFrom',
        '使用 SELECT * 时必须指定 FROM 表名',
        'SELECT * requires a FROM clause'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 32. DuckDB syntax error at or near "..."
  const syntaxNear = coreMessage.match(/syntax error at or near "([^"]+)"/i);
  if (syntaxNear) {
    return {
      category: cat('syntaxError', 'SQL 语法错误', 'SQL Syntax Error'),
      summary:
        snippetLine !== undefined
          ? msg(
              'query.sqlErrors.messages.syntaxErrorNearAtLine',
              '第 {{line}} 行「{{token}}」附近存在 SQL 语法错误',
              'SQL syntax error near "{{token}}" on line {{line}}',
              { line: snippetLine, token: syntaxNear[1] }
            )
          : msg(
              'query.sqlErrors.messages.syntaxErrorNear',
              '在「{{token}}」附近存在 SQL 语法错误',
              'SQL syntax error near "{{token}}"',
              { token: syntaxNear[1] }
            ),
      hint: msg(
        'query.sqlErrors.hints.syntaxError',
        '请检查该位置前后是否缺少逗号、括号未配对、关键字拼写错误或误用了中文符号。',
        'Check for missing commas, unmatched parentheses, misspelled keywords, or Chinese punctuation.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 33. syntax error at end of input
  if (/syntax error at end of input/i.test(coreMessage)) {
    return {
      category: cat('syntaxError', 'SQL 语法错误', 'SQL Syntax Error'),
      summary: msg(
        'query.sqlErrors.messages.syntaxErrorEnd',
        'SQL 语句在末尾意外结束，语法不完整',
        'Unexpected end of SQL input'
      ),
      hint: msg(
        'query.sqlErrors.hints.syntaxErrorEnd',
        '请检查是否缺少右括号、FROM 表名、条件表达式或未闭合的引号。',
        'Check for a missing closing parenthesis, FROM table, expression, or unclosed quote.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 34. 文件不存在或无法打开
  const fileMissing =
    coreMessage.match(/No files found that match the pattern "([^"]+)"/i) ||
    coreMessage.match(/Cannot open file "([^"]+)"/i);
  if (fileMissing) {
    return {
      category: cat('fileReadFailed', '文件读取失败', 'File Read Error'),
      summary: msg(
        'query.sqlErrors.messages.fileReadFailed',
        '找不到或无法读取文件「{{path}}」',
        'File not found or cannot be opened: "{{path}}"',
        { path: fileMissing[1] }
      ),
      hint: msg(
        'query.sqlErrors.hints.fileReadFailed',
        '请确认文件路径正确且具有读取权限。',
        'Verify the file path and read permissions.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 35. 主键或唯一性约束冲突
  if (/PRIMARY KEY or UNIQUE constraint violation/i.test(coreMessage)) {
    return {
      category: cat('constraintViolation', '约束冲突', 'Constraint Violation'),
      summary: msg(
        'query.sqlErrors.messages.uniqueViolation',
        '写入数据违反主键或唯一性约束（存在重复键值）',
        'PRIMARY KEY or UNIQUE constraint violation'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 36. INSERT 列数与值数量不匹配
  const colCountMismatch = coreMessage.match(
    /table "([^"]+)" has (\d+) columns but (\d+) values were supplied/i
  );
  if (colCountMismatch) {
    return {
      category: cat('columnCountMismatch', '列数不匹配', 'Column Count Mismatch'),
      summary: msg(
        'query.sqlErrors.messages.insertColumnMismatch',
        '表「{{table}}」有 {{expected}} 列，但只提供了 {{actual}} 个值',
        'Table "{{table}}" has {{expected}} columns, but {{actual}} values were supplied',
        {
          table: colCountMismatch[1],
          expected: colCountMismatch[2],
          actual: colCountMismatch[3],
        }
      ),
      rawMessage,
      matched: true,
    };
  }

  // 37. 内存不足
  if (/Out of Memory Error|Failed to allocate/i.test(coreMessage)) {
    return {
      category: cat('outOfMemory', '内存不足', 'Out of Memory'),
      summary: msg(
        'query.sqlErrors.messages.outOfMemory',
        '查询消耗内存超出限制',
        'Query exceeded memory limit'
      ),
      hint: msg(
        'query.sqlErrors.hints.outOfMemory',
        '建议添加 WHERE 过滤条件、避免大表笛卡尔积 JOIN，或改用「异步执行」。',
        'Add WHERE filters, avoid Cartesian joins, or execute asynchronously.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // 38. 外部数据库连接或认证失败
  if (
    /Connection refused|Can't connect to MySQL server|could not connect to server|Access denied for user|password authentication failed/i.test(
      coreMessage
    )
  ) {
    return {
      category: cat('connectionFailed', '数据库连接失败', 'Connection Failed'),
      summary: msg(
        'query.sqlErrors.messages.connectionFailed',
        '无法连接到外部数据库或认证失败',
        'Failed to connect to external database or authentication failed'
      ),
      hint: msg(
        'query.sqlErrors.hints.connectionFailed',
        '请检查数据源连接配置、账号密码与网络可达性。',
        'Verify data source host, port, credentials, and network reachability.'
      ),
      rawMessage,
      matched: true,
    };
  }

  // ---------- Tier 3：DuckDB 通用错误前缀翻译兜底 ----------
  const classPrefixMatch = coreMessage.match(
    /^(Parser|Binder|Catalog|Conversion|Out of Range|Invalid Input|Constraint|IO|HTTP|Out of Memory|TransactionContext|Not implemented|Serialization|Invalid|Syntax)\s+Error:\s*([\s\S]+)$/i
  );
  if (classPrefixMatch) {
    const spec = DUCKDB_ERROR_CLASSES[classPrefixMatch[1].toLowerCase()];
    if (spec) {
      const category = cat(spec.key, spec.zh, spec.en);
      return {
        category,
        summary: `${category}：${classPrefixMatch[2].trim()}`,
        rawMessage,
        matched: true,
      };
    }
  }

  return {
    summary: rawMessage,
    rawMessage,
    matched: false,
  };
}
