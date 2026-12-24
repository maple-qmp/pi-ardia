import { useState } from "react";
import { ChevronRight, Loader2, Sparkles } from "lucide-react";
import type { LocaleId } from "../../shared/protocol.ts";
import { t } from "../lib/i18n.ts";
import { cn } from "../lib/utils.ts";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible.tsx";

export interface ThinkingBlockProps {
  text: string;
  streaming?: boolean;
  locale: LocaleId;
}

export function ThinkingBlock({ text, streaming, locale }: ThinkingBlockProps) {
  const [open, setOpen] = useState(false);
  if (!text.trim()) return null;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="rounded-lg border border-border/70 bg-muted/40"
    >
      <CollapsibleTrigger className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring cursor-pointer">
        <ChevronRight
          className={cn(
            "h-3 w-3 shrink-0 transition-transform duration-150",
            open && "rotate-90",
          )}
        />
        {streaming ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
        ) : (
          <Sparkles className="h-3 w-3 shrink-0" />
        )}
        <span className="font-medium">
          {streaming ? t(locale, "thinkingStreaming") : t(locale, "thinkingBlock")}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-border/60 px-2.5 py-2">
        <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[12px] leading-relaxed text-muted-foreground">
          {text}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
