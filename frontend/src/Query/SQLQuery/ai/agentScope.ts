/**
 * AI 对话表引用与多数据源辅助工具。
 *
 * 已移除旧的「问数范围」限制模型：对话默认可访问本地 DuckDB 与全部已配置外部数据源；
 * 左侧拖拽表、右键「引用到 AI 对话」、以及输入框 `@` 选表统一生成 `AgentReferencedTable`
 * 芯片，仅作为重点参考提示（focus hint），不限制其他数据源的访问。
 */

import {
  getDuckDBTables,
  listConnectionTablesFlat,
  type AgentReferencedTable,
} from '@/api';
import { generateDatabaseAlias } from '@/utils/sqlUtils';
import { DUCKQUERY_TABLE_DRAG_MIME } from './agentChatBus';

export const LOCAL_SOURCE_ID = 'local';

export interface ConnectionLite {
  id: string;
  name: string;
  type: string;
  status?: string;
}

export interface ScopeCandidate {
  /** 插入对话与发给后端的引用名（本地裸表名 / 远端 alias.table 或 alias.schema.table） */
  ref: string;
  /** 列表里展示的短名 */
  display: string;
  sourceId: string;
  sourceLabel: string;
  kind: 'local' | 'connection';
  dbType?: string;
  alias?: string;
  schema?: string;
  rowCount?: number;
}

/** 把远端表名拼成带别名的限定名；已带别名前缀的原样返回。 */
export function qualifyRemoteTable(alias: string, rawName: string): string {
  const name = (rawName || '').trim();
  if (!name) return '';
  if (!alias) return name;
  return name.toLowerCase().startsWith(`${alias.toLowerCase()}.`) ? name : `${alias}.${name}`;
}

/** 根据全部可用连接与可选附加列表生成去重后的 attach_databases 载荷。 */
export function buildAllAttachDatabases(
  connections: ConnectionLite[],
  extraAttach?: { alias: string; connectionId: string }[],
): { alias: string; connection_id: string }[] {
  const byConnId = new Map<string, { alias: string; connection_id: string }>();

  for (const conn of connections) {
    if (!conn?.id) continue;
    // 排除明确报错/停用之外的连接，或当 status 未提供时默认纳入
    if (conn.status === 'error') continue;
    const alias = generateDatabaseAlias({
      id: conn.id,
      name: conn.name,
      type: conn.type,
    } as never);
    if (!alias) continue;
    byConnId.set(conn.id, { alias, connection_id: conn.id });
  }

  for (const item of extraAttach ?? []) {
    if (!item?.connectionId || !item?.alias) continue;
    if (!byConnId.has(item.connectionId)) {
      byConnId.set(item.connectionId, {
        alias: item.alias,
        connection_id: item.connectionId,
      });
    }
  }

  return Array.from(byConnId.values());
}

/**
 * `@` 选表候选：本地表 + 各连接的表（限定名）。单个连接失败不影响其余来源。
 * 远端表清单直接来自连接自身的元数据接口——只读结构，不加载任何数据行。
 */
export async function loadScopeCandidates(
  connections: ConnectionLite[],
): Promise<ScopeCandidate[]> {
  const out: ScopeCandidate[] = [];
  const localPromise = getDuckDBTables()
    .then((tables) =>
      tables.map<ScopeCandidate>((t) => ({
        ref: t.name,
        display: t.name,
        sourceId: LOCAL_SOURCE_ID,
        sourceLabel: '本地 DuckDB',
        kind: 'local',
        rowCount: (t as { row_count?: number }).row_count,
      })),
    )
    .catch(() => [] as ScopeCandidate[]);

  const remotePromises = connections.map((conn) => {
    const alias = generateDatabaseAlias({
      id: conn.id,
      name: conn.name,
      type: conn.type,
    } as never);
    return listConnectionTablesFlat(conn.id)
      .then((tables) =>
        tables.map<ScopeCandidate>((t) => {
          const parts = t.name.split('.');
          const schema = parts.length >= 2 ? parts[0] : undefined;
          return {
            ref: qualifyRemoteTable(alias, t.name),
            display: t.name,
            sourceId: conn.id,
            sourceLabel: conn.name,
            kind: 'connection',
            dbType: conn.type,
            alias,
            schema,
            rowCount: t.row_count,
          };
        }),
      )
      .catch(() => [] as ScopeCandidate[]);
  });

  const groups = await Promise.all([localPromise, ...remotePromises]);
  for (const g of groups) out.push(...g);
  return out;
}

/** 将 `@` 候选转换为统一的 AgentReferencedTable。 */
export function candidateToReferencedTable(
  cand: ScopeCandidate,
  connections: ConnectionLite[],
): AgentReferencedTable {
  if (cand.kind === 'local') {
    return {
      ref: cand.ref,
      display: cand.display || cand.ref,
      source: 'local',
    };
  }
  const conn = connections.find((c) => c.id === cand.sourceId);
  const alias =
    cand.alias ||
    (conn
      ? generateDatabaseAlias({ id: conn.id, name: conn.name, type: conn.type } as never)
      : undefined);
  return {
    ref: cand.ref,
    display: cand.display || cand.ref,
    source: 'external',
    connection_id: cand.sourceId,
    connection_name: conn?.name || cand.sourceLabel,
    db_type: cand.dbType || conn?.type,
    alias,
    schema: cand.schema,
  };
}

/** 按 ref 去重合并引用表列表（后者同 ref 时补全元数据）。 */
export function mergeReferencedTables(
  existing: AgentReferencedTable[],
  incoming: AgentReferencedTable[],
): AgentReferencedTable[] {
  if (!incoming.length) return existing;
  const map = new Map<string, AgentReferencedTable>();
  for (const item of existing) {
    const key = item.ref.trim();
    if (key) map.set(key, { ...item, ref: key });
  }
  for (const item of incoming) {
    const key = item.ref.trim();
    if (!key) continue;
    const prev = map.get(key);
    map.set(key, prev ? { ...prev, ...item, ref: key } : { ...item, ref: key });
  }
  return Array.from(map.values());
}

/** 从拖拽事件 DataTransfer 中解析引用表载荷（优先自定义 MIME，退回 text/plain）。 */
export function parseDroppedTablePayload(
  dataTransfer: DataTransfer | null | undefined,
  connections: ConnectionLite[] = [],
): AgentReferencedTable | null {
  if (!dataTransfer) return null;

  const customRaw = dataTransfer.getData(DUCKQUERY_TABLE_DRAG_MIME);
  if (customRaw) {
    try {
      const parsed = JSON.parse(customRaw) as Record<string, unknown>;
      const ref = typeof parsed.ref === 'string' ? parsed.ref.trim() : '';
      if (ref) {
        const source = parsed.source === 'external' ? 'external' : 'local';
        const connectionId =
          typeof parsed.connection_id === 'string'
            ? parsed.connection_id
            : typeof parsed.connectionId === 'string'
              ? parsed.connectionId
              : undefined;
        const connectionName =
          typeof parsed.connection_name === 'string'
            ? parsed.connection_name
            : typeof parsed.connectionName === 'string'
              ? parsed.connectionName
              : undefined;
        const dbType =
          typeof parsed.db_type === 'string'
            ? parsed.db_type
            : typeof parsed.dbType === 'string'
              ? parsed.dbType
              : undefined;
        return {
          ref,
          display: typeof parsed.display === 'string' && parsed.display.trim() ? parsed.display.trim() : ref,
          source,
          ...(connectionId ? { connection_id: connectionId } : {}),
          ...(connectionName ? { connection_name: connectionName } : {}),
          ...(dbType ? { db_type: dbType } : {}),
          ...(typeof parsed.alias === 'string' && parsed.alias ? { alias: parsed.alias } : {}),
          ...(typeof parsed.schema === 'string' && parsed.schema ? { schema: parsed.schema } : {}),
        };
      }
    } catch {
      // Fall through to text/plain
    }
  }

  const plain = dataTransfer.getData('text/plain')?.trim();
  if (!plain) return null;

  // 如果 text/plain 是多行文本或带空格的长句，不误识别为表名
  if (plain.includes('\n') || plain.length > 200) return null;

  const dotIdx = plain.indexOf('.');
  if (dotIdx > 0) {
    const maybeAlias = plain.slice(0, dotIdx);
    const matchedConn = connections.find((conn) => {
      const alias = generateDatabaseAlias({
        id: conn.id,
        name: conn.name,
        type: conn.type,
      } as never);
      return alias.toLowerCase() === maybeAlias.toLowerCase();
    });
    if (matchedConn) {
      const rest = plain.slice(dotIdx + 1);
      const restParts = rest.split('.');
      return {
        ref: plain,
        display: rest || plain,
        source: 'external',
        connection_id: matchedConn.id,
        connection_name: matchedConn.name,
        db_type: matchedConn.type,
        alias: maybeAlias,
        ...(restParts.length >= 2 ? { schema: restParts[0] } : {}),
      };
    }
  }

  return {
    ref: plain,
    display: plain,
    source: 'local',
  };
}

/**
 * 从最终 SQL 里推断这条查询碰了哪些数据源（用于「跨源查询」徽标）。
 * 只按限定名前缀识别：出现 `alias.` 前缀记为该别名，出现裸表名记为本地。
 */
export function sqlSourcesFrom(sql: string, aliases: string[]): string[] {
  const text = sql || '';
  const found: string[] = [];
  for (const alias of aliases) {
    const re = new RegExp(`(^|[^\\w.])${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`, 'i');
    if (re.test(text)) found.push(alias);
  }
  const stripped = aliases.reduce(
    (acc, a) => acc.replace(new RegExp(`\\b${a}\\.[\\w".]+`, 'gi'), ' '),
    text,
  );
  if (/\b(from|join)\s+["\w]/i.test(stripped)) found.unshift('本地 DuckDB');
  return found;
}

/**
 * `@` 候选按来源配额取前 N 条，避免本机表数量较多时挤占远端库展示名额。
 */
export function quotaBySource(
  candidates: ScopeCandidate[],
  perSource: number,
): { items: ScopeCandidate[]; overflow: Record<string, number> } {
  const seen: Record<string, number> = {};
  const overflow: Record<string, number> = {};
  const items: ScopeCandidate[] = [];
  for (const c of candidates) {
    const n = seen[c.sourceId] || 0;
    if (n < perSource) {
      items.push(c);
      seen[c.sourceId] = n + 1;
    } else {
      overflow[c.sourceId] = (overflow[c.sourceId] || 0) + 1;
    }
  }
  return { items, overflow };
}
