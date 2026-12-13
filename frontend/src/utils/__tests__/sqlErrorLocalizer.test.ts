import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import { localizeSqlError } from '../sqlErrorLocalizer';

const makeInterpolatingT = (): TFunction =>
  ((_key: string, options?: Record<string, unknown> | string) => {
    if (typeof options === 'string') return options;
    if (options && typeof options.defaultValue === 'string') {
      return options.defaultValue.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
        String(options[k] ?? '')
      );
    }
    return _key;
  }) as unknown as TFunction;

describe('sqlErrorLocalizer', () => {
  it('localizes all Tier 1 structured backend validation error kinds', () => {
    const t = makeInterpolatingT();

    const fullwidthErr = Object.assign(
      new Error(
        'SQL syntax error: unexpected Chinese/fullwidth punctuation "，" (U+FF0C) at line 1, column 11. Replace with ASCII ",".'
      ),
      {
        details: {
          error_kind: 'fullwidth_punctuation',
          sql_location: { line: 1, column: 11, end_column: 12 },
          fullwidth_punctuation: [
            { char: '，', codepoint: 'U+FF0C', suggested: ',', line: 1, column: 11, end_column: 12 },
          ],
        },
      }
    );
    const fullwidthRes = localizeSqlError(fullwidthErr, { language: 'zh', t });
    expect(fullwidthRes).toMatchObject({
      category: '中文/全角符号误用',
      matched: true,
    });
    expect(fullwidthRes.summary).toContain('第 1 行第 11 列');
    expect(fullwidthRes.summary).toContain('「，」');
    expect(fullwidthRes.summary).toContain('「,」');

    const unclosedDouble = Object.assign(
      new Error('SQL syntax error: unterminated double-quoted identifier (") starting at line 2, column 5.'),
      { details: { error_kind: 'unterminated_double_quote', sql_location: { line: 2, column: 5 } } }
    );
    expect(localizeSqlError(unclosedDouble)).toMatchObject({
      category: '引号未闭合',
      summary: '第 2 行第 5 列的双引号（"）未正确闭合',
      matched: true,
    });

    const unclosedSingle = Object.assign(
      new Error("SQL syntax error: unterminated single-quoted string (') starting at line 1, column 8."),
      { details: { error_kind: 'unterminated_single_quote', sql_location: { line: 1, column: 8 } } }
    );
    expect(localizeSqlError(unclosedSingle)).toMatchObject({
      category: '引号未闭合',
      summary: '第 1 行第 8 列的单引号（\'）未正确闭合',
      matched: true,
    });

    const unclosedBlock = Object.assign(
      new Error('SQL syntax error: unterminated block comment (/*) starting at line 3, column 1.'),
      { details: { error_kind: 'unterminated_block_comment', sql_location: { line: 3, column: 1 } } }
    );
    expect(localizeSqlError(unclosedBlock)).toMatchObject({
      category: '注释未闭合',
      summary: '第 3 行第 1 列的块注释（/*）缺少结束标记 */',
      matched: true,
    });

    const unclosedDollar = Object.assign(
      new Error('SQL syntax error: unterminated dollar-quoted string ($$) starting at line 1, column 8.'),
      { details: { error_kind: 'unterminated_dollar_quote', sql_location: { line: 1, column: 8 } } }
    );
    expect(localizeSqlError(unclosedDollar)).toMatchObject({
      category: '字符串未闭合',
      summary: '第 1 行第 8 列的美元引号字符串（$$）未闭合',
      matched: true,
    });

    const multiStmt = Object.assign(
      new Error('Multiple SQL statements cannot be executed in a single request.'),
      { details: { error_kind: 'multiple_statements' } }
    );
    expect(localizeSqlError(multiStmt)).toMatchObject({
      category: '多语句限制',
      summary: '单次请求不支持同时执行多条 SQL 语句',
      matched: true,
    });

    const badStarter = Object.assign(
      new Error(
        'SQL syntax error near "SELEC" at line 1, column 1: unrecognized statement starter (expected SELECT...).'
      ),
      { details: { error_kind: 'unrecognized_statement_starter', sql_location: { line: 1, column: 1 } } }
    );
    expect(localizeSqlError(badStarter)).toMatchObject({
      category: '语法错误',
      summary: '第 1 行第 1 列附近的语句开头「SELEC」无法识别',
      matched: true,
    });

    expect(
      localizeSqlError('Only queries and direct CREATE TABLE operations are supported on this endpoint.')
    ).toMatchObject({
      category: '操作受限',
      matched: true,
    });
    expect(localizeSqlError(Object.assign(new Error('cancelled'), { code: 'QUERY_CANCELLED' }))).toMatchObject({
      category: '查询已取消',
      summary: '查询已被取消',
      matched: true,
    });
    expect(localizeSqlError(Object.assign(new Error('timed out'), { code: 'QUERY_TIMEOUT' }))).toMatchObject({
      category: '查询超时',
      summary: '查询执行超时，已自动中断',
      matched: true,
    });
    expect(localizeSqlError(Object.assign(new Error('limit'), { code: 'XLSX_ROW_LIMIT_EXCEEDED' }))).toMatchObject({
      category: '导出超限',
      matched: true,
    });
  });

  it('localizes verified DuckDB 2.0 runtime and binding errors with actionable Chinese hints', () => {
    const parserErr = localizeSqlError(
      'Query execution failed: Parser Error: syntax error at or near "t"\n\nLINE 1: SELECT * FRM t\n                     ^'
    );
    expect(parserErr).toMatchObject({
      category: 'SQL 语法错误',
      summary: '第 1 行「t」附近存在 SQL 语法错误',
      matched: true,
    });
    expect(parserErr.rawMessage).toContain('LINE 1: SELECT * FRM t');

    const colErr = localizeSqlError(
      'Query execution failed: Binder Error: Referenced column "科目编" not found in FROM clause!\nCandidate bindings: "科目编码"'
    );
    expect(colErr).toMatchObject({
      category: '字段不存在',
      summary: '找不到字段「科目编」（当前查询引用的表中不包含该列）',
      matched: true,
    });

    expect(
      localizeSqlError('Catalog Error: Table with name t_typo does not exist!\nDid you mean "t"?')
    ).toMatchObject({ category: '表不存在', summary: '找不到表「t_typo」', matched: true });

    expect(
      localizeSqlError(
        'Catalog Error: Table with name "bad_schema.t" does not exist because schema "bad_schema" does not exist.'
      )
    ).toMatchObject({
      category: 'Schema 不存在',
      summary: '找不到 Schema「bad_schema」，无法解析表「bad_schema.t」',
      matched: true,
    });

    expect(
      localizeSqlError('Binder Error: Ambiguous reference to column name "id" (use: \'t.id\' or \'t2.id\')')
    ).toMatchObject({
      category: '字段引用歧义',
      summary: '字段「id」在多张表中同时存在，引用不明确',
      matched: true,
    });

    expect(
      localizeSqlError(
        'Binder Error: Ambiguous reference to table "a" (duplicate alias "a", explicitly alias one of the tables using "AS my_alias")'
      )
    ).toMatchObject({
      category: '表别名重复',
      summary: '表别名「a」重复，无法区分来源表',
      matched: true,
    });

    expect(
      localizeSqlError(
        'Binder Error: column "id" must appear in the GROUP BY clause or must be part of an aggregate function.'
      )
    ).toMatchObject({
      category: '分组聚合错误',
      summary: '字段「id」未出现在 GROUP BY 中，也未参与聚合函数计算',
      matched: true,
    });

    expect(localizeSqlError('Binder Error: WHERE clause cannot contain aggregates!')).toMatchObject({
      category: '子句位置错误',
      matched: true,
    });
    expect(localizeSqlError('Binder Error: WHERE clause cannot contain window functions!')).toMatchObject({
      category: '子句位置错误',
      matched: true,
    });

    const missingFn = localizeSqlError(
      'Catalog Error: Scalar Function with name no_such_func does not exist!\nDid you mean "cosh"?'
    );
    expect(missingFn).toMatchObject({
      category: '函数不存在',
      summary: '找不到函数「no_such_func」',
      matched: true,
    });
    expect(missingFn.hint).toContain('cosh');

    expect(
      localizeSqlError(
        'Binder Error: No function matches the given name and argument types \'substr(INTEGER_LITERAL, INTEGER_LITERAL)\'.'
      )
    ).toMatchObject({ category: '函数参数不匹配', matched: true });

    expect(
      localizeSqlError(
        'Binder Error: Could not choose a best candidate function for the function call "+(STRING_LITERAL, INTEGER_LITERAL)".'
      )
    ).toMatchObject({ category: '数据类型不匹配', matched: true });

    expect(
      localizeSqlError('Conversion Error: Could not convert string "1,234.56" to DECIMAL(18,2)')
    ).toMatchObject({
      category: '类型转换失败',
      summary: '无法将文本「1,234.56」转换为 DECIMAL(18,2) 类型',
      matched: true,
    });

    expect(
      localizeSqlError('Conversion Error: invalid date field format: "abc", expected format is (YYYY-MM-DD)')
    ).toMatchObject({ category: '日期格式错误', summary: '日期格式无效：「abc」', matched: true });

    expect(
      localizeSqlError('Conversion Error: date field value out of range: "2026-99-99"')
    ).toMatchObject({ category: '日期超出范围', summary: '日期值无效或超出合法范围：「2026-99-99」', matched: true });

    expect(
      localizeSqlError(
        'Conversion Error: Type INT64 with value 999999999999 can\'t be cast because the value is out of range for the destination type INT8'
      )
    ).toMatchObject({
      category: '数值超出范围',
      summary: '数值「999999999999」超出目标类型 INT8 的可表示范围',
      matched: true,
    });

    expect(
      localizeSqlError('Invalid Input Error: Division by zero in expression (1 // 0).')
    ).toMatchObject({ category: '除零错误', matched: true });

    expect(
      localizeSqlError('Binder Error: Set operations can only apply to expressions with the same number of result columns')
    ).toMatchObject({ category: '集合查询列数不一致', matched: true });

    expect(
      localizeSqlError('Binder Error: Subquery returns 2 columns - expected 1')
    ).toMatchObject({
      category: '子查询列数错误',
      summary: '标量子查询返回了 2 列，但此处仅允许返回 1 列',
      matched: true,
    });

    expect(
      localizeSqlError('Invalid Input Error: More than one row returned by a subquery used as an expression')
    ).toMatchObject({ category: '子查询返回多行', matched: true });

    expect(
      localizeSqlError('Binder Error: ORDER term out of range - should be between 1 and 1')
    ).toMatchObject({ category: '排序列号越界', matched: true });

    expect(
      localizeSqlError('Parser Error: zero-length delimited identifier')
    ).toMatchObject({ category: '空标识符错误', matched: true });

    expect(
      localizeSqlError('IO Error: No files found that match the pattern "/tmp/missing.csv"')
    ).toMatchObject({
      category: '文件读取失败',
      summary: '找不到或无法读取文件「/tmp/missing.csv」',
      matched: true,
    });

    expect(
      localizeSqlError('Out of Memory Error: Failed to allocate block')
    ).toMatchObject({ category: '内存不足', matched: true });
  });

  it('handles Tier 3 DuckDB class prefixes, English locale, and unmatched messages gracefully', () => {
    const tier3 = localizeSqlError('Binder Error: Custom engine constraint mismatch');
    expect(tier3).toEqual({
      category: '语义绑定错误',
      summary: '语义绑定错误：Custom engine constraint mismatch',
      rawMessage: 'Binder Error: Custom engine constraint mismatch',
      matched: true,
    });

    const english = localizeSqlError('Binder Error: Referenced column "amt" not found', {
      language: 'en-US',
    });
    expect(english).toEqual({
      summary: 'Binder Error: Referenced column "amt" not found',
      rawMessage: 'Binder Error: Referenced column "amt" not found',
      matched: false,
    });

    const custom = localizeSqlError('Remote A authentication failed');
    expect(custom).toEqual({
      summary: 'Remote A authentication failed',
      rawMessage: 'Remote A authentication failed',
      matched: false,
    });

    const chinese = localizeSqlError('不能在同一查询中混合 DuckDB 表和外部数据库表');
    expect(chinese).toEqual({
      summary: '不能在同一查询中混合 DuckDB 表和外部数据库表',
      rawMessage: '不能在同一查询中混合 DuckDB 表和外部数据库表',
      matched: false,
    });
  });
});
