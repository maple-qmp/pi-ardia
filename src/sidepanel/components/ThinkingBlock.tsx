import { useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import type { LocaleId } from "../../shared/protocol.ts";
import { t } from "../lib/i18n.ts";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "./ui/trace.tsx";

export interface ThinkingBlockProps {
  text: string;
  streaming?: boolean;
  locale: LocaleId;
}

export function ThinkingBlock({ text, streaming, locale }: ThinkingBlockProps) {
  const [open, setOpen] = useState(false);
  if (!text.trim()) return null;

  return (
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger className="text-[11.5px]">
        <TraceLine status={streaming ? "running" : undefined} className="gap-1.5 text-[11.5px]">
          <TraceIcon className="[&_svg:not([class*='size-'])]:size-3.5">
            {streaming ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
          </TraceIcon>
          <TraceTitle>
            {streaming ? t(locale, "thinkingStreaming") : t(locale, "thinkingBlock")}
          </TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[12px] leading-relaxed text-muted-foreground">
          {text}
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
