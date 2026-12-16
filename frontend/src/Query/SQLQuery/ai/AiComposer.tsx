import { useLayoutEffect, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AtSign,
  BookOpen,
  Database,
  Plus,
  Send,
  Slash,
  SlidersHorizontal,
  Square,
  Table2,
  Wand2,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import type {
  AgentReferencedTable,
  AgentSelectionContext,
  AiSkillItem,
} from '@/api';
import { quotaBySource, type ScopeCandidate } from './agentScope';

/** 输入框 @ 提及的表选择浮层触发正则：末尾 "@前缀"。 */
export const MENTION_RE = /(^|\s)@([^\s@]*)$/;
/** 输入框 / Skill 快捷选择正则：以 / 开头且无空格。 */
export const SLASH_SKILL_RE = /^\/([^\s]*)$/;

export interface AiComposerProps {
  input: string;
  onInputChange: (value: string) => void;
  loading: boolean;
  configured: boolean;
  currentSql?: string;
  referencedTables: AgentReferencedTable[];
  onRemoveReferencedTable: (ref: string) => void;
  onToggleMentionCandidate: (candidate: ScopeCandidate) => void;
  candidates: ScopeCandidate[] | null;
  onRequestCandidates: () => void;
  skills: AiSkillItem[];
  activeSkill: AiSkillItem | null;
  onSelectSkill: (skill: AiSkillItem) => void;
  onClearSkill: () => void;
  effectiveSelection: AgentSelectionContext | null;
  pinnedSelection: AgentSelectionContext | null;
  onClearPinnedSelection: () => void;
  onSend: (override?: string) => void | Promise<void>;
  onStop: () => void;
  onQuickSqlAction: (action: 'explain' | 'optimize') => void;
  composerRef: React.RefObject<HTMLTextAreaElement>;
  dockKey: unknown;
}

/** 统一底部输入卡：引用表芯片行 + 自动增高文本域 + @ / + / 发送工具栏。 */
export function AiComposer({
  input,
  onInputChange,
  loading,
  configured,
  currentSql,
  referencedTables,
  onRemoveReferencedTable,
  onToggleMentionCandidate,
  candidates,
  onRequestCandidates,
  skills,
  activeSkill,
  onSelectSkill,
  onClearSkill,
  effectiveSelection,
  pinnedSelection,
  onClearPinnedSelection,
  onSend,
  onStop,
  onQuickSqlAction,
  composerRef,
  dockKey,
}: AiComposerProps) {
  const { t } = useTranslation('common');
  const composingRef = useRef(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false);
  const [skillPickerOpen, setSkillPickerOpen] = useState(false);

  const mentionMatch = MENTION_RE.exec(input);
  const slashMatch = SLASH_SKILL_RE.exec(input);

  const showMentionPopover = Boolean(mentionMatch || mentionPickerOpen);
  const showSkillPopover = Boolean((slashMatch || skillPickerOpen) && !showMentionPopover);

  useEffect(() => {
    if (showMentionPopover) {
      onRequestCandidates();
    }
  }, [showMentionPopover, onRequestCandidates]);

  const resizeComposer = () => {
    const element = composerRef.current;
    if (!element) return;
    element.style.height = '0px';
    element.style.height = `${Math.min(Math.max(element.scrollHeight, 44), 116)}px`;
    element.style.overflowY = element.scrollHeight > 116 ? 'auto' : 'hidden';
  };

  useLayoutEffect(resizeComposer, [input, dockKey]);

  useEffect(() => {
    const element = composerRef.current;
    if (!element) return;
    let width = element.getBoundingClientRect().width;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      resizeComposer();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [dockKey]);

  const matchedSkills = showSkillPopover
    ? skills.filter((s) => {
        const q = (slashMatch?.[1] ?? '').toLowerCase();
        if (!q) return true;
        return (
          s.name.toLowerCase().includes(q) ||
          s.title.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q)
        );
      })
    : [];

  const referencedSet = new Set(referencedTables.map((tb) => tb.ref));
  const mentionQuery = (mentionMatch?.[2] ?? '').toLowerCase();
  const mentionQuota = quotaBySource(
    showMentionPopover && candidates
      ? candidates.filter(
          (c) =>
            !mentionQuery ||
            c.ref.toLowerCase().includes(mentionQuery) ||
            c.display.toLowerCase().includes(mentionQuery),
        )
      : [],
    8,
  );
  const mentionCandidates = mentionQuota.items;
  const mentionGroups: {
    label: string;
    kind: 'local' | 'connection';
    items: ScopeCandidate[];
  }[] = [];
  for (const c of mentionCandidates) {
    let g = mentionGroups.find((x) => x.label === c.sourceLabel);
    if (!g) {
      g = { label: c.sourceLabel, kind: c.kind, items: [] };
      mentionGroups.push(g);
    }
    g.items.push(c);
  }

  const handlePickMention = (cand: ScopeCandidate) => {
    onToggleMentionCandidate(cand);
    if (mentionMatch) {
      onInputChange(input.replace(MENTION_RE, '$1'));
    }
    setMentionPickerOpen(false);
    composerRef.current?.focus();
  };

  const handlePickSkill = (skill: AiSkillItem) => {
    onSelectSkill(skill);
    if (slashMatch) {
      onInputChange('');
    }
    setSkillPickerOpen(false);
    composerRef.current?.focus();
  };

  const hasChips = Boolean(
    referencedTables.length > 0 || effectiveSelection || activeSkill,
  );

  return (
    <div className="shrink-0 border-t border-border/70 bg-surface p-3">
      <div className="relative rounded-xl border border-border bg-background transition-colors focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/15">
        {/* + 快捷 SQL 动作浮层 */}
        {actionsOpen && (
          <div className="absolute bottom-full left-0 z-30 mb-2 min-w-48 overflow-hidden rounded-lg border border-border bg-surface-elevated shadow-lg">
            <button
              type="button"
              disabled={!currentSql?.trim() || loading}
              onClick={() => {
                setActionsOpen(false);
                onQuickSqlAction('explain');
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-foreground hover:bg-accent disabled:opacity-40"
            >
              <BookOpen className="h-3.5 w-3.5 text-muted-foreground" />
              <span>{t('query.ai.qaExplain', '解释当前 SQL')}</span>
            </button>
            <button
              type="button"
              disabled={!currentSql?.trim() || loading}
              onClick={() => {
                setActionsOpen(false);
                onQuickSqlAction('optimize');
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-foreground hover:bg-accent disabled:opacity-40"
            >
              <Wand2 className="h-3.5 w-3.5 text-muted-foreground" />
              <span>{t('query.ai.qaOptimize', '优化建议')}</span>
            </button>
            {!currentSql?.trim() && (
              <div className="border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
                {t('query.ai.qaNeedSql', '编辑器里有 SQL 时可用')}
              </div>
            )}
          </div>
        )}

        {/* / Skill 快捷选择浮层 */}
        {showSkillPopover && matchedSkills.length > 0 && (
          <div className="absolute bottom-full left-0 z-20 mb-2 max-h-56 w-full overflow-y-auto rounded-lg border border-border bg-surface-elevated shadow-lg">
            <div className="border-b border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-muted-foreground">
              {t('query.ai.skillsTitle', '审计技能')}
            </div>
            {matchedSkills.map((skill) => (
              <button
                key={skill.name}
                type="button"
                onClick={() => handlePickSkill(skill)}
                className="flex w-full flex-col items-start gap-0.5 px-2.5 py-1.5 text-left text-xs hover:bg-accent"
              >
                <span className="font-mono font-medium text-foreground">
                  /{skill.name}
                  {skill.title && skill.title !== skill.name ? ` · ${skill.title}` : ''}
                </span>
                {skill.description && (
                  <span className="line-clamp-1 text-muted-foreground">
                    {skill.description}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        {/* @ 选表引用浮层 */}
        {showMentionPopover && mentionCandidates.length > 0 && (
          <div className="absolute bottom-full left-0 z-20 mb-2 max-h-56 w-full overflow-y-auto rounded-lg border border-border bg-surface-elevated shadow-lg">
            {mentionGroups.map((g) => (
              <div key={g.label}>
                <div className="flex items-center gap-1.5 bg-surface px-2.5 py-1 text-xs font-medium text-muted-foreground">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      g.kind === 'local' ? 'bg-foreground' : 'bg-info'
                    }`}
                  />
                  <span>{g.label}</span>
                </div>
                {g.items.map((c) => {
                  const selected = referencedSet.has(c.ref);
                  return (
                    <button
                      key={c.ref}
                      type="button"
                      onClick={() => handlePickMention(c)}
                      className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent"
                    >
                      <span
                        className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-sm border text-xs text-background ${
                          selected ? 'border-foreground bg-foreground' : 'border-border'
                        }`}
                        aria-hidden
                      >
                        {selected ? '✓' : ''}
                      </span>
                      <span className="truncate font-mono text-xs text-foreground">
                        {c.display}
                      </span>
                      {!!c.rowCount && (
                        <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                          {c.kind === 'connection'
                            ? t('query.ai.mentionRowsApprox', '约 {{n}} 行', { n: c.rowCount })
                            : t('query.ai.mentionRows', '{{n}} 行', { n: c.rowCount })}
                        </span>
                      )}
                    </button>
                  );
                })}
                {!!mentionQuota.overflow[g.items[0].sourceId] && (
                  <div className="px-2.5 py-1 text-xs text-muted-foreground">
                    {t('query.ai.mentionMore', '还有 {{n}} 张，继续输入以缩小范围', {
                      n: mentionQuota.overflow[g.items[0].sourceId],
                    })}
                  </div>
                )}
              </div>
            ))}
            <div className="border-t border-border px-2.5 py-1.5 text-xs text-muted-foreground">
              {t('query.ai.mentionHint', '选择表作为重点参考，仍可自由查询所有数据源')}
            </div>
          </div>
        )}

        {/* 顶部芯片行：引用表 / 选区 / 技能 */}
        {hasChips && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-2.5 py-2">
            {referencedTables.map((tb) => (
              <span
                key={tb.ref}
                data-testid={`referenced-table-chip-${tb.ref}`}
                title={tb.ref}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-surface-elevated px-2 py-0.5 text-xs text-foreground"
              >
                {tb.source === 'external' ? (
                  <Database className="h-3 w-3 shrink-0 text-info" />
                ) : (
                  <Table2 className="h-3 w-3 shrink-0 text-primary-ink" />
                )}
                <span className="truncate font-mono">{tb.display || tb.ref}</span>
                {tb.source === 'external' && (tb.connection_name || tb.db_type) && (
                  <span className="shrink-0 rounded bg-muted px-1 text-xs text-muted-foreground">
                    {tb.connection_name || tb.db_type}
                  </span>
                )}
                <button
                  type="button"
                  aria-label={t('query.ai.referencedTableRemove', '移除引用：{{name}}', {
                    name: tb.display || tb.ref,
                  })}
                  onClick={() => onRemoveReferencedTable(tb.ref)}
                  className="ml-0.5 shrink-0 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}

            {effectiveSelection && (
              <span className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-elevated px-2 py-0.5 text-xs text-foreground">
                <span className="font-mono text-muted-foreground">
                  {t('query.ai.selectionBadge', '已引用选区（第 {{startLine}}–{{endLine}} 行）', {
                    startLine: effectiveSelection.start_line,
                    endLine: effectiveSelection.end_line,
                    start: effectiveSelection.start_line,
                    end: effectiveSelection.end_line,
                  })}
                </span>
                {pinnedSelection && (
                  <button
                    type="button"
                    aria-label={t('query.ai.clearSelection', '移除选区引用')}
                    onClick={onClearPinnedSelection}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </span>
            )}

            {activeSkill && (
              <span className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 py-0.5 text-xs text-primary-ink">
                <SlidersHorizontal className="h-3 w-3 shrink-0" />
                <span>/{activeSkill.name}</span>
                <button
                  type="button"
                  aria-label={t('query.ai.skillClear', '清除技能')}
                  onClick={onClearSkill}
                  className="hover:text-foreground"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}
          </div>
        )}

        {/* 主输入区 */}
        <div className="px-2.5 pt-2 pb-1.5">
          <Textarea
            ref={composerRef}
            rows={2}
            value={input}
            onChange={(e) => onInputChange(e.target.value)}
            onFocus={() => {
              setActionsOpen(false);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setMentionPickerOpen(false);
                setSkillPickerOpen(false);
                setActionsOpen(false);
                return;
              }
              if (composingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
                return;
              }
              if (e.key !== 'Enter' || e.shiftKey) return;
              e.preventDefault();
              if (slashMatch && matchedSkills.length) {
                handlePickSkill(matchedSkills[0]);
              } else if (mentionMatch && mentionCandidates.length) {
                handlePickMention(mentionCandidates[0]);
              } else {
                void onSend();
              }
            }}
            placeholder={
              configured
                ? t(
                    'query.ai.composerPlaceholder',
                    '输入问题，拖入左侧表引用，或让 AI 编辑 SQL / 生成 Markdown…',
                  )
                : t('query.ai.unconfiguredTitle', '尚未配置 AI 模型')
            }
            aria-label={t('query.ai.composerLabel', '向数据智能体提问')}
            className="min-h-0 resize-none border-0 bg-transparent px-0.5 py-0.5 text-sm leading-5 caret-primary shadow-none focus-visible:ring-0 focus-visible:ring-offset-0"
            disabled={loading || !configured}
          />

          {/* 底部动作栏 */}
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-0.5">
              <Button
                type="button"
                variant="quiet"
                size="icon"
                className="h-7 w-7"
                disabled={!configured || loading}
                onClick={() => {
                  setActionsOpen(false);
                  setSkillPickerOpen(false);
                  setMentionPickerOpen((v) => !v);
                }}
                title={t('query.ai.mentionButton', '引用表 (@)')}
                aria-label={t('query.ai.mentionButton', '引用表 (@)')}
                aria-expanded={showMentionPopover}
              >
                <AtSign className="h-3.5 w-3.5" />
              </Button>
              {skills.length > 0 && (
                <Button
                  type="button"
                  variant="quiet"
                  size="icon"
                  className="h-7 w-7"
                  disabled={!configured || loading}
                  onClick={() => {
                    setActionsOpen(false);
                    setMentionPickerOpen(false);
                    setSkillPickerOpen((v) => !v);
                  }}
                  title={t('query.ai.skillButton', '选择审计技能 (/)')}
                  aria-label={t('query.ai.skillButton', '选择审计技能 (/)')}
                  aria-expanded={showSkillPopover}
                >
                  <Slash className="h-3.5 w-3.5" />
                </Button>
              )}
              <Button
                type="button"
                variant="quiet"
                size="icon"
                className="h-7 w-7"
                onClick={() => {
                  setMentionPickerOpen(false);
                  setSkillPickerOpen(false);
                  setActionsOpen((v) => !v);
                }}
                disabled={!configured}
                title={t('query.ai.moreActions', '更多动作')}
                aria-label={t('query.ai.moreActions', '更多动作')}
                aria-expanded={actionsOpen}
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            </div>

            {loading ? (
              <Button
                type="button"
                size="icon"
                variant="subtle"
                className="h-7 w-7"
                onClick={onStop}
                title={t('query.ai.stop', '停止')}
                aria-label={t('query.ai.stop', '停止')}
              >
                <Square className="h-3.5 w-3.5" />
              </Button>
            ) : (
              <Button
                type="button"
                size="icon"
                className="h-7 w-7"
                disabled={!configured || !input.trim()}
                onClick={() => void onSend()}
                title={t('query.ai.send', '发送')}
                aria-label={t('query.ai.send', '发送')}
              >
                <Send className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
