import { describe, expect, it, vi } from 'vitest';
import {
  applyMonacoDiagnostic,
  buildMonacoErrorMarkers,
  DUCKDB_DIAGNOSTIC_OWNER,
} from '../monacoDiagnostics';

function makeLineResolver(lines: string[]) {
  return (lineNumber: number) => lines[lineNumber - 1].length + 1;
}

describe('monacoDiagnostics', () => {
  it('returns empty markers when diagnostic is missing or model has no lines', () => {
    const lineMax = makeLineResolver(['SELECT 1']);
    expect(buildMonacoErrorMarkers(1, lineMax, null, 8)).toEqual([]);
    expect(buildMonacoErrorMarkers(1, lineMax, undefined, 8)).toEqual([]);
    expect(
      buildMonacoErrorMarkers(0, lineMax, { line: 1, column: 1, message: 'err' }, 8)
    ).toEqual([]);
  });

  it('builds single-line and multi-line error markers with exact UTF-16 columns', () => {
    const lines = ['SELECT 金额,', '  FROM orders_tbl'];
    const lineMax = makeLineResolver(lines);

    const markers = buildMonacoErrorMarkers(
      lines.length,
      lineMax,
      {
        line: 2,
        column: 8,
        endColumn: 18,
        message: 'Table with name orders_tbl does not exist!',
      },
      8
    );

    expect(markers).toEqual([
      {
        severity: 8,
        message: 'Table with name orders_tbl does not exist!',
        startLineNumber: 2,
        startColumn: 8,
        endLineNumber: 2,
        endColumn: 18,
      },
    ]);

    // CJK characters in UTF-16: 'SELECT 金额 FRM t' -> 'FRM' starts at 1-based UTF-16 column 11
    const cjkLine = 'SELECT 金额 FRM t';
    const cjkMarkers = buildMonacoErrorMarkers(
      1,
      makeLineResolver([cjkLine]),
      {
        line: 1,
        column: 11,
        endColumn: 14,
        message: 'syntax error at or near "FRM"',
      },
      8
    );

    expect(cjkMarkers).toHaveLength(1);
    expect(cjkMarkers[0].startColumn).toBe(11);
    expect(cjkMarkers[0].endColumn).toBe(14);
  });

  it('clamps out-of-bounds line numbers and EOL columns safely', () => {
    const lines = ['SELECT 1'];
    const lineMax = makeLineResolver(lines);
    const maxCol = lineMax(1); // 9

    const markers = buildMonacoErrorMarkers(
      1,
      lineMax,
      {
        line: 99,
        column: 999,
        message: 'unexpected end of input',
      },
      8
    );

    expect(markers).toHaveLength(1);
    expect(markers[0].startLineNumber).toBe(1);
    expect(markers[0].endLineNumber).toBe(1);
    expect(markers[0].startColumn).toBeGreaterThanOrEqual(1);
    expect(markers[0].startColumn).toBeLessThanOrEqual(maxCol);
    expect(markers[0].endColumn).toBeGreaterThanOrEqual(markers[0].startColumn);
    expect(markers[0].endColumn).toBeLessThanOrEqual(maxCol);
  });

  it('applies and clears Monaco model markers via setModelMarkers', () => {
    const setModelMarkers = vi.fn();
    const mockMonaco = {
      MarkerSeverity: { Error: 8 },
      editor: { setModelMarkers },
    };
    const mockModel = {
      getLineCount: () => 1,
      getLineMaxColumn: () => 15,
    };

    expect(
      applyMonacoDiagnostic(mockMonaco as never, null, {
        line: 1,
        column: 1,
        message: 'err',
      })
    ).toEqual([]);
    expect(setModelMarkers).not.toHaveBeenCalled();

    const applied = applyMonacoDiagnostic(mockMonaco as never, mockModel as never, {
      line: 1,
      column: 8,
      endColumn: 12,
      message: 'syntax error',
    });
    expect(applied).toHaveLength(1);
    expect(setModelMarkers).toHaveBeenCalledWith(mockModel, DUCKDB_DIAGNOSTIC_OWNER, applied);

    const cleared = applyMonacoDiagnostic(mockMonaco as never, mockModel as never, null);
    expect(cleared).toEqual([]);
    expect(setModelMarkers).toHaveBeenLastCalledWith(mockModel, DUCKDB_DIAGNOSTIC_OWNER, []);
  });
});
