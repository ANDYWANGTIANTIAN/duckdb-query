/**
 * SQL 编辑器组件
 * 基于本地离线打包的 Monaco Editor 实现 DuckDB 2.0 语法高亮、错误波浪线诊断与 VS Code 交互。
 */

import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type * as Monaco from 'monaco-editor/editor/editor.api';

import { cn } from '@/lib/utils';
import { applyMonacoDiagnostic, type SQLErrorDiagnostic } from './monacoDiagnostics';
import { DUCKDB_MONACO_LANGUAGE_ID } from './monacoDuckDBLanguage';
import { resolveEditorFontFamily, syncMonacoTheme } from './monacoDuckDBTheme';
import { getMonaco } from './monacoSetup';
import { getSqlEditorIsDarkMode } from './sqlEditorTheme';
import { useSqlEditorDarkMode } from './useSqlEditorDarkMode';

export type { SQLErrorDiagnostic };

/** Imperative API for callers outside the editor (command palette, explorer). */
export interface SQLEditorApi {
  /** Replace the selection (or insert at the caret) and focus the editor. */
  insertText: (text: string) => void;
  focus: () => void;
}

export interface SQLEditorProps {
  /** SQL 内容 */
  value: string;
  /** 内容变化回调 */
  onChange?: (value: string) => void;
  /** 执行回调 (Ctrl+Enter / Cmd+Enter / F8) */
  onExecute?: () => void;
  /** 是否只读 */
  readOnly?: boolean;
  /** 占位符文本 */
  placeholder?: string;
  /** 自定义类名 */
  className?: string;
  /** 最小高度 */
  minHeight?: string;
  /** 最大高度 */
  maxHeight?: string;
  /** 表名列表（保留供 Phase 3 补全联动） */
  tables?: string[];
  /** 列名映射（保留供 Phase 3 补全联动） */
  columns?: Record<string, string[]>;
  /** 当前 SQL 涉及表的列名（保留供 Phase 3 补全联动） */
  columnNameHints?: string[];
  /** FROM 主表名（保留供 Phase 3 补全联动） */
  defaultTable?: string;
  /** 是否自动聚焦 */
  autoFocus?: boolean;
  /** DuckDB 返回的一处一基 SQL 错误位置 */
  diagnostic?: SQLErrorDiagnostic | null;
  /** 铺满父容器（工作台用）：无边框、高度跟随父级，显示行号 */
  fill?: boolean;
  /** 编辑器创建后回填命令式 API */
  apiRef?: React.MutableRefObject<SQLEditorApi | null>;
}

function buildEditorOptions(params: {
  fill: boolean;
  readOnly: boolean;
  theme: string;
}): Monaco.editor.IStandaloneEditorConstructionOptions {
  const { fill, readOnly, theme } = params;
  return {
    language: DUCKDB_MONACO_LANGUAGE_ID,
    theme,
    readOnly,
    automaticLayout: true,
    fontFamily: resolveEditorFontFamily(),
    fontSize: 13,
    lineHeight: 22,
    padding: { top: 8, bottom: 8 },
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    wordWrap: 'off',
    lineNumbers: fill ? 'on' : 'off',
    renderLineHighlight: fill ? 'all' : 'none',
    glyphMargin: false,
    folding: fill,
    showFoldingControls: 'mouseover',
    lineDecorationsWidth: fill ? 10 : 6,
    lineNumbersMinChars: 3,
    multiCursorModifier: 'alt',
    bracketPairColorization: { enabled: true },
    matchBrackets: 'always',
    autoClosingBrackets: 'languageDefined',
    autoClosingQuotes: 'languageDefined',
    autoSurround: 'languageDefined',
    tabSize: 2,
    insertSpaces: true,
    detectIndentation: false,
    find: {
      addExtraSpaceOnTop: false,
      autoFindInSelection: 'multiline',
      seedSearchStringFromSelection: 'always',
    },
    quickSuggestions: false,
    wordBasedSuggestions: 'off',
  };
}

/**
 * SQL 编辑器组件
 */
export const SQLEditor: React.FC<SQLEditorProps> = ({
  value,
  onChange,
  onExecute,
  readOnly = false,
  placeholder = '',
  className,
  minHeight = '200px',
  maxHeight = '400px',
  tables: _tables = [],
  columns: _columns = {},
  columnNameHints: _columnNameHints = [],
  defaultTable: _defaultTable,
  autoFocus = false,
  diagnostic = null,
  fill = false,
  apiRef,
}) => {
  const { t } = useTranslation('common');
  const isDarkMode = useSqlEditorDarkMode();
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<Monaco.editor.ITextModel | null>(null);
  const monacoRef = useRef<ReturnType<typeof getMonaco> | null>(null);
  const isApplyingExternalValueRef = useRef(false);

  const onExecuteRef = useRef(onExecute);
  useEffect(() => {
    onExecuteRef.current = onExecute;
  }, [onExecute]);

  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const readOnlyRef = useRef(readOnly);
  useEffect(() => {
    readOnlyRef.current = readOnly;
  }, [readOnly]);

  const placeholderText =
    placeholder ||
    t('query.sql.placeholder', '输入 SQL，Ctrl+Space 补全，Ctrl+Enter 执行');

  useEffect(() => {
    const host = containerRef.current;
    if (!host) return undefined;

    const monaco = getMonaco();
    monacoRef.current = monaco;

    const initialTheme = syncMonacoTheme(monaco, getSqlEditorIsDarkMode());
    const model = monaco.editor.createModel(value, DUCKDB_MONACO_LANGUAGE_ID);
    const editor = monaco.editor.create(host, {
      model,
      ...buildEditorOptions({
        fill,
        readOnly,
        theme: initialTheme,
      }),
    });

    modelRef.current = model;
    editorRef.current = editor;

    const runExecute = () => {
      onExecuteRef.current?.();
    };
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, runExecute);
    editor.addCommand(monaco.KeyMod.WinCtrl | monaco.KeyCode.Enter, runExecute);
    editor.addCommand(monaco.KeyCode.F8, runExecute);

    const changeDisposable = editor.onDidChangeModelContent(() => {
      if (isApplyingExternalValueRef.current) {
        return;
      }
      onChangeRef.current?.(model.getValue());
    });

    let sizeDisposable: Monaco.IDisposable | null = null;
    if (!fill && minHeight !== '100%') {
      const updateDynamicHeight = () => {
        const contentHeight = Math.max(1, Math.ceil(editor.getContentHeight()));
        host.style.height = `${contentHeight}px`;
        editor.layout();
      };
      sizeDisposable = editor.onDidContentSizeChange(updateDynamicHeight);
      updateDynamicHeight();
    }

    if (apiRef) {
      apiRef.current = {
        insertText: (text: string) => {
          const activeEditor = editorRef.current;
          const activeModel = modelRef.current;
          if (!activeEditor || !activeModel || readOnlyRef.current) return;
          const selection = activeEditor.getSelection();
          const lastLine = activeModel.getLineCount();
          const lastColumn = activeModel.getLineMaxColumn(lastLine);
          const range = selection ?? new monaco.Range(lastLine, lastColumn, lastLine, lastColumn);
          activeEditor.executeEdits('sql-editor-api', [
            {
              range,
              text,
              forceMoveMarkers: true,
            },
          ]);
          activeEditor.focus();
        },
        focus: () => editorRef.current?.focus(),
      };
    }

    if (autoFocus) {
      editor.focus();
    }

    return () => {
      sizeDisposable?.dispose();
      changeDisposable.dispose();
      if (apiRef) {
        apiRef.current = null;
      }
      editorRef.current = null;
      modelRef.current = null;
      editor.dispose();
      model.dispose();
    };
  }, []);

  // 同步外部受控 value 变化（加防重入标记避免回环触发 onChange）
  useEffect(() => {
    const model = modelRef.current;
    if (!model || model.getValue() === value) return;

    isApplyingExternalValueRef.current = true;
    try {
      model.setValue(value);
    } finally {
      isApplyingExternalValueRef.current = false;
    }
  }, [value]);

  // 映射后端 Parser/Binder 错误坐标到 Monaco 红色波浪线
  useEffect(() => {
    const monaco = monacoRef.current;
    const model = modelRef.current;
    if (!monaco || !model) return;
    applyMonacoDiagnostic(monaco, model, diagnostic);
  }, [diagnostic, value]);

  // 同步主题变化（亮/暗双主题 CSS 变量联动）
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco) return;
    syncMonacoTheme(monaco, isDarkMode);
  }, [isDarkMode]);

  // 同步只读与 fill 布局模式
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.updateOptions({
      readOnly,
      lineNumbers: fill ? 'on' : 'off',
      renderLineHighlight: fill ? 'all' : 'none',
      folding: fill,
      lineDecorationsWidth: fill ? 10 : 6,
    });
  }, [readOnly, fill]);

  const placeholderOverlay = !value ? (
    <span
      aria-hidden="true"
      className={cn(
        'pointer-events-none select-none absolute top-2 right-3 font-mono text-sm italic text-muted-foreground truncate',
        fill ? 'left-12' : 'left-3'
      )}
    >
      {placeholderText}
    </span>
  ) : null;

  if (fill) {
    return (
      <div className={cn('relative h-full min-h-0 overflow-hidden bg-background', className)}>
        <div ref={containerRef} className="h-full w-full" />
        {placeholderOverlay}
      </div>
    );
  }

  return (
    <div
      className={cn(
        'relative border border-border rounded-md overflow-hidden',
        isDarkMode ? 'bg-transparent' : 'bg-background',
        'focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/20',
        className
      )}
      style={{
        // 动态尺寸例外：高度由父组件传入，无法使用静态 Tailwind 类
        minHeight,
        maxHeight,
      }}
    >
      <div
        ref={containerRef}
        className="w-full"
        style={{
          // 动态尺寸例外：确保非 fill 模式下容器具备有效高度
          height: minHeight === '100%' ? '100%' : minHeight,
          minHeight,
          maxHeight,
        }}
      />
      {placeholderOverlay}
    </div>
  );
};

export default SQLEditor;
