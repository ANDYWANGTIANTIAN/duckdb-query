import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

const { mocks, piHookState } = vi.hoisted(() => ({
  mocks: {
    getAiSettings: vi.fn(),
    saveAiSettings: vi.fn(),
    testProvider: vi.fn(),
    install: vi.fn(),
    importArchive: vi.fn(),
    verify: vi.fn(),
    uninstall: vi.fn(),
    refetch: vi.fn(),
  },
  piHookState: {
    current: {
      status: {
        installed: false,
        version: null as string | null,
        expected_version: '0.5.0' as string | null,
        binary_path: null as string | null,
        sha256_ok: false,
        running: false,
        engine_active: false,
        last_verified_at: null as string | null,
        error: null as string | null,
      },
      progress: {
        status: 'idle' as 'idle' | 'downloading' | 'verifying' | 'ready' | 'error',
        progress_pct: 0,
        bytes_done: 0,
        bytes_total: 0,
        message: null as string | null,
      },
      isLoading: false,
      isError: false,
      isDownloadingOrVerifying: false,
      isInstalling: false,
      isImporting: false,
      isVerifying: false,
      isUninstalling: false,
      verifyResult: null as {
        binary_ok: boolean;
        version: string | null;
        model_tool_call_ok: boolean;
        latency_ms: number | null;
        diagnostic: string;
      } | null,
    },
  },
}));

vi.mock('@/api', () => ({
  getAiSettings: mocks.getAiSettings,
  saveAiSettings: mocks.saveAiSettings,
  testProvider: mocks.testProvider,
}));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock('@/hooks/usePiPluginStatus', () => ({
  usePiPluginStatus: () => ({
    ...piHookState.current,
    install: mocks.install,
    importArchive: mocks.importArchive,
    verify: mocks.verify,
    uninstall: mocks.uninstall,
    refetch: mocks.refetch,
  }),
}));
vi.mock('@/utils/toastHelpers', () => ({
  showSuccessToast: vi.fn(),
  showErrorToast: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, defaultValue?: unknown, opts?: Record<string, unknown>) => {
      let text = typeof defaultValue === 'string' ? defaultValue : key;
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          text = text.replace(`{{${k}}}`, String(v));
        }
      }
      return text;
    },
  }),
}));

import { AISettings } from '../AISettings';

const baseSettings = () => ({
  enabled: true,
  default_provider: 'p1',
  engine: 'builtin' as const,
  pi_plugin_source_url: null as string | null,
  providers: [
    {
      id: 'p1',
      name: 'Intranet Qwen',
      type: 'openai_compatible' as const,
      base_url: 'http://10.0.0.10:8000/v1',
      api_key: '****',
      models: ['qwen2.5-72b'],
      enabled: true,
    },
  ],
  features: {},
});

describe('AISettings Pi Advanced Agent Engine panel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAiSettings.mockResolvedValue(baseSettings());
    mocks.saveAiSettings.mockResolvedValue(undefined);
    piHookState.current = {
      status: {
        installed: false,
        version: null,
        expected_version: '0.5.0',
        binary_path: null,
        sha256_ok: false,
        running: false,
        engine_active: false,
        last_verified_at: null,
        error: null,
      },
      progress: {
        status: 'idle',
        progress_pct: 0,
        bytes_done: 0,
        bytes_total: 0,
        message: null,
      },
      isLoading: false,
      isError: false,
      isDownloadingOrVerifying: false,
      isInstalling: false,
      isImporting: false,
      isVerifying: false,
      isUninstalling: false,
      verifyResult: null,
    };
  });

  it('disables Pi engine radio when plugin is not installed and triggers online install with mirror URL', async () => {
    mocks.install.mockResolvedValue({ task_id: 't1', status: 'downloading' });
    render(<AISettings />);

    await screen.findByText('高级 Agent 引擎（Pi）');
    expect(screen.getByText('未安装')).toBeInTheDocument();

    const piRadio = screen.getByRole('radio', { name: /Pi 高级分析引擎/ });
    expect(piRadio).toBeDisabled();

    // Open intranet mirror config and enter custom URL
    fireEvent.click(screen.getByRole('button', { name: /配置内网下载地址/ }));
    const mirrorInput = screen.getByPlaceholderText(
      'https://intranet.example.com/packages/pi-windows-x64.zip',
    );
    fireEvent.change(mirrorInput, { target: { value: 'https://mirror.corp/pi.zip' } });

    fireEvent.click(screen.getByRole('button', { name: /一键下载安装/ }));

    await waitFor(() =>
      expect(mocks.install).toHaveBeenCalledWith({
        source_url: 'https://mirror.corp/pi.zip',
        expected_sha256: undefined,
      }),
    );
  });

  it('shows download progress bar while downloading', async () => {
    piHookState.current.isDownloadingOrVerifying = true;
    piHookState.current.isInstalling = true;
    piHookState.current.progress = {
      status: 'downloading',
      progress_pct: 65,
      bytes_done: 65 * 1024 * 1024,
      bytes_total: 100 * 1024 * 1024,
      message: 'Downloading pi-windows-x64.zip',
    };

    render(<AISettings />);

    await screen.findByText('下载中');
    expect(screen.getByText('Downloading pi-windows-x64.zip')).toBeInTheDocument();
    expect(screen.getByText('65.0 MB / 100.0 MB')).toBeInTheDocument();
  });

  it('allows switching engine to Pi, running Tool Calling probe, and uninstalling when ready', async () => {
    piHookState.current.status = {
      installed: true,
      version: '0.5.0',
      expected_version: '0.5.0',
      binary_path: '/plugins/pi/bin/pi',
      sha256_ok: true,
      running: true,
      engine_active: true,
      last_verified_at: '2026-12-15T02:00:00Z',
      error: null,
    };
    piHookState.current.verifyResult = {
      binary_ok: true,
      version: '0.5.0',
      model_tool_call_ok: true,
      latency_ms: 245,
      diagnostic: 'Tool calling probe succeeded',
    };
    mocks.verify.mockResolvedValue(piHookState.current.verifyResult);
    mocks.uninstall.mockResolvedValue({ uninstalled: true, kept_sessions: true });

    render(<AISettings />);

    await screen.findByText('已就绪');
    expect(screen.getByText('SHA-256 校验通过')).toBeInTheDocument();
    expect(screen.getByText('耗时 245 ms')).toBeInTheDocument();

    const piRadio = screen.getByRole('radio', { name: /Pi 高级分析引擎/ });
    expect(piRadio).not.toBeDisabled();
    fireEvent.click(piRadio);
    expect(piRadio).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByRole('button', { name: /测试模型工具调用/ }));
    await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: /卸载插件/ }));
    await waitFor(() => expect(mocks.uninstall).toHaveBeenCalledWith(true));
  });

  it('imports offline .zip archive via hidden file input', async () => {
    mocks.importArchive.mockResolvedValue({
      installed: true,
      version: '0.5.0',
      expected_version: '0.5.0',
      binary_path: '/plugins/pi/bin/pi',
      sha256_ok: true,
      running: false,
      engine_active: false,
      last_verified_at: null,
      error: null,
    });

    render(<AISettings />);
    await screen.findByText('高级 Agent 引擎（Pi）');

    const fileInput = screen.getByLabelText('导入离线安装包 (.zip / .tar.gz)');
    const zipFile = new File(['dummy'], 'pi-windows-x64.zip', { type: 'application/zip' });
    fireEvent.change(fileInput, { target: { files: [zipFile] } });

    await waitFor(() =>
      expect(mocks.importArchive).toHaveBeenCalledWith({
        file: zipFile,
        expectedSha256: undefined,
      }),
    );
  });
});
