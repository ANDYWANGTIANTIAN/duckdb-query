import { useQuery, type QueryClient } from '@tanstack/react-query';
import {
  getDuckDBTableOverview,
  getExternalTableOverview,
  type TableOverview,
} from '@/api';
import type { SelectedTable } from '@/types/SelectedTable';
import { getTableName, normalizeSelectedTable } from '@/utils/tableUtils';

export const TABLE_OVERVIEW_QUERY_KEY = ['table-overview'] as const;
export const TABLE_OVERVIEW_STALE_TIME_MS = 5 * 60 * 1000;

export function buildTableOverviewQueryKey(table: SelectedTable) {
  const normalized = normalizeSelectedTable(table);
  const tableName = getTableName(table);
  const isExternal = normalized.source === 'external';
  return [
    ...TABLE_OVERVIEW_QUERY_KEY,
    tableName,
    isExternal ? normalized.connection?.id : 'duckdb',
    normalized.schema,
  ] as const;
}

export async function fetchTableOverviewQueryFn(table: SelectedTable): Promise<TableOverview> {
  const normalized = normalizeSelectedTable(table);
  const tableName = getTableName(table);
  if (normalized.source === 'external' && normalized.connection?.id) {
    return getExternalTableOverview(
      normalized.connection.id,
      tableName,
      normalized.schema
    );
  }
  return getDuckDBTableOverview(tableName);
}

export function useTableOverview(table: SelectedTable | null) {
  const normalized = table ? normalizeSelectedTable(table) : null;
  const tableName = table ? getTableName(table) : null;
  const queryKey = table
    ? buildTableOverviewQueryKey(table)
    : ([...TABLE_OVERVIEW_QUERY_KEY, null, null, null] as const);

  const query = useQuery({
    queryKey,
    queryFn: async () => {
      if (!table) {
        throw new Error('No table selected');
      }
      return fetchTableOverviewQueryFn(table);
    },
    enabled: Boolean(normalized && tableName),
    staleTime: TABLE_OVERVIEW_STALE_TIME_MS,
    gcTime: 10 * 60 * 1000,
    retry: false,
  });

  return {
    overview: query.data ?? null,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error as Error | null,
    refetch: query.refetch,
  };
}

export function invalidateTableOverview(
  queryClient: QueryClient,
  tableName?: string
) {
  if (tableName) {
    return queryClient.invalidateQueries({
      queryKey: [...TABLE_OVERVIEW_QUERY_KEY, tableName],
    });
  }
  return queryClient.invalidateQueries({
    queryKey: TABLE_OVERVIEW_QUERY_KEY,
  });
}
