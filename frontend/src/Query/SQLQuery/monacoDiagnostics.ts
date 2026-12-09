/**
 * 将后端 DuckDB Parser / Binder 返回的 1-based UTF-16 错误坐标映射为 Monaco Marker。
 */
import type * as Monaco from 'monaco-editor/editor/editor.api';

export interface SQLErrorDiagnostic {
  line: number;
  column: number;
  endColumn?: number;
  message: string;
}

export const DUCKDB_DIAGNOSTIC_OWNER = 'duckdb-sql';

export function buildMonacoErrorMarkers(
  lineCount: number,
  getLineMaxColumn: (lineNumber: number) => number,
  diagnostic: SQLErrorDiagnostic | null | undefined,
  errorSeverity: Monaco.MarkerSeverity
): Monaco.editor.IMarkerData[] {
  if (!diagnostic || lineCount < 1) {
    return [];
  }

  const rawLine = Number.isFinite(diagnostic.line) ? Math.trunc(diagnostic.line) : 1;
  const startLineNumber = Math.min(Math.max(1, rawLine), lineCount);
  const maxColumn = Math.max(1, Math.trunc(getLineMaxColumn(startLineNumber)));

  const rawColumn = Number.isFinite(diagnostic.column) ? Math.trunc(diagnostic.column) : 1;
  let startColumn = Math.min(Math.max(1, rawColumn), maxColumn);

  const requestedEnd =
    diagnostic.endColumn !== undefined && Number.isFinite(diagnostic.endColumn)
      ? Math.trunc(diagnostic.endColumn)
      : startColumn + 1;
  let endColumn = Math.min(maxColumn, Math.max(startColumn, requestedEnd));

  // Ensure a visible red squiggle when the error falls right at EOL of a non-empty line.
  if (endColumn === startColumn && maxColumn > 1) {
    if (startColumn === maxColumn) {
      startColumn = maxColumn - 1;
      endColumn = maxColumn;
    } else {
      endColumn = Math.min(maxColumn, startColumn + 1);
    }
  }

  return [
    {
      severity: errorSeverity,
      message: diagnostic.message || 'SQL error',
      startLineNumber,
      startColumn,
      endLineNumber: startLineNumber,
      endColumn,
    },
  ];
}

export type MonacoDiagnosticTarget = {
  MarkerSeverity: { Error: Monaco.MarkerSeverity };
  editor: Pick<typeof Monaco.editor, 'setModelMarkers'>;
};

export function applyMonacoDiagnostic(
  monacoApi: MonacoDiagnosticTarget,
  model: Monaco.editor.ITextModel | null,
  diagnostic: SQLErrorDiagnostic | null | undefined
): Monaco.editor.IMarkerData[] {
  if (!model) {
    return [];
  }

  const markers = buildMonacoErrorMarkers(
    model.getLineCount(),
    (lineNumber) => model.getLineMaxColumn(lineNumber),
    diagnostic,
    monacoApi.MarkerSeverity.Error
  );
  monacoApi.editor.setModelMarkers(model, DUCKDB_DIAGNOSTIC_OWNER, markers);
  return markers;
}
