/**
 * Pi 高级 Agent 插件管理与 Skills 列表 API
 *
 * 对应后端 api/routers/ai_plugin.py 与 /api/ai/skills：
 * 状态查询、在线下载安装、离线 .zip 导入、安装进度轮询、工具调用探针校验、卸载与 Skills 列表。
 */

import { apiClient, uploadClient, normalizeResponse, handleApiError } from './client';

export type PiInstallPhase = 'idle' | 'downloading' | 'verifying' | 'ready' | 'error';

export interface PiPluginStatus {
  installed: boolean;
  version: string | null;
  expected_version: string | null;
  binary_path: string | null;
  sha256_ok: boolean;
  running: boolean;
  engine_active: boolean;
  last_verified_at: string | null;
  error: string | null;
}

export interface PiInstallPayload {
  source_url?: string;
  expected_sha256?: string;
}

export interface PiInstallStartResult {
  task_id: string;
  status: PiInstallPhase;
}

export interface PiInstallProgress {
  status: PiInstallPhase;
  progress_pct: number;
  bytes_done: number;
  bytes_total: number;
  message: string | null;
}

export interface PiVerifyResult {
  binary_ok: boolean;
  version: string | null;
  model_tool_call_ok: boolean;
  latency_ms: number | null;
  diagnostic: string;
}

export interface PiUninstallResult {
  uninstalled: boolean;
  kept_sessions?: boolean;
}

export interface AiSkillItem {
  name: string;
  title: string;
  description: string;
  source?: 'builtin' | 'custom' | string;
  path?: string;
}

/** GET /api/ai/plugins/pi —— 查询 Pi 插件当前安装与运行状态 */
export async function getPiPluginStatus(): Promise<PiPluginStatus> {
  try {
    const res = await apiClient.get('/api/ai/plugins/pi');
    return normalizeResponse<PiPluginStatus>(res).data;
  } catch (e) {
    throw handleApiError(e as never, 'Failed to get Pi plugin status');
  }
}

/** POST /api/ai/plugins/pi/install —— 启动后台异步下载安装（支持内网镜像 URL） */
export async function installPiPlugin(
  payload?: PiInstallPayload,
): Promise<PiInstallStartResult> {
  try {
    const res = await apiClient.post('/api/ai/plugins/pi/install', payload ?? {});
    return normalizeResponse<PiInstallStartResult>(res).data;
  } catch (e) {
    throw handleApiError(e as never, 'Failed to start Pi plugin installation');
  }
}

/** POST /api/ai/plugins/pi/import —— 上传离线 .zip 安装包并校验启用 */
export async function importPiPluginArchive(
  file: File,
  expectedSha256?: string,
): Promise<PiPluginStatus> {
  try {
    const formData = new FormData();
    formData.append('file', file);
    if (expectedSha256 && expectedSha256.trim()) {
      formData.append('expected_sha256', expectedSha256.trim());
    }
    const res = await uploadClient.post('/api/ai/plugins/pi/import', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
    return normalizeResponse<PiPluginStatus>(res).data;
  } catch (e) {
    throw handleApiError(e as never, 'Failed to import Pi plugin archive');
  }
}

/** GET /api/ai/plugins/pi/install-progress —— 查询下载/校验进度 */
export async function getPiInstallProgress(): Promise<PiInstallProgress> {
  try {
    const res = await apiClient.get('/api/ai/plugins/pi/install-progress');
    return normalizeResponse<PiInstallProgress>(res).data;
  } catch (e) {
    throw handleApiError(e as never, 'Failed to get Pi install progress');
  }
}

/** POST /api/ai/plugins/pi/verify —— 校验二进制版本并执行内网模型 Tool Calling 探针 */
export async function verifyPiPlugin(): Promise<PiVerifyResult> {
  try {
    const res = await apiClient.post('/api/ai/plugins/pi/verify');
    return normalizeResponse<PiVerifyResult>(res).data;
  } catch (e) {
    throw handleApiError(e as never, 'Failed to verify Pi plugin');
  }
}

/** DELETE /api/ai/plugins/pi —— 停止托管进程并卸载插件 */
export async function uninstallPiPlugin(
  keepSessions = true,
): Promise<PiUninstallResult> {
  try {
    const res = await apiClient.delete('/api/ai/plugins/pi', {
      params: { keep_sessions: keepSessions },
    });
    return normalizeResponse<PiUninstallResult>(res).data;
  } catch (e) {
    throw handleApiError(e as never, 'Failed to uninstall Pi plugin');
  }
}

/** GET /api/ai/skills —— 获取内置与用户自定义 CPA 审计 Skills 列表 */
export async function listAiSkills(): Promise<AiSkillItem[]> {
  try {
    const res = await apiClient.get('/api/ai/skills');
    const normalized = normalizeResponse<{ items?: AiSkillItem[] } | AiSkillItem[]>(res);
    if (Array.isArray(normalized.items)) {
      return normalized.items as AiSkillItem[];
    }
    if (Array.isArray(normalized.data)) {
      return normalized.data;
    }
    if (normalized.data && Array.isArray(normalized.data.items)) {
      return normalized.data.items;
    }
    return [];
  } catch (e) {
    throw handleApiError(e as never, 'Failed to list AI skills');
  }
}
