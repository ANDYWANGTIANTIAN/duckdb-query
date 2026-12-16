import * as React from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Check,
  Code2,
  Columns2,
  Copy,
  Download,
  Eye,
  FileText,
  Pencil,
  Play,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { SQLHighlight } from '@/components/SQLHighlight';
import { isTauri } from '@/desktop/openExternal';
import { pickSavePath, writeTextToPath } from '@/desktop/saveLocal';
import { showErrorToast } from '@/utils/toastHelpers';
import { cn } from '@/lib/utils';

export type MarkdownViewMode = 'preview' | 'split' | 'edit';

export interface MarkdownPagePanelProps {
  title: string;
  content: string;
  onTitleChange: (nextTitle: string) => void;
  onContentChange: (nextContent: string) => void;
  onOpenSqlInNewTab?: (sql: string) => void;
  onRunSql?: (sql: string) => void | Promise<void>;
}

const SQL_LANGUAGES = new Set([
  'sql',
  'duckdb',
  'postgres',
  'postgresql',
  'mysql',
  'sqlite',
  'oracle',
]);

function extractLanguage(className?: string): string | null {
  if (!className) return null;
  const match = /language-([a-z0-9_+-]+)/i.exec(className);
  return match ? match[1].toLowerCase() : null;
}

function buildMarkdownFilename(title: string): string {
  const cleaned = title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 80);
  const base = cleaned || 'markdown-note';
  return base.endsWith('.md') ? base : `${base}.md`;
}

export const MarkdownPagePanel: React.FC<MarkdownPagePanelProps> = ({
  title,
  content,
  onTitleChange,
  onContentChange,
  onOpenSqlInNewTab,
  onRunSql,
}) => {
  const { t } = useTranslation('common');
  const [mode, setMode] = React.useState<MarkdownViewMode>(() =>
    content.trim() ? 'preview' : 'split',
  );
  const [copied, setCopied] = React.useState(false);
  const [exporting, setExporting] = React.useState(false);

  const handleCopy = React.useCallback(async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch (error) {
      showErrorToast(t, error as Error, t('query.markdown.exportFailed', '导出失败'));
    }
  }, [content, t]);

  const handleExport = React.useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    const fileName = buildMarkdownFilename(title);
    try {
      if (isTauri()) {
        const targetPath = await pickSavePath(fileName);
        if (!targetPath) return;
        await writeTextToPath(targetPath, content);
        toast.success(t('query.markdown.exported', '已导出 Markdown 文件'));
        return;
      }
      const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      toast.success(t('query.markdown.exported', '已导出 Markdown 文件'));
    } catch (error) {
      showErrorToast(t, error as Error, t('query.markdown.exportFailed', '导出 Markdown 失败'));
    } finally {
      setExporting(false);
    }
  }, [content, exporting, t, title]);

  const markdownComponents = React.useMemo(
    () => ({
      h1: ({ node: _n, ...p }: React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown }) => (
        <h1 className="mb-3 mt-1 border-b border-border pb-2 text-xl font-semibold text-foreground" {...p} />
      ),
      h2: ({ node: _n, ...p }: React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown }) => (
        <h2 className="mb-2 mt-5 border-b border-border/60 pb-1 text-lg font-semibold text-foreground" {...p} />
      ),
      h3: ({ node: _n, ...p }: React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown }) => (
        <h3 className="mb-1.5 mt-4 text-base font-semibold text-foreground" {...p} />
      ),
      h4: ({ node: _n, ...p }: React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown }) => (
        <h4 className="mb-1 mt-3 text-sm font-semibold text-foreground" {...p} />
      ),
      p: ({ node: _n, ...p }: React.HTMLAttributes<HTMLParagraphElement> & { node?: unknown }) => (
        <p className="my-2 text-sm leading-relaxed text-foreground" {...p} />
      ),
      ul: ({ node: _n, ...p }: React.HTMLAttributes<HTMLUListElement> & { node?: unknown }) => (
        <ul className="my-2 list-disc space-y-1 pl-6 text-sm text-foreground" {...p} />
      ),
      ol: ({ node: _n, ...p }: React.HTMLAttributes<HTMLOListElement> & { node?: unknown }) => (
        <ol className="my-2 list-decimal space-y-1 pl-6 text-sm text-foreground" {...p} />
      ),
      li: ({ node: _n, ...p }: React.HTMLAttributes<HTMLLIElement> & { node?: unknown }) => (
        <li className="leading-relaxed" {...p} />
      ),
      strong: ({ node: _n, ...p }: React.HTMLAttributes<HTMLElement> & { node?: unknown }) => (
        <strong className="font-semibold text-foreground" {...p} />
      ),
      a: ({ node: _n, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) => (
        <a
          className="text-primary-ink underline underline-offset-2 hover:opacity-90"
          target="_blank"
          rel="noreferrer"
          {...p}
        />
      ),
      hr: () => <hr className="my-4 border-border" />,
      blockquote: ({ node: _n, ...p }: React.BlockquoteHTMLAttributes<HTMLQuoteElement> & { node?: unknown }) => (
        <blockquote
          className="my-3 border-l-2 border-primary/60 bg-surface/60 px-3 py-1.5 text-sm text-muted-foreground"
          {...p}
        />
      ),
      table: ({ node: _n, ...p }: React.TableHTMLAttributes<HTMLTableElement> & { node?: unknown }) => (
        <div className="my-3 overflow-x-auto rounded-lg border border-border">
          <table className="w-max min-w-full border-collapse text-sm" {...p} />
        </div>
      ),
      thead: ({ node: _n, ...p }: React.HTMLAttributes<HTMLTableSectionElement> & { node?: unknown }) => (
        <thead className="bg-surface text-left" {...p} />
      ),
      th: ({ node: _n, ...p }: React.ThHTMLAttributes<HTMLTableCellElement> & { node?: unknown }) => (
        <th
          className="whitespace-nowrap border-b border-border px-3 py-2 text-xs font-semibold text-foreground"
          {...p}
        />
      ),
      td: ({ node: _n, ...p }: React.TdHTMLAttributes<HTMLTableCellElement> & { node?: unknown }) => (
        <td
          className="whitespace-nowrap border-b border-border/60 px-3 py-1.5 text-xs text-foreground"
          {...p}
        />
      ),
      pre: ({ children }: React.HTMLAttributes<HTMLPreElement>) => <>{children}</>,
      code: ({
        node: _n,
        className,
        children,
        ...rest
      }: React.HTMLAttributes<HTMLElement> & { node?: unknown }) => {
        const lang = extractLanguage(className);
        const text = String(children).replace(/\n$/, '');
        const isBlock = Boolean(lang) || text.includes('\n');

        if (!isBlock) {
          return (
            <code
              className="rounded bg-surface-elevated px-1.5 py-0.5 font-mono text-xs text-foreground"
              {...rest}
            >
              {children}
            </code>
          );
        }

        if (lang && SQL_LANGUAGES.has(lang)) {
          return (
            <div className="my-3 overflow-hidden rounded-lg border border-border bg-background">
              <SQLHighlight
                sql={text}
                compact
                scrollable
                minHeight="40px"
                maxHeight="320px"
                className="rounded-none border-0"
              />
              {(onOpenSqlInNewTab || onRunSql) && (
                <div className="flex items-center justify-end gap-1.5 border-t border-border bg-surface px-2.5 py-1.5">
                  {onOpenSqlInNewTab && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 gap-1 px-2 text-xs"
                      onClick={() => onOpenSqlInNewTab(text)}
                    >
                      <Code2 className="h-3.5 w-3.5" />
                      <span>{t('query.markdown.openInSql', '在 SQL 页打开')}</span>
                    </Button>
                  )}
                  {onRunSql && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="h-7 gap-1 px-2.5 text-xs"
                      onClick={() => void onRunSql(text)}
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>{t('query.markdown.runSql', '执行')}</span>
                    </Button>
                  )}
                </div>
              )}
            </div>
          );
        }

        return (
          <pre className="my-3 overflow-x-auto rounded-lg border border-border bg-surface p-3 font-mono text-xs leading-relaxed text-foreground">
            <code {...rest}>{text}</code>
          </pre>
        );
      },
    }),
    [onOpenSqlInNewTab, onRunSql, t],
  );

  const renderPreview = () => (
    <div className="h-full min-h-0 overflow-y-auto px-6 py-4">
      {content.trim() ? (
        <article className="mx-auto max-w-4xl">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
            {content}
          </ReactMarkdown>
        </article>
      ) : (
        <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
          {t('query.markdown.emptyPreview', '暂无内容，请在编辑区输入 Markdown 或让 AI 生成报告')}
        </div>
      )}
    </div>
  );

  const renderEditor = () => (
    <div className="flex h-full min-h-0 flex-col bg-background p-3">
      <Textarea
        value={content}
        onChange={(event) => onContentChange(event.target.value)}
        placeholder={t('query.markdown.placeholder', '在此编写 Markdown 文档、分析底稿或查询说明...')}
        aria-label={t('query.markdown.edit', '编辑')}
        className="h-full min-h-0 flex-1 resize-none border-0 bg-transparent p-1 font-mono text-sm leading-relaxed shadow-none focus-visible:ring-0 focus-visible:ring-offset-0"
      />
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* 顶部工具栏 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-surface px-3 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
          <Input
            value={title}
            onChange={(event) => onTitleChange(event.target.value)}
            placeholder={t('query.markdown.titlePlaceholder', '文档标题')}
            aria-label={t('query.markdown.titlePlaceholder', '文档标题')}
            className="h-7 max-w-xs border-transparent bg-transparent px-1.5 text-sm font-medium shadow-none hover:border-border focus-visible:border-border focus-visible:bg-background"
          />
        </div>

        {/* 预览 | 分屏 | 编辑 分段切换 */}
        <div
          role="group"
          aria-label={t('query.markdown.preview', '预览')}
          className="inline-flex items-center rounded-md border border-border bg-background p-0.5"
        >
          <Button
            type="button"
            variant={mode === 'preview' ? 'secondary' : 'ghost'}
            size="sm"
            className={cn('h-6 gap-1 px-2 text-xs', mode === 'preview' && 'font-medium')}
            onClick={() => setMode('preview')}
            aria-pressed={mode === 'preview'}
          >
            <Eye className="h-3.5 w-3.5" />
            <span>{t('query.markdown.preview', '预览')}</span>
          </Button>
          <Button
            type="button"
            variant={mode === 'split' ? 'secondary' : 'ghost'}
            size="sm"
            className={cn('h-6 gap-1 px-2 text-xs', mode === 'split' && 'font-medium')}
            onClick={() => setMode('split')}
            aria-pressed={mode === 'split'}
          >
            <Columns2 className="h-3.5 w-3.5" />
            <span>{t('query.markdown.split', '分屏')}</span>
          </Button>
          <Button
            type="button"
            variant={mode === 'edit' ? 'secondary' : 'ghost'}
            size="sm"
            className={cn('h-6 gap-1 px-2 text-xs', mode === 'edit' && 'font-medium')}
            onClick={() => setMode('edit')}
            aria-pressed={mode === 'edit'}
          >
            <Pencil className="h-3.5 w-3.5" />
            <span>{t('query.markdown.edit', '编辑')}</span>
          </Button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            onClick={() => void handleCopy()}
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-success" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span>
              {copied
                ? t('query.markdown.copied', '已复制')
                : t('query.markdown.copy', '复制 Markdown')}
            </span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={exporting}
            className="h-7 gap-1 px-2.5 text-xs"
            onClick={() => void handleExport()}
          >
            <Download className="h-3.5 w-3.5" />
            <span>{t('query.markdown.exportMd', '导出 .md')}</span>
          </Button>
        </div>
      </div>

      {/* 主内容区 */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {mode === 'preview' && renderPreview()}
        {mode === 'edit' && renderEditor()}
        {mode === 'split' && (
          <div className="grid h-full min-h-0 grid-cols-1 divide-y divide-border md:grid-cols-2 md:divide-x md:divide-y-0">
            <div className="min-h-0 overflow-hidden">{renderEditor()}</div>
            <div className="min-h-0 overflow-hidden bg-background">{renderPreview()}</div>
          </div>
        )}
      </div>
    </div>
  );
};

export default MarkdownPagePanel;
