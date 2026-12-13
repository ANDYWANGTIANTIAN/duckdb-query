import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearModelCompletionContext,
  registerDuckDBCompletionProvider,
  setModelCompletionContext,
} from '../monacoDuckDBCompletion';
import { DUCKDB_MONACO_LANGUAGE_ID } from '../monacoDuckDBLanguage';

function createOffsetHelpers(text: string) {
  const getOffsetAt = (pos: { lineNumber: number; column: number }) => {
    const lines = text.split('\n');
    let offset = 0;
    for (let i = 0; i < pos.lineNumber - 1; i += 1) {
      offset += (lines[i] ?? '').length + 1;
    }
    return offset + pos.column - 1;
  };

  const getPositionAt = (offset: number) => {
    const clamped = Math.max(0, Math.min(offset, text.length));
    const lines = text.slice(0, clamped).split('\n');
    return {
      lineNumber: lines.length,
      column: (lines[lines.length - 1] ?? '').length + 1,
    };
  };

  const getLineContent = (lineNumber: number) => text.split('\n')[lineNumber - 1] ?? '';

  return { getOffsetAt, getPositionAt, getLineContent };
}

function createFakeModel(initialText: string) {
  let value = initialText;
  return {
    setText(next: string) {
      value = next;
    },
    getValue: () => value,
    getOffsetAt: (pos: { lineNumber: number; column: number }) =>
      createOffsetHelpers(value).getOffsetAt(pos),
    getPositionAt: (offset: number) => createOffsetHelpers(value).getPositionAt(offset),
    getLineContent: (lineNumber: number) =>
      createOffsetHelpers(value).getLineContent(lineNumber),
  };
}

function createCancellationToken(initiallyCancelled = false) {
  let cancelled = initiallyCancelled;
  const listeners = new Set<() => void>();
  return {
    get isCancellationRequested() {
      return cancelled;
    },
    onCancellationRequested(cb: () => void) {
      listeners.add(cb);
      return {
        dispose: () => {
          listeners.delete(cb);
        },
      };
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      for (const cb of [...listeners]) {
        cb();
      }
    },
  };
}

function createMockMonaco() {
  let registeredLanguageId: string | null = null;
  let capturedProvider: {
    triggerCharacters?: string[];
    provideCompletionItems: (
      model: unknown,
      position: { lineNumber: number; column: number },
      context: { triggerKind: number; triggerCharacter?: string },
      token: ReturnType<typeof createCancellationToken>
    ) => Promise<{ suggestions: Array<Record<string, unknown>>; incomplete?: boolean }>;
  } | null = null;

  const registerCompletionItemProvider = vi.fn((langId: string, provider: typeof capturedProvider) => {
    registeredLanguageId = langId;
    capturedProvider = provider;
    return { dispose: vi.fn() };
  });

  const monacoApi = {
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
    languages: {
      CompletionItemKind: {
        Field: 3,
        Class: 5,
        Interface: 7,
        Struct: 22,
        Function: 1,
        Keyword: 17,
        Module: 8,
        Text: 18,
      },
      CompletionItemInsertTextRule: {
        InsertAsSnippet: 4,
      },
      CompletionTriggerKind: {
        Invoke: 0,
        TriggerCharacter: 1,
        TriggerForIncompleteCompletions: 2,
      },
      registerCompletionItemProvider,
    },
  };

  return {
    monacoApi,
    registerCompletionItemProvider,
    getLanguageId: () => registeredLanguageId,
    getProvider: () => capturedProvider!,
  };
}

describe('monacoDuckDBCompletion', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('registers once idempotently with dot and quote trigger characters', () => {
    const { monacoApi, registerCompletionItemProvider, getLanguageId, getProvider } =
      createMockMonaco();

    registerDuckDBCompletionProvider(monacoApi as never);
    registerDuckDBCompletionProvider(monacoApi as never);

    expect(registerCompletionItemProvider).toHaveBeenCalledTimes(1);
    expect(getLanguageId()).toBe(DUCKDB_MONACO_LANGUAGE_ID);
    expect(getProvider().triggerCharacters).toEqual(['.', '"']);
  });

  it('debounces typing by 100ms, cancels previous timer & aborts in-flight requests', async () => {
    const { monacoApi, getProvider } = createMockMonaco();
    const abortedSignals: AbortSignal[] = [];

    const fetcher = vi.fn(({ sql, signal }: { sql: string; signal?: AbortSignal }) => {
      if (signal) {
        abortedSignals.push(signal);
      }
      return Promise.resolve({
        items: [
          {
            suggestion: 'account_code',
            suggestion_start: sql.lastIndexOf('acc'),
            suggestion_type: 'column',
            extra_char: '',
            data_type: 'VARCHAR',
            table_name: 'trial_balance',
          },
        ],
        total: 1,
        cursor_offset: sql.length,
        available: true,
      });
    });

    registerDuckDBCompletionProvider(monacoApi as never, {
      fetcher: fetcher as never,
      debounceMs: 100,
    });

    const model = createFakeModel('SELECT ac');
    setModelCompletionContext(model, { enableRemoteAutocomplete: true });
    const provider = getProvider();

    // Keystroke 1 (retrigger while suggest open sends TriggerForIncompleteCompletions=2): cancelled before 100ms debounce expires
    const token1 = createCancellationToken();
    const p1 = provider.provideCompletionItems(
      model,
      { lineNumber: 1, column: 10 },
      { triggerKind: 2 },
      token1
    );

    vi.advanceTimersByTime(40);
    expect(fetcher).not.toHaveBeenCalled();

    // Keystroke 2 supersedes Keystroke 1
    model.setText('SELECT acc');
    const token2 = createCancellationToken();
    const p2 = provider.provideCompletionItems(
      model,
      { lineNumber: 1, column: 11 },
      { triggerKind: 2 },
      token2
    );

    await expect(p1).resolves.toEqual({ suggestions: [] });
    expect(fetcher).not.toHaveBeenCalled();

    // Advance full 100ms -> Keystroke 2 fires once
    await vi.advanceTimersByTimeAsync(100);
    const res2 = await p2;
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(res2.suggestions).toHaveLength(1);
    expect(res2.suggestions[0]).toMatchObject({
      label: { label: 'account_code', description: 'VARCHAR · trial_balance' },
      insertText: 'account_code',
    });

    // CancellationToken aborts in-flight fetch signal
    let capturedSignal: AbortSignal | undefined;
    const slowFetcher = vi.fn(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          capturedSignal = signal;
          signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        })
    );
    const slowHarness = createMockMonaco();
    registerDuckDBCompletionProvider(slowHarness.monacoApi as never, {
      fetcher: slowFetcher as never,
      debounceMs: 0,
    });
    const slowToken = createCancellationToken();
    const slowPromise = slowHarness.getProvider().provideCompletionItems(
      model,
      { lineNumber: 1, column: 11 },
      { triggerKind: 0 },
      slowToken
    );
    await Promise.resolve();
    expect(slowFetcher).toHaveBeenCalledTimes(1);
    slowToken.cancel();
    expect(capturedSignal?.aborted).toBe(true);
    await expect(slowPromise).resolves.toEqual({ suggestions: [] });

    clearModelCompletionContext(model);
  });

  it('triggers immediately without debounce on dot (.) and Ctrl+Space (Invoke), mapping UTF-16 CJK ranges and functions', async () => {
    const { monacoApi, getProvider } = createMockMonaco();
    const sql = 'WITH tb AS (SELECT 科目编码, debit_amount FROM 科目余额表) SELECT tb.';
    const fetcher = vi.fn(async ({ sql: sentSql, cursorOffset }: { sql: string; cursorOffset?: number }) => {
      if (sentSql.endsWith('tb.')) {
        return {
          items: [
            {
              suggestion: '"科目编码"',
              suggestion_start: cursorOffset ?? sentSql.length,
              suggestion_type: 'column',
              extra_char: '',
              table_name: 'tb',
            },
            {
              suggestion: 'str_split',
              suggestion_start: cursorOffset ?? sentSql.length,
              suggestion_type: 'scalar_function',
              extra_char: '(',
              detail: 'function',
            },
          ],
          total: 2,
          cursor_offset: cursorOffset ?? sentSql.length,
          available: true,
        };
      }
      return { items: [], total: 0, cursor_offset: sentSql.length, available: true };
    });

    registerDuckDBCompletionProvider(monacoApi as never, {
      fetcher: fetcher as never,
      debounceMs: 100,
    });

    const model = createFakeModel(sql);
    setModelCompletionContext(model, {
      tables: ['科目余额表'],
      columnDetails: {
        tb: [
          { name: '科目编码', type: 'VARCHAR' },
          { name: 'debit_amount', type: 'DECIMAL(18,2)' },
        ],
      },
      enableRemoteAutocomplete: true,
    });

    const res = await getProvider().provideCompletionItems(
      model,
      { lineNumber: 1, column: sql.length + 1 },
      { triggerKind: 1, triggerCharacter: '.' },
      createCancellationToken()
    );

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      expect.objectContaining({
        sql,
        cursorOffset: sql.length,
      })
    );

    // Enriched with local column type for 科目编码 + merged local debit_amount
    expect(res.suggestions[0]).toMatchObject({
      label: { label: '"科目编码"', description: 'VARCHAR · tb' },
      kind: 3,
      range: {
        startLineNumber: 1,
        startColumn: sql.length + 1,
        endLineNumber: 1,
        endColumn: sql.length + 1,
      },
    });
    expect(res.suggestions[1]).toMatchObject({
      insertText: 'str_split($0)',
      insertTextRules: 4,
    });
    expect(res.suggestions.some((s) => s.insertText === 'debit_amount')).toBe(true);
    clearModelCompletionContext(model);
  });

  it('degrades silently to local table/column metadata and syntax keywords when backend errors', async () => {
    const { monacoApi, getProvider } = createMockMonaco();
    const fetcher = vi.fn().mockRejectedValue(new Error('Network offline'));

    registerDuckDBCompletionProvider(monacoApi as never, {
      fetcher: fetcher as never,
      debounceMs: 0,
    });

    const model = createFakeModel('SELECT deb FROM trial_balance');
    setModelCompletionContext(model, {
      tables: ['trial_balance'],
      columnDetails: {
        trial_balance: [{ name: 'debit_amount', type: 'DECIMAL(18,2)' }],
      },
      defaultTable: 'trial_balance',
      enableRemoteAutocomplete: true,
    });

    const res = await getProvider().provideCompletionItems(
      model,
      { lineNumber: 1, column: 11 }, // right after "deb"
      { triggerKind: 0 },
      createCancellationToken()
    );

    expect(res.suggestions.some((s) => s.insertText === 'debit_amount')).toBe(true);
    const debitSuggestion = res.suggestions.find((s) => s.insertText === 'debit_amount');
    expect(debitSuggestion?.detail).toBe('DECIMAL(18,2) · trial_balance');
    expect(debitSuggestion?.range).toMatchObject({
      startLineNumber: 1,
      startColumn: 8,
      endLineNumber: 1,
      endColumn: 11,
    });

    clearModelCompletionContext(model);
  });

  it('inserts ($0) snippet for scalar_function/table_function with extra_char "" or "(", but skips when "(" already follows', async () => {
    const { monacoApi, getProvider } = createMockMonaco();
    const fetcher = vi.fn().mockResolvedValue({
      items: [
        {
          suggestion: 'str_split',
          suggestion_start: 7,
          suggestion_type: 'scalar_function',
          extra_char: '',
          detail: 'scalar -> VARCHAR[]',
        },
        {
          suggestion: 'read_parquet',
          suggestion_start: 7,
          suggestion_type: 'table_function',
          extra_char: '(',
          detail: 'table function',
        },
      ],
      total: 2,
      cursor_offset: 10,
      available: true,
    });

    registerDuckDBCompletionProvider(monacoApi as never, {
      fetcher: fetcher as never,
      debounceMs: 0,
    });

    const plainModel = createFakeModel('SELECT str');
    const plainRes = await getProvider().provideCompletionItems(
      plainModel,
      { lineNumber: 1, column: 11 },
      { triggerKind: 0 },
      createCancellationToken()
    );
    expect(plainRes.suggestions[0]).toMatchObject({
      insertText: 'str_split($0)',
      insertTextRules: 4,
    });
    expect(plainRes.suggestions[1]).toMatchObject({
      insertText: 'read_parquet($0)',
      insertTextRules: 4,
    });

    // When '(' already follows the caret, avoid double parenthesis
    const parenModel = createFakeModel('SELECT str()');
    const parenRes = await getProvider().provideCompletionItems(
      parenModel,
      { lineNumber: 1, column: 11 },
      { triggerKind: 0 },
      createCancellationToken()
    );
    expect(parenRes.suggestions[0].insertText).toBe('str_split');
    expect(parenRes.suggestions[0].insertTextRules).toBeUndefined();
  });

  it('consumes auto-closed trailing double quote and filters operators/keywords inside quotes (2026-12-13)', async () => {
    const { monacoApi, getProvider } = createMockMonaco();
    // Simulate Monaco autoClosingQuotes: typing `"` creates `""` with caret at column 9 (between quotes)
    const model = createFakeModel('SELECT ""');
    setModelCompletionContext(model, {
      tables: ['科目余额表'],
      columnDetails: {
        科目余额表: [
          { name: '业务域', type: 'VARCHAR' },
          { name: '科目编码', type: 'VARCHAR' },
        ],
      },
      defaultTable: '科目余额表',
      enableRemoteAutocomplete: true,
    });

    const fetcher = vi.fn().mockResolvedValue({
      items: [
        {
          suggestion: '!',
          suggestion_start: 8,
          suggestion_type: 'keyword',
          extra_char: '',
        },
        {
          suggestion: '!=',
          suggestion_start: 8,
          suggestion_type: null,
          extra_char: '',
        },
        {
          suggestion: '"业务域"',
          suggestion_start: 7,
          suggestion_type: 'column',
          extra_char: '',
          table_name: '科目余额表',
          data_type: 'VARCHAR',
        },
      ],
      total: 3,
      cursor_offset: 8,
      available: true,
    });

    registerDuckDBCompletionProvider(monacoApi as never, {
      fetcher: fetcher as never,
      debounceMs: 0,
    });

    const res = await getProvider().provideCompletionItems(
      model,
      { lineNumber: 1, column: 9 }, // between the two quotes of `""`
      { triggerKind: 1, triggerCharacter: '"' },
      createCancellationToken()
    );

    expect(res.suggestions.some((s) => s.insertText === '!' || s.insertText === '!=')).toBe(false);
    const bizDomain = res.suggestions.find((s) => s.insertText === '"业务域"');
    expect(bizDomain).toBeDefined();
    // Range spans from opening quote (col 8) past auto-closed quote (col 10) -> no duplicate trailing `"`
    expect(bizDomain?.range).toMatchObject({
      startLineNumber: 1,
      startColumn: 8,
      endLineNumber: 1,
      endColumn: 10,
    });

    // Partial typed inside auto-closed quotes (`SELECT "业|"`) also consumes trailing `"`
    model.setText('SELECT "业"');
    const partialRes = await getProvider().provideCompletionItems(
      model,
      { lineNumber: 1, column: 10 },
      { triggerKind: 0 },
      createCancellationToken()
    );
    const partialItem = partialRes.suggestions.find((s) => s.insertText === '"业务域"');
    expect(partialItem?.range).toMatchObject({
      startLineNumber: 1,
      startColumn: 8,
      endLineNumber: 1,
      endColumn: 11,
    });

    // Caret right BEFORE an existing quoted column (`SELECT |"业务域"`) must NOT consume its opening `"`
    model.setText('SELECT "业务域"');
    const beforeQuoteRes = await getProvider().provideCompletionItems(
      model,
      { lineNumber: 1, column: 8 },
      { triggerKind: 0 },
      createCancellationToken()
    );
    for (const s of beforeQuoteRes.suggestions) {
      expect((s.range as { endColumn: number }).endColumn).toBe(8);
    }

    // Local fallback when remote fails also consumes auto-closed trailing `"` and suppresses keywords
    const offlineHarness = createMockMonaco();
    registerDuckDBCompletionProvider(offlineHarness.monacoApi as never, {
      fetcher: vi.fn().mockRejectedValue(new Error('offline')) as never,
      debounceMs: 0,
    });
    const offlineModel = createFakeModel('SELECT "" FROM "科目余额表"');
    setModelCompletionContext(offlineModel, {
      tables: ['科目余额表'],
      columnDetails: {
        科目余额表: [{ name: '业务域', type: 'VARCHAR' }],
      },
      defaultTable: '科目余额表',
      enableRemoteAutocomplete: true,
    });
    const offlineRes = await offlineHarness.getProvider().provideCompletionItems(
      offlineModel,
      { lineNumber: 1, column: 9 },
      { triggerKind: 1, triggerCharacter: '"' },
      createCancellationToken()
    );
    expect(offlineRes.suggestions.some((s) => s.kind === 17)).toBe(false);
    const offlineBiz = offlineRes.suggestions.find((s) => s.insertText === '"业务域"');
    expect(offlineBiz?.range).toMatchObject({
      startLineNumber: 1,
      startColumn: 8,
      endLineNumber: 1,
      endColumn: 10,
    });

    // Already-closed identifier (`SELECT "业务域"|`) must NOT treat closing `"` as open quote
    offlineModel.setText('SELECT "业务域", ');
    const afterClosedRes = await offlineHarness.getProvider().provideCompletionItems(
      offlineModel,
      { lineNumber: 1, column: 15 },
      { triggerKind: 0 },
      createCancellationToken()
    );
    expect(afterClosedRes.suggestions.some((s) => s.kind === 17)).toBe(true);
    const afterClosedCol = afterClosedRes.suggestions.find((s) => s.insertText === '"业务域"');
    expect(afterClosedCol?.range).toMatchObject({
      startLineNumber: 1,
      startColumn: 15,
      endLineNumber: 1,
      endColumn: 15,
    });

    clearModelCompletionContext(model);
    clearModelCompletionContext(offlineModel);
  });
});
