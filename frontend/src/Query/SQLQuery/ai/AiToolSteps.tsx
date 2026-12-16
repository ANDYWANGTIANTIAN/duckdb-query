import { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, CircleAlert, Loader2, Wrench } from 'lucide-react';
import type { AgentStep } from './aiTypes';

export interface AiToolStepsProps {
  steps: AgentStep[];
  streaming: boolean;
  runningTitle: string;
  doneTitle: string;
}

/** 紧凑可折叠的工具执行步骤条：运行中展开，完成后自动折叠。 */
export function AiToolSteps({
  steps,
  streaming,
  runningTitle,
  doneTitle,
}: AiToolStepsProps) {
  const [open, setOpen] = useState(streaming);
  const prevStreaming = useRef(streaming);

  useEffect(() => {
    if (streaming) {
      setOpen(true);
    } else if (prevStreaming.current) {
      setOpen(false);
    }
    prevStreaming.current = streaming;
  }, [streaming]);

  if (!steps.length) return null;

  const hasError = steps.some((s) => !s.running && s.ok === false);

  return (
    <div className="rounded-lg border border-border/60 bg-background/50">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        {streaming ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary-ink" />
        ) : hasError ? (
          <CircleAlert className="h-3.5 w-3.5 shrink-0 text-warning" />
        ) : (
          <Wrench className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="truncate">{streaming ? runningTitle : doneTitle}</span>
        <ChevronRight
          className={`ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground/70 transition-transform ${
            open ? 'rotate-90' : ''
          }`}
        />
      </button>
      {open && (
        <div className="space-y-1.5 border-t border-border/60 px-2.5 py-2">
          {steps.map((step) => {
            const failed = !step.running && step.ok === false;
            return (
              <div key={step.id} className="flex items-start gap-2 text-xs">
                <span className="mt-0.5 shrink-0">
                  {step.running ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-primary-ink" />
                  ) : step.ok ? (
                    <Check className="h-3.5 w-3.5 text-success" />
                  ) : (
                    <CircleAlert className="h-3.5 w-3.5 text-error" />
                  )}
                </span>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
                      {step.tool}
                    </span>
                    {!failed && step.summary && (
                      <span className="min-w-0 flex-1 truncate text-muted-foreground">
                        {step.summary}
                      </span>
                    )}
                  </div>
                  {failed && step.summary && (
                    <p className="leading-snug text-error wrap-anywhere">{step.summary}</p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
