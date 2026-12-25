import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import type { LocaleId } from "../../shared/protocol.ts";
import { t } from "../lib/i18n.ts";
import { formatToolDuration, getThinkingPreview } from "../lib/tool-summary.ts";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "./ui/trace.tsx";

export interface ThinkingBlockProps {
  text: string;
  streaming?: boolean;
  durationMs?: number;
  locale: LocaleId;
}

export function ThinkingBlock({
  text,
  streaming,
  durationMs,
  locale,
}: ThinkingBlockProps) {
  const isStreaming = Boolean(streaming);
  const [open, setOpen] = useState(isStreaming);
  const userToggledRef = useRef(false);
  const prevStreamingRef = useRef(isStreaming);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const wasStreaming = prevStreamingRef.current;
    prevStreamingRef.current = isStreaming;
    if (userToggledRef.current) return;
    if (isStreaming && !wasStreaming) {
      setOpen(true);
    } else if (!isStreaming && wasStreaming) {
      setOpen(false);
    }
  }, [isStreaming]);

  useEffect(() => {
    if (!isStreaming || !open) return;
    const el = contentRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [isStreaming, open, text]);

  const preview = useMemo(
    () => (open || isStreaming ? "" : getThinkingPreview(text)),
    [isStreaming, open, text],
  );
  const durationLabel = formatToolDuration(durationMs);

  if (!text.trim()) return null;

  return (
    <div
      data-slot="thinking-card"
      className="rounded-xl border border-border/75 bg-card/70 px-2.5 py-1.5"
    >
      <TraceCollapsible
        open={open}
        onOpenChange={(nextOpen) => {
          userToggledRef.current = true;
          setOpen(nextOpen);
        }}
      >
        <TraceCollapsibleTrigger className="w-full justify-between text-[14.5px]">
          <TraceLine
            status={isStreaming ? "running" : undefined}
            className="w-full gap-1.5 text-[14.5px]"
          >
            <TraceIcon className="[&_svg:not([class*='size-'])]:size-3.5">
              {isStreaming ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
            </TraceIcon>
            <TraceTitle className="shrink-0 font-medium text-foreground/90">
              {isStreaming ? t(locale, "thinkingStreaming") : t(locale, "thinkingBlock")}
            </TraceTitle>
            {preview && (
              <span className="min-w-0 flex-1 truncate text-[14px] font-normal text-muted-foreground/85">
                {preview}
              </span>
            )}
            {durationLabel && !isStreaming && (
              <TraceDescription className="ml-auto font-mono text-[13px]">
                {durationLabel}
              </TraceDescription>
            )}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="ml-[calc(--spacing(2)-1px)] pl-3 pr-0.5">
          <div
            ref={contentRef}
            className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[15px] leading-relaxed text-muted-foreground"
          >
            {text}
          </div>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </div>
  );
}
