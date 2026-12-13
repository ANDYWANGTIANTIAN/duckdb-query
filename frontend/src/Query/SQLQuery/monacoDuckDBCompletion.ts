/**
 * Monaco Editor DuckDB 原生 SQL 补全提供者（Phase 3 前后端联调）。
 * - 对接后端 `/api/duckdb/autocomplete`（调用 DuckDB 内置 `sql_auto_complete()` + CTE / 目录元数据）；
 * - 常规输入 100ms 防抖 + `AbortController` 与 Monaco `CancellationToken` 联动取消在途请求；
 * - 结合前端本地表元数据补充字段类型（如 `DECIMAL(18,2)` / `VARCHAR`）及联邦外部表降级补全；
 * - 通过 `WeakMap<model, context>` 隔离 KeepAlive 多标签页实例上下文。
 */
import type * as Monaco from 'monaco-editor/editor/editor.api';
import {
  autocompleteDuckDBSQL,
  type SQLAutocompleteColumnPreview,
  type SQLAutocompleteRequestOptions,
  type SQLAutocompleteResponse,
  type SQLAutocompleteSuggestion,
} from '@/api';
import {
  DUCKDB_BUILTIN_FUNCTIONS,
  DUCKDB_KEYWORDS,
  DUCKDB_MONACO_LANGUAGE_ID,
} from './monacoDuckDBLanguage';

export const DEFAULT_AUTOCOMPLETE_DEBOUNCE_MS = 100;

export interface MonacoCompletionColumnMeta {
  name: string;
  type?: string;
}

export interface MonacoCompletionContext {
  tables?: string[];
  columns?: Record<string, string[]>;
  columnDetails?: Record<string, MonacoCompletionColumnMeta[]>;
  columnNameHints?: string[];
  defaultTable?: string;
  enableRemoteAutocomplete?: boolean;
  readOnly?: boolean;
}

export type AutocompleteFetcher = (
  options: SQLAutocompleteRequestOptions
) => Promise<SQLAutocompleteResponse>;

export interface RegisterCompletionProviderOptions {
  fetcher?: AutocompleteFetcher;
  debounceMs?: number;
}

const modelContextMap = new WeakMap<object, MonacoCompletionContext>();

export function setModelCompletionContext(
  model: object | null | undefined,
  ctx: MonacoCompletionContext
): void {
  if (!model) return;
  modelContextMap.set(model, ctx);
}

export function clearModelCompletionContext(model: object | null | undefined): void {
  if (!model) return;
  cancelPendingForModel(model);
  modelContextMap.delete(model);
}

type PendingModelRequest = {
  timer?: ReturnType<typeof setTimeout>;
  controller?: AbortController;
  resolveWait?: (cancelled: boolean) => void;
};

const pendingRequestsByModel = new WeakMap<object, PendingModelRequest>();

function cancelPendingForModel(model: object): void {
  const pending = pendingRequestsByModel.get(model);
  if (!pending) return;
  if (pending.timer !== undefined) {
    clearTimeout(pending.timer);
    pending.timer = undefined;
  }
  if (pending.resolveWait) {
    const resolveWait = pending.resolveWait;
    pending.resolveWait = undefined;
    resolveWait(true);
  }
  if (pending.controller) {
    pending.controller.abort();
    pending.controller = undefined;
  }
}

function unquoteIdentifier(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

function formatLocalIdentifier(name: string, quoted: boolean): string {
  if (quoted || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    return `"${name.replace(/"/g, '""')}"`;
  }
  return name;
}

function escapeSnippetText(text: string): string {
  return text.replace(/[$}\\]/g, '\\$&');
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { name?: string; code?: string };
  return (
    e.name === 'AbortError' ||
    e.name === 'CanceledError' ||
    e.code === 'ERR_CANCELED'
  );
}

type LineQuoteState = {
  inCommentOrSingleQuote: boolean;
  inOpenDoubleQuote: boolean;
  openDoubleQuoteStart: number;
};

function scanLineQuoteState(linePrefix: string): LineQuoteState {
  let inSingle = false;
  let inDouble = false;
  let openDoubleQuoteStart = -1;

  for (let i = 0; i < linePrefix.length; i += 1) {
    const ch = linePrefix[i];
    const next = linePrefix[i + 1];
    if (!inSingle && !inDouble && ch === '-' && next === '-') {
      return {
        inCommentOrSingleQuote: true,
        inOpenDoubleQuote: false,
        openDoubleQuoteStart: -1,
      };
    }
    if (!inDouble && ch === "'") {
      if (inSingle && next === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      if (inDouble && next === '"') {
        i += 1;
        continue;
      }
      if (inDouble) {
        inDouble = false;
        openDoubleQuoteStart = -1;
      } else {
        inDouble = true;
        openDoubleQuoteStart = i;
      }
    }
  }

  return {
    inCommentOrSingleQuote: inSingle,
    inOpenDoubleQuote: inDouble,
    openDoubleQuoteStart,
  };
}

type LocalLineTokenContext = {
  qualifiers: string[];
  partial: string;
  quotedPartial: boolean;
  replaceStartColumn: number;
};

function parseQualifiersBeforeDot(prefixBeforeToken: string): string[] {
  const qualifierMatch = prefixBeforeToken.match(
    /((?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF$]*|"(?:""|[^"])*")(?:\.(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF$]*|"(?:""|[^"])*"))*)\.$/
  );
  if (!qualifierMatch?.[1]) {
    return [];
  }
  const parts = qualifierMatch[1].match(/"(?:""|[^"])*"|[^.]+/g) ?? [];
  return parts.map((part) => unquoteIdentifier(part));
}

function parseLocalLineContext(
  linePrefix: string,
  quoteState: LineQuoteState = scanLineQuoteState(linePrefix)
): LocalLineTokenContext {
  if (quoteState.inOpenDoubleQuote && quoteState.openDoubleQuoteStart >= 0) {
    const beforeQuote = linePrefix.slice(0, quoteState.openDoubleQuoteStart);
    const partialRaw = linePrefix.slice(quoteState.openDoubleQuoteStart);
    return {
      qualifiers: parseQualifiersBeforeDot(beforeQuote),
      partial: partialRaw.slice(1).replace(/""/g, '"'),
      quotedPartial: true,
      replaceStartColumn: quoteState.openDoubleQuoteStart + 1,
    };
  }

  const plainMatch = linePrefix.match(/([A-Za-z0-9_\u0080-\uFFFF$]*)$/);
  const partial = plainMatch?.[1] ?? '';
  const beforePartial = linePrefix.slice(0, linePrefix.length - partial.length);
  return {
    qualifiers: parseQualifiersBeforeDot(beforePartial),
    partial,
    quotedPartial: false,
    replaceStartColumn: linePrefix.length - partial.length + 1,
  };
}

function matchesPrefix(candidate: string, partial: string): boolean {
  if (!partial) return true;
  if (/^[\u0020-\u007E]+$/.test(partial)) {
    return candidate.toLowerCase().startsWith(partial.toLowerCase());
  }
  return candidate.startsWith(partial) || candidate.toLowerCase().startsWith(partial.toLowerCase());
}

type LocalMetadataIndex = {
  tableColumnsByKey: Map<string, MonacoCompletionColumnMeta[]>;
  flatColumnTypes: Map<string, { type: string; tableName: string }>;
};

function buildLocalMetadataIndex(ctx: MonacoCompletionContext | undefined): LocalMetadataIndex {
  const tableColumnsByKey = new Map<string, MonacoCompletionColumnMeta[]>();
  const flatColumnTypes = new Map<string, { type: string; tableName: string }>();

  if (!ctx) {
    return { tableColumnsByKey, flatColumnTypes };
  }

  const registerList = (key: string, list: MonacoCompletionColumnMeta[]) => {
    const lowerKey = key.toLowerCase();
    const existing = tableColumnsByKey.get(lowerKey);
    if (!existing) {
      tableColumnsByKey.set(lowerKey, list);
    } else {
      const seen = new Set(existing.map((c) => c.name.toLowerCase()));
      const merged = [...existing];
      for (const col of list) {
        if (!seen.has(col.name.toLowerCase())) {
          merged.push(col);
          seen.add(col.name.toLowerCase());
        }
      }
      tableColumnsByKey.set(lowerKey, merged);
    }
    for (const col of list) {
      const colKey = col.name.toLowerCase();
      if (!flatColumnTypes.has(colKey) && col.type) {
        flatColumnTypes.set(colKey, { type: col.type, tableName: key });
      }
    }
  };

  if (ctx.columnDetails) {
    for (const [tableKey, details] of Object.entries(ctx.columnDetails)) {
      if (Array.isArray(details) && details.length > 0) {
        registerList(tableKey, details);
      }
    }
  }

  if (ctx.columns) {
    for (const [tableKey, colNames] of Object.entries(ctx.columns)) {
      if (!Array.isArray(colNames) || colNames.length === 0) continue;
      registerList(
        tableKey,
        colNames.map((name) => ({ name }))
      );
    }
  }

  return { tableColumnsByKey, flatColumnTypes };
}

function mapSuggestionKind(
  monacoApi: { languages: { CompletionItemKind: typeof Monaco.languages.CompletionItemKind } },
  suggestionType?: string | null
): Monaco.languages.CompletionItemKind {
  const kinds = monacoApi.languages.CompletionItemKind;
  switch (suggestionType) {
    case 'column':
      return kinds.Field;
    case 'table':
      return kinds.Class;
    case 'view':
      return kinds.Interface;
    case 'cte':
      return kinds.Struct;
    case 'scalar_function':
    case 'table_function':
      return kinds.Function;
    case 'keyword':
      return kinds.Keyword;
    case 'schema':
    case 'catalog':
      return kinds.Module;
    default:
      return kinds.Text;
  }
}

function buildColumnsDocumentation(
  columns?: SQLAutocompleteColumnPreview[]
): Monaco.IMarkdownString | undefined {
  if (!columns || columns.length === 0) {
    return undefined;
  }
  const lines = columns.slice(0, 12).map((col) =>
    col.type ? `- \`${col.name}\` \`${col.type}\`` : `- \`${col.name}\``
  );
  if (columns.length > 12) {
    lines.push(`- _... (+${columns.length - 12} more)_`);
  }
  return { value: lines.join('\n') };
}

function buildBackendCompletionItem(
  monacoApi: {
    Range: typeof Monaco.Range;
    languages: {
      CompletionItemKind: typeof Monaco.languages.CompletionItemKind;
      CompletionItemInsertTextRule: typeof Monaco.languages.CompletionItemInsertTextRule;
    };
  },
  model: Monaco.editor.ITextModel,
  position: Monaco.Position,
  item: SQLAutocompleteSuggestion,
  index: number,
  cursorOffset: number,
  localIndex: LocalMetadataIndex,
  nextCharInLine: string,
  quoteState: LineQuoteState
): Monaco.languages.CompletionItem {
  const clampedStart = Math.max(0, Math.min(item.suggestion_start ?? cursorOffset, cursorOffset));
  const startPos = model.getPositionAt(clampedStart);

  const kind = mapSuggestionKind(monacoApi, item.suggestion_type);
  const rawName = unquoteIdentifier(item.suggestion);
  const lowerName = rawName.toLowerCase();

  let dataType = item.data_type;
  let tableName = item.table_name;
  let columns = item.columns;

  if (item.suggestion_type === 'column') {
    if (!dataType && tableName) {
      const tableCols = localIndex.tableColumnsByKey.get(tableName.toLowerCase());
      const matched = tableCols?.find((c) => c.name.toLowerCase() === lowerName);
      if (matched?.type) {
        dataType = matched.type;
      }
    }
    if (!dataType) {
      const flat = localIndex.flatColumnTypes.get(lowerName);
      if (flat) {
        dataType = flat.type;
        if (!tableName) {
          tableName = flat.tableName;
        }
      }
    }
  } else if (
    (item.suggestion_type === 'table' || item.suggestion_type === 'view') &&
    (!columns || columns.length === 0)
  ) {
    const localCols = localIndex.tableColumnsByKey.get(lowerName);
    if (localCols && localCols.length > 0) {
      columns = localCols.slice(0, 12).map((col) => ({
        name: col.name,
        type: col.type ?? '',
      }));
    }
  }

  let detail = item.detail;
  if (item.suggestion_type === 'column' && dataType) {
    detail = tableName ? `${dataType} · ${tableName}` : dataType;
  } else if (!detail && tableName) {
    detail = tableName;
  }

  let insertText = item.suggestion;
  let insertTextRules: Monaco.languages.CompletionItemInsertTextRule | undefined;
  let command: Monaco.languages.Command | undefined;

  if (
    (item.suggestion_type === 'scalar_function' || item.suggestion_type === 'table_function') &&
    (item.extra_char === '(' || item.extra_char === '') &&
    nextCharInLine !== '(' &&
    /^[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*$/.test(item.suggestion)
  ) {
    insertText = `${escapeSnippetText(item.suggestion)}($0)`;
    insertTextRules = monacoApi.languages.CompletionItemInsertTextRule.InsertAsSnippet;
  } else if (
    item.suggestion_type === 'keyword' &&
    item.extra_char === ' ' &&
    nextCharInLine !== ' ' &&
    nextCharInLine !== '\t'
  ) {
    insertText = `${item.suggestion} `;
  } else if (item.extra_char === '.' && nextCharInLine !== '.') {
    const baseText =
      quoteState.inOpenDoubleQuote &&
      startPos.lineNumber === position.lineNumber &&
      startPos.column === quoteState.openDoubleQuoteStart + 1 &&
      !(item.suggestion.startsWith('"') && item.suggestion.endsWith('"'))
        ? formatLocalIdentifier(rawName, true)
        : item.suggestion;
    insertText = `${baseText}.`;
    command = { id: 'editor.action.triggerSuggest', title: 'Trigger Suggest' };
  } else if (
    quoteState.inOpenDoubleQuote &&
    startPos.lineNumber === position.lineNumber &&
    startPos.column === quoteState.openDoubleQuoteStart + 1 &&
    !insertTextRules &&
    item.suggestion_type !== 'keyword' &&
    item.suggestion_type !== 'scalar_function' &&
    item.suggestion_type !== 'table_function' &&
    !(insertText.startsWith('"') && insertText.endsWith('"'))
  ) {
    insertText = formatLocalIdentifier(rawName, true);
  }

  const closesDoubleQuote =
    quoteState.inOpenDoubleQuote &&
    (insertText.endsWith('"') || (item.extra_char === '.' && insertText.endsWith('".')));
  const endColumn =
    closesDoubleQuote && nextCharInLine === '"' ? position.column + 1 : position.column;

  const range = new monacoApi.Range(
    startPos.lineNumber,
    startPos.column,
    position.lineNumber,
    endColumn
  );

  return {
    label: detail ? { label: item.suggestion, description: detail } : item.suggestion,
    kind,
    detail,
    documentation: buildColumnsDocumentation(columns),
    insertText,
    insertTextRules,
    filterText: insertText,
    sortText: `0_${String(index).padStart(4, '0')}`,
    range,
    ...(command ? { command } : {}),
  };
}

function buildLocalFallbackSuggestions(
  monacoApi: {
    Range: typeof Monaco.Range;
    languages: {
      CompletionItemKind: typeof Monaco.languages.CompletionItemKind;
      CompletionItemInsertTextRule: typeof Monaco.languages.CompletionItemInsertTextRule;
    };
  },
  position: Monaco.Position,
  linePrefix: string,
  ctx: MonacoCompletionContext | undefined,
  localIndex: LocalMetadataIndex,
  includeStaticSyntaxFallback: boolean,
  seenKeys: Set<string>,
  nextCharInLine: string,
  quoteState: LineQuoteState
): Monaco.languages.CompletionItem[] {
  if (!ctx && !includeStaticSyntaxFallback) {
    return [];
  }
  if (quoteState.inCommentOrSingleQuote) {
    return [];
  }

  const parsed = parseLocalLineContext(linePrefix, quoteState);
  const quotedEndColumn =
    parsed.quotedPartial && nextCharInLine === '"' ? position.column + 1 : position.column;
  const quotedRange = new monacoApi.Range(
    position.lineNumber,
    parsed.replaceStartColumn,
    position.lineNumber,
    quotedEndColumn
  );
  const unquotedRange = new monacoApi.Range(
    position.lineNumber,
    parsed.replaceStartColumn,
    position.lineNumber,
    position.column
  );
  const suggestions: Monaco.languages.CompletionItem[] = [];
  let seq = 0;

  const pushUnique = (
    rawKey: string,
    kind: Monaco.languages.CompletionItemKind,
    item: Omit<Monaco.languages.CompletionItem, 'range' | 'sortText'>
  ) => {
    const dedupeKey = `${rawKey.toLowerCase()}::${kind}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    const useQuotedRange =
      parsed.quotedPartial &&
      typeof item.insertText === 'string' &&
      item.insertText.endsWith('"');
    suggestions.push({
      ...item,
      range: useQuotedRange ? quotedRange : unquotedRange,
      sortText: `1_${String(seq).padStart(4, '0')}`,
    });
    seq += 1;
  };

  if (parsed.qualifiers.length > 0) {
    const qualifierKey = parsed.qualifiers.join('.').toLowerCase();
    const lastQualifier = parsed.qualifiers[parsed.qualifiers.length - 1].toLowerCase();
    const matchedCols =
      localIndex.tableColumnsByKey.get(qualifierKey) ??
      localIndex.tableColumnsByKey.get(lastQualifier) ??
      [];

    for (const col of matchedCols) {
      if (!matchesPrefix(col.name, parsed.partial)) continue;
      const insertText = formatLocalIdentifier(col.name, parsed.quotedPartial);
      const detail = col.type
        ? `${col.type} · ${parsed.qualifiers[parsed.qualifiers.length - 1]}`
        : parsed.qualifiers[parsed.qualifiers.length - 1];
      pushUnique(col.name, monacoApi.languages.CompletionItemKind.Field, {
        label: { label: insertText, description: detail },
        kind: monacoApi.languages.CompletionItemKind.Field,
        detail,
        insertText,
        filterText: insertText,
      });
    }
    return suggestions;
  }

  // 1. 仅在后端不可用时合并全部本地表/列；后端正常返回时仅在输入非空前缀时补充联邦外部限定表（如 mysql_db.users）
  if (ctx?.tables) {
    for (const tableName of ctx.tables) {
      if (!includeStaticSyntaxFallback) {
        if (!tableName.includes('.') || parsed.partial.length === 0) continue;
      }
      if (!matchesPrefix(tableName, parsed.partial)) continue;
      const localCols = localIndex.tableColumnsByKey.get(tableName.toLowerCase());
      const detail = localCols ? `table (${localCols.length} cols)` : 'table';
      const insertText = tableName.includes('.')
        ? tableName
        : formatLocalIdentifier(tableName, parsed.quotedPartial);
      pushUnique(unquoteIdentifier(tableName), monacoApi.languages.CompletionItemKind.Class, {
        label: { label: insertText, description: detail },
        kind: monacoApi.languages.CompletionItemKind.Class,
        detail,
        documentation: localCols
          ? buildColumnsDocumentation(
              localCols.map((c) => ({ name: c.name, type: c.type ?? '' }))
            )
          : undefined,
        insertText,
        filterText: insertText,
      });
    }
  }

  if (!includeStaticSyntaxFallback) {
    return suggestions;
  }

  // 2. 当前默认表及 SQL 中引用表的本地列元数据（后端不可达或 Quack 远端模式兜底）
  const seenColNames = new Set<string>();
  const addColumnFromTable = (col: MonacoCompletionColumnMeta, tableName?: string) => {
    if (!matchesPrefix(col.name, parsed.partial)) return;
    const key = col.name.toLowerCase();
    if (seenColNames.has(key)) return;
    seenColNames.add(key);

    const insertText = formatLocalIdentifier(col.name, parsed.quotedPartial);
    const detail =
      col.type && tableName
        ? `${col.type} · ${tableName}`
        : (col.type ?? tableName);

    pushUnique(col.name, monacoApi.languages.CompletionItemKind.Field, {
      label: detail ? { label: insertText, description: detail } : insertText,
      kind: monacoApi.languages.CompletionItemKind.Field,
      detail,
      insertText,
      filterText: insertText,
    });
  };

  if (ctx?.defaultTable) {
    const defaultCols = localIndex.tableColumnsByKey.get(ctx.defaultTable.toLowerCase()) ?? [];
    for (const col of defaultCols) {
      addColumnFromTable(col, ctx.defaultTable);
    }
  }

  for (const [tableKey, cols] of localIndex.tableColumnsByKey.entries()) {
    for (const col of cols) {
      addColumnFromTable(col, tableKey);
    }
  }

  if (ctx?.columnNameHints) {
    for (const name of ctx.columnNameHints) {
      const flat = localIndex.flatColumnTypes.get(name.toLowerCase());
      addColumnFromTable({ name, type: flat?.type }, flat?.tableName);
    }
  }

  // 3. 后端不可达/远端模式时的关键字与内置函数本地兜底（双引号标识符内不提示关键字/函数）
  if (includeStaticSyntaxFallback && !parsed.quotedPartial) {
    for (const kw of DUCKDB_KEYWORDS) {
      if (!matchesPrefix(kw, parsed.partial)) continue;
      pushUnique(kw, monacoApi.languages.CompletionItemKind.Keyword, {
        label: { label: kw, description: 'keyword' },
        kind: monacoApi.languages.CompletionItemKind.Keyword,
        detail: 'keyword',
        insertText: nextCharInLine !== ' ' && nextCharInLine !== '\t' ? `${kw} ` : kw,
        filterText: kw,
      });
    }
    for (const fnName of DUCKDB_BUILTIN_FUNCTIONS) {
      if (!matchesPrefix(fnName, parsed.partial)) continue;
      pushUnique(fnName, monacoApi.languages.CompletionItemKind.Function, {
        label: { label: fnName, description: 'function' },
        kind: monacoApi.languages.CompletionItemKind.Function,
        detail: 'function',
        insertText:
          nextCharInLine !== '('
            ? `${escapeSnippetText(fnName)}($0)`
            : fnName,
        insertTextRules:
          nextCharInLine !== '('
            ? monacoApi.languages.CompletionItemInsertTextRule.InsertAsSnippet
            : undefined,
        filterText: fnName,
      });
    }
  }

  return suggestions;
}

export type MonacoCompletionRegistrar = {
  Range: typeof Monaco.Range;
  languages: Pick<
    typeof Monaco.languages,
    | 'registerCompletionItemProvider'
    | 'CompletionItemKind'
    | 'CompletionItemInsertTextRule'
    | 'CompletionTriggerKind'
  >;
};

const registeredMonacoInstances = new WeakSet<object>();

export function registerDuckDBCompletionProvider(
  monacoApi: MonacoCompletionRegistrar,
  options: RegisterCompletionProviderOptions = {}
): Monaco.IDisposable | null {
  if (registeredMonacoInstances.has(monacoApi as object)) {
    return null;
  }
  registeredMonacoInstances.add(monacoApi as object);

  const fetcher = options.fetcher ?? autocompleteDuckDBSQL;
  const debounceMs = options.debounceMs ?? DEFAULT_AUTOCOMPLETE_DEBOUNCE_MS;

  return monacoApi.languages.registerCompletionItemProvider(DUCKDB_MONACO_LANGUAGE_ID, {
    triggerCharacters: ['.', '"'],
    async provideCompletionItems(model, position, context, token) {
      const ctx = modelContextMap.get(model);
      if (ctx?.readOnly || token.isCancellationRequested) {
        return { suggestions: [] };
      }

      const lineContent = model.getLineContent(position.lineNumber);
      const linePrefix = lineContent.slice(0, position.column - 1);
      const nextCharInLine = lineContent.slice(position.column - 1, position.column);
      const quoteState = scanLineQuoteState(linePrefix);
      const enableRemote = ctx?.enableRemoteAutocomplete !== false;
      const localIndex = buildLocalMetadataIndex(ctx);

      let backendResponse: SQLAutocompleteResponse | null = null;
      let remoteFailed = !enableRemote;

      if (enableRemote && !quoteState.inCommentOrSingleQuote) {
        cancelPendingForModel(model);

        const triggerKindInvoke = monacoApi.languages.CompletionTriggerKind.Invoke;
        const shouldBypassDebounce =
          debounceMs <= 0 ||
          context.triggerKind === triggerKindInvoke ||
          context.triggerCharacter === '.' ||
          context.triggerCharacter === '"';

        const pendingState: PendingModelRequest = {};
        pendingRequestsByModel.set(model, pendingState);

        const cancelSub = token.onCancellationRequested(() => {
          cancelPendingForModel(model);
        });

        try {
          if (!shouldBypassDebounce) {
            const cancelledWhileDebouncing = await new Promise<boolean>((resolve) => {
              pendingState.resolveWait = resolve;
              pendingState.timer = setTimeout(() => {
                pendingState.timer = undefined;
                pendingState.resolveWait = undefined;
                resolve(false);
              }, debounceMs);
            });
            if (cancelledWhileDebouncing) {
              return { suggestions: [] };
            }
          }

          if (token.isCancellationRequested || pendingRequestsByModel.get(model) !== pendingState) {
            return { suggestions: [] };
          }

          const controller = new AbortController();
          pendingState.controller = controller;
          const cursorOffset = model.getOffsetAt(position);

          backendResponse = await fetcher({
            sql: model.getValue(),
            cursorOffset,
            limit: 80,
            signal: controller.signal,
          });
        } catch (error) {
          if (isAbortError(error) || token.isCancellationRequested) {
            return { suggestions: [] };
          }
          remoteFailed = true;
        } finally {
          if (pendingRequestsByModel.get(model) === pendingState) {
            pendingState.controller = undefined;
          }
          cancelSub.dispose();
        }
      }

      if (token.isCancellationRequested) {
        return { suggestions: [] };
      }

      const seenKeys = new Set<string>();
      const suggestions: Monaco.languages.CompletionItem[] = [];

      if (backendResponse && Array.isArray(backendResponse.items)) {
        const cursorOffset = model.getOffsetAt(position);
        backendResponse.items.forEach((item, index) => {
          if (quoteState.inOpenDoubleQuote) {
            if (
              item.suggestion_type === 'keyword' ||
              item.suggestion_type === 'scalar_function' ||
              item.suggestion_type === 'table_function' ||
              (!item.suggestion_type &&
                !/[A-Za-z0-9_\u0080-\uFFFF]/.test(unquoteIdentifier(item.suggestion)))
            ) {
              return;
            }
          }
          const built = buildBackendCompletionItem(
            monacoApi,
            model,
            position,
            item,
            index,
            cursorOffset,
            localIndex,
            nextCharInLine,
            quoteState
          );
          const rawKey = unquoteIdentifier(item.suggestion).toLowerCase();
          seenKeys.add(`${rawKey}::${built.kind}`);
          suggestions.push(built);
        });
      }

      const fallbackSuggestions = buildLocalFallbackSuggestions(
        monacoApi,
        position,
        linePrefix,
        ctx,
        localIndex,
        remoteFailed,
        seenKeys,
        nextCharInLine,
        quoteState
      );
      suggestions.push(...fallbackSuggestions);

      return {
        suggestions,
        incomplete: enableRemote,
      };
    },
  });
}
