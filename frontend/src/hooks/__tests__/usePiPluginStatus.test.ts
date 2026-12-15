import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mocks = vi.hoisted(() => ({
  getPiPluginStatus: vi.fn(),
  getPiInstallProgress: vi.fn(),
  installPiPlugin: vi.fn(),
  importPiPluginArchive: vi.fn(),
  verifyPiPlugin: vi.fn(),
  uninstallPiPlugin: vi.fn(),
}));

vi.mock('@/api', () => ({
  getPiPluginStatus: mocks.getPiPluginStatus,
  getPiInstallProgress: mocks.getPiInstallProgress,
  installPiPlugin: mocks.installPiPlugin,
  importPiPluginArchive: mocks.importPiPluginArchive,
  verifyPiPlugin: mocks.verifyPiPlugin,
  uninstallPiPlugin: mocks.uninstallPiPlugin,
}));

import { usePiPluginStatus } from '../usePiPluginStatus';

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
}

describe('usePiPluginStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPiPluginStatus.mockResolvedValue({
      installed: false,
      version: null,
      expected_version: '0.5.0',
      binary_path: null,
      sha256_ok: false,
      running: false,
      engine_active: false,
      last_verified_at: null,
      error: null,
    });
    mocks.getPiInstallProgress.mockResolvedValue({
      status: 'idle',
      progress_pct: 0,
      bytes_done: 0,
      bytes_total: 0,
      message: null,
    });
  });

  it('loads Pi plugin status and idle install progress', async () => {
    const { result } = renderHook(() => usePiPluginStatus(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.status?.installed).toBe(false);
    expect(result.current.status?.expected_version).toBe('0.5.0');
    expect(result.current.isDownloadingOrVerifying).toBe(false);
  });

  it('starts installation and enters downloading state', async () => {
    mocks.installPiPlugin.mockResolvedValue({ task_id: 'task-1', status: 'downloading' });
    mocks.getPiInstallProgress
      .mockResolvedValueOnce({
        status: 'idle',
        progress_pct: 0,
        bytes_done: 0,
        bytes_total: 0,
        message: null,
      })
      .mockResolvedValue({
        status: 'downloading',
        progress_pct: 42,
        bytes_done: 4200,
        bytes_total: 10000,
        message: 'Downloading pi.zip',
      });

    const { result } = renderHook(() => usePiPluginStatus(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => {
      await result.current.install({ source_url: 'https://intranet.local/pi.zip' });
    });

    expect(mocks.installPiPlugin).toHaveBeenCalledWith({
      source_url: 'https://intranet.local/pi.zip',
    });
    await waitFor(() => expect(result.current.isDownloadingOrVerifying).toBe(true));
  });

  it('imports offline archive and invalidates status query', async () => {
    const importedStatus = {
      installed: true,
      version: '0.5.0',
      expected_version: '0.5.0',
      binary_path: '/plugins/pi/bin/pi',
      sha256_ok: true,
      running: false,
      engine_active: false,
      last_verified_at: null,
      error: null,
    };
    mocks.importPiPluginArchive.mockResolvedValue(importedStatus);

    const { result } = renderHook(() => usePiPluginStatus(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    mocks.getPiPluginStatus.mockResolvedValue(importedStatus);
    const file = new File(['zip-bytes'], 'pi-windows-x64.zip', { type: 'application/zip' });

    await act(async () => {
      await result.current.importArchive({ file, expectedSha256: 'abc123' });
    });

    expect(mocks.importPiPluginArchive).toHaveBeenCalledWith(file, 'abc123');
    await waitFor(() => expect(result.current.status?.installed).toBe(true));
  });

  it('verifies plugin and stores verifyResult', async () => {
    mocks.verifyPiPlugin.mockResolvedValue({
      binary_ok: true,
      version: '0.5.0',
      model_tool_call_ok: true,
      latency_ms: 312,
      diagnostic: 'OK',
    });

    const { result } = renderHook(() => usePiPluginStatus(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => {
      await result.current.verify();
    });

    expect(mocks.verifyPiPlugin).toHaveBeenCalledOnce();
    await waitFor(() => {
      expect(result.current.verifyResult?.model_tool_call_ok).toBe(true);
      expect(result.current.verifyResult?.latency_ms).toBe(312);
    });
  });

  it('uninstalls plugin and resets verifyResult', async () => {
    mocks.verifyPiPlugin.mockResolvedValue({
      binary_ok: true,
      version: '0.5.0',
      model_tool_call_ok: true,
      latency_ms: 200,
      diagnostic: 'OK',
    });
    mocks.uninstallPiPlugin.mockResolvedValue({ uninstalled: true, kept_sessions: true });

    const { result } = renderHook(() => usePiPluginStatus(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => {
      await result.current.verify();
    });
    await waitFor(() => expect(result.current.verifyResult).not.toBeNull());

    await act(async () => {
      await result.current.uninstall(true);
    });

    expect(mocks.uninstallPiPlugin).toHaveBeenCalledWith(true);
    await waitFor(() => expect(result.current.verifyResult).toBeNull());
  });
});
