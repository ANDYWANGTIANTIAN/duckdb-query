import type {
  AgentChartSpec,
  AgentReferencedTable,
  AgentSelectionContext,
} from '@/api';
import { isTauri } from '@/desktop/openExternal';
import { pickSavePath, writeTextToPath } from '@/desktop/saveLocal';

export interface SqlInsertOptions {
  target?: 'full' | 'selection' | 'new_tab';
  selection?: AgentSelectionContext | null;
  summary?: string;
}

export interface SqlTabActionPayload {
  actionId: string;
  operation: 'create' | 'update' | 'execute';
  tabId?: string | null;
  title: string;
  sql: string;
  autoExecute?: boolean;
}

export interface SqlTabActionResult {
  tabId: string;
  title: string;
  previousSql?: string;
  executed: boolean;
}

export interface MarkdownPageActionPayload {
  actionId: string;
  operation: 'create' | 'update';
  tabId?: string | null;
  title: string;
  content: string;
  mode?: 'replace' | 'append';
}

export interface MarkdownPageActionResult {
  tabId: string;
  title: string;
}

export interface AgentStep {
  id: string;
  tool: string;
  summary: string;
  running: boolean;
  ok?: boolean;
}

export interface SqlEditProposalItem {
  proposal_id: string;
  target: 'selection' | 'full' | 'new_tab';
  sql: string;
  summary: string;
  validated: boolean;
}

export interface SqlTabActionItem {
  action_id: string;
  operation: 'create' | 'update' | 'execute';
  tab_id?: string | null;
  resolvedTabId?: string;
  title: string;
  sql: string;
  summary?: string;
  validated?: boolean;
  safe?: boolean;
  auto_execute?: boolean;
  executed: boolean;
  previousSql?: string;
  undone?: boolean;
}

export interface MarkdownPageActionItem {
  action_id: string;
  operation: 'create' | 'update';
  tab_id?: string | null;
  resolvedTabId?: string;
  title: string;
  content: string;
  mode?: 'replace' | 'append';
  summary?: string;
}

export interface ChartProposalItem {
  spec: AgentChartSpec;
  query_id?: string | null;
}

export interface UiRequestItem {
  run_id: string;
  request_id: string;
  method: 'confirm' | 'select' | 'input';
  title: string;
  message: string;
  options?: string[];
  payload?: Record<string, unknown>;
  status: 'pending' | 'submitting' | 'confirmed' | 'cancelled' | 'submitted';
  submittedValue?: string;
}

/** 抽屉内部消息：在 AgentMessage 之上叠加智能体轨迹与工作台动作卡片（不回传后端）。 */
export interface DrawerMsg {
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  steps?: AgentStep[];
  sql?: string | null;
  sqlProposals?: SqlEditProposalItem[];
  sqlTabActions?: SqlTabActionItem[];
  markdownPageActions?: MarkdownPageActionItem[];
  chartProposals?: ChartProposalItem[];
  uiRequests?: UiRequestItem[];
  evidence?: string[];
  referencedTables?: AgentReferencedTable[];
  failed?: boolean;
}

/** 从 Markdown 回复中提取合适标题（首个 # 标题或首句，截断至 40 字）。 */
export function deriveMarkdownTitle(content: string, fallback: string): string {
  const lines = (content || '').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    const candidate = (heading ? heading[1] : line)
      .replace(/[`*_~[\]()]/g, '')
      .trim();
    if (candidate) {
      return candidate.length > 40 ? `${candidate.slice(0, 40)}…` : candidate;
    }
  }
  return fallback;
}

/** 清洗导出文件名（保留中英文与数字）。 */
function sanitizeMarkdownFileName(title: string): string {
  const cleaned = title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  const base = cleaned || 'markdown-report';
  return base.endsWith('.md') ? base : `${base}.md`;
}

/** 导出 Markdown 文件（Tauri 走原生存盘对话框，Web 走 Blob 下载）。返回是否已完成导出。 */
export async function exportMarkdownDocument(
  title: string,
  content: string,
): Promise<boolean> {
  const fileName = sanitizeMarkdownFileName(title);
  if (isTauri()) {
    const savePath = await pickSavePath(fileName);
    if (!savePath) return false;
    await writeTextToPath(savePath, content);
    return true;
  }
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return true;
}

/** 生成可审计分析底稿 Markdown（纯函数，便于单测）。 */
export function buildAuditWorkpaperMarkdown(
  messages: DrawerMsg[],
  meta?: { title?: string; generatedAt?: string },
): string {
  const title = meta?.title || 'CPA Audit Analysis Workpaper';
  const generatedAt = meta?.generatedAt || new Date().toISOString();
  const lines: string[] = [
    `# ${title}`,
    '',
    `- Generated At: ${generatedAt}`,
    '',
  ];

  let turn = 0;
  for (const msg of messages) {
    if (msg.role === 'user') {
      turn += 1;
      lines.push(`## Turn ${turn} — Question`, '');
      if (msg.referencedTables?.length) {
        lines.push(
          `**Referenced Tables**: ${msg.referencedTables.map((tb) => `\`${tb.ref}\``).join(', ')}`,
          '',
        );
      }
      lines.push(msg.content.trim(), '');
      continue;
    }
    lines.push(`### Turn ${turn || 1} — Analysis & Conclusion`, '');
    if (msg.content.trim()) {
      lines.push(msg.content.trim(), '');
    }
    if (msg.steps?.length) {
      lines.push('#### Executed Tool Steps', '');
      for (const step of msg.steps) {
        const status = step.running ? 'running' : step.ok ? 'ok' : 'error';
        lines.push(`- \`${step.tool}\` (${status}): ${step.summary}`);
      }
      lines.push('');
    }
    if (msg.sql?.trim()) {
      lines.push('#### Executed SQL', '', '```sql', msg.sql.trim(), '```', '');
    }
    if (msg.sqlTabActions?.length) {
      lines.push('#### SQL Tab Actions', '');
      for (const action of msg.sqlTabActions) {
        lines.push(`- **${action.title}** (${action.operation})${action.summary ? `: ${action.summary}` : ''}`);
        if (action.sql.trim()) {
          lines.push('```sql', action.sql.trim(), '```', '');
        }
      }
    }
    if (msg.sqlProposals?.length) {
      lines.push('#### Proposed SQL Edits', '');
      for (const proposal of msg.sqlProposals) {
        if (proposal.summary) {
          lines.push(`- ${proposal.summary}`);
        }
        lines.push('```sql', proposal.sql.trim(), '```', '');
      }
    }
    if (msg.markdownPageActions?.length) {
      lines.push('#### Generated Markdown Pages', '');
      for (const md of msg.markdownPageActions) {
        lines.push(`- **${md.title}** (${md.operation})${md.summary ? `: ${md.summary}` : ''}`);
      }
      lines.push('');
    }
    if (msg.evidence?.length) {
      lines.push(
        `#### Evidence Tables & References`,
        '',
        msg.evidence.map((ev) => `- \`${ev}\``).join('\n'),
        '',
      );
    }
  }
  return lines.join('\n').trim() + '\n';
}
