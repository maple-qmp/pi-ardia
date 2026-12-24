import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Loader2,
  Wrench,
} from "lucide-react";
import type { LocaleId } from "../../shared/protocol.ts";
import type { ToolCallItem } from "../lib/chat-state.ts";
import { t } from "../lib/i18n.ts";
import { formatToolDuration, toolSummary } from "../lib/tool-summary.ts";
import { cn } from "../lib/utils.ts";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible.tsx";

export interface ToolCallCardProps {
  tool: ToolCallItem;
  locale: LocaleId;
  workspace?: string | null;
}

function formatArgs(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function ToolCallCard({ tool, locale, workspace }: ToolCallCardProps) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const summary = toolSummary(tool.name, tool.args, workspace ?? undefined);
  const duration = formatToolDuration(tool.durationMs);

  const StatusIcon =
    tool.status === "running" || tool.status === "pending"
      ? Loader2
      : tool.status === "error"
        ? AlertCircle
        : CheckCircle2;

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      // Ignore clipboard failures.
    }
  };

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className={cn(
        "overflow-hidden rounded-xl border border-border bg-card/70 transition-colors",
        tool.status === "error" && "border-destructive/40",
      )}
    >
      <CollapsibleTrigger className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring cursor-pointer">
        <ChevronRight
          className={cn(
            "h-3 w-3 shrink-0 text-muted-foreground transition-transform duration-150",
            open && "rotate-90",
          )}
        />
        <Wrench className="h-3 w-3 shrink-0 text-muted-foreground/80" />
        <span className="shrink-0 font-mono text-[11.5px] font-semibold text-foreground">
          {summary.name}
        </span>
        {summary.args && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
            {summary.args}
          </span>
        )}
        {!summary.args && <span className="flex-1" />}
        {duration && (
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
            {duration}
          </span>
        )}
        <StatusIcon
          className={cn(
            "h-3.5 w-3.5 shrink-0",
            (tool.status === "running" || tool.status === "pending") &&
              "animate-spin text-muted-foreground",
            tool.status === "success" && "text-emerald-600 dark:text-emerald-400",
            tool.status === "error" && "text-destructive",
          )}
        />
      </CollapsibleTrigger>

      <CollapsibleContent className="border-t border-border bg-muted/40 px-2.5 py-2 text-[11px]">
        <div className="space-y-2">
          {tool.args && (
            <div>
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(locale, "toolArguments")}
              </div>
              <pre className="max-h-36 overflow-auto rounded-lg border border-border bg-card p-2 font-mono text-[11px] leading-relaxed text-foreground">
                {formatArgs(tool.args)}
              </pre>
            </div>
          )}

          {tool.diff && (
            <div>
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(locale, "toolDiff")}
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg border border-border bg-card p-2 font-mono text-[11px] leading-relaxed text-foreground">
                {tool.diff}
              </pre>
            </div>
          )}

          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(locale, "toolOutput")}
              </span>
              {tool.output && (
                <button
                  type="button"
                  onClick={() => void handleCopy(tool.output ?? "")}
                  className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
                >
                  {copied ? (
                    <>
                      <Check className="h-2.5 w-2.5 text-emerald-600 dark:text-emerald-400" />
                      <span>{t(locale, "copied")}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-2.5 w-2.5" />
                      <span>{t(locale, "copy")}</span>
                    </>
                  )}
                </button>
              )}
            </div>
            {tool.output ? (
              <pre
                className={cn(
                  "max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-2 font-mono text-[11px] leading-relaxed",
                  tool.status === "error"
                    ? "text-destructive"
                    : "text-foreground/90",
                )}
              >
                {tool.output}
              </pre>
            ) : (
              <p className="italic text-muted-foreground">
                {tool.status === "running" || tool.status === "pending"
                  ? t(locale, "toolRunning")
                  : t(locale, "toolNoOutput")}
              </p>
            )}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
