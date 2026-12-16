import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TableItem } from '../TableItem';
import { buildAgentReferencedTable } from '../ContextMenu';
import {
  agentChatBus,
  DUCKQUERY_TABLE_DRAG_MIME,
} from '../../SQLQuery/ai/agentChatBus';
import type { SelectedTableObject } from '@/types/SelectedTable';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
  }),
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

const renderWithQueryClient = (ui: React.ReactNode) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
};

afterEach(() => {
  cleanup();
  agentChatBus.__reset();
  vi.clearAllMocks();
});

describe('TableItem drag-and-drop and AI referencing', () => {
  const localTable: SelectedTableObject = {
    name: 'orders',
    source: 'duckdb',
  };

  const externalTable: SelectedTableObject = {
    name: 'users',
    schema: 'public',
    source: 'external',
    connection: {
      id: 'conn-1',
      name: 'prod_pg',
      type: 'postgresql',
    },
  };

  it('sets DUCKQUERY_TABLE_DRAG_MIME JSON and text/plain on dragStart for local tables', () => {
    const onSelect = vi.fn();
    renderWithQueryClient(
      <TableItem table={localTable} isSelected={false} onSelect={onSelect} />,
    );

    const item = screen.getByRole('button', { name: /orders/i });
    expect(item).toHaveAttribute('draggable', 'true');

    const data: Record<string, string> = {};
    const dataTransfer = {
      setData: vi.fn((type: string, value: string) => {
        data[type] = value;
      }),
      effectAllowed: 'none',
    };

    fireEvent.dragStart(item, { dataTransfer });

    expect(dataTransfer.setData).toHaveBeenCalledWith(
      DUCKQUERY_TABLE_DRAG_MIME,
      expect.any(String),
    );
    expect(JSON.parse(data[DUCKQUERY_TABLE_DRAG_MIME])).toEqual({
      ref: 'orders',
      display: 'orders',
      source: 'local',
    });
    expect(data['text/plain']).toBe('orders');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('serializes external table metadata (connection, alias, schema) in drag payload', () => {
    renderWithQueryClient(
      <TableItem table={externalTable} isSelected={false} onSelect={vi.fn()} />,
    );

    const item = screen.getByRole('button', { name: /users/i });
    const data: Record<string, string> = {};
    const dataTransfer = {
      setData: vi.fn((type: string, value: string) => {
        data[type] = value;
      }),
      effectAllowed: 'none',
    };

    fireEvent.dragStart(item, { dataTransfer });

    const payload = JSON.parse(data[DUCKQUERY_TABLE_DRAG_MIME]);
    expect(payload).toMatchObject({
      source: 'external',
      display: 'public.users',
      connection_id: 'conn-1',
      connection_name: 'prod_pg',
      db_type: 'postgresql',
      schema: 'public',
    });
    expect(payload.alias).toBeTruthy();
    expect(payload.ref).toContain('public.users');
    expect(data['text/plain']).toBe(payload.ref);
  });

  it('disables dragging when disabled or in batchMode', () => {
    const { rerender } = renderWithQueryClient(
      <TableItem table={localTable} isSelected={false} onSelect={vi.fn()} disabled />,
    );
    expect(screen.getByRole('button', { name: /orders/i })).toHaveAttribute('draggable', 'false');

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rerender(
      <QueryClientProvider client={client}>
        <TableItem table={localTable} isSelected={false} onSelect={vi.fn()} batchMode />
      </QueryClientProvider>,
    );
    expect(screen.getByRole('button', { name: /orders/i })).toHaveAttribute('draggable', 'false');
  });

  it('pushes deduplicated referenced tables and opens AI dock via agentChatBus', () => {
    const openRequester = vi.fn();
    const unregister = agentChatBus.registerOpenRequester(openRequester);

    const refLocal = buildAgentReferencedTable(localTable);
    const refExternal = buildAgentReferencedTable(externalTable);

    agentChatBus.addReferencedTable(refLocal);
    agentChatBus.addReferencedTable(refLocal); // duplicate
    agentChatBus.addReferencedTable(refExternal);

    expect(agentChatBus.getState().open).toBe(true);
    expect(openRequester).toHaveBeenCalledTimes(3);
    expect(agentChatBus.getState().pendingReferencedTables).toHaveLength(2);

    const consumed = agentChatBus.consumeReferencedTables();
    expect(consumed).toHaveLength(2);
    expect(consumed[0].ref).toBe('orders');
    expect(consumed[1].connection_id).toBe('conn-1');
    expect(agentChatBus.getState().pendingReferencedTables).toHaveLength(0);

    unregister();
  });
});
