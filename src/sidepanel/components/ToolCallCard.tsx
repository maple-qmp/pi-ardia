import { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, CheckCircle2, Copy, Loader2, Square } from "lucide-react";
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
  aborted?: boolean;
  defaultOpen?: boolean;
}

function formatArgs(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function ToolCallCard({
  tool,
  locale,
  workspace,
  aborted = false,
  defaultOpen = false,
}: ToolCallCardProps) {
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const prevDefaultOpenRef = useRef(Boolean(defaultOpen));
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const wasDefaultOpen = prevDefaultOpenRef.current;
    prevDefaultOpenRef.current = Boolean(defaultOpen);
    if (defaultOpen && !wasDefaultOpen) {
      setOpen(true);
    }
  }, [defaultOpen]);

  const isInFlight = tool.status === "running" || tool.status === "pending";
  const isAbortedInFlight = Boolean(aborted && isInFlight);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isInFlight || isAbortedInFlight || tool.startedAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [isAbortedInFlight, isInFlight, tool.startedAt]);

  const summary = toolSummary(tool.name, tool.args, workspace ?? undefined);
  const elapsedMs =
    isInFlight && !isAbortedInFlight && tool.startedAt !== undefined
      ? Math.max(0, now - tool.startedAt)
      : undefined;
  const duration =
    tool.durationMs !== undefined
      ? formatToolDuration(tool.durationMs)
      : elapsedMs !== undefined && elapsedMs >= 1000
        ? formatToolDuration(elapsedMs)
        : "";

  const traceStatus: "running" | "error" | "pending" | undefined = isAbortedInFlight
    ? undefined
    : tool.status === "running"
      ? "running"
      : tool.status === "pending"
        ? "pending"
        : tool.status === "error"
          ? "error"
          : undefined;

  const StatusIcon = isAbortedInFlight
    ? Square
    : isInFlight
      ? Loader2
      : tool.status === "error"
        ? AlertCircle
        : CheckCircle2;

  const statusBadge = isAbortedInFlight
    ? t(locale, "toolAborted")
    : tool.status === "running"
      ? t(locale, "toolRunning")
      : tool.status === "pending"
        ? t(locale, "toolPending")
        : tool.status === "error"
          ? t(locale, "toolError")
          : "";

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
    <div
      data-slot="tool-call-card"
      className={cn(
        "rounded-xl border border-border/75 bg-card/70 px-2.5 py-1.5",
        tool.status === "error" && "border-destructive/35 bg-destructive/5",
      )}
    >
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger className="w-full justify-between text-[11.5px]">
          <TraceLine status={traceStatus} className="w-full gap-1.5 text-[11.5px]">
            <TraceIcon className="[&_svg:not([class*='size-'])]:size-3.5">
              <StatusIcon
                className={cn(
                  "h-3.5 w-3.5",
                  isInFlight && !isAbortedInFlight && "animate-spin",
                  isAbortedInFlight && "h-2.5 w-2.5 fill-current text-muted-foreground",
                  tool.status === "success" && "text-emerald-600 dark:text-emerald-400",
                  tool.status === "error" && "text-destructive",
                )}
              />
            </TraceIcon>
            <TraceTitle className="flex-1 font-mono text-[11.5px]">
              <span className="font-semibold text-foreground">{summary.name}</span>
              {summary.args && (
                <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
                  {summary.args}
                </span>
              )}
            </TraceTitle>
            {statusBadge && (
              <span
                data-slot="tool-status-badge"
                className={cn(
                  "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none",
                  isAbortedInFlight && "bg-muted text-muted-foreground",
                  isInFlight && !isAbortedInFlight && "bg-muted text-muted-foreground",
                  tool.status === "error" && "bg-destructive/15 text-destructive",
                )}
              >
                {statusBadge}
              </span>
            )}
            {duration && (
              <TraceDescription className="font-mono text-[10px]">
                {duration}
              </TraceDescription>
            )}
          </TraceLine>
        </TraceCollapsibleTrigger>

        <TraceCollapsibleContent className="ml-[calc(--spacing(2)-1px)] pl-3 pr-0.5 text-[11px]">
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
                  {isAbortedInFlight
                    ? t(locale, "toolAborted")
                    : isInFlight
                      ? t(locale, "toolRunning")
                      : t(locale, "toolNoOutput")}
                </p>
              )}
            </div>
          </div>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </div>
  );
}
