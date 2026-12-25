import { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, CheckCircle2, Copy, Loader2 } from "lucide-react";
import type { LocaleId } from "../../shared/protocol.ts";
import type { ToolCallItem } from "../lib/chat-state.ts";
import { t } from "../lib/i18n.ts";
import { formatToolDuration, toolSummary } from "../lib/tool-summary.ts";
import { cn } from "../lib/utils.ts";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "./ui/trace.tsx";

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

  const traceStatus: "running" | "error" | "pending" | undefined =
    tool.status === "running"
      ? "running"
      : tool.status === "pending"
        ? "pending"
        : tool.status === "error"
          ? "error"
          : undefined;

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
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger className="w-full justify-start text-[11.5px]">
        <TraceLine status={traceStatus} className="gap-1.5 text-[11.5px]">
          <TraceIcon className="[&_svg:not([class*='size-'])]:size-3.5">
            <StatusIcon
              className={cn(
                "h-3.5 w-3.5",
                (tool.status === "running" || tool.status === "pending") &&
                  "animate-spin",
                tool.status === "success" && "text-emerald-600 dark:text-emerald-400",
                tool.status === "error" && "text-destructive",
              )}
            />
          </TraceIcon>
          <TraceTitle className="font-mono text-[11.5px]">
            <span className="font-semibold text-foreground">{summary.name}</span>
            {summary.args && (
              <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
                {summary.args}
              </span>
            )}
          </TraceTitle>
          {duration && (
            <TraceDescription className="font-mono text-[10px]">
              {duration}
            </TraceDescription>
          )}
        </TraceLine>
      </TraceCollapsibleTrigger>

      <TraceCollapsibleContent className="text-[11px]">
        <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-2.5">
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
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
