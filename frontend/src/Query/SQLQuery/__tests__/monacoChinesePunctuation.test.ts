import { describe, expect, it } from 'vitest';
import {
  buildChinesePunctuationDecorations,
  CHINESE_PUNCTUATION_CLASS_NAME,
  findChinesePunctuationIssues,
} from '../monacoChinesePunctuation';

describe('monacoChinesePunctuation', () => {
  it('flags misused Chinese/fullwidth punctuation with exact 1-based UTF-16 coordinates', () => {
    const sql = 'select aaa，\n  bbb，\n  "你好"\n  “科目”；（x）';
    const issues = findChinesePunctuationIssues(sql);

    expect(
      issues.map((issue) => ({
        char: issue.char,
        suggested: issue.suggested,
        line: issue.line,
        column: issue.column,
        endColumn: issue.endColumn,
      }))
    ).toEqual([
      { char: '，', suggested: ',', line: 1, column: 11, endColumn: 12 },
      { char: '，', suggested: ',', line: 2, column: 6, endColumn: 7 },
      { char: '“', suggested: '"', line: 4, column: 3, endColumn: 4 },
      { char: '”', suggested: '"', line: 4, column: 6, endColumn: 7 },
      { char: '；', suggested: ';', line: 4, column: 7, endColumn: 8 },
      { char: '（', suggested: '(', line: 4, column: 8, endColumn: 9 },
      { char: '）', suggested: ')', line: 4, column: 10, endColumn: 11 },
    ]);
  });

  it('ignores valid Chinese text, comments, single-quoted strings, and closed quoted column names', () => {
    const sql = [
      '-- 注释里的中文符号：，、“”；（）',
      '/* 多行注释里的符号：，；“” */',
      'SELECT "你好", "金额（元）", "你好，世界", "包含“中文”引号", "“", "”", "他说：“测试”，备注；", "全角　空格", "带""引号""和，符号", \'含税，已审；\' AS remark, $$原始，文本$$ AS raw_txt FROM "表（一）"',
      'SELECT "第一行，\n第二行；" FROM t',
      'SELECT "第一行：“你好”\n第二行，结束" FROM t',
    ].join('\n');

    expect(findChinesePunctuationIssues(sql)).toEqual([]);
  });

  it('flags curly quotes that break double-quoted identifiers or single-quoted strings', () => {
    const brokenIdentifier = 'SELECT "业务域”，"科目编码" FROM t';
    const identIssues = findChinesePunctuationIssues(brokenIdentifier);
    expect(identIssues.map((i) => [i.char, i.column])).toEqual([
      ['”', 12],
      ['，', 13],
    ]);

    const doubleBroken = 'SELECT "金额（元）”，"科目编码” FROM t';
    expect(findChinesePunctuationIssues(doubleBroken).map((i) => [i.char, i.column])).toEqual([
      ['”', 14],
      ['，', 15],
      ['”', 21],
    ]);

    const innerCurlyBeforeComma = 'SELECT "列1“A”"，"列2" FROM t';
    expect(
      findChinesePunctuationIssues(innerCurlyBeforeComma).map((i) => [i.char, i.column])
    ).toEqual([['，', 15]]);

    const multilineBroken = 'SELECT "业务域”\nSELECT "科目编码" FROM t';
    expect(
      findChinesePunctuationIssues(multilineBroken).map((i) => [i.char, i.line, i.column])
    ).toEqual([['”', 1, 12]]);

    const brokenString = "SELECT 'abc’ FROM t";
    const strIssues = findChinesePunctuationIssues(brokenString);
    expect(strIssues.map((i) => [i.char, i.column])).toEqual([['’', 12]]);
  });

  it('builds Monaco decorations with warning box class, hoverMessage, and overviewRuler', () => {
    class MockRange {
      startLineNumber: number;
      startColumn: number;
      endLineNumber: number;
      endColumn: number;
      constructor(sl: number, sc: number, el: number, ec: number) {
        this.startLineNumber = sl;
        this.startColumn = sc;
        this.endLineNumber = el;
        this.endColumn = ec;
      }
    }

    const issues = findChinesePunctuationIssues('SELECT a，b');
    const decorations = buildChinesePunctuationDecorations(
      { Range: MockRange as never, editor: { OverviewRulerLane: { Right: 4 } } },
      issues,
      {
        overviewColor: '#d29922',
        formatHover: (issue) => `Replace ${issue.char} with ${issue.suggested}`,
      }
    );

    expect(decorations).toHaveLength(1);
    expect(decorations[0]).toEqual({
      range: new MockRange(1, 9, 1, 10),
      options: {
        className: CHINESE_PUNCTUATION_CLASS_NAME,
        hoverMessage: { value: 'Replace ， with ,' },
        overviewRuler: { color: '#d29922', position: 4 },
      },
    });
  });
});
