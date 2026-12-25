// Rendering-layer turn execution aggregation helpers.
// Keeps underlying ChatMessage[] untouched while collapsing multi-step
// thinking / tool-call sequences into a single compact TurnExecutionGroup.

import type { LocaleId } from "../../shared/protocol.ts";
import type { ChatMessage, ToolCallItem } from "./chat-state.ts";
import { t } from "./i18n.ts";
import { formatToolDuration, getThinkingPreview, toolSummary } from "./tool-summary.ts";

export type TurnExecutionStep =
  | {
      kind: "thinking";
      key: string;
      messageId: string;
      text: string;
      streaming: boolean;
      durationMs?: number;
      startedAt?: number;
    }
  | {
      kind: "tool";
      key: string;
      messageId: string;
      tool: ToolCallItem;
      aborted?: boolean;
    }
  | {
      kind: "note";
      key: string;
      messageId: string;
      text: string;
    };

export interface TurnExecutionGroupModel {
  steps: TurnExecutionStep[];
  thinkingCount: number;
  toolCount: number;
  failedCount: number;
  hasError: boolean;
  totalDurationMs?: number;
  startedAt?: number;
  isExecuting: boolean;
  latestStep?: TurnExecutionStep;
}

export type TurnTrailingNotice =
  | { kind: "system"; message: ChatMessage }
  | { kind: "assistant_error"; message: ChatMessage }
  | { kind: "assistant_aborted"; message: ChatMessage };

export type TurnRenderItem =
  | {
      kind: "message";
      message: ChatMessage;
      index: number;
    }
  | {
      kind: "turn_group";
      id: string;
      anchorMessageId: string;
      group: TurnExecutionGroupModel;
      finalMessage: ChatMessage | null;
      finalMessageIndex: number | null;
      trailingNotices: TurnTrailingNotice[];
      isTrailingTurn: boolean;
    };

function hasVisibleThinking(msg: ChatMessage, hideThinkingBlock: boolean): boolean {
  return !hideThinkingBlock && msg.thinking.trim().length > 0;
}

function isFinalAnswerCandidate(msg: ChatMessage): boolean {
  return msg.role === "assistant" && msg.text.trim().length > 0;
}

function buildGroupModel(
  steps: TurnExecutionStep[],
  opts: {
    hasErrorOverride: boolean;
    isExecuting: boolean;
    startedAt?: number;
    totalDurationMs?: number;
  },
): TurnExecutionGroupModel {
  let thinkingCount = 0;
  let toolCount = 0;
  let failedCount = 0;
  let sumDurationMs = 0;
  let hasDuration = false;
  let earliestStartedAt = opts.startedAt;

  for (const step of steps) {
    if (step.kind === "thinking") {
      thinkingCount += 1;
      if (step.durationMs !== undefined && Number.isFinite(step.durationMs) && step.durationMs >= 0) {
        sumDurationMs += step.durationMs;
        hasDuration = true;
      }
      if (step.startedAt !== undefined && Number.isFinite(step.startedAt)) {
        earliestStartedAt =
          earliestStartedAt === undefined
            ? step.startedAt
            : Math.min(earliestStartedAt, step.startedAt);
      }
    } else if (step.kind === "tool") {
      toolCount += 1;
      if (step.tool.status === "error" || step.tool.isError) {
        failedCount += 1;
      }
      if (
        step.tool.durationMs !== undefined &&
        Number.isFinite(step.tool.durationMs) &&
        step.tool.durationMs >= 0
      ) {
        sumDurationMs += step.tool.durationMs;
        hasDuration = true;
      }
      if (step.tool.startedAt !== undefined && Number.isFinite(step.tool.startedAt)) {
        earliestStartedAt =
          earliestStartedAt === undefined
            ? step.tool.startedAt
            : Math.min(earliestStartedAt, step.tool.startedAt);
      }
    }
  }

  const totalDurationMs =
    opts.totalDurationMs !== undefined
      ? opts.totalDurationMs
      : hasDuration
        ? sumDurationMs
        : undefined;

  return {
    steps,
    thinkingCount,
    toolCount,
    failedCount,
    hasError: failedCount > 0 || opts.hasErrorOverride,
    ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
    ...(earliestStartedAt !== undefined ? { startedAt: earliestStartedAt } : {}),
    isExecuting: opts.isExecuting,
    ...(steps.length > 0 ? { latestStep: steps.at(-1) } : {}),
  };
}

/**
 * Pure rendering-layer aggregation: groups consecutive execution steps
 * (`thinking`, `tool_call`/`tool_result`, intermediate narration) between a
 * `user` message and the final user-facing `assistant` reply into a single
 * `turn_group`. Never mutates `messages`.
 */
export function buildTurnRenderItems(
  messages: readonly ChatMessage[],
  opts: {
    hideThinkingBlock?: boolean;
    isStreaming?: boolean;
  } = {},
): TurnRenderItem[] {
  const hideThinkingBlock = Boolean(opts.hideThinkingBlock);
  const isStreaming = Boolean(opts.isStreaming);
  const items: TurnRenderItem[] = [];

  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (msg.role !== "assistant") {
      items.push({ kind: "message", message: msg, index: i });
      i += 1;
      continue;
    }

    // Collect one contiguous turn segment up to the next user message.
    const startIdx = i;
    let endIdx = i;
    while (endIdx < messages.length && messages[endIdx]!.role !== "user") {
      endIdx += 1;
    }
    const isTrailingTurn = endIdx === messages.length;

    // Identify the last assistant message in this turn.
    let lastAssistantIdx = -1;
    for (let k = endIdx - 1; k >= startIdx; k -= 1) {
      if (messages[k]!.role === "assistant") {
        lastAssistantIdx = k;
        break;
      }
    }

    const steps: TurnExecutionStep[] = [];
    const trailingNotices: TurnTrailingNotice[] = [];
    let finalMessage: ChatMessage | null = null;
    let finalMessageIndex: number | null = null;
    let hasErrorNotice = false;
    let executionMessageCount = 0;

    for (let k = startIdx; k < endIdx; k += 1) {
      const current = messages[k]!;
      if (current.role === "system") {
        trailingNotices.push({ kind: "system", message: current });
        continue;
      }

      const isLastAssistant = k === lastAssistantIdx;
      const showThinking = hasVisibleThinking(current, hideThinkingBlock);
      const hasTools = current.toolCalls.length > 0;
      const hasText = current.text.trim().length > 0;
      const isFinalAnswer =
        isLastAssistant &&
        (isFinalAnswerCandidate(current) ||
          Boolean(current.errorMessage) ||
          Boolean(current.aborted));

      if (showThinking || hasTools || (!isFinalAnswer && hasText)) {
        executionMessageCount += 1;
      }

      if (showThinking) {
        steps.push({
          kind: "thinking",
          key: `${current.id}-thinking`,
          messageId: current.id,
          text: current.thinking,
          streaming: Boolean(current.streaming && !current.thinkingDone),
          ...(current.thinkingDurationMs !== undefined
            ? { durationMs: current.thinkingDurationMs }
            : {}),
          ...(current.thinkingStartedAt !== undefined
            ? { startedAt: current.thinkingStartedAt }
            : {}),
        });
      }

      if (!isFinalAnswer && hasText) {
        steps.push({
          kind: "note",
          key: `${current.id}-note`,
          messageId: current.id,
          text: current.text,
        });
      }

      for (const tool of current.toolCalls) {
        steps.push({
          kind: "tool",
          key: `${current.id}-tool-${tool.id}`,
          messageId: current.id,
          tool,
          ...(current.aborted ? { aborted: true } : {}),
        });
      }

      if (isFinalAnswer) {
        finalMessage = current;
        finalMessageIndex = k;
        if (current.errorMessage) {
          hasErrorNotice = true;
        }
      } else {
        if (current.errorMessage) {
          hasErrorNotice = true;
          trailingNotices.push({ kind: "assistant_error", message: current });
        }
        if (current.aborted) {
          trailingNotices.push({ kind: "assistant_aborted", message: current });
        }
      }
    }

    const coreStepCount = steps.filter(
      (s) => s.kind === "thinking" || s.kind === "tool",
    ).length;

    // Only aggregate when there are at least 2 execution steps (or multiple
    // execution messages) so single thinking/tool cards are not double-folded.
    if (coreStepCount < 2 && executionMessageCount < 2) {
      for (let k = startIdx; k < endIdx; k += 1) {
        items.push({ kind: "message", message: messages[k]!, index: k });
      }
      i = endIdx;
      continue;
    }

    const anyThinkingStreaming = steps.some(
      (s) => s.kind === "thinking" && s.streaming,
    );
    const anyToolInFlight = steps.some(
      (s) =>
        s.kind === "tool" &&
        !s.aborted &&
        (s.tool.status === "running" || s.tool.status === "pending"),
    );
    const finalHasText = Boolean(finalMessage && finalMessage.text.trim().length > 0);
    const isExecuting =
      anyThinkingStreaming ||
      anyToolInFlight ||
      (isStreaming && isTrailingTurn && !finalHasText);

    const firstStart = messages[startIdx]?.timestamp;
    const anchorMessageId = messages[startIdx]!.id;
    const group = buildGroupModel(steps, {
      hasErrorOverride: hasErrorNotice,
      isExecuting,
      ...(firstStart !== undefined && firstStart > 0 ? { startedAt: firstStart } : {}),
    });

    items.push({
      kind: "turn_group",
      id: `turn-group-${anchorMessageId}`,
      anchorMessageId,
      group,
      finalMessage,
      finalMessageIndex,
      trailingNotices,
      isTrailingTurn,
    });
    i = endIdx;
  }

  return items;
}

/**
 * Resolve whether a TurnExecutionGroup should be expanded or collapsed.
 * Guarantees errors and pending user interactions are never hidden.
 */
export function resolveTurnGroupNextOpen(params: {
  wasExecuting: boolean;
  isExecuting: boolean;
  hadError: boolean;
  hasError: boolean;
  hasPendingInteraction: boolean;
  userToggled: boolean;
  currentOpen: boolean;
}): boolean {
  if (params.hasPendingInteraction) return true;
  // Always pop open when a new failure occurs.
  if (params.hasError && !params.hadError) return true;
  if (params.userToggled) return params.currentOpen;
  if (params.hasError) return true;
  if (params.wasExecuting && !params.isExecuting) return false;
  return params.currentOpen;
}

export function formatTurnGroupSummary(
  group: Pick<
    TurnExecutionGroupModel,
    "thinkingCount" | "toolCount" | "failedCount" | "hasError" | "totalDurationMs"
  >,
  locale: LocaleId,
  liveDurationMs?: number,
): string {
  const durationLabel = formatToolDuration(liveDurationMs ?? group.totalDurationMs);
  let base: string;
  if (group.thinkingCount > 0 && group.toolCount > 0) {
    base = t(locale, "turnSummaryBoth", {
      t: group.thinkingCount,
      y: group.toolCount,
    });
  } else if (group.thinkingCount > 0) {
    base = t(locale, "turnSummaryThinking", { t: group.thinkingCount });
  } else {
    base = t(locale, "turnSummaryTools", { y: group.toolCount });
  }
  if (!durationLabel) return base;
  return locale === "zh-CN" ? `${base}（${durationLabel}）` : `${base} (${durationLabel})`;
}

export function formatTurnProgressLabel(
  group: Pick<TurnExecutionGroupModel, "steps" | "latestStep" | "totalDurationMs">,
  locale: LocaleId,
  workspace?: string | null,
  liveDurationMs?: number,
): string {
  const stepCount = Math.max(1, group.steps.length);
  const latest = group.latestStep;
  let status = t(locale, "turnStepThinking");
  if (latest?.kind === "tool") {
    const summary = toolSummary(latest.tool.name, latest.tool.args, workspace ?? undefined);
    status = summary.args ? `${summary.name} ${summary.args}` : summary.name;
  } else if (latest?.kind === "thinking") {
    status = getThinkingPreview(latest.text, 28) || t(locale, "turnStepThinking");
  } else if (latest?.kind === "note") {
    status = getThinkingPreview(latest.text, 28) || t(locale, "turnStepThinking");
  }

  const base = t(locale, "turnProcessing", { n: stepCount, status });
  const durationLabel = formatToolDuration(liveDurationMs ?? group.totalDurationMs);
  if (!durationLabel) return base;
  return `${base} · ${durationLabel}`;
}
