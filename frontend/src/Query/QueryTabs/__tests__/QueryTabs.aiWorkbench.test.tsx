import { useEffect, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentWorkbenchTab } from '@/api';
import { QueryTabs } from '../index';
import type { SqlTabImperativeHandler } from '../../SQLQuery/SQLQueryPanel';
import { agentChatBus } from '../../SQLQuery/ai/agentChatBus';
import { __resetWorkbenchCommands, queueWorkbenchCommand } from '../../workbenchCommands';

const drawerCapture = vi.hoisted(() => ({
  workbenchTabs: [] as AgentWorkbenchTab[],
  activeTabId: null as string | null,
  onSqlTabAction: undefined as
    | ((action: {
        actionId: string;
        operation: 'create' | 'update' | 'execute';
        tabId?: string | null;
        title: string;
        sql: string;
        autoExecute?: boolean;
      }) => { tabId: string; title: string; previousSql?: string; executed: boolean })
    | undefined,
  onUndoSqlTabAction: undefined as ((tabId: string, previousSql: string) => void) | undefined,
  onFocusTab: undefined as ((tabId: string) => void) | undefined,
  onMarkdownPageAction: undefined as
    | ((action: {
        actionId: string;
        operation: 'create' | 'update';
        tabId?: string | null;
        title: string;
        content: string;
        mode?: 'replace' | 'append';
      }) => { tabId: string; title: string })
    | undefined,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'zh' },
  }),
}));

vi.mock('../../SQLQuery', () => ({
  SQLQueryPanel: ({
    isActive,
    initialSQL = '',
    onSqlChange,
    onRegisterTabHandler,
  }: {
    isActive: boolean;
    initialSQL?: string;
    onSqlChange?: (sql: string) => void;
    onRegisterTabHandler?: (handler: SqlTabImperativeHandler | null) => void;
  }) => {
    const [draft, setDraft] = useState(initialSQL);
    const draftRef = useRef(draft);
    draftRef.current = draft;

    useEffect(() => {
      onSqlChange?.(draft);
    }, [draft, onSqlChange]);

    useEffect(() => {
      if (!onRegisterTabHandler) return undefined;
      onRegisterTabHandler({
        setSql: (nextSql: string) => setDraft(nextSql),
        getSql: () => draftRef.current,
      });
      return () => onRegisterTabHandler(null);
    }, [onRegisterTabHandler]);

    return (
      <input
        aria-label={isActive ? 'active sql editor' : 'inactive sql editor'}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
    );
  },
}));

vi.mock('../../MarkdownPage/MarkdownPagePanel', () => ({
  MarkdownPagePanel: ({
    title,
    content,
    onTitleChange,
    onContentChange,
  }: {
    title: string;
    content: string;
    onTitleChange: (nextTitle: string) => void;
    onContentChange: (nextContent: string) => void;
  }) => (
    <div data-testid="markdown-panel">
      <input
        aria-label="markdown title"
        value={title}
        onChange={(e) => onTitleChange(e.target.value)}
      />
      <textarea
        aria-label="markdown content"
        value={content}
        onChange={(e) => onContentChange(e.target.value)}
      />
    </div>
  ),
}));

vi.mock('../../SQLQuery/ai/AiChatDrawer', () => ({
  AiChatDrawer: (props: {
    workbenchTabs?: AgentWorkbenchTab[];
    activeTabId?: string | null;
    onSqlTabAction?: typeof drawerCapture.onSqlTabAction;
    onUndoSqlTabAction?: typeof drawerCapture.onUndoSqlTabAction;
    onFocusTab?: typeof drawerCapture.onFocusTab;
    onMarkdownPageAction?: typeof drawerCapture.onMarkdownPageAction;
  }) => {
    drawerCapture.workbenchTabs = props.workbenchTabs ?? [];
    drawerCapture.activeTabId = props.activeTabId ?? null;
    drawerCapture.onSqlTabAction = props.onSqlTabAction;
    drawerCapture.onUndoSqlTabAction = props.onUndoSqlTabAction;
    drawerCapture.onFocusTab = props.onFocusTab;
    drawerCapture.onMarkdownPageAction = props.onMarkdownPageAction;
    return <div data-testid="mock-ai-drawer" />;
  },
}));

vi.mock('../../SQLQuery/ai/SQLChangePreviewDialog', () => ({
  SQLChangePreviewDialog: () => null,
}));
vi.mock('../../JoinQuery', () => ({ JoinQueryPanel: () => null }));
vi.mock('../../SetOperations', () => ({ SetOperationsPanel: () => null }));
vi.mock('../../PivotTable/PivotPanel', () => ({ PivotPanel: () => null }));
vi.mock('../../components/SQLPreview', () => ({ SQLPreview: () => null }));
vi.mock('../../hooks/useGlobalHistory', () => ({
  useGlobalHistory: () => ({ addToHistory: vi.fn() }),
}));
vi.mock('@/hooks/useDatabaseConnections', () => ({
  useDatabaseConnections: () => ({ connections: [] }),
}));
vi.mock('@/hooks/useAiStatus', () => ({
  useAiStatus: () => ({ configured: true }),
}));
vi.mock('@/hooks/useFederatedQueryDetection', () => ({
  useFederatedQueryDetection: () => ({ attachDatabases: [] }),
}));

afterEach(() => {
  cleanup();
  __resetWorkbenchCommands();
  agentChatBus.__reset();
  vi.clearAllMocks();
});

function Workbench({ onExecute }: { onExecute: (sql: string) => Promise<void> }) {
  const [activeTab, onTabChange] = useState('sql');
  return (
    <QueryTabs
      activeTab={activeTab}
      onTabChange={onTabChange}
      selectedTablesByTab={{}}
      onExecute={onExecute}
    />
  );
}

describe('QueryTabs AI SQL tab actions and Markdown page tabs', () => {
  it('supports create, normalized-title update ("SQL1" -> "SQL 1"), undo, and execute', async () => {
    const onExecute = vi.fn(async () => undefined);
    render(<Workbench onExecute={onExecute} />);

    fireEvent.change(screen.getByLabelText('active sql editor'), {
      target: { value: 'SELECT 1' },
    });

    // Switch away to Join tab so SQL 1 is inactive
    fireEvent.click(screen.getByRole('tab', { name: 'query.tabs.join' }));
    expect(drawerCapture.activeTabId).toBe('join');

    // Update "SQL1" (without space) — must resolve to "SQL 1", record previousSql, and execute
    let updateResult!: { tabId: string; title: string; previousSql?: string; executed: boolean };
    act(() => {
      updateResult = drawerCapture.onSqlTabAction!({
        actionId: 'act-1',
        operation: 'update',
        title: 'SQL1',
        sql: 'SELECT 42 AS answer;',
        autoExecute: true,
      });
    });

    expect(updateResult).toEqual({
      tabId: 'sql-1',
      title: 'SQL 1',
      previousSql: 'SELECT 1',
      executed: true,
    });
    expect(screen.getByRole('tab', { name: 'SQL 1' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText('active sql editor')).toHaveValue('SELECT 42 AS answer;');
    await waitFor(() =>
      expect(onExecute).toHaveBeenCalledWith('SELECT 42 AS answer;', undefined, {
        baseSql: 'SELECT 42 AS answer;',
      }),
    );

    // Undo restores previous SQL in sql-1
    act(() => {
      drawerCapture.onUndoSqlTabAction!('sql-1', 'SELECT 1');
    });
    expect(screen.getByLabelText('active sql editor')).toHaveValue('SELECT 1');

    // Create a new titled SQL tab
    let createResult!: { tabId: string; title: string; previousSql?: string; executed: boolean };
    act(() => {
      createResult = drawerCapture.onSqlTabAction!({
        actionId: 'act-2',
        operation: 'create',
        title: '月度营收汇总',
        sql: 'SELECT month, SUM(revenue) FROM sales GROUP BY month;',
        autoExecute: false,
      });
    });
    expect(createResult.title).toBe('月度营收汇总');
    expect(createResult.executed).toBe(false);
    expect(screen.getByRole('tab', { name: '月度营收汇总' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByLabelText('active sql editor')).toHaveValue(
      'SELECT month, SUM(revenue) FROM sales GROUP BY month;',
    );

    // Execute by tabId without passing sql uses current tab SQL
    onExecute.mockClear();
    let execResult!: { tabId: string; title: string; previousSql?: string; executed: boolean };
    act(() => {
      execResult = drawerCapture.onSqlTabAction!({
        actionId: 'act-3',
        operation: 'execute',
        tabId: createResult.tabId,
        title: '',
        sql: '',
      });
    });
    expect(execResult.executed).toBe(true);
    await waitFor(() =>
      expect(onExecute).toHaveBeenCalledWith(
        'SELECT month, SUM(revenue) FROM sales GROUP BY month;',
        undefined,
        { baseSql: 'SELECT month, SUM(revenue) FROM sales GROUP BY month;' },
      ),
    );

    // Safety gate: operation === 'execute' with autoExecute: false must NOT execute SQL
    onExecute.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: 'query.tabs.join' }));
    let blockedResult!: { tabId: string; title: string; previousSql?: string; executed: boolean };
    act(() => {
      blockedResult = drawerCapture.onSqlTabAction!({
        actionId: 'act-4',
        operation: 'execute',
        tabId: 'sql-1',
        title: 'SQL 1',
        sql: 'DROP TABLE sales;',
        autoExecute: false,
      });
    });
    expect(blockedResult).toEqual({
      tabId: 'sql-1',
      title: 'SQL 1',
      executed: false,
    });
    expect(screen.getByRole('tab', { name: 'SQL 1' })).toHaveAttribute('aria-selected', 'true');
    expect(onExecute).not.toHaveBeenCalled();
  });

  it('creates, updates (replace & append), renames, and exposes Markdown page tabs in workbenchTabs', () => {
    const onExecute = vi.fn(async () => undefined);
    render(<Workbench onExecute={onExecute} />);

    let created!: { tabId: string; title: string };
    act(() => {
      created = drawerCapture.onMarkdownPageAction!({
        actionId: 'md-act-1',
        operation: 'create',
        title: '审计分析底稿',
        content: '# 概览\n\n第一段',
        mode: 'replace',
      });
    });

    expect(created.title).toBe('审计分析底稿');
    expect(screen.getByRole('tab', { name: '审计分析底稿' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByLabelText('markdown content')).toHaveValue('# 概览\n\n第一段');

    // Append by normalized title
    act(() => {
      drawerCapture.onMarkdownPageAction!({
        actionId: 'md-act-2',
        operation: 'update',
        title: ' 审计分析底稿 ',
        content: '## 补充说明',
        mode: 'append',
      });
    });
    expect(screen.getByLabelText('markdown content')).toHaveValue('# 概览\n\n第一段\n\n## 补充说明');

    // Verify workbenchTabs snapshot includes markdown tab content
    const mdSnapshot = drawerCapture.workbenchTabs.find((tab) => tab.id === created.tabId);
    expect(mdSnapshot).toMatchObject({
      id: created.tabId,
      title: '审计分析底稿',
      kind: 'markdown',
      active: true,
      content: '# 概览\n\n第一段\n\n## 补充说明',
    });

    // Renaming inside MarkdownPagePanel updates the tab strip title
    fireEvent.change(screen.getByLabelText('markdown title'), {
      target: { value: '复核底稿 v2' },
    });
    expect(screen.getByRole('tab', { name: '复核底稿 v2' })).toBeInTheDocument();

    // Opening another Markdown tab via workbenchCommands creates a second instance
    act(() => {
      queueWorkbenchCommand('newTab', 'markdown');
    });
    expect(screen.getByRole('tab', { name: 'Markdown 2' })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // Focus back to SQL 1 via onFocusTab
    act(() => {
      drawerCapture.onFocusTab!('sql-1');
    });
    expect(screen.getByRole('tab', { name: 'SQL 1' })).toHaveAttribute('aria-selected', 'true');
  });
});
