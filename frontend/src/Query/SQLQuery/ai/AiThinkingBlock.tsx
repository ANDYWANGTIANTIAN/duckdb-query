import { useEffect, useRef, useState } from 'react';
import { Brain, ChevronRight } from 'lucide-react';

export interface AiThinkingBlockProps {
  thinking: string;
  streaming: boolean;
  title: string;
  runningTitle: string;
}

/** 可折叠的思考过程块（消费 thinking_delta，流式结束后自动折叠）。 */
export function AiThinkingBlock({
  thinking,
  streaming,
  title,
  runningTitle,
}: AiThinkingBlockProps) {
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

  if (!thinking) return null;

  return (
    <div className="rounded-lg border border-border/60 bg-background/50">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <Brain
          className={`h-3.5 w-3.5 shrink-0 text-primary-ink ${streaming ? 'animate-pulse' : ''}`}
        />
        <span className="truncate">{streaming ? runningTitle : title}</span>
        <ChevronRight
          className={`ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground/70 transition-transform ${
            open ? 'rotate-90' : ''
          }`}
        />
      </button>
      {open && (
        <div className="max-h-40 overflow-y-auto border-t border-border/60 px-2.5 py-2 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {thinking}
        </div>
      )}
    </div>
  );
}
