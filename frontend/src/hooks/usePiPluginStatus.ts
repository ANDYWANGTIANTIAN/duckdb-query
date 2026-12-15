import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getPiInstallProgress,
  getPiPluginStatus,
  importPiPluginArchive,
  installPiPlugin,
  uninstallPiPlugin,
  verifyPiPlugin,
  type PiInstallPayload,
  type PiInstallProgress,
  type PiPluginStatus,
  type PiVerifyResult,
} from '@/api';

export const PI_PLUGIN_STATUS_QUERY_KEY = ['ai-pi-plugin-status'] as const;
export const PI_INSTALL_PROGRESS_QUERY_KEY = ['ai-pi-install-progress'] as const;

export interface ImportPiArchiveVars {
  file: File;
  expectedSha256?: string;
}

export function usePiPluginStatus() {
  const queryClient = useQueryClient();
  const [installActive, setInstallActive] = React.useState(false);
  const prevPhaseRef = React.useRef<PiInstallProgress['status'] | undefined>(undefined);

  const statusQuery = useQuery<PiPluginStatus>({
    queryKey: PI_PLUGIN_STATUS_QUERY_KEY,
    queryFn: getPiPluginStatus,
    staleTime: 30_000,
    retry: false,
  });

  const progressQuery = useQuery<PiInstallProgress>({
    queryKey: PI_INSTALL_PROGRESS_QUERY_KEY,
    queryFn: getPiInstallProgress,
    retry: false,
    refetchInterval: (query) => {
      const phase = query.state.data?.status;
      if (installActive || phase === 'downloading' || phase === 'verifying') {
        return 1000;
      }
      return false;
    },
  });

  const progressPhase = progressQuery.data?.status;

  React.useEffect(() => {
    const prev = prevPhaseRef.current;
    prevPhaseRef.current = progressPhase;
    if (progressPhase === 'downloading' || progressPhase === 'verifying') {
      if (!installActive) setInstallActive(true);
      return;
    }
    if (
      (prev === 'downloading' || prev === 'verifying' || installActive) &&
      (progressPhase === 'ready' || progressPhase === 'error' || progressPhase === 'idle')
    ) {
      if (installActive) setInstallActive(false);
      queryClient.invalidateQueries({ queryKey: PI_PLUGIN_STATUS_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ['ai-settings'] });
    }
  }, [progressPhase, installActive, queryClient]);

  const installMutation = useMutation({
    mutationFn: (payload?: PiInstallPayload) => installPiPlugin(payload),
    onSuccess: () => {
      setInstallActive(true);
      queryClient.invalidateQueries({ queryKey: PI_INSTALL_PROGRESS_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: PI_PLUGIN_STATUS_QUERY_KEY });
    },
  });

  const importMutation = useMutation({
    mutationFn: ({ file, expectedSha256 }: ImportPiArchiveVars) =>
      importPiPluginArchive(file, expectedSha256),
    onSuccess: () => {
      setInstallActive(false);
      queryClient.invalidateQueries({ queryKey: PI_PLUGIN_STATUS_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: PI_INSTALL_PROGRESS_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ['ai-settings'] });
    },
  });

  const verifyMutation = useMutation<PiVerifyResult, Error, void>({
    mutationFn: () => verifyPiPlugin(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: PI_PLUGIN_STATUS_QUERY_KEY });
    },
  });

  const uninstallMutation = useMutation({
    mutationFn: (keepSessions?: boolean) => uninstallPiPlugin(keepSessions),
    onSuccess: () => {
      setInstallActive(false);
      verifyMutation.reset();
      queryClient.invalidateQueries({ queryKey: PI_PLUGIN_STATUS_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: PI_INSTALL_PROGRESS_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ['ai-settings'] });
    },
  });

  const isDownloadingOrVerifying =
    installActive ||
    progressPhase === 'downloading' ||
    progressPhase === 'verifying';

  return {
    status: statusQuery.data,
    progress: progressQuery.data,
    isLoading: statusQuery.isLoading,
    isError: statusQuery.isError,
    isDownloadingOrVerifying,
    isInstalling: installMutation.isPending || isDownloadingOrVerifying,
    isImporting: importMutation.isPending,
    isVerifying: verifyMutation.isPending,
    isUninstalling: uninstallMutation.isPending,
    verifyResult: verifyMutation.data ?? null,
    install: installMutation.mutateAsync,
    importArchive: importMutation.mutateAsync,
    verify: verifyMutation.mutateAsync,
    uninstall: uninstallMutation.mutateAsync,
    refetch: statusQuery.refetch,
  };
}
