import { useEffect, useMemo, useRef, useState } from "react";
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
  buildScrollAnchorNodes,
  isNearBottom,
  shouldDetachAutoScroll,
  type ScrollAnchorNode,
} from "../lib/scroll-anchors.ts";
import { buildTurnRenderItems } from "../lib/turn-groups.ts";
import { cn } from "../lib/utils.ts";
import { ExtensionInteractionCard } from "./ExtensionInteractionCard.tsx";
import { MarkdownRenderer } from "./MarkdownRenderer.tsx";
import { ScrollAnchorRail } from "./ScrollAnchorRail.tsx";
import { ThinkingBlock } from "./ThinkingBlock.tsx";
import { ToolCallCard } from "./ToolCallCard.tsx";
import { TurnExecutionGroup } from "./TurnExecutionGroup.tsx";
import { Bubble, BubbleContent } from "./ui/bubble.tsx";
import { Button } from "./ui/button.tsx";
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
  pendingInteraction?: PendingExtensionInteraction | null;
  onEditMessage?: (messageId: string, nextText: string) => Promise<void> | void;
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

export function MessageList({
  sessionKey = "default",
  messages,
  locale,
  hideThinkingBlock = false,
  workspace,
  systemNotice,
  composerUnlocked = false,
  isStreaming = false,
  pendingInteraction = null,
  onEditMessage,
  onEditFromHere,
  onNewSessionFromMessage,
  onRetryMessage,
  onRespondExtensionUi,
}: MessageListProps) {
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevScrollTopRef = useRef(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [submittingEdit, setSubmittingEdit] = useState(false);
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

  useEffect(() => {
    setUserDetached(false);
    prevScrollTopRef.current = 0;
  }, [sessionKey]);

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

  const handleCopy = async (messageId: string, text: string) => {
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
  };

  const startEdit = (msg: ChatMessage) => {
    setEditingId(msg.id);
    setEditDraft(stripBrowserContext(msg.text));
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditDraft("");
  };

  const submitEdit = async (messageId: string) => {
    const trimmed = editDraft.trim();
    if (!trimmed || submittingEdit || !onEditMessage) return;
    setSubmittingEdit(true);
    try {
      await onEditMessage(messageId, trimmed);
      setEditingId(null);
      setEditDraft("");
    } finally {
      setSubmittingEdit(false);
    }
  };

  const runBranchAction = async (
    key: string,
    fn: () => Promise<void> | void,
  ) => {
    if (branchingKey !== null) return;
    setBranchingKey(key);
    try {
      await fn();
    } finally {
      setBranchingKey(null);
    }
  };

  const renderSystemBanner = (msg: ChatMessage) => (
    <div
      className={cn(
        "rounded-lg border px-2.5 py-1.5 text-[11.5px] leading-relaxed",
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

  const renderAssistantFooter = (msg: ChatMessage, index: number) => {
    const ts = formatMessageTimestamp(msg.timestamp);
    const hasCopyableText = msg.text.trim().length > 0;
    const showFooter =
      shouldShowAssistantFooter({ messages, index, isStreaming }) &&
      Boolean(ts.label || hasCopyableText || onRetryMessage || onNewSessionFromMessage);
    if (!showFooter) return null;

    const retryable =
      Boolean(onRetryMessage) &&
      canRetryAssistantMessage({
        composerUnlocked,
        isStreaming,
        messages,
        message: msg,
      });
    const branchable =
      Boolean(onNewSessionFromMessage) &&
      canBranchFromMessage({ composerUnlocked, isStreaming, message: msg });
    const forkKey = `fork:${msg.id}`;
    const isForking = branchingKey === forkKey;

    return (
      <MessageFooter className="gap-1.5 px-0 text-[10.5px] font-normal text-muted-foreground/75">
        {ts.label && (
          <time
            dateTime={new Date(msg.timestamp).toISOString()}
            title={ts.full}
          >
            {ts.label}
          </time>
        )}
        {(hasCopyableText || onRetryMessage || onNewSessionFromMessage) && (
          <div className="flex items-center gap-0.5 opacity-70 transition-opacity group-hover/message:opacity-100">
            {hasCopyableText && (
              <button
                type="button"
                onClick={() => void handleCopy(msg.id, msg.text)}
                className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground cursor-pointer"
                aria-label={t(locale, "copyMessage")}
                title={copiedId === msg.id ? t(locale, "copied") : t(locale, "copy")}
              >
                {copiedId === msg.id ? (
                  <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
              </button>
            )}
            {onRetryMessage && (
              <button
                type="button"
                disabled={!retryable || branchingKey !== null}
                onClick={() => void onRetryMessage(msg.id)}
                className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                aria-label={t(locale, "retryReply")}
                title={t(locale, "retryReply")}
              >
                <RotateCcw className="h-3 w-3" />
              </button>
            )}
            {onNewSessionFromMessage && (
              <button
                type="button"
                disabled={!branchable || branchingKey !== null}
                onClick={() =>
                  void runBranchAction(forkKey, () => onNewSessionFromMessage(msg.id))
                }
                className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                aria-label={t(locale, "newSessionFromMessage")}
                title={t(locale, "newSessionFromMessageTitle")}
              >
                {isForking ? (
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
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {systemNotice === "model_fallback" && (
        <div className="mx-3 mt-3 shrink-0 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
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
        >
          <MessageScroller className="min-h-0 flex-1">
            <div className="relative flex min-h-0 flex-1 flex-row">
              <ScrollAnchorRail
                anchors={anchors}
                locale={locale}
                onJumpToAnchor={handleJumpToAnchor}
              />
              <MessageScrollerViewport
                className="min-w-0 flex-1"
                onScroll={handleViewportScroll}
                onWheel={handleWheel}
                onTouchMove={handleUserScrollGesture}
                onPointerDown={handleUserScrollGesture}
              >
                <MessageScrollerContent
                  aria-busy={isStreaming}
                  className={cn(
                    "gap-4 py-4",
                    showRailSlotPadding ? "pl-1.5 pr-3" : "px-3",
                  )}
                >
                {renderItems.map((item) => {
                  if (item.kind === "turn_group") {
                    const { group, finalMessage, finalMessageIndex, trailingNotices } = item;
                    return (
                      <MessageScrollerItem
                        key={item.id}
                        messageId={item.anchorMessageId}
                        scrollAnchor={anchorIdSet.has(item.anchorMessageId)}
                      >
                        <Message align="start">
                          <MessageContent className="gap-2.5">
                            <TurnExecutionGroup
                              group={group}
                              locale={locale}
                              workspace={workspace}
                              hasPendingInteraction={
                                item.isTrailingTurn && Boolean(pendingInteraction)
                              }
                            />

                            {trailingNotices.map((notice) => {
                              if (notice.kind === "system") {
                                return (
                                  <div key={notice.message.id}>
                                    {renderSystemBanner(notice.message)}
                                  </div>
                                );
                              }
                              if (notice.kind === "assistant_error") {
                                return (
                                  <div
                                    key={`${notice.message.id}-err`}
                                    className="flex items-start gap-2 rounded-xl border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                                  >
                                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                    <span className="whitespace-pre-wrap break-words">
                                      {notice.message.errorMessage}
                                    </span>
                                  </div>
                                );
                              }
                              return (
                                <div
                                  key={`${notice.message.id}-abort`}
                                  className="inline-flex w-fit items-center gap-1.5 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-[11px] text-muted-foreground"
                                >
                                  <Square className="h-2.5 w-2.5 fill-current" />
                                  <span>{t(locale, "aborted")}</span>
                                </div>
                              );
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
                                  <div className="flex items-start gap-2 rounded-xl border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                    <span className="whitespace-pre-wrap break-words">
                                      {finalMessage.errorMessage}
                                    </span>
                                  </div>
                                )}
                                {finalMessage.aborted && (
                                  <div className="inline-flex w-fit items-center gap-1.5 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-[11px] text-muted-foreground">
                                    <Square className="h-2.5 w-2.5 fill-current" />
                                    <span>{t(locale, "aborted")}</span>
                                  </div>
                                )}
                                {finalMessageIndex !== null &&
                                  renderAssistantFooter(finalMessage, finalMessageIndex)}
                              </>
                            )}
                          </MessageContent>
                        </Message>
                      </MessageScrollerItem>
                    );
                  }

                  const msg = item.message;
                  const index = item.index;

                  if (msg.role === "user") {
                    const cleanText = stripBrowserContext(msg.text);
                    const ts = formatMessageTimestamp(msg.timestamp);
                    const isEditing = editingId === msg.id;
                    const hasEditHandler = Boolean(onEditFromHere || onEditMessage);
                    const editable =
                      hasEditHandler &&
                      canEditUserMessage({
                        composerUnlocked,
                        isStreaming,
                        message: msg,
                      });
                    const forkable =
                      Boolean(onNewSessionFromMessage) &&
                      canBranchFromMessage({
                        composerUnlocked,
                        isStreaming,
                        message: msg,
                      });
                    const editBranchKey = `edit:${msg.id}`;
                    const forkBranchKey = `fork:${msg.id}`;
                    const isEditingBranch = branchingKey === editBranchKey;
                    const isForkingBranch = branchingKey === forkBranchKey;

                    if (isEditing) {
                      return (
                        <MessageScrollerItem
                          key={msg.id}
                          messageId={msg.id}
                          scrollAnchor
                        >
                          <Message align="end">
                            <MessageContent>
                              <div className="w-full max-w-[92%] rounded-2xl border border-ring/50 bg-card p-2 shadow-xs">
                                <textarea
                                  value={editDraft}
                                  onChange={(e) => setEditDraft(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (
                                      e.key === "Enter" &&
                                      !e.shiftKey &&
                                      !e.nativeEvent.isComposing &&
                                      e.keyCode !== 229
                                    ) {
                                      e.preventDefault();
                                      void submitEdit(msg.id);
                                    } else if (e.key === "Escape") {
                                      e.preventDefault();
                                      cancelEdit();
                                    }
                                  }}
                                  rows={Math.min(
                                    6,
                                    Math.max(2, editDraft.split("\n").length),
                                  )}
                                  placeholder={t(locale, "editPlaceholder")}
                                  autoFocus
                                  className="block w-full resize-none bg-transparent text-[13px] leading-relaxed text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
                                />
                                <div className="mt-1.5 flex items-center justify-end gap-1.5">
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    disabled={submittingEdit}
                                    onClick={cancelEdit}
                                  >
                                    {t(locale, "cancel")}
                                  </Button>
                                  <Button
                                    type="button"
                                    size="xs"
                                    disabled={submittingEdit || !editDraft.trim()}
                                    onClick={() => void submitEdit(msg.id)}
                                  >
                                    {t(locale, "saveAndSend")}
                                  </Button>
                                </div>
                              </div>
                            </MessageContent>
                          </Message>
                        </MessageScrollerItem>
                      );
                    }

                    const isCopied = copiedId === msg.id;

                    return (
                      <MessageScrollerItem
                        key={msg.id}
                        messageId={msg.id}
                        scrollAnchor
                      >
                        <Message align="end">
                          <MessageContent className="gap-1">
                            <Bubble align="end" variant="secondary">
                              <BubbleContent className="whitespace-pre-wrap rounded-2xl rounded-br-md border-border/60 text-[13.5px] shadow-2xs">
                                {cleanText}
                              </BubbleContent>
                            </Bubble>
                            <MessageFooter
                              className={cn(
                                "gap-1.5 px-1 text-[10.5px] font-normal text-muted-foreground/75 transition-opacity",
                                isCopied || isEditingBranch || isForkingBranch
                                  ? "opacity-100"
                                  : "opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100",
                              )}
                            >
                              {ts.label && (
                                <time
                                  dateTime={new Date(msg.timestamp).toISOString()}
                                  title={ts.full}
                                >
                                  {ts.label}
                                </time>
                              )}
                              <div className="flex shrink-0 items-center gap-0.5">
                                <button
                                  type="button"
                                  onClick={() => void handleCopy(msg.id, cleanText)}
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
                                {hasEditHandler && (
                                  <button
                                    type="button"
                                    disabled={!editable || branchingKey !== null}
                                    onClick={() => {
                                      if (onEditFromHere) {
                                        void runBranchAction(editBranchKey, () =>
                                          onEditFromHere(msg.id),
                                        );
                                      } else {
                                        startEdit(msg);
                                      }
                                    }}
                                    className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                                    aria-label={
                                      onEditFromHere
                                        ? t(locale, "editFromHere")
                                        : t(locale, "edit")
                                    }
                                    title={
                                      onEditFromHere
                                        ? t(locale, "editFromHereTitle")
                                        : t(locale, "edit")
                                    }
                                  >
                                    {isEditingBranch ? (
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                    ) : (
                                      <Pencil className="h-3 w-3" />
                                    )}
                                  </button>
                                )}
                                {onNewSessionFromMessage && (
                                  <button
                                    type="button"
                                    disabled={!forkable || branchingKey !== null}
                                    onClick={() =>
                                      void runBranchAction(forkBranchKey, () =>
                                        onNewSessionFromMessage(msg.id),
                                      )
                                    }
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
                      </MessageScrollerItem>
                    );
                  }

                  if (msg.role === "system") {
                    return (
                      <MessageScrollerItem key={msg.id} messageId={msg.id}>
                        {renderSystemBanner(msg)}
                      </MessageScrollerItem>
                    );
                  }

                  const showThinking =
                    !hideThinkingBlock && Boolean(msg.thinking.trim());
                  const hasTrace = showThinking || msg.toolCalls.length > 0;

                  return (
                    <MessageScrollerItem
                      key={msg.id}
                      messageId={msg.id}
                      scrollAnchor={anchorIdSet.has(msg.id)}
                    >
                      <Message align="start">
                        <MessageContent className="gap-2.5">
                          {hasTrace && (
                            <Trace>
                              {showThinking && (
                                <ThinkingBlock
                                  text={msg.thinking}
                                  streaming={Boolean(
                                    msg.streaming && !msg.thinkingDone,
                                  )}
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
                                  defaultOpen={
                                    tool.status === "error" || Boolean(tool.isError)
                                  }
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

                          {msg.errorMessage && (
                            <div className="flex items-start gap-2 rounded-xl border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                              <span className="whitespace-pre-wrap break-words">
                                {msg.errorMessage}
                              </span>
                            </div>
                          )}

                          {msg.aborted && (
                            <div className="inline-flex w-fit items-center gap-1.5 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-[11px] text-muted-foreground">
                              <Square className="h-2.5 w-2.5 fill-current" />
                              <span>{t(locale, "aborted")}</span>
                            </div>
                          )}

                          {renderAssistantFooter(msg, index)}
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  );
                })}
                {pendingInteraction && onRespondExtensionUi && (
                  <MessageScrollerItem
                    key={`interaction-${pendingInteraction.id}`}
                    messageId={`interaction-${pendingInteraction.id}`}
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
