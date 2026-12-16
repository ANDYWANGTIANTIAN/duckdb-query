/**
 * AI 对话表引用、全数据源附加、拖拽解析与 @ 提及候选配额单测。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/api', () => ({
  getDuckDBTables: vi.fn(),
  listConnectionTablesFlat: vi.fn(),
}));

import { DUCKQUERY_TABLE_DRAG_MIME } from '../agentChatBus';
import {
  buildAllAttachDatabases,
  candidateToReferencedTable,
  mergeReferencedTables,
  parseDroppedTablePayload,
  qualifyRemoteTable,
  quotaBySource,
  sqlSourcesFrom,
  type ScopeCandidate,
} from '../agentScope';

const SORDER = { id: 'db_sorder', name: 'SORDER', type: 'mysql', status: 'active' };
const PG_MAIN = { id: 'db_pg', name: 'MAIN', type: 'postgresql', status: 'active' };
const BROKEN_DB = { id: 'db_broken', name: 'BROKEN', type: 'mysql', status: 'error' };

function makeDataTransfer(entries: Record<string, string>): DataTransfer {
  return {
    types: Object.keys(entries),
    getData: (type: string) => entries[type] ?? '',
  } as unknown as DataTransfer;
}

describe('agentScope (full-scope & table referencing)', () => {
  it('builds deduplicated attach_databases for all active connections', () => {
    const result = buildAllAttachDatabases([SORDER, PG_MAIN, BROKEN_DB], [
      { alias: 'mysql_sorder', connectionId: 'db_sorder' },
      { alias: 'sqlite_extra', connectionId: 'db_extra' },
    ]);
    expect(result).toEqual([
      { alias: 'mysql_sorder', connection_id: 'db_sorder' },
      { alias: 'postgresql_main', connection_id: 'db_pg' },
      { alias: 'sqlite_extra', connection_id: 'db_extra' },
    ]);
  });

  it('keeps three-part names untouched (PostgreSQL schemas)', () => {
    expect(qualifyRemoteTable('pg_main', 'public.orders')).toBe('pg_main.public.orders');
    expect(qualifyRemoteTable('pg_main', 'pg_main.public.orders')).toBe('pg_main.public.orders');
  });

  it('converts local and external candidates to AgentReferencedTable', () => {
    const localCand: ScopeCandidate = {
      ref: 'trial_balance',
      display: 'trial_balance',
      sourceId: 'local',
      sourceLabel: '本地 DuckDB',
      kind: 'local',
    };
    expect(candidateToReferencedTable(localCand, [SORDER])).toEqual({
      ref: 'trial_balance',
      display: 'trial_balance',
      source: 'local',
    });

    const remoteCand: ScopeCandidate = {
      ref: 'mysql_sorder.crm_order',
      display: 'crm_order',
      sourceId: 'db_sorder',
      sourceLabel: 'SORDER',
      kind: 'connection',
      dbType: 'mysql',
      alias: 'mysql_sorder',
    };
    expect(candidateToReferencedTable(remoteCand, [SORDER])).toEqual({
      ref: 'mysql_sorder.crm_order',
      display: 'crm_order',
      source: 'external',
      connection_id: 'db_sorder',
      connection_name: 'SORDER',
      db_type: 'mysql',
      alias: 'mysql_sorder',
      schema: undefined,
    });
  });

  it('merges and deduplicates referenced tables by ref', () => {
    const merged = mergeReferencedTables(
      [{ ref: 'orders', display: 'orders', source: 'local' }],
      [
        { ref: 'orders', display: 'orders', source: 'local' },
        { ref: 'mysql_sorder.crm_order', display: 'crm_order', source: 'external', connection_id: 'db_sorder' },
      ],
    );
    expect(merged).toHaveLength(2);
    expect(merged.map((t) => t.ref)).toEqual(['orders', 'mysql_sorder.crm_order']);
  });

  it('parses custom MIME JSON and falls back gracefully to text/plain on drop', () => {
    const customDt = makeDataTransfer({
      [DUCKQUERY_TABLE_DRAG_MIME]: JSON.stringify({
        ref: 'mysql_sorder.crm_order',
        display: 'crm_order',
        source: 'external',
        connection_id: 'db_sorder',
        connection_name: 'SORDER',
        db_type: 'mysql',
        alias: 'mysql_sorder',
      }),
    });
    expect(parseDroppedTablePayload(customDt, [SORDER])).toEqual({
      ref: 'mysql_sorder.crm_order',
      display: 'crm_order',
      source: 'external',
      connection_id: 'db_sorder',
      connection_name: 'SORDER',
      db_type: 'mysql',
      alias: 'mysql_sorder',
    });

    const plainLocalDt = makeDataTransfer({ 'text/plain': 'trial_balance' });
    expect(parseDroppedTablePayload(plainLocalDt, [SORDER])).toEqual({
      ref: 'trial_balance',
      display: 'trial_balance',
      source: 'local',
    });

    const plainExternalDt = makeDataTransfer({ 'text/plain': 'mysql_sorder.crm_order' });
    expect(parseDroppedTablePayload(plainExternalDt, [SORDER])).toMatchObject({
      ref: 'mysql_sorder.crm_order',
      display: 'crm_order',
      source: 'external',
      connection_id: 'db_sorder',
      alias: 'mysql_sorder',
    });

    const multilineDt = makeDataTransfer({ 'text/plain': 'SELECT *\nFROM orders' });
    expect(parseDroppedTablePayload(multilineDt, [SORDER])).toBeNull();
  });
});

describe('sqlSourcesFrom', () => {
  it('flags a cross-source query (local × remote)', () => {
    const sql = 'SELECT * FROM agent_eval_orders o JOIN mysql_sorder.store_order.crm_order m ON 1=1';
    expect(sqlSourcesFrom(sql, ['mysql_sorder'])).toEqual(['本地 DuckDB', 'mysql_sorder']);
  });

  it('flags a remote-only query without claiming local', () => {
    const sql = 'SELECT count(*) FROM mysql_sorder.store_order.crm_order';
    expect(sqlSourcesFrom(sql, ['mysql_sorder'])).toEqual(['mysql_sorder']);
  });

  it('local-only query lists just the local source', () => {
    expect(sqlSourcesFrom('SELECT * FROM orders', ['mysql_sorder'])).toEqual(['本地 DuckDB']);
  });
});

describe('mention 候选配额', () => {
  const cand = (sourceId: string, n: number): ScopeCandidate[] =>
    Array.from({ length: n }, (_, i) => ({
      ref: `${sourceId}.t${i}`,
      display: `t${i}`,
      sourceId,
      sourceLabel: sourceId,
      kind: sourceId === 'local' ? 'local' : 'connection',
    }));

  it('按来源配额，表多的来源不再吃光名额把别的来源挤没', () => {
    const all = [...cand('local', 53), ...cand('db', 10)];
    const { items, overflow } = quotaBySource(all, 8);
    expect(items.filter((c) => c.sourceId === 'local')).toHaveLength(8);
    expect(items.filter((c) => c.sourceId === 'db')).toHaveLength(8);
    expect(overflow).toEqual({ local: 45, db: 2 });
  });
});
