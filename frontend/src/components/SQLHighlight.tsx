/**
 * SQL 语法高亮组件（只读）
 * 使用本地离线 Monaco Editor 的静态着色 API（monaco.editor.colorize）生成纯 DOM 高亮，
 * 不创建重型编辑器实例，兼顾多卡片列表性能与 DuckDB 2.0 词法/双主题 100% 一致性。
 */
import React, { useEffect, useState } from 'react';
import { DUCKDB_MONACO_LANGUAGE_ID } from '@/Query/SQLQuery/monacoDuckDBLanguage';
import { syncMonacoTheme } from '@/Query/SQLQuery/monacoDuckDBTheme';
import { getMonaco } from '@/Query/SQLQuery/monacoSetup';
import { useSqlEditorDarkMode } from '@/Query/SQLQuery/useSqlEditorDarkMode';
import { cn } from '@/lib/utils';

export interface SQLHighlightProps {
  sql: string;
  className?: string;
  minHeight?: string;
  maxHeight?: string;
  /** 列表卡片等紧凑场景 */
  compact?: boolean;
  /** 弹窗等大段预览：允许滚轮滚动（默认 false 以免挡住列表点击） */
  scrollable?: boolean;
  'data-testid'?: string;
}

export const SQLHighlight: React.FC<SQLHighlightProps> = ({
  sql,
  className,
  minHeight = '100px',
  maxHeight = '300px',
  compact = false,
  scrollable = false,
  'data-testid': dataTestId,
}) => {
  const isDarkMode = useSqlEditorDarkMode();
  const [highlightedHtml, setHighlightedHtml] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    try {
      const monaco = getMonaco();
      syncMonacoTheme(monaco, isDarkMode);

      if (!sql) {
        setHighlightedHtml('');
        return;
      }

      void monaco.editor
        .colorize(sql, DUCKDB_MONACO_LANGUAGE_ID, { tabSize: 2 })
        .then((html) => {
          if (!cancelled) {
            setHighlightedHtml(html);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setHighlightedHtml(null);
          }
        });
    } catch {
      setHighlightedHtml(null);
    }

    return () => {
      cancelled = true;
    };
  }, [sql, isDarkMode]);

  return (
    <div
      data-testid={dataTestId}
      className={cn(
        'border border-border rounded-lg h-full text-foreground',
        scrollable ? 'overflow-auto pointer-events-auto' : 'overflow-hidden pointer-events-none',
        isDarkMode ? 'bg-transparent' : 'bg-background',
        className
      )}
      style={{ minHeight, maxHeight }}
    >
      {highlightedHtml !== null ? (
        <pre
          className={cn(
            'm-0 font-mono whitespace-pre-wrap break-words leading-relaxed',
            compact ? 'text-xs px-1.5 py-1' : 'text-sm px-2.5 py-2'
          )}
          // Monaco colorize() escapes user text internally and emits only token <span>/<br/> markup.
          dangerouslySetInnerHTML={{ __html: highlightedHtml }}
        />
      ) : (
        <pre
          className={cn(
            'm-0 font-mono whitespace-pre-wrap break-words leading-relaxed',
            compact ? 'text-xs px-1.5 py-1' : 'text-sm px-2.5 py-2'
          )}
        >
          {sql}
        </pre>
      )}
    </div>
  );
};

export default SQLHighlight;
