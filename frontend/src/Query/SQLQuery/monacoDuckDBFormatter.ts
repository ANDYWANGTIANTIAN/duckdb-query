/**
 * Monaco Editor DuckDB SQL 格式化提供者（接入 DataGrip 风格 sql-formatter）。
 * 支持整篇文档格式化与选区范围格式化（Shift + Alt + F）。
 */
import type * as Monaco from 'monaco-editor/editor/editor.api';
import { formatSQLDataGrip } from '@/utils/sqlFormatter';
import { DUCKDB_MONACO_LANGUAGE_ID } from './monacoDuckDBLanguage';

export type MonacoFormattingRegistrar = {
  languages: Pick<
    typeof Monaco.languages,
    'registerDocumentFormattingEditProvider' | 'registerDocumentRangeFormattingEditProvider'
  >;
};

const registeredMonacoInstances = new WeakSet<object>();

export function registerDuckDBFormattingProviders(
  monacoApi: MonacoFormattingRegistrar
): void {
  if (registeredMonacoInstances.has(monacoApi as object)) {
    return;
  }
  registeredMonacoInstances.add(monacoApi as object);

  monacoApi.languages.registerDocumentFormattingEditProvider(DUCKDB_MONACO_LANGUAGE_ID, {
    provideDocumentFormattingEdits(model) {
      const original = model.getValue();
      const formatted = formatSQLDataGrip(original);
      if (formatted === original) {
        return [];
      }
      return [
        {
          range: model.getFullModelRange(),
          text: formatted,
        },
      ];
    },
  });

  monacoApi.languages.registerDocumentRangeFormattingEditProvider(DUCKDB_MONACO_LANGUAGE_ID, {
    provideDocumentRangeFormattingEdits(model, range) {
      const original = model.getValueInRange(range);
      if (!original.trim()) {
        return [];
      }
      const formatted = formatSQLDataGrip(original);
      if (formatted === original) {
        return [];
      }
      return [
        {
          range,
          text: formatted,
        },
      ];
    },
  });
}
