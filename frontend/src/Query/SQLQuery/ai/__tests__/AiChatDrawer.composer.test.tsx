import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  stream: vi.fn(),
  tables: vi.fn(),
  connections: [] as Array<{ id: string; name: string; type: string; status: string }>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, opts?: Record<string, unknown>) =>
      Object.entries(opts ?? {}).reduce(
        (text, [name, value]) => text.replace(new RegExp(`{{${name}}}`, 'g'), String(value)),
        fallback ?? key,
      ),
  }),
}));

vi.mock('@/hooks/useDatabaseConnections', () => ({
  useDatabaseConnections: () => ({ connections: mocks.connections }),
}));

vi.mock('@/api', () => ({
  streamAgent: mocks.stream,
  getDuckDBTables: mocks.tables,
  listConnectionTablesFlat: vi.fn(async () => []),
  listAiSkills: vi.fn(async () => []),
  listAiSessions: vi.fn(async () => []),
  getAiSession: vi.fn(async () => ({
    session_id: 's1',
    title: 's1',
    created_at: '',
    updated_at: '',
    entries: [],
  })),
  forkAiSession: vi.fn(async () => ({
    session_id: 's2',
    title: 's2',
    created_at: '',
    updated_at: '',
  })),
  deleteAiSession: vi.fn(async () => ({ deleted: true })),
  sendAgentUiResponse: vi.fn(async () => ({ accepted: true })),
}));

import { AiChatDrawer } from '../AiChatDrawer';

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.clearAllMocks();
  mocks.connections = [];
  mocks.stream.mockResolvedValue(undefined);
  mocks.tables.mockResolvedValue([{ name: 'customers', row_count: 5 }]);
  Element.prototype.scrollTo = vi.fn();
});

afterEach(cleanup);

function drawer(currentSql = 'SELECT * FROM orders', selectedTables = ['orders']) {
  render(
    <AiChatDrawer
      open
      onClose={() => {}}
      selectedTables={selectedTables}
      currentSql={currentSql}
      locale="zh"
    />,
  );
  return screen.getByLabelText('向数据智能体提问');
}

it('preserves multiline SQL and submits once with Enter', async () => {
  const input = drawer();
  expect(input.tagName).toBe('TEXTAREA');
  const question = '解释这段 SQL\nSELECT order_id\nFROM orders';
  fireEvent.change(input, { target: { value: question } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(mocks.stream).toHaveBeenCalledOnce());
  expect(mocks.stream.mock.calls[0][0].input.messages.at(-1).content).toBe(question);
});

it('Shift+Enter does not send a draft', () => {
  const input = drawer();
  fireEvent.change(input, { target: { value: '下一行' } });
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
  expect(mocks.stream).not.toHaveBeenCalled();
});

it('IME composition and keyCode 229 do not send; Enter afterwards sends once', async () => {
  const input = drawer();
  fireEvent.change(input, { target: { value: '订单' } });
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
  expect(mocks.stream).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(mocks.stream).toHaveBeenCalledOnce());
});

it('quick explanation fills the composer for review instead of sending', () => {
  const input = drawer();
  fireEvent.click(screen.getByRole('button', { name: '解释当前 SQL' }));
  expect((input as HTMLTextAreaElement).value).toContain('SELECT * FROM orders');
  expect(input).toHaveFocus();
  expect(mocks.stream).not.toHaveBeenCalled();
});

it('quick optimization fills the existing optimization prompt', () => {
  const input = drawer();
  fireEvent.click(screen.getByRole('button', { name: '优化当前 SQL' }));
  expect((input as HTMLTextAreaElement).value).toContain('请帮我优化这段 SQL');
  expect(mocks.stream).not.toHaveBeenCalled();
});

it('SQL shortcuts are disabled without a current SQL', () => {
  drawer('');
  expect(screen.getByRole('button', { name: '解释当前 SQL' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '优化当前 SQL' })).toBeDisabled();
});

it('renders empty state starter prompts without top scope bar or clunky usage details', async () => {
  drawer('SELECT * FROM orders', ['orders', 'customers']);
  expect(screen.queryByRole('button', { name: '添加数据源' })).not.toBeInTheDocument();
  expect(screen.queryByText('使用说明')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '查看当前库有哪些表' }));
  await waitFor(() => expect(mocks.stream).toHaveBeenCalledOnce());
  expect(mocks.stream.mock.calls[0][0].context.include_all_datasources).toBe(true);
  expect(mocks.stream.mock.calls[0][0].context.scope).toBeUndefined();
});

it('Enter selects a multiline @ mention into referenced_tables chips without restricting scope', async () => {
  const input = drawer();
  fireEvent.change(input, { target: { value: '检查订单\n@cust' } });
  await screen.findByRole('button', { name: /^customers/ });
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
  expect(mocks.stream).not.toHaveBeenCalled();
  expect(input).toHaveValue('检查订单\n@cust');

  fireEvent.keyDown(input, { key: 'Enter' });
  expect(mocks.stream).not.toHaveBeenCalled();
  expect(input).toHaveValue('检查订单\n');
  expect(screen.getByTestId('referenced-table-chip-customers')).toBeInTheDocument();

  fireEvent.change(input, { target: { value: '检查订单与客户的差异' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(mocks.stream).toHaveBeenCalledOnce());
  const ctx = mocks.stream.mock.calls[0][0].context;
  expect(ctx.include_all_datasources).toBe(true);
  expect(ctx.scope).toBeUndefined();
  expect(ctx.referenced_tables).toEqual([
    { ref: 'customers', display: 'customers', source: 'local' },
  ]);
});

it('closes the more-actions menu when returning to the composer without losing the draft', () => {
  const input = drawer();
  fireEvent.change(input, { target: { value: '保留这段草稿' } });
  const more = screen.getByRole('button', { name: '更多动作' });
  fireEvent.click(more);
  expect(more).toHaveAttribute('aria-expanded', 'true');
  fireEvent.focus(input);
  expect(more).toHaveAttribute('aria-expanded', 'false');
  expect(input).toHaveValue('保留这段草稿');
  expect(mocks.stream).not.toHaveBeenCalled();
});
