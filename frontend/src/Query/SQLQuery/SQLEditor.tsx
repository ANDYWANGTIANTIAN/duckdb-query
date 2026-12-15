/**
 * SQL 编辑器组件
 * 基于本地离线打包的 Monaco Editor 实现 DuckDB 2.0 语法高亮、错误波浪线诊断与 VS Code 交互。
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BookOpen,
  CheckSquare,
  ClipboardPaste,
  Copy,
  MessageSquarePlus,
  Play,
  PlayCircle,
  ReplaceAll,
  Scissors,
  Search,
  Sparkles,
  Terminal,
  Wand2,
} from 'lucide-react';
import type * as Monaco from 'monaco-editor/editor/editor.api';

import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { cn } from '@/lib/utils';
import {
  buildChinesePunctuationDecorations,
  findChinesePunctuationIssues,
} from './monacoChinesePunctuation';
import { applyMonacoDiagnostic, type SQLErrorDiagnostic } from './monacoDiagnostics';
import {
  clearModelCompletionContext,
  setModelCompletionContext,
  type MonacoCompletionColumnMeta,
} from './monacoDuckDBCompletion';
import { DUCKDB_MONACO_LANGUAGE_ID } from './monacoDuckDBLanguage';
import {
  resolveCssTokenHex,
  resolveEditorFontFamily,
  syncMonacoTheme,
} from './monacoDuckDBTheme';
import { ensureMonacoFontsSynced } from './monacoFontSync';
import { getMonaco } from './monacoSetup';
import {
  extractSelectionSql,
  extractSqlToExecute,
  type SQLExecuteRequest,
} from './sqlStatementAtCursor';
import { getSqlEditorIsDarkMode, useSqlEditorDarkMode } from './useSqlEditorDarkMode';

export type { SQLErrorDiagnostic, SQLExecuteRequest, MonacoCompletionColumnMeta };

export interface SQLEditorSelectionState {
  hasSelection: boolean;
  selectedSql: string;
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

const EMPTY_SELECTION_STATE: SQLEditorSelectionState = {
  hasSelection: false,
  selectedSql: '',
  startLineNumber: 1,
  startColumn: 1,
  endLineNumber: 1,
  endColumn: 1,
};

/** Imperative API for callers outside the editor (command palette, explorer). */
export interface SQLEditorApi {
  /** Replace the selection (or insert at the caret) and focus the editor. */
  insertText: (text: string) => void;
  /** Replace a specific 1-based line/column range and focus the editor. */
  replaceRange: (
    range: {
      startLineNumber: number;
      startColumn: number;
      endLineNumber: number;
      endColumn: number;
    },
    text: string
  ) => boolean;
  focus: () => void;
  getSelectionRequest: () => SQLExecuteRequest | null;
}

export interface SQLEditorProps {
  /** SQL 内容 */
  value: string;
  /** 内容变化回调 */
  onChange?: (value: string) => void;
  /** 执行回调 (Ctrl+Enter / Cmd+Enter / F8，支持提取选中/光标所在语句) */
  onExecute?: (request?: SQLExecuteRequest) => void;
  /** 选区变化回调（供工具栏切换「部分运行」状态） */
  onSelectionChange?: (selection: SQLEditorSelectionState) => void;
  /** 格式化回调（Shift+Alt+F 无选区时优先协同外部状态格式化） */
  onFormat?: () => void;
  /** 是否显示 AI 快捷菜单与划选悬浮操作 */
  aiEnabled?: boolean;
  /** 添加选中 SQL 到右侧 AI 对话 (Cmd/Ctrl + Shift + L) */
  onAddSelectionToAiChat?: (selection: SQLEditorSelectionState) => void;
  /** AI 解释选中 SQL */
  onAiExplainSelection?: (selection: SQLEditorSelectionState) => void;
  /** AI 改写 / 优化选中 SQL */
  onAiRewriteSelection?: (selection: SQLEditorSelectionState) => void;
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
  /** 表名列表（用于补全关联） */
  tables?: string[];
  /** 列名映射（用于补全关联） */
  columns?: Record<string, string[]>;
  /** 带列类型信息的列详情映射（用于展示字段类型与降级补全） */
  columnDetails?: Record<string, MonacoCompletionColumnMeta[]>;
  /** 当前 SQL 涉及表的列名（用于补全关联） */
  columnNameHints?: string[];
  /** FROM 主表名（用于补全关联） */
  defaultTable?: string;
  /** 是否启用后端 DuckDB 原生 sql_auto_complete 联调（Quack 远端连接关闭） */
  enableRemoteAutocomplete?: boolean;
  /** 是否自动聚焦 */
  autoFocus?: boolean;
  /** DuckDB 返回的一处一基 SQL 错误位置 */
  diagnostic?: SQLErrorDiagnostic | null;
  /** 铺满父容器（工作台用）：无边框、高度跟随父级，显示行号 */
  fill?: boolean;
  /** 编辑器创建后回填命令式 API */
  apiRef?: React.MutableRefObject<SQLEditorApi | null>;
}

function isSelectionNonEmpty(
  selection:
    | (Partial<Monaco.IRange> & { isEmpty?: () => boolean })
    | null
    | undefined
): boolean {
  if (!selection) return false;
  if (typeof selection.isEmpty === 'function') {
    return !selection.isEmpty();
  }
  return (
    selection.startLineNumber !== selection.endLineNumber ||
    selection.startColumn !== selection.endColumn
  );
}

const EDITOR_FONT_SIZE = 13;

function buildEditorOptions(params: {
  fill: boolean;
  readOnly: boolean;
  theme: string;
  fontFamily?: string;
}): Monaco.editor.IStandaloneEditorConstructionOptions {
  const { fill, readOnly, theme, fontFamily = resolveEditorFontFamily() } = params;
  return {
    language: DUCKDB_MONACO_LANGUAGE_ID,
    theme,
    readOnly,
    contextmenu: false,
    automaticLayout: true,
    fontFamily,
    fontSize: EDITOR_FONT_SIZE,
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
    fixedOverflowWidgets: true,
    quickSuggestions: {
      other: true,
      comments: false,
      strings: false,
    },
    quickSuggestionsDelay: 100,
    suggestOnTriggerCharacters: true,
    acceptSuggestionOnEnter: 'on',
    tabCompletion: 'on',
    wordBasedSuggestions: 'off',
    // DuckDB SQL 将 "..." 词法归类为 identifier；禁用 Monaco 内置 unicodeHighlight，
    // 由 monacoChinesePunctuation 统一控制误用标点高亮，避免 "" 包裹的中文符号被误框选。
    unicodeHighlight: {
      ambiguousCharacters: false,
      invisibleCharacters: false,
      nonBasicASCII: false,
      includeComments: false,
      includeStrings: false,
    },
  };
}

/**
 * SQL 编辑器组件
 */
export const SQLEditor: React.FC<SQLEditorProps> = ({
  value,
  onChange,
  onExecute,
  onSelectionChange,
  onFormat,
  aiEnabled = false,
  onAddSelectionToAiChat,
  onAiExplainSelection,
  onAiRewriteSelection,
  readOnly = false,
  placeholder = '',
  className,
  minHeight = '200px',
  maxHeight = '400px',
  tables = [],
  columns = {},
  columnDetails = {},
  columnNameHints = [],
  defaultTable,
  enableRemoteAutocomplete = true,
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
  const decorationsCollectionRef = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null);
  const legacyDecorationIdsRef = useRef<string[]>([]);
  const isApplyingExternalValueRef = useRef(false);
  const lastSelectionKeyRef = useRef('');
  const syncSelectionRef = useRef<() => void>(() => {});
  const syncPunctuationRef = useRef<() => void>(() => {});
  const runExecuteRef = useRef<() => void>(() => {});
  const runFormatRef = useRef<() => void>(() => {});
  const getSelectionRequestRef = useRef<() => SQLExecuteRequest | null>(() => null);
  const getSelectionStateRef = useRef<() => SQLEditorSelectionState>(() => EMPTY_SELECTION_STATE);
  const menuActionTriggeredRef = useRef(false);
  const [contextMenuState, setContextMenuState] = useState({
    hasSelection: false,
    hasContent: false,
  });
  const [floatingRun, setFloatingRun] = useState<{
    request: SQLExecuteRequest;
    selection: SQLEditorSelectionState;
    top: number;
    left: number;
  } | null>(null);

  const onExecuteRef = useRef(onExecute);
  useEffect(() => {
    onExecuteRef.current = onExecute;
  }, [onExecute]);

  const onSelectionChangeRef = useRef(onSelectionChange);
  useEffect(() => {
    onSelectionChangeRef.current = onSelectionChange;
  }, [onSelectionChange]);

  const onFormatRef = useRef(onFormat);
  useEffect(() => {
    onFormatRef.current = onFormat;
  }, [onFormat]);

  const aiEnabledRef = useRef(aiEnabled);
  useEffect(() => {
    aiEnabledRef.current = aiEnabled;
  }, [aiEnabled]);

  const onAddSelectionToAiChatRef = useRef(onAddSelectionToAiChat);
  useEffect(() => {
    onAddSelectionToAiChatRef.current = onAddSelectionToAiChat;
  }, [onAddSelectionToAiChat]);

  const onAiExplainSelectionRef = useRef(onAiExplainSelection);
  useEffect(() => {
    onAiExplainSelectionRef.current = onAiExplainSelection;
  }, [onAiExplainSelection]);

  const onAiRewriteSelectionRef = useRef(onAiRewriteSelection);
  useEffect(() => {
    onAiRewriteSelectionRef.current = onAiRewriteSelection;
  }, [onAiRewriteSelection]);

  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const readOnlyRef = useRef(readOnly);
  useEffect(() => {
    readOnlyRef.current = readOnly;
  }, [readOnly]);

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const placeholderText =
    placeholder ||
    t('query.sql.placeholder', '输入 SQL，Ctrl+Space 补全，Ctrl+Enter 执行');

  useEffect(() => {
    const host = containerRef.current;
    if (!host) return undefined;

    const monaco = getMonaco();
    monacoRef.current = monaco;

    const initialTheme = syncMonacoTheme(monaco, getSqlEditorIsDarkMode());
    const fontFamily = resolveEditorFontFamily();
    const model = monaco.editor.createModel(value, DUCKDB_MONACO_LANGUAGE_ID);
    setModelCompletionContext(model, {
      tables,
      columns,
      columnDetails,
      columnNameHints,
      defaultTable,
      enableRemoteAutocomplete,
      readOnly,
    });

    const editor = monaco.editor.create(host, {
      model,
      ...buildEditorOptions({
        fill,
        readOnly,
        theme: initialTheme,
        fontFamily,
      }),
    });

    const disposeFontSync = ensureMonacoFontsSynced(monaco, {
      fontFamily,
      fontSize: EDITOR_FONT_SIZE,
    });

    modelRef.current = model;
    editorRef.current = editor;
    decorationsCollectionRef.current = editor.createDecorationsCollection?.([]) ?? null;

    const syncChinesePunctuation = () => {
      const issues = findChinesePunctuationIssues(model.getValue());
      const overviewColor = resolveCssTokenHex(
        '--warning',
        getSqlEditorIsDarkMode() ? '40.6 72.1% 47.8%' : '40.1 100% 30.2%'
      );
      const decorations = buildChinesePunctuationDecorations(monaco, issues, {
        overviewColor,
        formatHover: (issue) =>
          tRef.current(
            'query.sql.fullwidthPunctuationHover',
            '检测到中文/全角符号「{{char}}」({{codepoint}})，请替换为英文符号「{{suggested}}」',
            {
              char: issue.char,
              codepoint: issue.codepoint,
              suggested: issue.suggested,
            }
          ),
      });
      if (decorationsCollectionRef.current) {
        decorationsCollectionRef.current.set(decorations);
      } else if (typeof editor.deltaDecorations === 'function') {
        legacyDecorationIdsRef.current = editor.deltaDecorations(
          legacyDecorationIdsRef.current,
          decorations
        );
      }
    };
    syncPunctuationRef.current = syncChinesePunctuation;
    syncChinesePunctuation();

    const getSelectionRequest = (): SQLExecuteRequest | null =>
      extractSelectionSql({
        fullText: model.getValue(),
        selection: editor.getSelection?.(),
        getValueInRange:
          typeof model.getValueInRange === 'function'
            ? (range) => model.getValueInRange(range as Monaco.IRange)
            : undefined,
      });
    getSelectionRequestRef.current = getSelectionRequest;

    const getCurrentSelectionState = (): SQLEditorSelectionState => {
      const selection = editor.getSelection?.();
      const request = getSelectionRequest();
      if (request && selection) {
        return {
          hasSelection: true,
          selectedSql: request.sql,
          startLineNumber: request.startLineNumber,
          startColumn: request.startColumn,
          endLineNumber: selection.endLineNumber,
          endColumn: selection.endColumn,
        };
      }
      return EMPTY_SELECTION_STATE;
    };
    getSelectionStateRef.current = getCurrentSelectionState;

    const syncSelectionState = () => {
      const selection = editor.getSelection?.();
      const request = getSelectionRequest();
      const nextState = getCurrentSelectionState();

      const key = `${nextState.hasSelection}|${nextState.startLineNumber}|${nextState.startColumn}|${nextState.endLineNumber}|${nextState.endColumn}|${nextState.selectedSql}`;
      if (key !== lastSelectionKeyRef.current) {
        lastSelectionKeyRef.current = key;
        onSelectionChangeRef.current?.(nextState);
      }

      if (request && selection && !readOnlyRef.current && onExecuteRef.current) {
        const visiblePos = editor.getScrolledVisiblePosition?.({
          lineNumber: selection.startLineNumber,
          column: selection.startColumn,
        });
        if (visiblePos && host.clientHeight > 0 && visiblePos.top >= -4 && visiblePos.top <= host.clientHeight - 24) {
          const top = visiblePos.top < 32 ? visiblePos.top + 24 : visiblePos.top - 28;
          const maxLeft = Math.max(48, host.clientWidth - 180);
          const left = Math.max(48, Math.min(visiblePos.left, maxLeft));
          setFloatingRun({ request, selection: nextState, top, left });
        } else {
          setFloatingRun(null);
        }
      } else {
        setFloatingRun(null);
      }
    };
    syncSelectionRef.current = syncSelectionState;

    const runExecute = () => {
      const request = extractSqlToExecute({
        fullText: model.getValue(),
        selection: editor.getSelection?.(),
        getValueInRange:
          typeof model.getValueInRange === 'function'
            ? (range) => model.getValueInRange(range as Monaco.IRange)
            : undefined,
        position: editor.getPosition?.(),
        getOffsetAt:
          typeof model.getOffsetAt === 'function'
            ? (pos) => model.getOffsetAt(pos)
            : undefined,
        getPositionAt:
          typeof model.getPositionAt === 'function'
            ? (offset) => model.getPositionAt(offset)
            : undefined,
      });
      onExecuteRef.current?.(request);
    };
    runExecuteRef.current = runExecute;
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, runExecute);
    editor.addCommand(monaco.KeyMod.WinCtrl | monaco.KeyCode.Enter, runExecute);
    editor.addCommand(monaco.KeyCode.F8, runExecute);

    if (monaco.KeyMod?.CtrlCmd && monaco.KeyMod?.Shift && monaco.KeyCode?.KeyL) {
      editor.addCommand(
        monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyL,
        () => {
          if (!aiEnabledRef.current || !onAddSelectionToAiChatRef.current) return;
          const sel = getCurrentSelectionState();
          if (sel.hasSelection) {
            onAddSelectionToAiChatRef.current(sel);
          }
        }
      );
    }

    const actionDisposables: Array<Monaco.IDisposable | undefined> = [
      editor.addAction?.({
        id: 'duckquery.runSelection',
        label: t('query.sql.runSelection', '部分运行'),
        precondition: 'editorHasSelection',
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 0,
        run: () => {
          const req = getSelectionRequest();
          if (req) {
            onExecuteRef.current?.(req);
          }
        },
      }),
      editor.addAction?.({
        id: 'duckquery.runCurrentStatement',
        label: t('query.sql.runCurrentStatement', '运行当前语句'),
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 1,
        run: runExecute,
      }),
      editor.addAction?.({
        id: 'duckquery.runAll',
        label: t('query.sql.runAll', '运行全部语句'),
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 2,
        run: () => {
          onExecuteRef.current?.({
            sql: model.getValue(),
            isPartial: false,
            startLineNumber: 1,
            startColumn: 1,
          });
        },
      }),
    ];

    const runFormat = () => {
      if (readOnlyRef.current) return;
      const selection = editor.getSelection?.();
      if (selection && isSelectionNonEmpty(selection)) {
        void editor.getAction?.('editor.action.formatSelection')?.run();
        return;
      }
      if (onFormatRef.current) {
        onFormatRef.current();
        return;
      }
      void editor.getAction?.('editor.action.formatDocument')?.run();
    };
    runFormatRef.current = runFormat;
    if (monaco.KeyMod?.Shift && monaco.KeyMod?.Alt && monaco.KeyCode?.KeyF) {
      editor.addCommand(
        monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF,
        runFormat
      );
    }

    const changeDisposable = editor.onDidChangeModelContent(() => {
      syncPunctuationRef.current();
      if (isApplyingExternalValueRef.current) {
        return;
      }
      onChangeRef.current?.(model.getValue());
      syncSelectionState();
    });

    const selectionDisposable = editor.onDidChangeCursorSelection?.(() => {
      syncSelectionState();
    });
    const scrollDisposable = editor.onDidScrollChange?.(() => {
      syncSelectionState();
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
        replaceRange: (range, text) => {
          const activeEditor = editorRef.current;
          const activeModel = modelRef.current;
          if (!activeEditor || !activeModel || readOnlyRef.current) return false;
          const lineCount = activeModel.getLineCount();
          const clampedStartLine = Math.max(1, Math.min(range.startLineNumber, lineCount));
          const clampedEndLine = Math.max(clampedStartLine, Math.min(range.endLineNumber, lineCount));
          const clampedStartCol = Math.max(
            1,
            Math.min(range.startColumn, activeModel.getLineMaxColumn(clampedStartLine))
          );
          const clampedEndCol = Math.max(
            1,
            Math.min(range.endColumn, activeModel.getLineMaxColumn(clampedEndLine))
          );
          const monacoRange = new monaco.Range(
            clampedStartLine,
            clampedStartCol,
            clampedEndLine,
            clampedEndCol
          );
          activeEditor.executeEdits('ai-selection-replace', [
            {
              range: monacoRange,
              text,
              forceMoveMarkers: true,
            },
          ]);
          activeEditor.focus();
          return true;
        },
        focus: () => editorRef.current?.focus(),
        getSelectionRequest,
      };
    }

    if (autoFocus) {
      editor.focus();
    }

    return () => {
      disposeFontSync();
      clearModelCompletionContext(model);
      decorationsCollectionRef.current?.clear?.();
      decorationsCollectionRef.current = null;
      legacyDecorationIdsRef.current = [];
      syncPunctuationRef.current = () => {};
      actionDisposables.forEach((d) => d?.dispose?.());
      selectionDisposable?.dispose?.();
      scrollDisposable?.dispose?.();
      sizeDisposable?.dispose();
      changeDisposable.dispose();
      runExecuteRef.current = () => {};
      runFormatRef.current = () => {};
      getSelectionRequestRef.current = () => null;
      if (apiRef) {
        apiRef.current = null;
      }
      editorRef.current = null;
      modelRef.current = null;
      editor.dispose();
      model.dispose();
    };
  }, []);

  // 同步当前模型关联的表/列类型元数据与远端补全开关
  useEffect(() => {
    const model = modelRef.current;
    if (!model) return;
    setModelCompletionContext(model, {
      tables,
      columns,
      columnDetails,
      columnNameHints,
      defaultTable,
      enableRemoteAutocomplete,
      readOnly,
    });
  }, [
    tables,
    columns,
    columnDetails,
    columnNameHints,
    defaultTable,
    enableRemoteAutocomplete,
    readOnly,
  ]);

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
    syncSelectionRef.current();
  }, [value]);

  // 映射后端 Parser/Binder 错误坐标到 Monaco 红色波浪线
  useEffect(() => {
    const monaco = monacoRef.current;
    const model = modelRef.current;
    if (!monaco || !model) return;
    applyMonacoDiagnostic(monaco, model, diagnostic);
  }, [diagnostic, value]);

  // 同步主题变化（亮/暗双主题 CSS 变量联动）与中文标点高亮提示语言
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco) return;
    syncMonacoTheme(monaco, isDarkMode);
    syncPunctuationRef.current();
  }, [isDarkMode, t, value]);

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
    syncSelectionRef.current();
  }, [readOnly, fill]);

  const handleContextMenuOpenChange = useCallback((open: boolean) => {
    if (!open) return;
    const editor = editorRef.current;
    const model = modelRef.current;
    const selection = editor?.getSelection?.();
    const hasSelection = isSelectionNonEmpty(selection);
    const hasContent = Boolean((model?.getValue?.() ?? value).trim());
    setContextMenuState({ hasSelection, hasContent });
  }, [value]);

  const markMenuAction = () => {
    menuActionTriggeredRef.current = true;
  };

  const isMacPlatform =
    typeof navigator !== 'undefined' &&
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  const modKeyLabel = isMacPlatform ? '⌘' : 'Ctrl+';
  const formatShortcutLabel = isMacPlatform ? '⇧⌥F' : 'Shift+Alt+F';

  const floatingRunButton = floatingRun && !readOnly && onExecute ? (
    <div
      className="pointer-events-auto absolute z-20 flex items-center gap-1"
      // 动态位置例外：根据当前选区起点实时定位悬浮运行按钮
      style={{ top: `${floatingRun.top}px`, left: `${floatingRun.left}px` }}
    >
      <Button
        type="button"
        variant="run"
        size="sm"
        className="h-6 gap-1 px-2 text-xs shadow-sm"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onExecuteRef.current?.(floatingRun.request)}
      >
        <Play className="h-3 w-3" />
        <span>{t('query.sql.runSelection', '部分运行')}</span>
      </Button>
      {aiEnabled && onAddSelectionToAiChat && (
        <Button
          type="button"
          variant="subtle"
          size="sm"
          className="h-6 gap-1 px-2 text-xs shadow-sm"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onAddSelectionToAiChatRef.current?.(floatingRun.selection)}
        >
          <Sparkles className="h-3 w-3" />
          <span>{t('query.ai.addToChatShort', 'AI')}</span>
        </Button>
      )}
    </div>
  ) : null;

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

  const editorSurface = fill ? (
    <div className={cn('relative h-full min-h-0 overflow-hidden bg-background', className)}>
      <div ref={containerRef} className="h-full w-full" />
      {floatingRunButton}
      {placeholderOverlay}
    </div>
  ) : (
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
      {floatingRunButton}
      {placeholderOverlay}
    </div>
  );

  const addToAiShortcutLabel = isMacPlatform ? '⌘⇧L' : 'Ctrl+Shift+L';

  return (
    <ContextMenu onOpenChange={handleContextMenuOpenChange}>
      <ContextMenuTrigger asChild>{editorSurface}</ContextMenuTrigger>
      <ContextMenuContent
        className="w-64"
        onCloseAutoFocus={(event) => {
          if (menuActionTriggeredRef.current) {
            event.preventDefault();
            menuActionTriggeredRef.current = false;
          }
        }}
      >
        {onExecute && (
          <>
            {contextMenuState.hasSelection && (
              <ContextMenuItem
                onSelect={() => {
                  markMenuAction();
                  const req = getSelectionRequestRef.current();
                  if (req) {
                    onExecuteRef.current?.(req);
                  }
                }}
              >
                <Play className="mr-2 h-4 w-4 text-primary" />
                <span>{t('query.sql.runSelection', '部分运行')}</span>
              </ContextMenuItem>
            )}
            <ContextMenuItem
              disabled={!contextMenuState.hasContent}
              onSelect={() => {
                markMenuAction();
                runExecuteRef.current();
              }}
            >
              <Play className="mr-2 h-4 w-4" />
              <span>{t('query.sql.runCurrentStatement', '运行当前语句')}</span>
              <ContextMenuShortcut>
                {isMacPlatform ? '⌘↵' : 'Ctrl+Enter'}
              </ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!contextMenuState.hasContent}
              onSelect={() => {
                markMenuAction();
                onExecuteRef.current?.({
                  sql: modelRef.current?.getValue() ?? value,
                  isPartial: false,
                  startLineNumber: 1,
                  startColumn: 1,
                });
              }}
            >
              <PlayCircle className="mr-2 h-4 w-4" />
              <span>{t('query.sql.runAll', '运行全部语句')}</span>
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}

        {aiEnabled && contextMenuState.hasSelection && (
          <>
            {onAddSelectionToAiChat && (
              <ContextMenuItem
                onSelect={() => {
                  markMenuAction();
                  const sel = getSelectionStateRef.current();
                  if (sel.hasSelection) {
                    onAddSelectionToAiChatRef.current?.(sel);
                  }
                }}
              >
                <MessageSquarePlus className="mr-2 h-4 w-4 text-primary" />
                <span>{t('query.ai.editorAddToChat', '添加到 AI 对话')}</span>
                <ContextMenuShortcut>{addToAiShortcutLabel}</ContextMenuShortcut>
              </ContextMenuItem>
            )}
            {onAiExplainSelection && (
              <ContextMenuItem
                onSelect={() => {
                  markMenuAction();
                  const sel = getSelectionStateRef.current();
                  if (sel.hasSelection) {
                    onAiExplainSelectionRef.current?.(sel);
                  }
                }}
              >
                <BookOpen className="mr-2 h-4 w-4" />
                <span>{t('query.ai.editorExplainSelection', 'AI 解释选中 SQL')}</span>
              </ContextMenuItem>
            )}
            {onAiRewriteSelection && (
              <ContextMenuItem
                onSelect={() => {
                  markMenuAction();
                  const sel = getSelectionStateRef.current();
                  if (sel.hasSelection) {
                    onAiRewriteSelectionRef.current?.(sel);
                  }
                }}
              >
                <Sparkles className="mr-2 h-4 w-4" />
                <span>{t('query.ai.editorRewriteSelection', 'AI 改写 / 优化选中 SQL')}</span>
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
          </>
        )}

        <ContextMenuItem
          disabled={readOnly || !contextMenuState.hasContent}
          onSelect={() => {
            markMenuAction();
            const activeEditor = editorRef.current;
            if (!activeEditor) return;
            activeEditor.focus?.();
            void activeEditor.getAction?.('editor.action.changeAll')?.run();
          }}
        >
          <ReplaceAll className="mr-2 h-4 w-4" />
          <span>{t('query.sql.contextMenu.changeAllOccurrences', '更改所有匹配项')}</span>
          <ContextMenuShortcut>{`${modKeyLabel}F2`}</ContextMenuShortcut>
        </ContextMenuItem>

        <ContextMenuItem
          disabled={readOnly || !contextMenuState.hasContent}
          onSelect={() => {
            markMenuAction();
            runFormatRef.current();
            editorRef.current?.focus?.();
          }}
        >
          <Wand2 className="mr-2 h-4 w-4" />
          <span>
            {contextMenuState.hasSelection
              ? t('query.sql.contextMenu.formatSelection', '格式化选中内容')
              : t('query.sql.contextMenu.formatDocument', '格式化文档')}
          </span>
          <ContextMenuShortcut>{formatShortcutLabel}</ContextMenuShortcut>
        </ContextMenuItem>

        <ContextMenuItem
          onSelect={() => {
            markMenuAction();
            const runFind = () => {
              const activeEditor = editorRef.current;
              if (!activeEditor) return;
              activeEditor.focus?.();
              void activeEditor.getAction?.('actions.find')?.run();
            };
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(runFind);
            } else {
              runFind();
            }
          }}
        >
          <Search className="mr-2 h-4 w-4" />
          <span>{t('query.sql.contextMenu.find', '查找与替换')}</span>
          <ContextMenuShortcut>{`${modKeyLabel}F`}</ContextMenuShortcut>
        </ContextMenuItem>

        <ContextMenuSeparator />

        <ContextMenuItem
          disabled={readOnly || !contextMenuState.hasSelection}
          onSelect={() => {
            markMenuAction();
            const activeEditor = editorRef.current;
            const activeModel = modelRef.current;
            if (!activeEditor || !activeModel || readOnlyRef.current) return;
            const selection = activeEditor.getSelection?.();
            if (!isSelectionNonEmpty(selection) || !selection) return;
            const selectedText = activeModel.getValueInRange?.(selection) ?? '';
            if (selectedText) {
              void navigator.clipboard?.writeText?.(selectedText)?.catch?.(() => {});
            }
            activeEditor.executeEdits?.('context-menu-cut', [
              {
                range: selection,
                text: '',
                forceMoveMarkers: true,
              },
            ]);
            activeEditor.focus?.();
          }}
        >
          <Scissors className="mr-2 h-4 w-4" />
          <span>{t('query.sql.contextMenu.cut', '剪切')}</span>
          <ContextMenuShortcut>{`${modKeyLabel}X`}</ContextMenuShortcut>
        </ContextMenuItem>

        <ContextMenuItem
          disabled={!contextMenuState.hasSelection}
          onSelect={() => {
            markMenuAction();
            const activeEditor = editorRef.current;
            const activeModel = modelRef.current;
            if (!activeEditor || !activeModel) return;
            const selection = activeEditor.getSelection?.();
            if (!isSelectionNonEmpty(selection) || !selection) return;
            const selectedText = activeModel.getValueInRange?.(selection) ?? '';
            if (selectedText) {
              void navigator.clipboard?.writeText?.(selectedText)?.catch?.(() => {});
            }
            activeEditor.focus?.();
          }}
        >
          <Copy className="mr-2 h-4 w-4" />
          <span>{t('query.sql.contextMenu.copy', '复制')}</span>
          <ContextMenuShortcut>{`${modKeyLabel}C`}</ContextMenuShortcut>
        </ContextMenuItem>

        <ContextMenuItem
          disabled={readOnly}
          onSelect={() => {
            markMenuAction();
            const activeEditor = editorRef.current;
            const activeModel = modelRef.current;
            if (!activeEditor || !activeModel || readOnlyRef.current) return;
            const readClipboard = navigator.clipboard?.readText;
            if (typeof readClipboard === 'function') {
              void readClipboard
                .call(navigator.clipboard)
                .then((text) => {
                  if (!text || readOnlyRef.current) return;
                  const selection = activeEditor.getSelection?.();
                  const monacoApi = monacoRef.current;
                  const lastLine = activeModel.getLineCount();
                  const lastColumn = activeModel.getLineMaxColumn(lastLine);
                  const fallbackRange = monacoApi
                    ? new monacoApi.Range(lastLine, lastColumn, lastLine, lastColumn)
                    : {
                        startLineNumber: lastLine,
                        startColumn: lastColumn,
                        endLineNumber: lastLine,
                        endColumn: lastColumn,
                      };
                  activeEditor.executeEdits?.('context-menu-paste', [
                    {
                      range: selection ?? fallbackRange,
                      text,
                      forceMoveMarkers: true,
                    },
                  ]);
                  activeEditor.focus?.();
                })
                .catch(() => {
                  activeEditor.focus?.();
                  activeEditor.trigger?.(
                    'context-menu',
                    'editor.action.clipboardPasteAction',
                    null
                  );
                });
            } else {
              activeEditor.focus?.();
              activeEditor.trigger?.(
                'context-menu',
                'editor.action.clipboardPasteAction',
                null
              );
            }
          }}
        >
          <ClipboardPaste className="mr-2 h-4 w-4" />
          <span>{t('query.sql.contextMenu.paste', '粘贴')}</span>
          <ContextMenuShortcut>{`${modKeyLabel}V`}</ContextMenuShortcut>
        </ContextMenuItem>

        <ContextMenuItem
          disabled={!contextMenuState.hasContent}
          onSelect={() => {
            markMenuAction();
            const activeEditor = editorRef.current;
            const activeModel = modelRef.current;
            if (!activeEditor || !activeModel) return;
            const fullRange = activeModel.getFullModelRange?.();
            if (fullRange && typeof activeEditor.setSelection === 'function') {
              activeEditor.setSelection(fullRange as unknown as Monaco.ISelection);
            } else {
              void activeEditor.getAction?.('editor.action.selectAll')?.run();
            }
            activeEditor.focus?.();
          }}
        >
          <CheckSquare className="mr-2 h-4 w-4" />
          <span>{t('query.sql.contextMenu.selectAll', '全选')}</span>
          <ContextMenuShortcut>{`${modKeyLabel}A`}</ContextMenuShortcut>
        </ContextMenuItem>

        <ContextMenuSeparator />

        <ContextMenuItem
          onSelect={() => {
            markMenuAction();
            const openPalette = () => {
              const activeEditor = editorRef.current;
              if (!activeEditor) return;
              activeEditor.focus?.();
              activeEditor.trigger?.('context-menu', 'editor.action.quickCommand', null);
            };
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(openPalette);
            } else {
              openPalette();
            }
          }}
        >
          <Terminal className="mr-2 h-4 w-4" />
          <span>{t('query.sql.contextMenu.commandPalette', '命令面板')}</span>
          <ContextMenuShortcut>F1</ContextMenuShortcut>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
};

export default SQLEditor;
