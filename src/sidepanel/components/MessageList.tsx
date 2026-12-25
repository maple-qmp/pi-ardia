import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Copy,
  GitFork,
  Loader2,
  Pencil,
  RotateCcw,
  Sparkles,
  Square,
} from "lucide-react";
import { stripBrowserContext } from "../../shared/context-engine.ts";
import {
  formatSkillInvocationSummary,
  parseSkillBlocks,
} from "../../shared/skill-blocks.ts";
import type { LocaleId } from "../../shared/protocol.ts";
import type {
  ChatMessage,
  PendingExtensionInteraction,
} from "../lib/chat-state.ts";
import { t } from "../lib/i18n.ts";
import {
  canBranchFromMessage,
  canEditUserMessage,
  canRetryAssistantMessage,
  formatMessageTimestamp,
  shouldShowAssistantFooter,
} from "../lib/message-actions.ts";
import {
  SCROLL_ANCHOR_TOP_MARGIN,
  buildScrollAnchorNodes,
  isNearBottom,
  shouldDetachAutoScroll,
  type ScrollAnchorNode,
} from "../lib/scroll-anchors.ts";
import type { TurnExecutionGroupModel, TurnRenderItem } from "../lib/turn-groups.ts";
import { buildTurnRenderItems } from "../lib/turn-groups.ts";
import { cn } from "../lib/utils.ts";
import { ExtensionInteractionCard } from "./ExtensionInteractionCard.tsx";
import { MarkdownRenderer } from "./MarkdownRenderer.tsx";
import { ScrollAnchorRail } from "./ScrollAnchorRail.tsx";
import { ThinkingBlock } from "./ThinkingBlock.tsx";
import { ToolCallCard } from "./ToolCallCard.tsx";
import { TurnExecutionGroup } from "./TurnExecutionGroup.tsx";
import { UserSkillBlocks } from "./UserSkillBlocks.tsx";
import { Bubble, BubbleContent } from "./ui/bubble.tsx";
import { Message, MessageContent, MessageFooter } from "./ui/message.tsx";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "./ui/message-scroller.tsx";
import { Trace } from "./ui/trace.tsx";

export interface MessageListProps {
  sessionKey?: string;
  messages: ChatMessage[];
  locale: LocaleId;
  hideThinkingBlock?: boolean;
  workspace?: string | null;
  systemNotice?: string | null;
  composerUnlocked?: boolean;
  isStreaming?: boolean;
  compacting?: boolean;
  pendingInteraction?: PendingExtensionInteraction | null;
  onEditFromHere?: (messageId: string) => Promise<void> | void;
  onNewSessionFromMessage?: (messageId: string) => Promise<void> | void;
  onRetryMessage?: (assistantMessageId: string) => Promise<void> | void;
  onRespondExtensionUi?: (response: {
    id: string;
    value?: string;
    confirmed?: boolean;
    cancelled?: true;
  }) => void;
}

function ErrorBanner({ message }: { message: string }) {
  return (
    <div className="flex items-start gap-2 rounded-xl border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive">
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span className="whitespace-pre-wrap break-words">{message}</span>
    </div>
  );
}

function AbortedBadge({ locale }: { locale: LocaleId }) {
  return (
    <div className="inline-flex w-fit items-center gap-1.5 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-[14px] text-muted-foreground">
      <Square className="h-2.5 w-2.5 fill-current" />
      <span>{t(locale, "aborted")}</span>
    </div>
  );
}

function SystemBanner({ msg }: { msg: ChatMessage }) {
  return (
    <div
      className={cn(
        "rounded-lg border px-2.5 py-1.5 text-[14.5px] leading-relaxed",
        msg.level === "error"
          ? "border-destructive/30 bg-destructive/10 text-destructive"
          : msg.level === "warn"
            ? "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200"
            : "border-border bg-muted/60 text-muted-foreground",
      )}
    >
      {msg.text}
    </div>
  );
}

interface AssistantFooterProps {
  msg: ChatMessage;
  locale: LocaleId;
  showFooter: boolean;
  retryable: boolean;
  branchable: boolean;
  isCopied: boolean;
  isRetryingBranch: boolean;
  isForkingBranch: boolean;
  branchDisabled: boolean;
  hasRetryHandler: boolean;
  hasForkHandler: boolean;
  onCopy: (messageId: string, text: string) => void;
  onRetry?: (assistantMessageId: string) => void;
  onFork?: (messageId: string) => void;
}

const AssistantFooterView = memo(function AssistantFooterView({
  msg,
  locale,
  showFooter,
  retryable,
  branchable,
  isCopied,
  isRetryingBranch,
  isForkingBranch,
  branchDisabled,
  hasRetryHandler,
  hasForkHandler,
  onCopy,
  onRetry,
  onFork,
}: AssistantFooterProps) {
  const ts = formatMessageTimestamp(msg.timestamp);
  const hasCopyableText = msg.text.trim().length > 0;
  const visible =
    showFooter &&
    Boolean(ts.label || hasCopyableText || hasRetryHandler || hasForkHandler);
  if (!visible) return null;

  return (
    <MessageFooter className="gap-1.5 px-0 text-[13.5px] font-normal text-muted-foreground/75">
      {ts.label && (
        <time dateTime={new Date(msg.timestamp).toISOString()} title={ts.full}>
          {ts.label}
        </time>
      )}
      {(hasCopyableText || hasRetryHandler || hasForkHandler) && (
        <div className="flex items-center gap-0.5 opacity-70 transition-opacity group-hover/message:opacity-100">
          {hasCopyableText && (
            <button
              type="button"
              onClick={() => onCopy(msg.id, msg.text)}
              className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground cursor-pointer"
              aria-label={t(locale, "copyMessage")}
              title={isCopied ? t(locale, "copied") : t(locale, "copy")}
            >
              {isCopied ? (
                <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
          )}
          {hasRetryHandler && onRetry && (
            <button
              type="button"
              disabled={!retryable || branchDisabled}
              onClick={() => onRetry(msg.id)}
              className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
              aria-label={t(locale, "retryReply")}
              title={t(locale, "retryReply")}
            >
              {isRetryingBranch ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RotateCcw className="h-3 w-3" />
              )}
            </button>
          )}
          {hasForkHandler && onFork && (
            <button
              type="button"
              disabled={!branchable || branchDisabled}
              onClick={() => onFork(msg.id)}
              className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
              aria-label={t(locale, "newSessionFromMessage")}
              title={t(locale, "newSessionFromMessageTitle")}
            >
              {isForkingBranch ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <GitFork className="h-3 w-3" />
              )}
            </button>
          )}
        </div>
      )}
    </MessageFooter>
  );
});

const UserMessageRow = memo(function UserMessageRow({
  msg,
  locale,
  editable,
  forkable,
  isCopied,
  isEditingBranch,
  isForkingBranch,
  branchDisabled,
  hasEditHandler,
  hasForkHandler,
  onCopy,
  onEdit,
  onFork,
}: {
  msg: ChatMessage;
  locale: LocaleId;
  editable: boolean;
  forkable: boolean;
  isCopied: boolean;
  isEditingBranch: boolean;
  isForkingBranch: boolean;
  branchDisabled: boolean;
  hasEditHandler: boolean;
  hasForkHandler: boolean;
  onCopy: (messageId: string, text: string) => void;
  onEdit?: (messageId: string) => void;
  onFork?: (messageId: string) => void;
}) {
  const cleanText = stripBrowserContext(msg.text);
  const parsedSkills = parseSkillBlocks(cleanText);
  const hasSkills = parsedSkills.skills.length > 0;
  const copyText = hasSkills ? formatSkillInvocationSummary(parsedSkills) : cleanText;
  const ts = formatMessageTimestamp(msg.timestamp);

  return (
    <Message align="end">
      <MessageContent className="gap-1">
        {hasSkills ? (
          <Bubble align="end" variant="secondary" className="max-w-[88%]">
            <BubbleContent className="flex flex-col gap-2 rounded-2xl rounded-br-md border-border/60 text-[16.5px] shadow-2xs">
              <UserSkillBlocks
                skills={parsedSkills.skills}
                userText={parsedSkills.userText}
                locale={locale}
              />
            </BubbleContent>
          </Bubble>
        ) : (
          <Bubble align="end" variant="secondary">
            <BubbleContent className="whitespace-pre-wrap rounded-2xl rounded-br-md border-border/60 text-[16.5px] shadow-2xs">
              {cleanText}
            </BubbleContent>
          </Bubble>
        )}
        <MessageFooter
          className={cn(
            "gap-1.5 px-1 text-[13.5px] font-normal text-muted-foreground/75 transition-opacity",
            isCopied || isEditingBranch || isForkingBranch
              ? "opacity-100"
              : "opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100",
          )}
        >
          {ts.label && (
            <time dateTime={new Date(msg.timestamp).toISOString()} title={ts.full}>
              {ts.label}
            </time>
          )}
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={() => onCopy(msg.id, copyText)}
              className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground cursor-pointer"
              aria-label={t(locale, "copyMessage")}
              title={isCopied ? t(locale, "copied") : t(locale, "copy")}
            >
              {isCopied ? (
                <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
            {hasEditHandler && onEdit && (
              <button
                type="button"
                disabled={!editable || branchDisabled}
                onClick={() => onEdit(msg.id)}
                className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                aria-label={t(locale, "editFromHere")}
                title={t(locale, "editFromHereTitle")}
              >
                {isEditingBranch ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Pencil className="h-3 w-3" />
                )}
              </button>
            )}
            {hasForkHandler && onFork && (
              <button
                type="button"
                disabled={!forkable || branchDisabled}
                onClick={() => onFork(msg.id)}
                className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                aria-label={t(locale, "newSessionFromMessage")}
                title={t(locale, "newSessionFromMessageTitle")}
              >
                {isForkingBranch ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <GitFork className="h-3 w-3" />
                )}
              </button>
            )}
          </div>
        </MessageFooter>
      </MessageContent>
    </Message>
  );
});

const SystemMessageRow = memo(function SystemMessageRow({ msg }: { msg: ChatMessage }) {
  return <SystemBanner msg={msg} />;
});

const AssistantMessageRow = memo(function AssistantMessageRow({
  msg,
  locale,
  workspace,
  hideThinkingBlock,
  showFooter,
  retryable,
  branchable,
  isCopied,
  isRetryingBranch,
  isForkingBranch,
  branchDisabled,
  hasRetryHandler,
  hasForkHandler,
  onCopy,
  onRetry,
  onFork,
}: {
  msg: ChatMessage;
  locale: LocaleId;
  workspace?: string | null;
  hideThinkingBlock: boolean;
  showFooter: boolean;
  retryable: boolean;
  branchable: boolean;
  isCopied: boolean;
  isRetryingBranch: boolean;
  isForkingBranch: boolean;
  branchDisabled: boolean;
  hasRetryHandler: boolean;
  hasForkHandler: boolean;
  onCopy: (messageId: string, text: string) => void;
  onRetry?: (assistantMessageId: string) => void;
  onFork?: (messageId: string) => void;
}) {
  const showThinking = !hideThinkingBlock && Boolean(msg.thinking.trim());
  const hasTrace = showThinking || msg.toolCalls.length > 0;

  return (
    <Message align="start">
      <MessageContent className="gap-2.5">
        {hasTrace && (
          <Trace>
            {showThinking && (
              <ThinkingBlock
                text={msg.thinking}
                streaming={Boolean(msg.streaming && !msg.thinkingDone)}
                durationMs={msg.thinkingDurationMs}
                locale={locale}
              />
            )}
            {msg.toolCalls.map((tool) => (
              <ToolCallCard
                key={tool.id}
                tool={tool}
                locale={locale}
                workspace={workspace}
                aborted={msg.aborted}
              />
            ))}
          </Trace>
        )}

        {msg.text && (
          <MarkdownRenderer
            content={msg.text}
            locale={locale}
            streaming={Boolean(msg.streaming)}
          />
        )}

        {msg.streaming &&
          !msg.text &&
          msg.toolCalls.length === 0 &&
          !showThinking && (
            <div className="flex items-center gap-1 py-1">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-muted-foreground/60" />
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-muted-foreground/60 [animation-delay:150ms]" />
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-muted-foreground/60 [animation-delay:300ms]" />
            </div>
          )}

        {msg.errorMessage && <ErrorBanner message={msg.errorMessage} />}
        {msg.aborted && <AbortedBadge locale={locale} />}

        <AssistantFooterView
          msg={msg}
          locale={locale}
          showFooter={showFooter}
          retryable={retryable}
          branchable={branchable}
          isCopied={isCopied}
          isRetryingBranch={isRetryingBranch}
          isForkingBranch={isForkingBranch}
          branchDisabled={branchDisabled}
          hasRetryHandler={hasRetryHandler}
          hasForkHandler={hasForkHandler}
          onCopy={onCopy}
          onRetry={onRetry}
          onFork={onFork}
        />
      </MessageContent>
    </Message>
  );
});

type TurnGroupRenderItem = Extract<TurnRenderItem, { kind: "turn_group" }>;

interface TurnGroupRowProps {
  item: TurnGroupRenderItem;
  locale: LocaleId;
  workspace?: string | null;
  hasPendingInteraction: boolean;
  showFooter: boolean;
  retryable: boolean;
  branchable: boolean;
  isCopied: boolean;
  isRetryingBranch: boolean;
  isForkingBranch: boolean;
  branchDisabled: boolean;
  hasRetryHandler: boolean;
  hasForkHandler: boolean;
  onCopy: (messageId: string, text: string) => void;
  onRetry?: (assistantMessageId: string) => void;
  onFork?: (messageId: string) => void;
}

function areTurnGroupsEquivalent(
  a: TurnExecutionGroupModel,
  b: TurnExecutionGroupModel,
): boolean {
  if (a === b) return true;
  if (
    a.isExecuting !== b.isExecuting ||
    a.hasError !== b.hasError ||
    a.failedCount !== b.failedCount ||
    a.steps.length !== b.steps.length
  ) {
    return false;
  }
  for (let i = 0; i < a.steps.length; i += 1) {
    const sa = a.steps[i]!;
    const sb = b.steps[i]!;
    if (sa.kind !== sb.kind || sa.key !== sb.key) return false;
    if (sa.kind === "tool" && sb.kind === "tool") {
      if (sa.tool !== sb.tool || sa.aborted !== sb.aborted) return false;
    } else if (sa.kind === "thinking" && sb.kind === "thinking") {
      if (
        sa.text !== sb.text ||
        sa.streaming !== sb.streaming ||
        sa.durationMs !== sb.durationMs
      ) {
        return false;
      }
    } else if (sa.kind === "note" && sb.kind === "note") {
      if (sa.text !== sb.text) return false;
    }
  }
  return true;
}

const TurnGroupRow = memo(
  function TurnGroupRow({
    item,
    locale,
    workspace,
    hasPendingInteraction,
    showFooter,
    retryable,
    branchable,
    isCopied,
    isRetryingBranch,
    isForkingBranch,
    branchDisabled,
    hasRetryHandler,
    hasForkHandler,
    onCopy,
    onRetry,
    onFork,
  }: TurnGroupRowProps) {
    const { group, finalMessage, trailingNotices } = item;
    return (
      <Message align="start">
        <MessageContent className="gap-2.5">
          <TurnExecutionGroup
            group={group}
            locale={locale}
            workspace={workspace}
            hasPendingInteraction={hasPendingInteraction}
          />

          {trailingNotices.map((notice) => {
            if (notice.kind === "system") {
              return (
                <div key={notice.message.id}>
                  <SystemBanner msg={notice.message} />
                </div>
              );
            }
            if (notice.kind === "assistant_error") {
              return (
                <ErrorBanner
                  key={`${notice.message.id}-err`}
                  message={notice.message.errorMessage ?? ""}
                />
              );
            }
            return <AbortedBadge key={`${notice.message.id}-abort`} locale={locale} />;
          })}

          {finalMessage && (
            <>
              {finalMessage.text && (
                <MarkdownRenderer
                  content={finalMessage.text}
                  locale={locale}
                  streaming={Boolean(finalMessage.streaming)}
                />
              )}
              {finalMessage.errorMessage && (
                <ErrorBanner message={finalMessage.errorMessage} />
              )}
              {finalMessage.aborted && <AbortedBadge locale={locale} />}
              <AssistantFooterView
                msg={finalMessage}
                locale={locale}
                showFooter={showFooter}
                retryable={retryable}
                branchable={branchable}
                isCopied={isCopied}
                isRetryingBranch={isRetryingBranch}
                isForkingBranch={isForkingBranch}
                branchDisabled={branchDisabled}
                hasRetryHandler={hasRetryHandler}
                hasForkHandler={hasForkHandler}
                onCopy={onCopy}
                onRetry={onRetry}
                onFork={onFork}
              />
            </>
          )}
        </MessageContent>
      </Message>
    );
  },
  (prev, next) => {
    if (
      prev.locale !== next.locale ||
      prev.workspace !== next.workspace ||
      prev.hasPendingInteraction !== next.hasPendingInteraction ||
      prev.showFooter !== next.showFooter ||
      prev.retryable !== next.retryable ||
      prev.branchable !== next.branchable ||
      prev.isCopied !== next.isCopied ||
      prev.isRetryingBranch !== next.isRetryingBranch ||
      prev.isForkingBranch !== next.isForkingBranch ||
      prev.branchDisabled !== next.branchDisabled ||
      prev.hasRetryHandler !== next.hasRetryHandler ||
      prev.hasForkHandler !== next.hasForkHandler ||
      prev.onCopy !== next.onCopy ||
      prev.onRetry !== next.onRetry ||
      prev.onFork !== next.onFork
    ) {
      return false;
    }
    const a = prev.item;
    const b = next.item;
    if (
      a.id !== b.id ||
      a.anchorMessageId !== b.anchorMessageId ||
      a.isTrailingTurn !== b.isTrailingTurn ||
      a.finalMessage !== b.finalMessage ||
      a.trailingNotices.length !== b.trailingNotices.length
    ) {
      return false;
    }
    for (let i = 0; i < a.trailingNotices.length; i += 1) {
      if (a.trailingNotices[i]?.message !== b.trailingNotices[i]?.message) return false;
    }
    return areTurnGroupsEquivalent(a.group, b.group);
  },
);

export function MessageList({
  sessionKey = "default",
  messages,
  locale,
  hideThinkingBlock = false,
  workspace,
  systemNotice,
  composerUnlocked = false,
  isStreaming = false,
  compacting = false,
  pendingInteraction = null,
  onEditFromHere,
  onNewSessionFromMessage,
  onRetryMessage,
  onRespondExtensionUi,
}: MessageListProps) {
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevScrollTopRef = useRef(0);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const lastTailUserIdRef = useRef<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [branchingKey, setBranchingKey] = useState<string | null>(null);
  const [userDetached, setUserDetached] = useState(false);

  const anchors = useMemo(() => buildScrollAnchorNodes(messages), [messages]);
  const renderItems = useMemo(
    () => buildTurnRenderItems(messages, { hideThinkingBlock, isStreaming }),
    [hideThinkingBlock, isStreaming, messages],
  );
  const anchorIdSet = useMemo(
    () => new Set(anchors.map((a) => a.messageId)),
    [anchors],
  );
  const showRailSlotPadding = anchors.length >= 2;
  const tailMessage = messages.at(-1);
  const tailUserId = tailMessage?.role === "user" ? tailMessage.id : null;

  useEffect(() => {
    setUserDetached(false);
    prevScrollTopRef.current = 0;
    lastTailUserIdRef.current = null;
  }, [sessionKey]);

  useEffect(() => {
    if (tailUserId && tailUserId !== lastTailUserIdRef.current) {
      lastTailUserIdRef.current = tailUserId;
      setUserDetached(false);
    }
  }, [tailUserId]);

  const handleViewportScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const metrics = {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    };
    const prev = prevScrollTopRef.current;
    prevScrollTopRef.current = el.scrollTop;
    if (shouldDetachAutoScroll(prev, metrics)) {
      setUserDetached(true);
    } else if (isNearBottom(metrics)) {
      setUserDetached(false);
    }
  };

  const handleUserScrollGesture = (event: React.SyntheticEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const metrics = {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    };
    if (!isNearBottom(metrics)) {
      setUserDetached(true);
    }
  };

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (event.deltaY < 0) {
      setUserDetached(true);
      return;
    }
    handleUserScrollGesture(event);
  };

  const handleJumpToAnchor = (anchor: ScrollAnchorNode) => {
    const isLast = anchor.index === anchors.length - 1;
    setUserDetached(!isLast);
  };

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopy = useCallback(async (messageId: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(messageId);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedId(null);
      }, 1600);
    } catch {
      // Ignore clipboard failures.
    }
  }, []);

  const runBranchAction = useCallback(
    async (key: string, fn: () => Promise<void> | void) => {
      if (branchingKey !== null) return;
      setBranchingKey(key);
      try {
        await fn();
      } finally {
        setBranchingKey(null);
      }
    },
    [branchingKey],
  );

  const handleCopySync = useCallback(
    (messageId: string, text: string) => {
      void handleCopy(messageId, text);
    },
    [handleCopy],
  );

  const handleEditAction = useCallback(
    (messageId: string) => {
      if (!onEditFromHere) return;
      void runBranchAction(`edit:${messageId}`, () => onEditFromHere(messageId));
    },
    [onEditFromHere, runBranchAction],
  );

  const handleForkAction = useCallback(
    (messageId: string) => {
      if (!onNewSessionFromMessage) return;
      void runBranchAction(`fork:${messageId}`, () => onNewSessionFromMessage(messageId));
    },
    [onNewSessionFromMessage, runBranchAction],
  );

  const handleRetryAction = useCallback(
    (assistantMessageId: string) => {
      if (!onRetryMessage) return;
      void runBranchAction(`retry:${assistantMessageId}`, () =>
        onRetryMessage(assistantMessageId),
      );
    },
    [onRetryMessage, runBranchAction],
  );

  const hasEditHandler = Boolean(onEditFromHere);
  const hasForkHandler = Boolean(onNewSessionFromMessage);
  const hasRetryHandler = Boolean(onRetryMessage);
  const branchDisabled = branchingKey !== null;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {systemNotice === "model_fallback" && (
        <div className="mx-3 mt-3 shrink-0 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[14px] text-amber-800 dark:text-amber-200">
          {t(locale, "modelFallback")}
        </div>
      )}

      {messages.length === 0 && !pendingInteraction ? (
        <div className="flex flex-1 min-h-[220px] flex-col items-center justify-center overflow-y-auto px-6 py-4 text-center">
          <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl border border-border bg-card shadow-xs">
            <Sparkles className="h-4 w-4 text-muted-foreground" />
          </div>
          <h1 className="text-sm font-semibold tracking-tight text-foreground">
            {t(locale, "welcomeTitle")}
          </h1>
          <p className="mt-1.5 max-w-[260px] text-xs leading-relaxed text-muted-foreground">
            {t(locale, "welcomeSubtitle")}
          </p>
        </div>
      ) : (
        <MessageScrollerProvider
          key={sessionKey}
          autoScroll={!userDetached}
          defaultScrollPosition="end"
          scrollMargin={SCROLL_ANCHOR_TOP_MARGIN}
        >
          <MessageScroller className="min-h-0 flex-1">
            <div className="relative flex min-h-0 flex-1 flex-row">
              <ScrollAnchorRail
                anchors={anchors}
                locale={locale}
                viewportRef={viewportRef}
                onJumpToAnchor={handleJumpToAnchor}
              />
              <MessageScrollerViewport
                ref={viewportRef}
                className="min-w-0 flex-1"
                onScroll={handleViewportScroll}
                onWheel={handleWheel}
                onTouchMove={handleUserScrollGesture}
                onPointerDown={handleUserScrollGesture}
              >
                <MessageScrollerContent
                  aria-busy={isStreaming}
                  className={cn(
                    "gap-4 pt-0 pb-4",
                    showRailSlotPadding ? "pl-1.5 pr-3" : "px-3",
                  )}
                >
                {renderItems.map((item) => {
                  if (item.kind === "turn_group") {
                    const finalMsg = item.finalMessage;
                    const finalIdx = item.finalMessageIndex;
                    const showFooter =
                      finalMsg !== null &&
                      finalIdx !== null &&
                      shouldShowAssistantFooter({
                        messages,
                        index: finalIdx,
                        isStreaming,
                      });
                    const retryable =
                      Boolean(finalMsg) &&
                      hasRetryHandler &&
                      canRetryAssistantMessage({
                        composerUnlocked,
                        isStreaming,
                        messages,
                        message: finalMsg!,
                      });
                    const branchable =
                      Boolean(finalMsg) &&
                      hasForkHandler &&
                      canBranchFromMessage({
                        composerUnlocked,
                        isStreaming,
                        message: finalMsg!,
                      });

                    return (
                      <MessageScrollerItem
                        key={item.anchorMessageId}
                        messageId={item.anchorMessageId}
                        scrollAnchor={anchorIdSet.has(item.anchorMessageId)}
                        className="first:mt-4"
                      >
                        <TurnGroupRow
                          item={item}
                          locale={locale}
                          workspace={workspace}
                          hasPendingInteraction={
                            item.isTrailingTurn && Boolean(pendingInteraction)
                          }
                          showFooter={showFooter}
                          retryable={retryable}
                          branchable={branchable}
                          isCopied={finalMsg ? copiedId === finalMsg.id : false}
                          isRetryingBranch={
                            finalMsg ? branchingKey === `retry:${finalMsg.id}` : false
                          }
                          isForkingBranch={
                            finalMsg ? branchingKey === `fork:${finalMsg.id}` : false
                          }
                          branchDisabled={branchDisabled}
                          hasRetryHandler={hasRetryHandler}
                          hasForkHandler={hasForkHandler}
                          onCopy={handleCopySync}
                          onRetry={hasRetryHandler ? handleRetryAction : undefined}
                          onFork={hasForkHandler ? handleForkAction : undefined}
                        />
                      </MessageScrollerItem>
                    );
                  }

                  const msg = item.message;
                  const index = item.index;

                  if (msg.role === "user") {
                    const editable =
                      hasEditHandler &&
                      canEditUserMessage({
                        composerUnlocked,
                        isStreaming,
                        message: msg,
                      });
                    const forkable =
                      hasForkHandler &&
                      canBranchFromMessage({
                        composerUnlocked,
                        isStreaming,
                        message: msg,
                      });
                    return (
                      <MessageScrollerItem
                        key={msg.id}
                        messageId={msg.id}
                        scrollAnchor
                        className="first:mt-4"
                      >
                        <UserMessageRow
                          msg={msg}
                          locale={locale}
                          editable={editable}
                          forkable={forkable}
                          isCopied={copiedId === msg.id}
                          isEditingBranch={branchingKey === `edit:${msg.id}`}
                          isForkingBranch={branchingKey === `fork:${msg.id}`}
                          branchDisabled={branchDisabled}
                          hasEditHandler={hasEditHandler}
                          hasForkHandler={hasForkHandler}
                          onCopy={handleCopySync}
                          onEdit={hasEditHandler ? handleEditAction : undefined}
                          onFork={hasForkHandler ? handleForkAction : undefined}
                        />
                      </MessageScrollerItem>
                    );
                  }

                  if (msg.role === "system") {
                    return (
                      <MessageScrollerItem
                        key={msg.id}
                        messageId={msg.id}
                        className="first:mt-4"
                      >
                        <SystemMessageRow msg={msg} />
                      </MessageScrollerItem>
                    );
                  }

                  const showFooter = shouldShowAssistantFooter({
                    messages,
                    index,
                    isStreaming,
                  });
                  const retryable =
                    hasRetryHandler &&
                    canRetryAssistantMessage({
                      composerUnlocked,
                      isStreaming,
                      messages,
                      message: msg,
                    });
                  const branchable =
                    hasForkHandler &&
                    canBranchFromMessage({
                      composerUnlocked,
                      isStreaming,
                      message: msg,
                    });

                  return (
                    <MessageScrollerItem
                      key={msg.id}
                      messageId={msg.id}
                      scrollAnchor={anchorIdSet.has(msg.id)}
                      className="first:mt-4"
                    >
                      <AssistantMessageRow
                        msg={msg}
                        locale={locale}
                        workspace={workspace}
                        hideThinkingBlock={hideThinkingBlock}
                        showFooter={showFooter}
                        retryable={retryable}
                        branchable={branchable}
                        isCopied={copiedId === msg.id}
                        isRetryingBranch={branchingKey === `retry:${msg.id}`}
                        isForkingBranch={branchingKey === `fork:${msg.id}`}
                        branchDisabled={branchDisabled}
                        hasRetryHandler={hasRetryHandler}
                        hasForkHandler={hasForkHandler}
                        onCopy={handleCopySync}
                        onRetry={hasRetryHandler ? handleRetryAction : undefined}
                        onFork={hasForkHandler ? handleForkAction : undefined}
                      />
                    </MessageScrollerItem>
                  );
                })}
                {compacting && (
                  <MessageScrollerItem
                    key="compacting-banner"
                    messageId="compacting-banner"
                    className="first:mt-4"
                  >
                    <div
                      data-slot="compacting-banner"
                      className="inline-flex w-fit items-center gap-1.5 rounded-lg border border-border bg-muted/60 px-2.5 py-1.5 text-[14px] text-muted-foreground"
                    >
                      <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                      <span>{t(locale, "compactingContext")}</span>
                    </div>
                  </MessageScrollerItem>
                )}
                {pendingInteraction && onRespondExtensionUi && (
                  <MessageScrollerItem
                    key={`interaction-${pendingInteraction.id}`}
                    messageId={`interaction-${pendingInteraction.id}`}
                    className="first:mt-4"
                  >
                    <ExtensionInteractionCard
                      interaction={pendingInteraction}
                      locale={locale}
                      onRespond={onRespondExtensionUi}
                    />
                  </MessageScrollerItem>
                )}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            </div>
            <MessageScrollerButton
              label={t(locale, "scrollToBottom")}
              aria-label={t(locale, "scrollToBottom")}
              onClick={() => setUserDetached(false)}
            />
          </MessageScroller>
        </MessageScrollerProvider>
      )}
    </div>
  );
}
