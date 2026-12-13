/**
 * Regression & contract tests for the Monaco-based SQLEditor component:
 * - Callback freshness (onChange / onExecute) across rerenders
 * - Controlled external value sync does not spuriously emit onChange
 * - Keyboard execution shortcuts (Ctrl/Cmd+Enter, WinCtrl+Enter, F8)
 * - Structured error diagnostic -> Monaco setModelMarkers synchronization & clear
 * - Light/Dark root class MutationObserver theme synchronization
 * - Read-only guard on apiRef.insertText and clean disposal on unmount
 */
import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ContentListener = (event: { changes: unknown[]; isFlush: boolean }) => void;

const stubState = vi.hoisted(() => {
  const registeredLanguages: Array<{ id: string }> = [];
  const commands = new Map<number, () => void>();
  const actions = new Map<string, { id: string; label: string; run: () => void }>();
  let contentListeners: ContentListener[] = [];
  let selectionListeners: Array<() => void> = [];
  let scrollListeners: Array<() => void> = [];
  let currentValue = '';
  const makeSelection = (
    sl: number,
    sc: number,
    el: number,
    ec: number
  ) => ({
    startLineNumber: sl,
    startColumn: sc,
    endLineNumber: el,
    endColumn: ec,
    positionLineNumber: el,
    positionColumn: ec,
    selectionStartLineNumber: sl,
    selectionStartColumn: sc,
    isEmpty: () => sl === el && sc === ec,
  });
  let currentSelection = makeSelection(1, 1, 1, 1);

  const reset = () => {
    registeredLanguages.length = 0;
    commands.clear();
    actions.clear();
    contentListeners = [];
    selectionListeners = [];
    scrollListeners = [];
    currentValue = '';
    currentSelection = makeSelection(1, 1, 1, 1);
  };

  const emitContentChange = (isFlush = false) => {
    for (const listener of [...contentListeners]) {
      listener({ changes: [], isFlush });
    }
  };

  const emitSelectionChange = () => {
    for (const listener of [...selectionListeners]) {
      listener();
    }
  };

  const getLines = () => currentValue.split('\n');

  const getOffsetAtPos = (pos: { lineNumber: number; column: number }) => {
    const lines = getLines();
    let offset = 0;
    for (let i = 0; i < pos.lineNumber - 1; i += 1) {
      offset += (lines[i] ?? '').length + 1;
    }
    return offset + pos.column - 1;
  };

  const getPositionAtOffset = (offset: number) => {
    const clamped = Math.max(0, Math.min(offset, currentValue.length));
    const slice = currentValue.slice(0, clamped).split('\n');
    return {
      lineNumber: slice.length,
      column: (slice[slice.length - 1] ?? '').length + 1,
    };
  };

  const modelDispose = vi.fn();
  const model = {
    getValue: vi.fn(() => currentValue),
    setValue: vi.fn((next: string) => {
      currentValue = next;
      const lines = getLines();
      const lastLine = lines.length;
      const lastCol = lines[lastLine - 1].length + 1;
      currentSelection = makeSelection(lastLine, lastCol, lastLine, lastCol);
      emitContentChange(true);
    }),
    getLineCount: vi.fn(() => getLines().length),
    getLineMaxColumn: vi.fn((lineNumber: number) => {
      const lines = getLines();
      const line = lines[lineNumber - 1] ?? '';
      return line.length + 1;
    }),
    getValueInRange: vi.fn((range: {
      startLineNumber: number;
      startColumn: number;
      endLineNumber: number;
      endColumn: number;
    }) => {
      const start = getOffsetAtPos({
        lineNumber: range.startLineNumber,
        column: range.startColumn,
      });
      const end = getOffsetAtPos({
        lineNumber: range.endLineNumber,
        column: range.endColumn,
      });
      return currentValue.slice(start, end);
    }),
    getFullModelRange: vi.fn(() => {
      const lines = getLines();
      return {
        startLineNumber: 1,
        startColumn: 1,
        endLineNumber: lines.length,
        endColumn: lines[lines.length - 1].length + 1,
      };
    }),
    getPositionAt: vi.fn((offset: number) => getPositionAtOffset(offset)),
    getOffsetAt: vi.fn((pos: { lineNumber: number; column: number }) => getOffsetAtPos(pos)),
    dispose: modelDispose,
  };

  const actionRunMock = vi.fn(async () => {});
  const editorDispose = vi.fn();
  const focus = vi.fn();
  const updateOptions = vi.fn();
  const layout = vi.fn();

  const applyRangeEdit = (
    range: {
      startLineNumber?: number;
      startColumn?: number;
      endLineNumber?: number;
      endColumn?: number;
    },
    text: string
  ) => {
    const lines = getLines();
    const startLine = Math.max(1, range.startLineNumber ?? 1);
    const endLine = Math.max(startLine, range.endLineNumber ?? startLine);
    const startCol = Math.max(1, range.startColumn ?? 1);
    const endCol = Math.max(1, range.endColumn ?? startCol);

    const before = lines.slice(0, startLine - 1);
    const startText = (lines[startLine - 1] ?? '').slice(0, startCol - 1);
    const endText = (lines[endLine - 1] ?? '').slice(endCol - 1);
    const after = lines.slice(endLine);

    const inserted = `${startText}${text}${endText}`;
    currentValue = [...before, inserted, ...after].join('\n');
    const newCol = startCol + text.length;
    currentSelection = makeSelection(startLine, newCol, startLine, newCol);
    emitContentChange(false);
  };

  const decorationSets: Array<unknown[]> = [];
  const decorationsClear = vi.fn();
  const createDecorationsCollection = vi.fn((initial: unknown[] = []) => {
    decorationSets.push(initial);
    return {
      set: vi.fn((next: unknown[]) => {
        decorationSets.push(next);
      }),
      clear: decorationsClear,
    };
  });

  const editorInstance = {
    getModel: vi.fn(() => model),
    setModel: vi.fn(),
    getValue: vi.fn(() => currentValue),
    setValue: vi.fn((next: string) => model.setValue(next)),
    getSelection: vi.fn(() => currentSelection),
    setSelection: vi.fn((next: typeof currentSelection) => {
      currentSelection = next;
    }),
    getPosition: vi.fn(() => ({
      lineNumber: currentSelection.positionLineNumber,
      column: currentSelection.positionColumn,
    })),
    setPosition: vi.fn((pos: { lineNumber: number; column: number }) => {
      currentSelection = makeSelection(pos.lineNumber, pos.column, pos.lineNumber, pos.column);
    }),
    executeEdits: vi.fn(
      (
        _source: string,
        edits: Array<{
          range: {
            startLineNumber?: number;
            startColumn?: number;
            endLineNumber?: number;
            endColumn?: number;
          };
          text: string;
        }>
      ) => {
        for (const edit of edits) {
          applyRangeEdit(edit.range ?? currentSelection, edit.text ?? '');
        }
        return true;
      }
    ),
    focus,
    updateOptions,
    layout,
    getContentHeight: vi.fn(() => 120),
    getScrolledVisiblePosition: vi.fn(() => null),
    getAction: vi.fn((_actionId: string) => ({
      run: actionRunMock,
    })),
    trigger: vi.fn(),
    addCommand: vi.fn((keybinding: number, handler: () => void) => {
      commands.set(keybinding, handler);
      return `cmd-${keybinding}`;
    }),
    addAction: vi.fn((desc: { id: string; label: string; run: () => void }) => {
      actions.set(desc.id, desc);
      return { dispose: vi.fn() };
    }),
    createDecorationsCollection,
    onDidChangeModelContent: vi.fn((listener: ContentListener) => {
      contentListeners.push(listener);
      return {
        dispose: () => {
          contentListeners = contentListeners.filter((item) => item !== listener);
        },
      };
    }),
    onDidFocusEditorText: vi.fn(() => ({ dispose: vi.fn() })),
    onDidBlurEditorText: vi.fn(() => ({ dispose: vi.fn() })),
    onDidChangeCursorPosition: vi.fn(() => ({ dispose: vi.fn() })),
    onDidChangeCursorSelection: vi.fn((listener: () => void) => {
      selectionListeners.push(listener);
      return {
        dispose: () => {
          selectionListeners = selectionListeners.filter((item) => item !== listener);
        },
      };
    }),
    onDidScrollChange: vi.fn((listener: () => void) => {
      scrollListeners.push(listener);
      return {
        dispose: () => {
          scrollListeners = scrollListeners.filter((item) => item !== listener);
        },
      };
    }),
    onDidContentSizeChange: vi.fn(() => ({ dispose: vi.fn() })),
    getDomNode: vi.fn(() => null),
    dispose: editorDispose,
  };

  const defineTheme = vi.fn();
  const setTheme = vi.fn();
  const setModelMarkers = vi.fn();
  const remeasureFonts = vi.fn();
  const createModel = vi.fn((value: string) => {
    currentValue = value;
    return model;
  });
  const create = vi.fn((_container: HTMLElement, options?: { value?: string; model?: unknown }) => {
    if (typeof options?.value === 'string' && !options?.model) {
      currentValue = options.value;
    }
    return editorInstance;
  });

  const monacoMock = {
    MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
    KeyMod: { CtrlCmd: 2048, WinCtrl: 256, Alt: 512, Shift: 1024 },
    KeyCode: { Enter: 3, KeyF: 36, Slash: 85, F8: 66 },
    Range: class {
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
    },
    Position: class {
      lineNumber: number;
      column: number;
      constructor(lineNumber: number, column: number) {
        this.lineNumber = lineNumber;
        this.column = column;
      }
    },
    Selection: class {
      startLineNumber: number;
      startColumn: number;
      endLineNumber: number;
      endColumn: number;
      positionLineNumber: number;
      positionColumn: number;
      selectionStartLineNumber: number;
      selectionStartColumn: number;
      constructor(sl: number, sc: number, el: number, ec: number) {
        this.startLineNumber = sl;
        this.startColumn = sc;
        this.endLineNumber = el;
        this.endColumn = ec;
        this.positionLineNumber = el;
        this.positionColumn = ec;
        this.selectionStartLineNumber = sl;
        this.selectionStartColumn = sc;
      }
    },
    languages: {
      getLanguages: vi.fn(() => registeredLanguages),
      register: vi.fn((lang: { id: string }) => {
        registeredLanguages.push(lang);
      }),
      setLanguageConfiguration: vi.fn(),
      setMonarchTokensProvider: vi.fn(),
    },
    editor: {
      OverviewRulerLane: { Right: 4 },
      defineTheme,
      setTheme,
      setModelMarkers,
      remeasureFonts,
      setModelLanguage: vi.fn(),
      createModel,
      create,
    },
  };

  return {
    monacoMock,
    model,
    editorInstance,
    create,
    commands,
    actions,
    decorationSets,
    decorationsClear,
    defineTheme,
    setTheme,
    setModelMarkers,
    remeasureFonts,
    editorDispose,
    modelDispose,
    updateOptions,
    actionRunMock,
    setSelectionRange: (sl: number, sc: number, el: number, ec: number) => {
      currentSelection = makeSelection(sl, sc, el, ec);
      emitSelectionChange();
    },
    reset: () => {
      reset();
      decorationSets.length = 0;
    },
    simulateUserEdit: (nextValue: string) => {
      currentValue = nextValue;
      const lines = getLines();
      const lastLine = lines.length;
      const lastCol = lines[lastLine - 1].length + 1;
      currentSelection = makeSelection(lastLine, lastCol, lastLine, lastCol);
      emitContentChange(false);
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock('../monacoSetup', () => ({
  getMonaco: () => stubState.monacoMock,
}));

import { SQLEditor, type SQLEditorApi } from '../SQLEditor';

describe('SQLEditor (Monaco)', () => {
  beforeEach(() => {
    stubState.reset();
    vi.clearAllMocks();
    document.documentElement.classList.remove('dark');
  });

  afterEach(() => {
    cleanup();
    document.documentElement.classList.remove('dark');
  });

  it('uses latest onChange after rerender and ignores controlled external value syncs', () => {
    const initialOnChange = vi.fn();
    const latestOnChange = vi.fn();
    const apiRef = createRef<SQLEditorApi>();

    const { rerender } = render(
      <SQLEditor value="SELECT 1" onChange={initialOnChange} apiRef={apiRef} />
    );

    rerender(<SQLEditor value="SELECT 2" onChange={latestOnChange} apiRef={apiRef} />);

    // Controlled prop update alone must not echo onChange
    expect(initialOnChange).not.toHaveBeenCalled();
    expect(latestOnChange).not.toHaveBeenCalled();

    act(() => {
      stubState.simulateUserEdit('SELECT 20');
    });
    expect(latestOnChange).toHaveBeenCalledWith('SELECT 20');
    expect(initialOnChange).not.toHaveBeenCalled();

    act(() => {
      apiRef.current?.insertText(' + 1');
    });
    expect(latestOnChange).toHaveBeenLastCalledWith('SELECT 20 + 1');
  });

  it('invokes latest onExecute on Ctrl/Cmd+Enter, WinCtrl+Enter, and F8 shortcuts', () => {
    const initialOnExecute = vi.fn();
    const latestOnExecute = vi.fn();

    const { rerender } = render(
      <SQLEditor value="SELECT 1" onExecute={initialOnExecute} />
    );
    rerender(<SQLEditor value="SELECT 1" onExecute={latestOnExecute} />);

    const { KeyMod, KeyCode } = stubState.monacoMock;
    const ctrlCmdEnter = stubState.commands.get(KeyMod.CtrlCmd | KeyCode.Enter);
    const winCtrlEnter = stubState.commands.get(KeyMod.WinCtrl | KeyCode.Enter);
    const f8 = stubState.commands.get(KeyCode.F8);

    expect(ctrlCmdEnter).toBeTypeOf('function');
    expect(winCtrlEnter).toBeTypeOf('function');
    expect(f8).toBeTypeOf('function');

    act(() => {
      ctrlCmdEnter?.();
      winCtrlEnter?.();
      f8?.();
    });

    expect(latestOnExecute).toHaveBeenCalledTimes(3);
    expect(initialOnExecute).not.toHaveBeenCalled();
  });

  it('maps diagnostic locations to Monaco setModelMarkers and clears them when nulled', async () => {
    const { rerender } = render(
      <SQLEditor
        value="SELECT * FRM orders"
        diagnostic={{ line: 1, column: 10, endColumn: 13, message: 'syntax error' }}
      />
    );

    await waitFor(() => {
      expect(stubState.setModelMarkers).toHaveBeenCalledWith(
        stubState.model,
        'duckdb-sql',
        [
          {
            severity: 8,
            message: 'syntax error',
            startLineNumber: 1,
            startColumn: 10,
            endLineNumber: 1,
            endColumn: 13,
          },
        ]
      );
    });

    rerender(<SQLEditor value="SELECT * FROM orders" diagnostic={null} />);

    await waitFor(() => {
      expect(stubState.setModelMarkers).toHaveBeenLastCalledWith(
        stubState.model,
        'duckdb-sql',
        []
      );
    });
  });

  it('synchronizes Monaco light/dark themes when document root dark class toggles', async () => {
    render(<SQLEditor value="SELECT 1" />);

    expect(stubState.setTheme).toHaveBeenCalledWith('duckquery-light');

    await act(async () => {
      document.documentElement.classList.add('dark');
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(stubState.setTheme).toHaveBeenLastCalledWith('duckquery-dark');
    });

    await act(async () => {
      document.documentElement.classList.remove('dark');
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(stubState.setTheme).toHaveBeenLastCalledWith('duckquery-light');
    });
  });

  it('blocks insertText when readOnly and disposes Monaco editor resources on unmount', () => {
    const onChange = vi.fn();
    const apiRef = createRef<SQLEditorApi>();

    const { unmount } = render(
      <SQLEditor value="SELECT 1" readOnly onChange={onChange} apiRef={apiRef} />
    );

    act(() => {
      apiRef.current?.insertText(' extra');
    });

    expect(stubState.model.getValue()).toBe('SELECT 1');
    expect(onChange).not.toHaveBeenCalled();

    unmount();
    expect(stubState.editorDispose).toHaveBeenCalledTimes(1);
  });

  it('extracts selected SQL or cursor statement on Ctrl/Cmd+Enter', () => {
    const onExecute = vi.fn();
    render(
      <SQLEditor
        value={'SELECT 111 AS a;\nSELECT 222 AS b;'}
        onExecute={onExecute}
      />
    );

    const { KeyMod, KeyCode } = stubState.monacoMock;
    const ctrlCmdEnter = stubState.commands.get(KeyMod.CtrlCmd | KeyCode.Enter);

    // 1. Cursor inside first line -> executes only statement 1
    stubState.setSelectionRange(1, 5, 1, 5);
    act(() => {
      ctrlCmdEnter?.();
    });
    expect(onExecute).toHaveBeenLastCalledWith({
      sql: 'SELECT 111 AS a',
      isPartial: true,
      startLineNumber: 1,
      startColumn: 1,
    });

    // 2. Non-empty selection inside statement 2 -> executes selected text with line/col offset
    stubState.setSelectionRange(2, 8, 2, 16);
    act(() => {
      ctrlCmdEnter?.();
    });
    expect(onExecute).toHaveBeenLastCalledWith({
      sql: '222 AS b',
      isPartial: true,
      startLineNumber: 2,
      startColumn: 8,
    });
  });

  it('handles Shift+Alt+F with onFormat on empty selection and Monaco formatSelection on selection', () => {
    const onFormat = vi.fn();
    render(<SQLEditor value="select a from t" onFormat={onFormat} />);

    const { KeyMod, KeyCode } = stubState.monacoMock;
    const shiftAltF = stubState.commands.get(KeyMod.Shift | KeyMod.Alt | KeyCode.KeyF);
    expect(shiftAltF).toBeTypeOf('function');

    // Empty selection -> delegates to onFormat
    stubState.setSelectionRange(1, 1, 1, 1);
    act(() => {
      shiftAltF?.();
    });
    expect(onFormat).toHaveBeenCalledTimes(1);
    expect(stubState.editorInstance.getAction).not.toHaveBeenCalled();

    // Non-empty selection -> invokes editor.action.formatSelection
    stubState.setSelectionRange(1, 1, 1, 9);
    act(() => {
      shiftAltF?.();
    });
    expect(stubState.editorInstance.getAction).toHaveBeenCalledWith(
      'editor.action.formatSelection'
    );
    expect(stubState.actionRunMock).toHaveBeenCalledTimes(1);
    expect(onFormat).toHaveBeenCalledTimes(1);
  });

  it('emits onSelectionChange, exposes getSelectionRequest, and registers context-menu run actions', () => {
    const onSelectionChange = vi.fn();
    const onExecute = vi.fn();
    const apiRef = createRef<SQLEditorApi>();

    render(
      <SQLEditor
        value={'SELECT 1 AS a;\nSELECT 2 AS b;'}
        onSelectionChange={onSelectionChange}
        onExecute={onExecute}
        apiRef={apiRef}
      />
    );

    // Highlight second line
    act(() => {
      stubState.setSelectionRange(2, 1, 2, 15);
    });

    expect(onSelectionChange).toHaveBeenLastCalledWith({
      hasSelection: true,
      selectedSql: 'SELECT 2 AS b;',
      startLineNumber: 2,
      startColumn: 1,
      endLineNumber: 2,
      endColumn: 15,
    });
    expect(apiRef.current?.getSelectionRequest()).toEqual({
      sql: 'SELECT 2 AS b;',
      isPartial: true,
      startLineNumber: 2,
      startColumn: 1,
    });

    // Context menu actions registered and wired to execute selected/current/all
    const runSelectionAction = stubState.actions.get('duckquery.runSelection');
    const runCurrentAction = stubState.actions.get('duckquery.runCurrentStatement');
    const runAllAction = stubState.actions.get('duckquery.runAll');
    expect(runSelectionAction).toBeDefined();
    expect(runCurrentAction).toBeDefined();
    expect(runAllAction).toBeDefined();

    act(() => {
      runSelectionAction?.run();
    });
    expect(onExecute).toHaveBeenLastCalledWith({
      sql: 'SELECT 2 AS b;',
      isPartial: true,
      startLineNumber: 2,
      startColumn: 1,
    });

    act(() => {
      runAllAction?.run();
    });
    expect(onExecute).toHaveBeenLastCalledWith({
      sql: 'SELECT 1 AS a;\nSELECT 2 AS b;',
      isPartial: false,
      startLineNumber: 1,
      startColumn: 1,
    });

    // Collapse selection
    act(() => {
      stubState.setSelectionRange(1, 1, 1, 1);
    });
    expect(apiRef.current?.getSelectionRequest()).toBeNull();
    expect(onSelectionChange).toHaveBeenLastCalledWith({
      hasSelection: false,
      selectedSql: '',
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 1,
    });
  });

  it('disables built-in Monaco contextmenu and opens localized theme-aware context menu actions', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const readText = vi.fn().mockResolvedValue(' FROM orders');
    Object.assign(navigator, { clipboard: { writeText, readText } });

    const onExecute = vi.fn();
    const onFormat = vi.fn();
    const onChange = vi.fn();
    const { container } = render(
      <SQLEditor
        value={'SELECT 1 AS a;\nSELECT 2 AS b;'}
        onExecute={onExecute}
        onFormat={onFormat}
        onChange={onChange}
        fill
      />
    );

    expect(stubState.create).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({ contextmenu: false })
    );

    const openContextMenu = () => {
      const triggerEl = container.firstElementChild as HTMLElement;
      fireEvent(
        triggerEl,
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
      );
    };

    // Without selection: shows runCurrentStatement / runAll / formatDocument, hides runSelection
    openContextMenu();
    expect(await screen.findByRole('menuitem', { name: /运行当前语句/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /运行全部语句/ })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /部分运行/ })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /更改所有匹配项/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /格式化文档/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /查找与替换/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /剪切/ })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('menuitem', { name: /复制/ })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('menuitem', { name: /粘贴/ })).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('menuitem', { name: /全选/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /命令面板/ })).toBeInTheDocument();

    // Trigger Format Document
    await userEvent.click(screen.getByRole('menuitem', { name: /格式化文档/ }));
    expect(onFormat).toHaveBeenCalledTimes(1);

    // Trigger Run All Statements
    openContextMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: /运行全部语句/ }));
    expect(onExecute).toHaveBeenLastCalledWith({
      sql: 'SELECT 1 AS a;\nSELECT 2 AS b;',
      isPartial: false,
      startLineNumber: 1,
      startColumn: 1,
    });

    // Trigger Change All Occurrences
    openContextMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: /更改所有匹配项/ }));
    expect(stubState.editorInstance.getAction).toHaveBeenCalledWith('editor.action.changeAll');

    // Trigger Find and Replace (scheduled via rAF)
    openContextMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: /查找与替换/ }));
    await waitFor(() => {
      expect(stubState.editorInstance.getAction).toHaveBeenCalledWith('actions.find');
    });

    // Trigger Command Palette (scheduled via rAF)
    openContextMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: /命令面板/ }));
    await waitFor(() => {
      expect(stubState.editorInstance.trigger).toHaveBeenCalledWith(
        'context-menu',
        'editor.action.quickCommand',
        null
      );
    });

    // Trigger Select All
    openContextMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: /全选/ }));
    expect(stubState.editorInstance.setSelection).toHaveBeenCalledWith({
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 2,
      endColumn: 15,
    });

    // With selection: shows 部分运行 + 格式化选中内容, enables 复制 & 剪切
    act(() => {
      stubState.setSelectionRange(2, 1, 2, 15);
    });
    openContextMenu();
    expect(await screen.findByRole('menuitem', { name: /部分运行/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /格式化选中内容/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitem', { name: /复制/ }));
    expect(writeText).toHaveBeenCalledWith('SELECT 2 AS b;');

    openContextMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: /剪切/ }));
    expect(writeText).toHaveBeenLastCalledWith('SELECT 2 AS b;');
    expect(stubState.model.getValue()).toBe('SELECT 1 AS a;\n');

    // Trigger Paste
    openContextMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: /粘贴/ }));
    await waitFor(() => {
      expect(readText).toHaveBeenCalledTimes(1);
    });
    expect(stubState.model.getValue()).toBe('SELECT 1 AS a;\n FROM orders');
  });

  it('disables mutating context menu actions when readOnly', async () => {
    const { container } = render(<SQLEditor value="SELECT 1" readOnly />);
    act(() => {
      stubState.setSelectionRange(1, 1, 1, 9);
    });

    fireEvent(
      container.firstElementChild as HTMLElement,
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
    );

    expect(await screen.findByRole('menuitem', { name: /复制/ })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
    expect(screen.getByRole('menuitem', { name: /剪切/ })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('menuitem', { name: /粘贴/ })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('menuitem', { name: /格式化选中内容/ })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    expect(screen.getByRole('menuitem', { name: /更改所有匹配项/ })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  it('waits on document.fonts and calls remeasureFonts once fonts finish loading (2026-12-10 drift regression)', async () => {
    const originalFontsDescriptor = Object.getOwnPropertyDescriptor(document, 'fonts');
    const originalRaf = globalThis.requestAnimationFrame;
    let resolveReady!: () => void;
    const resolveLoads: Array<(faces: unknown[]) => void> = [];
    const ready = new Promise<void>((res) => {
      resolveReady = res;
    });
    const load = vi.fn(
      () =>
        new Promise<unknown[]>((res) => {
          resolveLoads.push(res);
        })
    );
    const addEventListener = vi.fn();

    document.documentElement.style.setProperty(
      '--font-mono',
      '"JetBrains Mono", ui-monospace, monospace'
    );
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready, load, addEventListener },
    });
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    try {
      render(<SQLEditor value="select val1io AS asj1lkj" />);

      expect(load).toHaveBeenCalledWith('400 13px "JetBrains Mono"');
      expect(load).toHaveBeenCalledWith('700 13px "JetBrains Mono"');
      expect(stubState.remeasureFonts).not.toHaveBeenCalled();

      await act(async () => {
        resolveReady();
        for (const res of resolveLoads) {
          res([]);
        }
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(stubState.remeasureFonts).toHaveBeenCalledTimes(1);
      });
    } finally {
      document.documentElement.removeAttribute('style');
      if (originalFontsDescriptor) {
        Object.defineProperty(document, 'fonts', originalFontsDescriptor);
      } else {
        Reflect.deleteProperty(document, 'fonts');
      }
      globalThis.requestAnimationFrame = originalRaf;
    }
  });

  it('configures unicodeHighlight and updates yellow-box decorations for Chinese punctuation (2026-12-13)', () => {
    const { unmount } = render(<SQLEditor value={'SELECT aaa，\n  "你好"'} />);

    expect(stubState.create).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({
        unicodeHighlight: {
          ambiguousCharacters: false,
          invisibleCharacters: false,
          nonBasicASCII: false,
          includeComments: false,
          includeStrings: false,
        },
      })
    );

    const latestAfterMount = stubState.decorationSets[stubState.decorationSets.length - 1] as Array<{
      range: { startLineNumber: number; startColumn: number; endColumn: number };
      options: { className: string };
    }>;
    expect(latestAfterMount).toHaveLength(1);
    expect(latestAfterMount[0].options.className).toBe('dq-sql-fullwidth-punct');
    expect(latestAfterMount[0].range).toMatchObject({
      startLineNumber: 1,
      startColumn: 11,
      endColumn: 12,
    });

    act(() => {
      stubState.simulateUserEdit('SELECT aaa， "金额（元），含“引号”"');
    });
    const latestWithQuotedAndUnquoted = stubState.decorationSets[
      stubState.decorationSets.length - 1
    ] as Array<{
      range: { startLineNumber: number; startColumn: number; endColumn: number };
      options: { className: string };
    }>;
    expect(latestWithQuotedAndUnquoted).toHaveLength(1);
    expect(latestWithQuotedAndUnquoted[0].range).toMatchObject({
      startLineNumber: 1,
      startColumn: 11,
      endColumn: 12,
    });

    act(() => {
      stubState.simulateUserEdit(
        'SELECT "金额（元），含“引号”；测试", \'单引号，测试\' FROM "业务域（一）"'
      );
    });
    expect(stubState.decorationSets[stubState.decorationSets.length - 1]).toEqual([]);

    act(() => {
      stubState.simulateUserEdit('SELECT aaa, "你好"');
    });
    const latestAfterFix = stubState.decorationSets[stubState.decorationSets.length - 1];
    expect(latestAfterFix).toEqual([]);

    unmount();
    expect(stubState.decorationsClear).toHaveBeenCalled();
  });
});

