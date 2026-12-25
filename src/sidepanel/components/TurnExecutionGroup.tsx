import { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import type { LocaleId } from "../../shared/protocol.ts";
import { t } from "../lib/i18n.ts";
import {
  formatTurnGroupSummary,
  formatTurnProgressLabel,
  resolveTurnGroupNextOpen,
  type TurnExecutionGroupModel,
  type TurnExecutionStep,
} from "../lib/turn-groups.ts";
import { cn } from "../lib/utils.ts";
import { MarkdownRenderer } from "./MarkdownRenderer.tsx";
import { ThinkingBlock } from "./ThinkingBlock.tsx";
import { ToolCallCard } from "./ToolCallCard.tsx";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "./ui/trace.tsx";

export interface TurnExecutionGroupProps {
  group: TurnExecutionGroupModel;
  locale: LocaleId;
  workspace?: string | null;
  hasPendingInteraction?: boolean;
}

function renderStep(
  step: TurnExecutionStep,
  locale: LocaleId,
  workspace?: string | null,
  autoExpandError = false,
  isExecuting = false,
) {
  if (step.kind === "thinking") {
    return (
      <ThinkingBlock
        key={step.key}
        text={step.text}
        streaming={step.streaming}
        durationMs={step.durationMs}
        locale={locale}
      />
    );
  }
  if (step.kind === "tool") {
    return (
      <ToolCallCard
        key={step.key}
        tool={step.tool}
        locale={locale}
        workspace={workspace}
        aborted={step.aborted}
        defaultOpen={autoExpandError && (step.tool.status === "error" || Boolean(step.tool.isError))}
      />
    );
  }
  return (
    <div
      key={step.key}
      className="rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5 text-[12px] text-muted-foreground"
    >
      <MarkdownRenderer
        content={step.text}
        locale={locale}
        streaming={isExecuting}
      />
    </div>
  );
}

export function TurnExecutionGroup({
  group,
  locale,
  workspace,
  hasPendingInteraction = false,
}: TurnExecutionGroupProps) {
  const initialOpen = group.hasError || hasPendingInteraction;
  const [open, setOpen] = useState(initialOpen);
  const [now, setNow] = useState(() => Date.now());
  const userToggledRef = useRef(false);
  const prevExecutingRef = useRef(group.isExecuting);
  const prevErrorRef = useRef(group.hasError);

  useEffect(() => {
    const nextOpen = resolveTurnGroupNextOpen({
      wasExecuting: prevExecutingRef.current,
      isExecuting: group.isExecuting,
      hadError: prevErrorRef.current,
      hasError: group.hasError,
      hasPendingInteraction,
      userToggled: userToggledRef.current,
      currentOpen: open,
    });
    prevExecutingRef.current = group.isExecuting;
    prevErrorRef.current = group.hasError;
    if (nextOpen !== open) {
      setOpen(nextOpen);
    }
  }, [group.hasError, group.isExecuting, hasPendingInteraction, open]);

  useEffect(() => {
    if (!group.isExecuting || group.startedAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [group.isExecuting, group.startedAt]);

  const liveDurationMs =
    group.isExecuting && group.startedAt !== undefined
      ? Math.max(0, now - group.startedAt)
      : undefined;

  const headerLabel = group.isExecuting
    ? formatTurnProgressLabel(group, locale, workspace, liveDurationMs)
    : formatTurnGroupSummary(group, locale);

  const traceStatus: "running" | "error" | undefined = group.hasError
    ? "error"
    : group.isExecuting
      ? "running"
      : undefined;

  return (
    <div
      data-slot="turn-execution-group"
      data-executing={group.isExecuting ? "true" : "false"}
      data-has-error={group.hasError ? "true" : "false"}
      className={cn(
        "rounded-xl border border-border/80 bg-muted/25 px-2.5 py-1.5",
        group.hasError && "border-destructive/40 bg-destructive/5",
      )}
    >
      <TraceCollapsible
        open={open}
        onOpenChange={(nextOpen) => {
          userToggledRef.current = true;
          setOpen(nextOpen);
        }}
      >
        <TraceCollapsibleTrigger className="w-full justify-between text-[11.5px]">
          <TraceLine status={traceStatus} className="w-full gap-1.5 text-[11.5px]">
            <TraceIcon className="[&_svg:not([class*='size-'])]:size-3.5">
              {group.hasError ? (
                <AlertCircle className="h-3.5 w-3.5 text-destructive" />
              ) : group.isExecuting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5 text-muted-foreground" />
              )}
            </TraceIcon>
            <TraceTitle
              className={cn(
                "min-w-0 flex-1 font-medium",
                group.hasError ? "text-destructive" : "text-foreground/90",
              )}
            >
              {headerLabel}
            </TraceTitle>
            {group.failedCount > 0 && (
              <span
                data-slot="turn-error-badge"
                className="shrink-0 rounded-full bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-destructive"
              >
                {t(locale, "turnFailedCount", { n: group.failedCount })}
              </span>
            )}
          </TraceLine>
        </TraceCollapsibleTrigger>

        <TraceCollapsibleContent className="ml-[calc(--spacing(2)-1px)] pl-2.5 pr-0.5">
          <div
            aria-label={t(locale, "turnTimelineLabel")}
            className="flex flex-col gap-1.5"
          >
            {group.steps.map((step) =>
              renderStep(step, locale, workspace, true, group.isExecuting),
            )}
          </div>
        </TraceCollapsibleContent>
      </TraceCollapsible>

      {group.isExecuting && !open && group.latestStep && (
        <div data-slot="turn-latest-step" className="mt-1.5 min-w-0">
          {renderStep(group.latestStep, locale, workspace, true, group.isExecuting)}
        </div>
      )}
    </div>
  );
}
