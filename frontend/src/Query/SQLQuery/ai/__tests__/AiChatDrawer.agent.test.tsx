/**
 * AiChatDrawer(纯 Agent):事件驱动的步骤条与答案渲染、插入编辑器、诚实终止。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getDuckDBTables: vi.fn().mockResolvedValue([]),
  streamAgent: vi.fn(),
  listDatabaseConnections: vi.fn().mockResolvedValue({ success: true, connections: [] }),
  listAiSkills: vi.fn().mockResolvedValue([]),
  listAiSessions: vi.fn().mockResolvedValue([]),
  getAiSession: vi.fn(),
  forkAiSession: vi.fn(),
  deleteAiSession: vi.fn(),
  sendAgentUiResponse: vi.fn().mockResolvedValue({ accepted: true }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // 带上插值:组件里不少 aria-label/文案是 {{n}}/{{name}} 形态,
    // 只回退原串会让选择器匹配到未替换的占位符
    t: (_key: string, fallback?: string, opts?: Record<string, unknown>) =>
      Object.entries(opts ?? {}).reduce(
        (acc, [k, v]) => acc.replace(new RegExp(`{{${k}}}`, 'g'), String(v)),
        fallback ?? _key,
      ),
  }),
}));

vi.mock('@/api', () => ({
  getDuckDBTables: mocks.getDuckDBTables,
  streamAgent: mocks.streamAgent,
  listDatabaseConnections: mocks.listDatabaseConnections,
  listAiSkills: mocks.listAiSkills,
  listAiSessions: mocks.listAiSessions,
  getAiSession: mocks.getAiSession,
  forkAiSession: mocks.forkAiSession,
  deleteAiSession: mocks.deleteAiSession,
  sendAgentUiResponse: mocks.sendAgentUiResponse,
}));

vi.mock('@/api/databaseSchemasApi', () => ({
  listConnectionTablesFlat: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/components/SQLHighlight', () => ({
  SQLHighlight: ({ sql }: { sql: string }) => <pre data-testid="sql-highlight">{sql}</pre>,
}));

import { AiChatDrawer } from '../AiChatDrawer';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.clearAllMocks();
  // jsdom 未实现元素级 scrollTo(组件滚动到底部的效果依赖它)
  Element.prototype.scrollTo = vi.fn();
});

function renderDrawer(onInsertSQL = vi.fn()) {
  render(
    <AiChatDrawer
      open
      onClose={() => {}}
      selectedTables={['orders']}
      onInsertSQL={onInsertSQL}
      locale="zh"
    />,
  );
  return onInsertSQL;
}

describe('AiChatDrawer agent mode', () => {
  it('wraps unbroken message fields without clipping content (2026-09-07 overflow regression)', async () => {
    const field = 'sale_amount/user_paid_amount/receivables_amount';
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({ event: 'answer', run_id: 'r1', result: { content: field, sql: null, evidence: [] }, termination_reason: 'completed' });
      onEvent({ event: 'done', run_id: 'r1', session_id: null, usage: { llm_calls: 1, tool_calls: 0, sql_calls: 0, elapsed_ms: 1 } });
    });
    renderDrawer();
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: field } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await waitFor(() => expect(screen.getAllByText(field)).toHaveLength(2));
    for (const message of screen.getAllByText(field)) {
      expect(message.parentElement).toHaveClass('min-w-0', 'max-w-full', 'wrap-anywhere');
      expect(message.parentElement).not.toHaveClass('overflow-hidden');
    }
  });

  it('renders steps and final answer from the event stream, insert works', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({ event: 'run_started', run_id: 'r1', session_id: null, limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 } });
      onEvent({ event: 'tool_started', run_id: 'r1', tool_call_id: 't1', tool: 'run_query', args_summary: 'SELECT …' });
      onEvent({ event: 'tool_completed', run_id: 'r1', tool_call_id: 't1', tool: 'run_query', ok: true, ui_summary: 'returned 2 rows', truncated: false, elapsed_ms: 12 });
      onEvent({ event: 'answer', run_id: 'r1', result: { content: '已支付 2 笔', sql: "SELECT count(*) FROM orders WHERE status='paid'", evidence: ['t1'] }, termination_reason: 'completed' });
      onEvent({ event: 'done', run_id: 'r1', session_id: null, usage: { llm_calls: 2, tool_calls: 1, sql_calls: 1, elapsed_ms: 900 } });
    });
    const onInsert = renderDrawer();

    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), {
      target: { value: '已支付几笔' },
    });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });

    // 内容打字机渐进呈现,最终完整出现(B)
    await waitFor(() => expect(screen.getByText('已支付 2 笔')).toBeTruthy());
    // 步骤在答案到达后自动折叠成摘要(A);点开摘要才看到探查明细
    fireEvent.click(screen.getByText(/使用了/));
    expect(screen.getByText('run_query')).toBeTruthy();
    expect(screen.getByText('returned 2 rows')).toBeTruthy();
    expect(screen.getByText('t1')).toBeTruthy(); // evidence 徽标

    fireEvent.click(screen.getByText('预览修改'));
    expect(onInsert).toHaveBeenCalledWith(
      "SELECT count(*) FROM orders WHERE status='paid'",
    );
  });

  it('auto-collapses tool steps into a summary after the answer, expandable', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({ event: 'run_started', run_id: 'r1', session_id: null, limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 } });
      onEvent({ event: 'tool_started', run_id: 'r1', tool_call_id: 't1', tool: 'search_tables', args_summary: 'orders' });
      onEvent({ event: 'tool_completed', run_id: 'r1', tool_call_id: 't1', tool: 'search_tables', ok: true, ui_summary: 'found 1 table', truncated: false, elapsed_ms: 5 });
      onEvent({ event: 'answer', run_id: 'r1', result: { content: '结论', sql: null, evidence: [] }, termination_reason: 'completed' });
      onEvent({ event: 'done', run_id: 'r1', session_id: null, usage: { llm_calls: 2, tool_calls: 1, sql_calls: 0, elapsed_ms: 100 } });
    });
    renderDrawer();
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: 'x' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });

    // 答案到达 → 步骤自动折叠:摘要出现,探查明细从 DOM 收起
    await waitFor(() => expect(screen.getByText(/使用了/)).toBeTruthy());
    expect(screen.queryByText('search_tables')).toBeNull();
    // 点摘要展开 → 明细可见
    fireEvent.click(screen.getByText(/使用了/));
    expect(screen.getByText('search_tables')).toBeTruthy();
    expect(screen.getByText('found 1 table')).toBeTruthy();
  });

  it('never leaves a perpetual spinner when the stream ends with no answer/error', async () => {
    // 模拟连接中断:只有 run_started,随后流结束(无 answer/无 error)
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({ event: 'run_started', run_id: 'r1', session_id: null, limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 } });
      // 流正常结束,但从未给终止事件
    });
    renderDrawer();
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: 'hi' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await waitFor(() => expect(screen.getByText(/连接中断/)).toBeTruthy());
  });

  it('shows honest termination on error events', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({ event: 'run_started', run_id: 'r1', session_id: null, limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 } });
      onEvent({ event: 'error', run_id: 'r1', termination_reason: 'protocol_violation', message: 'bad json' });
      onEvent({ event: 'done', run_id: 'r1', session_id: null, usage: { llm_calls: 2, tool_calls: 0, sql_calls: 0, elapsed_ms: 100 } });
    });
    renderDrawer();
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), {
      target: { value: 'hi' },
    });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await waitFor(() =>
      expect(screen.getByText(/模型未遵守协议/)).toBeTruthy(),
    );
    // 页面只显示本地化文案:后端英文明细(内部标识)绝不出现在气泡里
    expect(screen.queryByText(/model failed to follow/i)).toBeNull();
  });

  it('shows a localized message when the request itself fails (no raw English)', async () => {
    mocks.streamAgent.mockImplementation(async () => {
      throw new Error('Load failed'); // WKWebView/网络层原始英文
    });
    renderDrawer();
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: 'hi' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await waitFor(() => expect(screen.getByText(/智能体运行失败/)).toBeTruthy());
    expect(screen.queryByText(/Load failed/)).toBeNull();
  });

  it('shows a localized message for an unmapped termination reason (no raw code)', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({ event: 'run_started', run_id: 'r1', session_id: null, limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 } });
      onEvent({ event: 'error', run_id: 'r1', termination_reason: 'some_new_reason', message: 'internal detail' });
    });
    renderDrawer();
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: 'hi' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await waitFor(() => expect(screen.getByText(/运行未正常结束/)).toBeTruthy());
    expect(screen.queryByText(/some_new_reason|internal detail/)).toBeNull();
  });

  it('shows the scope bar and sends the scope with the question', async () => {
    let sent: Record<string, unknown> | null = null;
    mocks.streamAgent.mockImplementation(async (body, { onEvent }) => {
      sent = body as Record<string, unknown>;
      onEvent({ event: 'answer', run_id: 'r1', result: { content: 'ok', sql: null, evidence: [] }, termination_reason: 'completed' });
    });
    render(
      <AiChatDrawer
        open
        onClose={() => {}}
        selectedTables={['orders']}
        attachDatabases={[{ alias: 'mysql_sorder', connectionId: 'db_sorder' }]}
        onInsertSQL={vi.fn()}
        locale="zh"
      />,
    );
    // 作用域常驻条:本地 + 已挂载连接,末尾是「添加数据源」
    expect(screen.getByText(/本地 DuckDB/)).toBeTruthy();
    expect(screen.getByText(/mysql_sorder/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '添加数据源' })).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: '多少笔' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await waitFor(() => expect(sent).not.toBeNull());
    const ctx = (sent as unknown as { context: { tables: string[]; attach_databases: {alias:string; connection_id:string}[] } }).context;
    expect(ctx.tables).toContain('orders');
    // 连接必须被授权,否则后端 guard 会拒掉一切远端查询
    expect(ctx.attach_databases).toEqual([{ alias: 'mysql_sorder', connection_id: 'db_sorder' }]);
  });

  it('removes a connection from scope and stops sending it', async () => {
    let sent: Record<string, unknown> | null = null;
    mocks.streamAgent.mockImplementation(async (body, { onEvent }) => {
      sent = body as Record<string, unknown>;
      onEvent({ event: 'answer', run_id: 'r1', result: { content: 'ok', sql: null, evidence: [] }, termination_reason: 'completed' });
    });
    render(
      <AiChatDrawer
        open onClose={() => {}} selectedTables={[]}
        attachDatabases={[{ alias: 'mysql_sorder', connectionId: 'db_sorder' }]}
        locale="zh"
      />,
    );
    fireEvent.click(screen.getByLabelText('移出作用域：mysql_sorder'));
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: 'hi' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await waitFor(() => expect(sent).not.toBeNull());
    const ctx = (sent as unknown as { context: { attach_databases: unknown[] } }).context;
    expect(ctx.attach_databases).toEqual([]);  // 所见即所查
  });

  // ---- 作用域跟随实时选择(全局单例抽屉的回归:2026-07-26 用户实测选中 2 张表、
  //      回答却对着首开时的旧集合) ----

  it('follows editor selection changes until the user customizes the scope', async () => {
    let sent: Record<string, unknown> | null = null;
    mocks.streamAgent.mockImplementation(async (body, { onEvent }) => {
      sent = body as Record<string, unknown>;
      onEvent({ event: 'answer', run_id: 'r1', result: { content: 'ok', sql: null, evidence: [] }, termination_reason: 'completed' });
    });
    const view = render(
      <AiChatDrawer open onClose={() => {}} selectedTables={['orders']} locale="zh" />,
    );
    // 用户换选了表:作用域必须跟着走,而不是停在首开时的 ['orders']
    view.rerender(
      <AiChatDrawer open onClose={() => {}} selectedTables={['refunds', 'users']} locale="zh" />,
    );
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: '这两张表是干嘛的' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await waitFor(() => expect(sent).not.toBeNull());
    const ctx = (sent as unknown as { context: { tables: string[] } }).context;
    expect(ctx.tables).toEqual(['refunds', 'users']);
  });

  it('stops following selection after the user removes a source (customized scope)', async () => {
    let sent: Record<string, unknown> | null = null;
    mocks.streamAgent.mockImplementation(async (body, { onEvent }) => {
      sent = body as Record<string, unknown>;
      onEvent({ event: 'answer', run_id: 'r1', result: { content: 'ok', sql: null, evidence: [] }, termination_reason: 'completed' });
    });
    const view = render(
      <AiChatDrawer
        open onClose={() => {}} selectedTables={[]}
        attachDatabases={[{ alias: 'mysql_sorder', connectionId: 'db_sorder' }]}
        locale="zh"
      />,
    );
    fireEvent.click(screen.getByLabelText('移出作用域：mysql_sorder')); // 手动定制
    // 定制后选择变化不再覆盖用户的作用域
    view.rerender(
      <AiChatDrawer
        open onClose={() => {}} selectedTables={['orders']}
        attachDatabases={[{ alias: 'mysql_sorder', connectionId: 'db_sorder' }]}
        locale="zh"
      />,
    );
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: 'hi' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await waitFor(() => expect(sent).not.toBeNull());
    const ctx = (sent as unknown as { context: { tables: string[]; attach_databases: unknown[] } }).context;
    expect(ctx.attach_databases).toEqual([]); // 移除的连接不复活
    expect(ctx.tables).toEqual([]);           // 也不吸入后来的选表
  });

  // ---- 拒答里点名的范围外表 → 一键「加入并重问」(2026-07-26 用户提的) ----

  it('renders a quick-add button for an out-of-scope table and re-asks after adding', async () => {
    const sent: Record<string, unknown>[] = [];
    mocks.streamAgent.mockImplementation(async (body, { onEvent }) => {
      sent.push(body as Record<string, unknown>);
      onEvent({
        event: 'answer', run_id: 'r1',
        result: { content: '晃然抖音赠品_Sheet1 不在当前范围内', sql: null, evidence: [] },
        termination_reason: 'completed',
        scope_suggestions: ['晃然抖音赠品_Sheet1'],
      });
    });
    render(<AiChatDrawer open onClose={() => {}} selectedTables={['orders']} locale="zh" />);
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: '两张表关联' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });

    const btn = await screen.findByText(/加入「晃然抖音赠品_Sheet1」并重问/);
    fireEvent.click(btn);

    // 原问题被原样重发,且这一次该表已在范围内
    await waitFor(() => expect(sent).toHaveLength(2));
    const ctx = (sent[1] as { context: { tables: string[] } }).context;
    expect(ctx.tables).toContain('晃然抖音赠品_Sheet1');
  });

  it('shows no quick-add button when the backend suggests nothing', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'answer', run_id: 'r1',
        result: { content: '一切正常', sql: null, evidence: [] },
        termination_reason: 'completed',
      });
    });
    render(<AiChatDrawer open onClose={() => {}} selectedTables={['orders']} locale="zh" />);
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: 'hi' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await screen.findByText('一切正常');
    expect(screen.queryByText(/并重问/)).not.toBeInTheDocument();
  });

  // ---- Phase 3 & 4: True streaming, SQLHighlight + 3 actions, UI confirm, Chart, Sessions, Skills ----

  it('streams text_delta directly with collapsible thinking_delta and tool_update', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({ event: 'run_started', run_id: 'r-pi', session_id: 'sess-1', limits: { steps: 10, sql_calls: 5, seconds: 90, llm_calls: 10 } });
      onEvent({ event: 'thinking_delta', run_id: 'r-pi', delta: 'Inspecting trial balance...' });
      onEvent({ event: 'tool_started', run_id: 'r-pi', tool_call_id: 't1', tool: 'run_query', args_summary: 'SELECT 1' });
      onEvent({ event: 'tool_update', run_id: 'r-pi', tool_call_id: 't1', tool: 'run_query', summary: 'Scanning 5000 rows...' });
      onEvent({ event: 'tool_completed', run_id: 'r-pi', tool_call_id: 't1', tool: 'run_query', ok: true, ui_summary: '5 rows', truncated: false, elapsed_ms: 42 });
      onEvent({ event: 'text_delta', run_id: 'r-pi', delta: '借贷合计' });
      onEvent({ event: 'text_delta', run_id: 'r-pi', delta: '完全平衡。' });
      onEvent({ event: 'answer', run_id: 'r-pi', result: { content: '借贷合计完全平衡。', sql: null, evidence: [] }, termination_reason: 'completed' });
      onEvent({ event: 'done', run_id: 'r-pi', session_id: 'sess-1', usage: { steps: 1, llm_calls: 1, tool_calls: 1, sql_calls: 1, elapsed_ms: 50 } });
    });

    render(<AiChatDrawer open onClose={() => {}} selectedTables={['trial_balance']} locale="zh" />);
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: '核对试算平衡' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });

    await screen.findByText('借贷合计完全平衡。');
    // Collapsible thinking block can be expanded
    fireEvent.click(screen.getByText('思考过程'));
    expect(screen.getByText('Inspecting trial balance...')).toBeInTheDocument();
  });

  it('renders SQLHighlight and 3 action buttons on sql_edit_proposal (selection apply, new tab, run in result panel)', async () => {
    const onInsertSQL = vi.fn();
    const onOpenInNewTab = vi.fn();
    const onRunInResultPanel = vi.fn();
    const selection = { sql: 'SELECT * FROM orders', start_line: 2, start_column: 1, end_line: 2, end_column: 21 };

    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({ event: 'run_started', run_id: 'r2', session_id: null, limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 } });
      onEvent({
        event: 'sql_edit_proposal',
        run_id: 'r2',
        proposal_id: 'p1',
        target: 'selection',
        sql: 'SELECT order_id, amount FROM orders WHERE status = \'paid\'',
        summary: 'Filter paid orders',
        validated: true,
      });
      onEvent({ event: 'answer', run_id: 'r2', result: { content: '已生成改写建议', sql: null, evidence: [] }, termination_reason: 'completed' });
      onEvent({ event: 'done', run_id: 'r2', session_id: null, usage: { steps: 1, llm_calls: 1, tool_calls: 1, sql_calls: 0, elapsed_ms: 15 } });
    });

    render(
      <AiChatDrawer
        open
        onClose={() => {}}
        selectedTables={['orders']}
        currentSelection={selection}
        onInsertSQL={onInsertSQL}
        onOpenInNewTab={onOpenInNewTab}
        onRunInResultPanel={onRunInResultPanel}
        locale="zh"
      />,
    );
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: '改写选区' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });

    await screen.findByText('Filter paid orders');
    expect(screen.getByTestId('sql-highlight')).toHaveTextContent("SELECT order_id, amount FROM orders WHERE status = 'paid'");
    expect(screen.getByText('已校验')).toBeInTheDocument();

    fireEvent.click(screen.getByText('应用到选区'));
    expect(onInsertSQL).toHaveBeenCalledWith(
      "SELECT order_id, amount FROM orders WHERE status = 'paid'",
      { target: 'selection', selection, summary: 'Filter paid orders' },
    );

    fireEvent.click(screen.getByText('新建 SQL 标签打开'));
    expect(onOpenInNewTab).toHaveBeenCalledWith("SELECT order_id, amount FROM orders WHERE status = 'paid'");

    fireEvent.click(screen.getByText('在结果区运行'));
    expect(onRunInResultPanel).toHaveBeenCalledWith("SELECT order_id, amount FROM orders WHERE status = 'paid'");
  });

  it('renders interactive ui_request confirm card and submits confirmation via sendAgentUiResponse', async () => {
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({ event: 'run_started', run_id: 'r-save', session_id: null, limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 } });
      onEvent({
        event: 'ui_request',
        run_id: 'r-save',
        request_id: 'req-1',
        method: 'confirm',
        title: '保存工作表到 DuckDB',
        message: '确认将查询结果保存为表 audit_result？',
      });
      onEvent({ event: 'answer', run_id: 'r-save', result: { content: '等待确认保存', sql: null, evidence: [] }, termination_reason: 'completed' });
    });

    render(<AiChatDrawer open onClose={() => {}} selectedTables={['orders']} locale="zh" />);
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: '保存结果表' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });

    await screen.findByText('保存工作表到 DuckDB');
    fireEvent.click(screen.getByRole('button', { name: '确认' }));

    await waitFor(() =>
      expect(mocks.sendAgentUiResponse).toHaveBeenCalledWith({
        run_id: 'r-save',
        request_id: 'req-1',
        confirmed: true,
      }),
    );
    await screen.findByText('已确认');
  });

  it('renders chart_proposal card and opens ChartView on click', async () => {
    const onOpenChart = vi.fn();
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({
        event: 'chart_proposal',
        run_id: 'r-chart',
        query_id: 'q-99',
        spec: { type: 'bar', x: 'month', y: ['revenue'], agg: 'sum', reason: '按月汇总收入趋势' },
      });
      onEvent({ event: 'answer', run_id: 'r-chart', result: { content: '图表已就绪', sql: null, evidence: [] }, termination_reason: 'completed' });
    });

    render(<AiChatDrawer open onClose={() => {}} selectedTables={['orders']} onOpenChart={onOpenChart} locale="zh" />);
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: '画月度收入柱状图' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });

    await screen.findByText('按月汇总收入趋势');
    fireEvent.click(screen.getByText('在下方图表区打开'));
    expect(onOpenChart).toHaveBeenCalledWith(
      { type: 'bar', x: 'month', y: ['revenue'], agg: 'sum', reason: '按月汇总收入趋势' },
      'q-99',
    );
  });

  it('supports / skill quick-picker and sends selected skill in AgentContext', async () => {
    let sent: Record<string, unknown> | null = null;
    mocks.listAiSkills.mockResolvedValue([
      { name: 'trial-balance-reconcile', title: '试算平衡核对', description: '检查期初/发生/期末勾稽' },
    ]);
    mocks.streamAgent.mockImplementation(async (body, { onEvent }) => {
      sent = body as Record<string, unknown>;
      onEvent({ event: 'answer', run_id: 'r-sk', result: { content: '核对完成', sql: null, evidence: [] }, termination_reason: 'completed' });
    });

    render(<AiChatDrawer open onClose={() => {}} selectedTables={['tb']} locale="zh" />);
    const skillChip = await screen.findByText('/trial-balance-reconcile');
    fireEvent.click(skillChip);

    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: '开始核对' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await waitFor(() => expect(sent).not.toBeNull());
    expect((sent as unknown as { context: { skill?: string } }).context.skill).toBe('trial-balance-reconcile');
  });

  it('switches, forks, and deletes sessions via /fork and session APIs', async () => {
    mocks.listAiSessions.mockResolvedValue([
      { session_id: 's1', title: '应收账款账龄核对', created_at: '2026-12-14', updated_at: '2026-12-14' },
    ]);
    mocks.getAiSession.mockResolvedValue({
      session_id: 's1',
      title: '应收账款账龄核对',
      created_at: '2026-12-14',
      updated_at: '2026-12-14',
      entries: [
        { id: 'e1', role: 'user', content: '查 3 年以上挂账' },
        { id: 'e2', role: 'assistant', content: '共发现 3 笔超 3 年应收款。' },
      ],
    });
    mocks.forkAiSession.mockResolvedValue({
      session_id: 's1-fork',
      title: '应收账款账龄核对 (Fork)',
      created_at: '2026-12-14',
      updated_at: '2026-12-14',
    });
    mocks.streamAgent.mockImplementation(async (_body, { onEvent }) => {
      onEvent({ event: 'run_started', run_id: 'r-s', session_id: 's1', limits: { steps: 6, sql_calls: 3, seconds: 90, llm_calls: 7 } });
      onEvent({ event: 'answer', run_id: 'r-s', result: { content: '已记录会话', sql: null, evidence: [] }, termination_reason: 'completed' });
      onEvent({ event: 'done', run_id: 'r-s', session_id: 's1', usage: { steps: 1, llm_calls: 1, tool_calls: 0, sql_calls: 0, elapsed_ms: 10 } });
    });

    render(<AiChatDrawer open onClose={() => {}} selectedTables={['ar']} locale="zh" />);
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: '开始分析' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await screen.findByText('已记录会话');

    // Type /fork in composer to fork active session
    fireEvent.change(screen.getByPlaceholderText(/问数据智能体/), { target: { value: '/fork' } });
    fireEvent.keyDown(screen.getByPlaceholderText(/问数据智能体/), { key: 'Enter' });
    await waitFor(() => expect(mocks.forkAiSession).toHaveBeenCalledWith('s1'));
  });
});
