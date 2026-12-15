import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { DUCKDB_MONACO_LANGUAGE_ID } from '../monacoDuckDBLanguage';
import { resolveEditorFontFamily, syncMonacoTheme } from '../monacoDuckDBTheme';
import { ensureMonacoFontsSynced } from '../monacoFontSync';
import { getMonaco } from '../monacoSetup';
import { useSqlEditorDarkMode } from '../useSqlEditorDarkMode';

export interface SQLChangePreviewDialogProps {
  beforeSql: string;
  afterSql: string;
  targetLabel: string;
  target?: 'full' | 'selection';
  selectionRange?: {
    start_line: number;
    start_column: number;
    end_line: number;
    end_column: number;
  } | null;
  summary?: string;
  stale: boolean;
  targetClosed: boolean;
  onCancel: () => void;
  onApply: () => void;
}

export function SQLChangePreviewDialog({
  beforeSql,
  afterSql,
  targetLabel,
  target = 'full',
  selectionRange,
  summary,
  stale,
  targetClosed,
  onCancel,
  onApply,
}: SQLChangePreviewDialogProps) {
  const { t } = useTranslation('common');
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const isDarkMode = useSqlEditorDarkMode();
  const isSelectionTarget = target === 'selection';

  useEffect(() => {
    if (!host) return;
    const monaco = getMonaco();
    syncMonacoTheme(monaco, isDarkMode);
    const fontFamily = resolveEditorFontFamily();
    const fontSize = 13;

    const originalModel = monaco.editor.createModel(beforeSql, DUCKDB_MONACO_LANGUAGE_ID);
    const modifiedModel = monaco.editor.createModel(afterSql, DUCKDB_MONACO_LANGUAGE_ID);
    const diffEditor = monaco.editor.createDiffEditor(host, {
      readOnly: true,
      originalEditable: false,
      renderSideBySide: true,
      enableSplitViewResizing: false,
      automaticLayout: true,
      wordWrap: 'on',
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      lineNumbers: 'on',
      renderOverviewRuler: false,
      fontFamily,
      fontSize,
      padding: { top: 8, bottom: 8 },
      unicodeHighlight: {
        ambiguousCharacters: false,
        invisibleCharacters: false,
        nonBasicASCII: false,
        includeComments: false,
        includeStrings: false,
      },
    });

    const disposeFontSync = ensureMonacoFontsSynced(monaco, {
      fontFamily,
      fontSize,
    });

    diffEditor.setModel({ original: originalModel, modified: modifiedModel });

    const beforeLabel = t('query.ai.changePreview.before');
    const afterLabel = t('query.ai.changePreview.after');
    diffEditor.getOriginalEditor().getDomNode()?.setAttribute('aria-label', beforeLabel);
    diffEditor.getModifiedEditor().getDomNode()?.setAttribute('aria-label', afterLabel);

    return () => {
      disposeFontSync();
      diffEditor.dispose();
      originalModel.dispose();
      modifiedModel.dispose();
    };
  }, [host, beforeSql, afterSql, t, isDarkMode]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent className="flex max-h-[85dvh] w-[calc(100%-2rem)] max-w-5xl flex-col gap-4 p-5">
        <DialogHeader className="pr-6 text-left">
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <span>{t('query.ai.changePreview.title')}</span>
            {isSelectionTarget && (
              <span className="rounded border border-border bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">
                {selectionRange
                  ? `${t('query.ai.changePreview.selectionTarget', '选中区域')} L${selectionRange.start_line}:${selectionRange.start_column}–L${selectionRange.end_line}:${selectionRange.end_column}`
                  : t('query.ai.changePreview.selectionTarget', '选中区域')}
              </span>
            )}
          </DialogTitle>
          <DialogDescription>
            {isSelectionTarget
              ? t(
                  'query.ai.changePreview.selectionDescription',
                  '仅替换 {{target}} 中选中的 SQL 片段，其余内容保持不变。',
                  { target: targetLabel },
                )
              : t('query.ai.changePreview.description', { target: targetLabel })}
          </DialogDescription>
          {summary && (
            <p className="text-xs text-muted-foreground">{summary}</p>
          )}
        </DialogHeader>
        <div className="flex flex-wrap gap-4 text-xs">
          <span className="text-error">{t('query.ai.changePreview.removed')}</span>
          <span className="text-success">{t('query.ai.changePreview.added')}</span>
        </div>
        <div className="flex flex-col overflow-hidden rounded-md border border-border bg-background">
          <div className="grid grid-cols-2 border-b border-border bg-surface text-xs font-medium text-foreground">
            <div className="border-r border-border px-3 py-2">{t('query.ai.changePreview.before')}</div>
            <div className="px-3 py-2">{t('query.ai.changePreview.after')}</div>
          </div>
          <div ref={setHost} className="h-80 w-full" />
        </div>
        {(targetClosed || stale || beforeSql === afterSql) && (
          <p role="status" className="text-sm text-muted-foreground">
            {t(
              targetClosed
                ? 'query.ai.changePreview.closed'
                : stale
                  ? 'query.ai.changePreview.stale'
                  : 'query.ai.changePreview.same'
            )}
          </p>
        )}
        <DialogFooter className="flex-row items-center justify-end gap-2 space-x-0">
          <Button variant="subtle" size="sm" className="h-8" onClick={onCancel}>
            {t('actions.cancel')}
          </Button>
          <Button
            size="sm"
            className="h-8"
            disabled={targetClosed || beforeSql === afterSql}
            onClick={onApply}
          >
            {isSelectionTarget
              ? t('query.ai.applySelection', '应用到选区')
              : t('query.ai.changePreview.apply')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
