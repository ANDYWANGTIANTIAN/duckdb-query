import { SettingsSectionHeader } from "./SettingsSectionHeader";
/**
 * AI / 模型 设置
 *
 * 维护多供应商（云端 / 本地 Ollama / 通用 OpenAI 兼容），密钥仅存服务端、写时上传、读时掩码。
 * 总开关默认关闭。
 */

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import {
  Sparkles,
  Plus,
  Trash2,
  Plug,
  Loader2,
  ChevronDown,
  Cpu,
  Download,
  Upload,
  Globe,
  CheckCircle2,
  AlertCircle,
  ShieldCheck,
  Wrench,
} from 'lucide-react';

import {
  Card,
  CardContent,
} from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { showSuccessToast, showErrorToast } from '@/utils/toastHelpers';
import { EmptyState } from '@/components/EmptyState';
import { cn } from '@/lib/utils';
import { useQueryClient } from '@tanstack/react-query';
import { usePiPluginStatus } from '@/hooks/usePiPluginStatus';
import {
  getAiSettings,
  saveAiSettings,
  testProvider,
  type AiEngineType,
  type AiSettings,
  type AiProvider,
  type AiProviderType,
} from '@/api';

const PROVIDER_TYPES: { value: AiProviderType; label: string }[] = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'ollama', label: 'Ollama (本地)' },
  { value: 'openai_compatible', label: 'OpenAI 兼容' },
  { value: 'anthropic_compatible', label: 'Anthropic 兼容' },
];

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AISettings() {
  const { t } = useTranslation();
  const [settings, setSettings] = React.useState<AiSettings | null>(null);
  const [maskedKeys, setMaskedKeys] = React.useState<Record<string, string>>({});
  const [saving, setSaving] = React.useState(false);
  const [testingId, setTestingId] = React.useState<string | null>(null);
  const [expandedId, setExpandedId] = React.useState<string | null>(null);
  const [showMirrorConfig, setShowMirrorConfig] = React.useState(false);
  const [expectedSha256, setExpectedSha256] = React.useState('');
  const archiveInputRef = React.useRef<HTMLInputElement | null>(null);
  const queryClient = useQueryClient();
  const piPlugin = usePiPluginStatus();

  // 读取后：把可编辑 api_key 清空（留空=不变），掩码值另存用于占位提示
  const applyLoaded = React.useCallback((fresh: AiSettings) => {
    setMaskedKeys(Object.fromEntries(fresh.providers.map((p) => [p.id, p.api_key || ''])));
    setSettings({ ...fresh, providers: fresh.providers.map((p) => ({ ...p, api_key: '' })) });
  }, []);

  React.useEffect(() => {
    getAiSettings()
      .then(applyLoaded)
      .catch((e) => showErrorToast(t, e as Error, t('settings.ai.loadFailed', '获取 AI 设置失败')));
    // 仅挂载时加载一次。带上 t/applyLoaded 会因其 identity 变化重新拉取，
    // 把用户未保存的开关改动覆盖回服务端旧值（表现为"开了又自动关"）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!settings) return null;
  const s = settings;

  const update = (patch: Partial<AiSettings>) =>
    setSettings((prev) => (prev ? { ...prev, ...patch } : prev));
  const updateProvider = (id: string, patch: Partial<AiProvider>) =>
    update({ providers: s.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)) });

  const addProvider = () => {
    const id = `prov-${Date.now()}`;
    update({
      providers: [
        ...s.providers,
        { id, name: '', type: 'openai', base_url: null, api_key: '', models: [], enabled: true },
      ],
    });
    setExpandedId(id); // 新增后自动展开编辑
  };

  const removeProvider = (id: string) =>
    update({
      providers: s.providers.filter((p) => p.id !== id),
      default_provider: s.default_provider === id ? null : s.default_provider,
    });

  const handleSave = async () => {
    setSaving(true);
    try {
      await saveAiSettings(s);
      showSuccessToast(t, undefined, t('settings.ai.saved', 'AI 设置已保存'));
      applyLoaded(await getAiSettings());
      // 让查询工作台的 useAiStatus / useAiEnabled 缓存失效，保存后立即生效（否则 staleTime 5min 内不刷新）
      queryClient.invalidateQueries({ queryKey: ['ai-settings'] });
    } catch (e) {
      showErrorToast(t, e as Error, t('settings.ai.saveFailed', '保存失败'));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (id: string) => {
    setTestingId(id);
    try {
      // 测试针对「已保存」配置，所以先静默保存当前表单（空 key 后端会保留原密钥），
      // 确保新加的供应商已落库，避免「资源不存在」。
      await saveAiSettings(s);
      const r = await testProvider(id);
      if (r.ok) {
        showSuccessToast(t, undefined, t('settings.ai.testOk', '连接成功'));
      } else {
        showErrorToast(t, undefined, t('settings.ai.testFail', '连接失败'));
      }
    } catch (e) {
      showErrorToast(t, e as Error, t('settings.ai.testFail', '连接失败'));
    } finally {
      setTestingId(null);
    }
  };

  const activeEngine: AiEngineType = s.engine === 'pi' ? 'pi' : 'builtin';
  const piStatus = piPlugin.status;
  const piProgress = piPlugin.progress;
  const isPiInstalled = Boolean(piStatus?.installed);
  const piErrorMessage = piStatus?.error || (piProgress?.status === 'error' ? piProgress.message : null);

  const handleInstallPi = async () => {
    try {
      await piPlugin.install({
        source_url: s.pi_plugin_source_url?.trim() || undefined,
        expected_sha256: expectedSha256.trim() || undefined,
      });
      showSuccessToast(t, undefined, t('settings.ai.pi.installStarted', '已开始下载 Pi 插件'));
    } catch (e) {
      showErrorToast(t, e as Error, t('settings.ai.pi.installFailed', '启动下载失败'));
    }
  };

  const handleImportArchive = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      await piPlugin.importArchive({
        file,
        expectedSha256: expectedSha256.trim() || undefined,
      });
      showSuccessToast(t, undefined, t('settings.ai.pi.importSuccess', '离线安装包导入成功'));
    } catch (e) {
      showErrorToast(t, e as Error, t('settings.ai.pi.importFailed', '离线安装包导入失败'));
    }
  };

  const handleVerifyPi = async () => {
    try {
      await saveAiSettings(s);
      const res = await piPlugin.verify();
      if (res.binary_ok && res.model_tool_call_ok) {
        showSuccessToast(
          t,
          undefined,
          t('settings.ai.pi.verifySuccess', 'Pi 引擎与模型工具调用探针均通过'),
        );
      } else {
        showErrorToast(t, undefined, res.diagnostic || t('settings.ai.pi.verifyFailed', '探针校验未通过'));
      }
    } catch (e) {
      showErrorToast(t, e as Error, t('settings.ai.pi.verifyFailed', '探针校验未通过'));
    }
  };

  const handleUninstallPi = async () => {
    try {
      await piPlugin.uninstall(true);
      if (s.engine === 'pi') {
        update({ engine: 'builtin' });
      }
      showSuccessToast(t, undefined, t('settings.ai.pi.uninstallSuccess', 'Pi 插件已卸载'));
    } catch (e) {
      showErrorToast(t, e as Error, t('settings.ai.pi.uninstallFailed', '卸载 Pi 插件失败'));
    }
  };

  const renderPiStatusBadge = () => {
    if (piPlugin.isDownloadingOrVerifying) {
      return (
        <Badge variant="default" className="gap-1">
          <Loader2 className="h-3 w-3 animate-spin" />
          {piProgress?.status === 'verifying'
            ? t('settings.ai.pi.statusVerifying', '校验中')
            : t('settings.ai.pi.statusDownloading', '下载中')}
        </Badge>
      );
    }
    if (piErrorMessage) {
      return (
        <Badge variant="error" className="gap-1">
          <AlertCircle className="h-3 w-3" />
          {t('settings.ai.pi.statusError', '异常')}
        </Badge>
      );
    }
    if (isPiInstalled) {
      return (
        <Badge variant="success" className="gap-1">
          <CheckCircle2 className="h-3 w-3" />
          {t('settings.ai.pi.statusReady', '已就绪')}
        </Badge>
      );
    }
    return (
      <Badge variant="outline">
        {t('settings.ai.pi.statusNotInstalled', '未安装')}
      </Badge>
    );
  };

  return (
    <Card id="settings-ai" className="rounded-none border-0 bg-transparent shadow-none">
      <SettingsSectionHeader
        icon={Sparkles}
        title={<> {t('settings.ai.title', 'AI / 模型')} </>}
        description={<> {t(
                  'settings.ai.description',
                  '配置 AI 供应商（云端或本地）。密钥仅存于服务端，默认关闭。'
                )} </>}
        actions={<div className="flex items-center gap-2 shrink-0">
            <span className="text-sm text-muted-foreground">
              {t('settings.ai.enable', '启用 AI')}
            </span>
            <Switch
              checked={s.enabled}
              onCheckedChange={(v) => update({ enabled: v })}
              aria-label={t('settings.ai.enable', '启用 AI')}
              className="border border-border data-[state=unchecked]:bg-muted"
            />
            <Button size="sm" disabled={saving} onClick={handleSave}>
              {saving && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
              {t('settings.ai.save', '保存')}
            </Button>
          </div>}
      />
      <CardContent className="space-y-4 px-0 pb-0">
        {s.providers.length === 0 && (
          <EmptyState
            compact
            icon={Sparkles}
            title={t('settings.ai.empty', '还没有供应商，点下方「新增供应商」添加。')}
          />
        )}

        {s.providers.map((p) => {
          const isOpen = expandedId === p.id;
          const isDefault = s.default_provider === p.id;
          return (
            <div
              key={p.id}
              className={cn(
                '@container rounded-lg border border-border bg-background transition-colors',
                !p.enabled && !isDefault && 'opacity-60'
              )}
            >
              {/* 行头：始终可见的紧凑列表行 */}
              <div className="flex flex-wrap items-center gap-3 p-3">
                <button
                  type="button"
                  onClick={() => setExpandedId(isOpen ? null : p.id)}
                  className="flex min-h-8 min-w-0 basis-full flex-wrap items-center gap-2 text-left @2xl:basis-0 @2xl:flex-1"
                  aria-expanded={isOpen}
                >
                  <ChevronDown
                    className={cn(
                      'h-4 w-4 shrink-0 text-muted-foreground transition-transform',
                      isOpen ? '' : '-rotate-90'
                    )}
                  />
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-elevated font-mono text-xs font-semibold text-muted-foreground">
                    {(p.name || p.type || '?').slice(0, 2).toLowerCase()}
                  </span>
                  <span className="truncate text-sm font-semibold">{p.name || p.id}</span>
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    {p.type}
                  </span>
                  {isDefault && (
                    <span className="shrink-0 rounded border border-primary/30 bg-primary/15 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                      {t('settings.ai.default', '默认')}
                    </span>
                  )}
                </button>
                <div className="flex w-full flex-wrap items-center justify-end gap-2 @2xl:w-auto @2xl:shrink-0">
                  {!isDefault && (
                    <Button
                      variant="subtle"
                      size="sm"
                      onClick={() =>
                        update({
                          enabled: true, // 顺手打开总开关，一键即用
                          default_provider: p.id,
                          providers: s.providers.map((q) =>
                            q.id === p.id ? { ...q, enabled: true } : q,
                          ),
                        })
                      }
                    >
                      {t('settings.ai.setDefault', '设为默认')}
                    </Button>
                  )}
                  <span
                    className={cn(
                      'inline-flex items-center gap-1.5 text-xs',
                      p.enabled ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'
                    )}
                  >
                    <span
                      className={cn(
                        'h-1.5 w-1.5 rounded-full',
                        p.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/50'
                      )}
                    />
                    {p.enabled ? t('settings.ai.on', '已启用') : t('settings.ai.off', '已停用')}
                  </span>
                  <Switch
                    checked={p.enabled}
                    onCheckedChange={(v) => updateProvider(p.id, { enabled: v })}
                    aria-label={t('settings.ai.providerEnable', '启用该供应商')}
                    className="border border-border data-[state=unchecked]:bg-muted"
                  />
                  <Button
                    variant="subtle"
                    size="sm"
                    disabled={testingId === p.id}
                    onClick={() => handleTest(p.id)}
                  >
                    {testingId === p.id ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Plug className="h-4 w-4" />
                    )}
                    <span className="ml-1">{t('settings.ai.test', '测试')}</span>
                  </Button>
                  <Button variant="quiet" size="sm" aria-label={t('actions.delete')} onClick={() => removeProvider(p.id)}>
                    <Trash2 className="h-4 w-4 text-destructive" />
                  </Button>
                </div>
              </div>

              {/* 编辑体：展开才显示 */}
              {isOpen && (
              <div className="border-t p-3 space-y-3">
              <div className="flex min-w-0 flex-col gap-1">
                <Label className="min-h-4 text-xs leading-4">{t('settings.ai.providerName', '供应商名称')}</Label>
                <Input
                  value={p.name ?? ''}
                  onChange={(e) => updateProvider(p.id, { name: e.target.value })}
                  placeholder={t('settings.ai.providerNamePlaceholder', '供应商名称（自定义名称）')}
                  className="max-w-[280px]"
                />
              </div>
              <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-1">
                <Label className="min-h-4 text-xs leading-4">{t('settings.ai.type', '类型')}</Label>
                <Select
                  value={p.type}
                  onValueChange={(v) => updateProvider(p.id, { type: v as AiProviderType })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PROVIDER_TYPES.map((tp) => (
                      <SelectItem key={tp.value} value={tp.value}>
                        {tp.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <Label className="min-h-4 text-xs leading-4">{t('settings.ai.models', '模型（逗号分隔）')}</Label>
                <Input
                  value={p.models.join(', ')}
                  onChange={(e) =>
                    updateProvider(p.id, {
                      models: e.target.value.split(',').map((x) => x.trim()).filter(Boolean),
                    })
                  }
                  placeholder="gpt-4o-mini, gpt-4o"
                />
              </div>
              {(p.type === 'ollama' ||
                p.type === 'openai_compatible' ||
                p.type === 'anthropic_compatible') && (
                <div className="flex min-w-0 flex-col gap-1">
                  <Label className="min-h-4 text-xs leading-4">{t('settings.ai.baseUrl', '接口地址')}</Label>
                  <Input
                    value={p.base_url ?? ''}
                    onChange={(e) => updateProvider(p.id, { base_url: e.target.value || null })}
                    placeholder={
                      p.type === 'ollama'
                        ? 'http://localhost:11434'
                        : p.type === 'anthropic_compatible'
                          ? 'https://api.deepseek.com/anthropic'
                          : 'https://api.example.com/v1'
                    }
                  />
                  {p.type === 'openai_compatible' && (
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      {t(
                        'settings.ai.baseUrlHint',
                        '只填到 /v1 为止，例如 https://api.xxx.com/v1。系统会自动追加 /chat/completions，请勿自行填写该后缀，也不要出现多余的 //。',
                      )}
                    </p>
                  )}
                  {p.type === 'anthropic_compatible' && (
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      {t(
                        'settings.ai.baseUrlHintAnthropic',
                        '填写网关地址即可，末尾带不带 /v1 都行，系统会自动补 /v1/messages。例如 DeepSeek 填 https://api.deepseek.com/anthropic；留空则回退到官方 https://api.anthropic.com。',
                      )}
                    </p>
                  )}
                </div>
              )}
              <div className="flex min-w-0 flex-col gap-1">
                <Label className="min-h-4 text-xs leading-4">{t('settings.ai.apiKey', 'API Key')}</Label>
                <Input
                  type="password"
                  value={p.api_key ?? ''}
                  onChange={(e) => updateProvider(p.id, { api_key: e.target.value })}
                  placeholder={
                    maskedKeys[p.id]
                      ? t('settings.ai.keyKeep', '已配置 {{mask}}，留空则不变', {
                          mask: maskedKeys[p.id],
                        })
                      : t('settings.ai.keyEnter', '输入密钥')
                  }
                />
              </div>
              </div>
              </div>
              )}
            </div>
          );
        })}

        <Separator />

        {/* 高级 Agent 引擎（Pi）插件面板 */}
        <div
          id="settings-ai-pi-engine"
          className="rounded-lg border border-border bg-background p-4 space-y-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-foreground">
                <Cpu className="h-4 w-4" />
              </div>
              <div className="space-y-0.5 min-w-0">
                <h3 className="text-sm font-semibold">
                  {t('settings.ai.pi.title', '高级 Agent 引擎（Pi）')}
                </h3>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {t(
                    'settings.ai.pi.description',
                    '按需安装独立离线 Pi 分析引擎，支持原生 Tool Calling、Token 级真流式输出、会话分叉与 CPA 审计 Skills。',
                  )}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {renderPiStatusBadge()}
            </div>
          </div>

          {/* 引擎选择开关 */}
          <div className="space-y-2">
            <Label className="text-xs font-medium text-muted-foreground">
              {t('settings.ai.pi.engineLabel', 'Agent 运行引擎')}
            </Label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label={t('settings.ai.pi.engineLabel', 'Agent 运行引擎')}>
              <button
                type="button"
                role="radio"
                aria-checked={activeEngine === 'builtin'}
                onClick={() => update({ engine: 'builtin' })}
                className={cn(
                  'flex flex-col items-start gap-1 rounded-md border p-3 text-left transition-colors',
                  activeEngine === 'builtin'
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-background hover:bg-muted/50',
                )}
              >
                <span className="text-sm font-medium">
                  {t('settings.ai.pi.engineBuiltin', '内置轻量引擎（默认）')}
                </span>
                <span className="text-xs text-muted-foreground leading-relaxed">
                  {t(
                    'settings.ai.pi.engineBuiltinDesc',
                    '开箱即用，无需额外插件，适合所有内网兼容模型。',
                  )}
                </span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={activeEngine === 'pi'}
                disabled={!isPiInstalled}
                onClick={() => {
                  if (isPiInstalled) {
                    update({ engine: 'pi' });
                  }
                }}
                className={cn(
                  'flex flex-col items-start gap-1 rounded-md border p-3 text-left transition-colors',
                  activeEngine === 'pi'
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-background hover:bg-muted/50',
                  !isPiInstalled && 'cursor-not-allowed opacity-60 hover:bg-background',
                )}
              >
                <span className="text-sm font-medium">
                  {t('settings.ai.pi.enginePi', 'Pi 高级分析引擎')}
                </span>
                <span className="text-xs text-muted-foreground leading-relaxed">
                  {isPiInstalled
                    ? t(
                        'settings.ai.pi.enginePiDesc',
                        '支持原生工具调用、流式思考、会话树与审计底稿技能（需安装插件）。',
                      )
                    : t(
                        'settings.ai.pi.enginePiRequiresPlugin',
                        '请先安装并就绪 Pi 插件后再切换至此引擎。',
                      )}
                </span>
              </button>
            </div>
          </div>

          {/* 插件状态摘要与下载进度 */}
          <div className="rounded-md border border-border bg-muted/30 p-3 space-y-2.5">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              {piStatus?.version && (
                <span>
                  {t('settings.ai.pi.version', '当前版本：{{version}}', {
                    version: piStatus.version,
                  })}
                </span>
              )}
              {piStatus?.expected_version && (
                <span>
                  {t('settings.ai.pi.expectedVersion', '锁定版本：{{version}}', {
                    version: piStatus.expected_version,
                  })}
                </span>
              )}
              {isPiInstalled && (
                <span
                  className={cn(
                    'inline-flex items-center gap-1',
                    piStatus?.sha256_ok
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-destructive',
                  )}
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  {piStatus?.sha256_ok
                    ? t('settings.ai.pi.sha256Verified', 'SHA-256 校验通过')
                    : t('settings.ai.pi.sha256Mismatch', 'SHA-256 未通过校验')}
                </span>
              )}
              {piStatus?.last_verified_at && (
                <span>
                  {t('settings.ai.pi.lastVerified', '最近校验：{{time}}', {
                    time: piStatus.last_verified_at,
                  })}
                </span>
              )}
            </div>

            {piPlugin.isDownloadingOrVerifying && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>
                    {piProgress?.message ||
                      (piProgress?.status === 'verifying'
                        ? t('settings.ai.pi.statusVerifying', '校验中')
                        : t('settings.ai.pi.statusDownloading', '下载中'))}
                  </span>
                  <span className="font-mono">
                    {piProgress && piProgress.bytes_total > 0
                      ? t('settings.ai.pi.progressBytes', '{{done}} / {{total}}', {
                          done: formatByteSize(piProgress.bytes_done),
                          total: formatByteSize(piProgress.bytes_total),
                        })
                      : `${Math.round(piProgress?.progress_pct ?? 0)}%`}
                  </span>
                </div>
                <Progress value={piProgress?.progress_pct ?? 0} className="h-2" />
              </div>
            )}

            {piErrorMessage && (
              <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span className="break-all">{piErrorMessage}</span>
              </div>
            )}
          </div>

          {/* 三个零门槛安装/导入入口 + 探针校验 + 卸载 */}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="subtle"
              size="sm"
              disabled={piPlugin.isInstalling || piPlugin.isImporting}
              onClick={handleInstallPi}
            >
              {piPlugin.isInstalling ? (
                <Loader2 className="h-4 w-4 animate-spin mr-1" />
              ) : (
                <Download className="h-4 w-4 mr-1" />
              )}
              {piPlugin.isInstalling
                ? t('settings.ai.pi.installing', '安装中…')
                : t('settings.ai.pi.installOnline', '一键下载安装')}
            </Button>

            <Button
              variant="subtle"
              size="sm"
              onClick={() => setShowMirrorConfig((prev) => !prev)}
            >
              <Globe className="h-4 w-4 mr-1" />
              {t('settings.ai.pi.configureMirror', '配置内网下载地址')}
            </Button>

            <Button
              variant="subtle"
              size="sm"
              disabled={piPlugin.isImporting || piPlugin.isInstalling}
              onClick={() => archiveInputRef.current?.click()}
            >
              {piPlugin.isImporting ? (
                <Loader2 className="h-4 w-4 animate-spin mr-1" />
              ) : (
                <Upload className="h-4 w-4 mr-1" />
              )}
              {piPlugin.isImporting
                ? t('settings.ai.pi.importing', '导入校验中…')
                : t('settings.ai.pi.importArchive', '导入离线安装包 (.zip / .tar.gz)')}
            </Button>
            <input
              ref={archiveInputRef}
              type="file"
              accept=".zip,.tar.gz,.tgz"
              className="hidden"
              aria-label={t('settings.ai.pi.importArchive', '导入离线安装包 (.zip / .tar.gz)')}
              onChange={handleImportArchive}
            />

            <Button
              variant="subtle"
              size="sm"
              disabled={!isPiInstalled || piPlugin.isVerifying}
              onClick={handleVerifyPi}
            >
              {piPlugin.isVerifying ? (
                <Loader2 className="h-4 w-4 animate-spin mr-1" />
              ) : (
                <Wrench className="h-4 w-4 mr-1" />
              )}
              {piPlugin.isVerifying
                ? t('settings.ai.pi.verifying', '探针测试中…')
                : t('settings.ai.pi.verifyButton', '测试模型工具调用（Tool Calling 探针）')}
            </Button>

            {isPiInstalled && (
              <Button
                variant="quiet"
                size="sm"
                disabled={piPlugin.isUninstalling}
                onClick={handleUninstallPi}
                className="text-destructive hover:text-destructive"
              >
                {piPlugin.isUninstalling ? (
                  <Loader2 className="h-4 w-4 animate-spin mr-1" />
                ) : (
                  <Trash2 className="h-4 w-4 mr-1" />
                )}
                {piPlugin.isUninstalling
                  ? t('settings.ai.pi.uninstalling', '卸载中…')
                  : t('settings.ai.pi.uninstall', '卸载插件')}
              </Button>
            )}
          </div>

          {/* 可展开的内网镜像下载地址与预期 SHA-256 配置 */}
          {(showMirrorConfig || Boolean(s.pi_plugin_source_url)) && (
            <div className="grid grid-cols-1 gap-3 rounded-md border border-border bg-muted/20 p-3 sm:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-1">
                <Label className="text-xs">
                  {t('settings.ai.pi.mirrorUrlLabel', '内网镜像 / 下载地址（可选）')}
                </Label>
                <Input
                  value={s.pi_plugin_source_url ?? ''}
                  onChange={(e) => update({ pi_plugin_source_url: e.target.value || null })}
                  placeholder={t(
                    'settings.ai.pi.mirrorUrlPlaceholder',
                    'https://intranet.example.com/packages/pi-windows-x64.zip',
                  )}
                />
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {t(
                    'settings.ai.pi.mirrorUrlHint',
                    '留空则自动优先通过中国大陆可用加速镜像下载并回退官方源（均强制 SHA-256 校验）；也可填写自定义内网地址。',
                  )}
                </p>
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <Label className="text-xs">
                  {t('settings.ai.pi.expectedSha256Label', '预期 SHA-256（可选）')}
                </Label>
                <Input
                  value={expectedSha256}
                  onChange={(e) => setExpectedSha256(e.target.value)}
                  placeholder={t(
                    'settings.ai.pi.expectedSha256Placeholder',
                    '64 位十六进制校验值（留空使用内置锁定清单）',
                  )}
                />
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {t(
                    'settings.ai.pi.importHint',
                    '物理断网环境可直接选择预下载的 .zip 或 .tar.gz 安装包，后端将自动校验并部署。',
                  )}
                </p>
              </div>
            </div>
          )}

          {/* Tool Calling 探针结果展示 */}
          {piPlugin.verifyResult && (
            <div
              className={cn(
                'rounded-md border p-3 text-xs space-y-1.5',
                piPlugin.verifyResult.binary_ok && piPlugin.verifyResult.model_tool_call_ok
                  ? 'border-emerald-500/30 bg-emerald-500/5'
                  : 'border-amber-500/30 bg-amber-500/5',
              )}
            >
              <div className="flex flex-wrap items-center gap-3 font-medium">
                <span
                  className={cn(
                    'inline-flex items-center gap-1',
                    piPlugin.verifyResult.binary_ok
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-destructive',
                  )}
                >
                  {piPlugin.verifyResult.binary_ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  ) : (
                    <AlertCircle className="h-3.5 w-3.5" />
                  )}
                  {piPlugin.verifyResult.binary_ok
                    ? t('settings.ai.pi.verifyBinaryOk', 'Pi 二进制就绪（{{version}}）', {
                        version: piPlugin.verifyResult.version || '-',
                      })
                    : t('settings.ai.pi.verifyBinaryFail', 'Pi 二进制不可用')}
                </span>
                <span
                  className={cn(
                    'inline-flex items-center gap-1',
                    piPlugin.verifyResult.model_tool_call_ok
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-amber-600 dark:text-amber-400',
                  )}
                >
                  {piPlugin.verifyResult.model_tool_call_ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  ) : (
                    <AlertCircle className="h-3.5 w-3.5" />
                  )}
                  {piPlugin.verifyResult.model_tool_call_ok
                    ? t('settings.ai.pi.verifyToolCallOk', '当前模型支持 Tool Calling')
                    : t(
                        'settings.ai.pi.verifyToolCallFail',
                        '当前模型暂不支持或未稳定通过 Tool Calling',
                      )}
                </span>
                {piPlugin.verifyResult.latency_ms !== null && (
                  <span className="font-mono text-muted-foreground">
                    {t('settings.ai.pi.verifyLatency', '耗时 {{ms}} ms', {
                      ms: piPlugin.verifyResult.latency_ms,
                    })}
                  </span>
                )}
              </div>
              {piPlugin.verifyResult.diagnostic && (
                <p className="text-muted-foreground leading-relaxed">
                  {piPlugin.verifyResult.diagnostic}
                </p>
              )}
              {!piPlugin.verifyResult.model_tool_call_ok && (
                <p className="text-muted-foreground leading-relaxed">
                  {t(
                    'settings.ai.pi.verifyFallbackHint',
                    '建议切换支持原生 Tool Calling 的模型，或切回「内置轻量引擎」。',
                  )}
                </p>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between">
          <Button variant="subtle" size="sm" onClick={addProvider}>
            <Plus className="h-4 w-4 mr-1" />
            {t('settings.ai.addProvider', '新增供应商')}
          </Button>
          <Button size="sm" disabled={saving} onClick={handleSave}>
            {saving && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
            {t('settings.ai.save', '保存')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
