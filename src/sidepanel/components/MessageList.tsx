import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Copy,
  Pencil,
  RotateCcw,
  Sparkles,
  Square,
} from "lucide-react";
import { stripBrowserContext } from "../../shared/context-engine.ts";
import type { LocaleId } from "../../shared/protocol.ts";
import type { ChatMessage } from "../lib/chat-state.ts";
import { t } from "../lib/i18n.ts";
import {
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
import { cn } from "../lib/utils.ts";
import { MarkdownRenderer } from "./MarkdownRenderer.tsx";
import { ScrollAnchorRail } from "./ScrollAnchorRail.tsx";
import { ThinkingBlock } from "./ThinkingBlock.tsx";
import { ToolCallCard } from "./ToolCallCard.tsx";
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
  onEditMessage?: (messageId: string, nextText: string) => Promise<void> | void;
  onRetryMessage?: (assistantMessageId: string) => Promise<void> | void;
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
  onEditMessage,
  onRetryMessage,
}: MessageListProps) {
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevScrollTopRef = useRef(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [submittingEdit, setSubmittingEdit] = useState(false);
  const [userDetached, setUserDetached] = useState(false);

  const anchors = useMemo(() => buildScrollAnchorNodes(messages), [messages]);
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

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {systemNotice === "model_fallback" && (
        <div className="mx-3 mt-3 shrink-0 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
          {t(locale, "modelFallback")}
        </div>
      )}

      {messages.length === 0 ? (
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
                {messages.map((msg, index) => {
                  if (msg.role === "user") {
                    const cleanText = stripBrowserContext(msg.text);
                    const ts = formatMessageTimestamp(msg.timestamp);
                    const isEditing = editingId === msg.id;
                    const editable =
                      Boolean(onEditMessage) &&
                      canEditUserMessage({
                        composerUnlocked,
                        isStreaming,
                        message: msg,
                      });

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
                                isCopied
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
                                {onEditMessage && (
                                  <button
                                    type="button"
                                    disabled={!editable}
                                    onClick={() => startEdit(msg)}
                                    className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                                    aria-label={t(locale, "edit")}
                                    title={t(locale, "edit")}
                                  >
                                    <Pencil className="h-3 w-3" />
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
                      </MessageScrollerItem>
                    );
                  }

                  const showThinking =
                    !hideThinkingBlock && Boolean(msg.thinking.trim());
                  const hasTrace = showThinking || msg.toolCalls.length > 0;
                  const ts = formatMessageTimestamp(msg.timestamp);
                  const hasCopyableText = msg.text.trim().length > 0;
                  const showFooter =
                    shouldShowAssistantFooter({ messages, index, isStreaming }) &&
                    Boolean(ts.label || hasCopyableText || onRetryMessage);
                  const retryable =
                    showFooter &&
                    Boolean(onRetryMessage) &&
                    canRetryAssistantMessage({
                      composerUnlocked,
                      isStreaming,
                      messages,
                      message: msg,
                    });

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
                                />
                              ))}
                            </Trace>
                          )}

                          {msg.text && (
                            <MarkdownRenderer content={msg.text} locale={locale} />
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

                          {showFooter && (
                            <MessageFooter className="gap-1.5 px-0 text-[10.5px] font-normal text-muted-foreground/75">
                              {ts.label && (
                                <time
                                  dateTime={new Date(msg.timestamp).toISOString()}
                                  title={ts.full}
                                >
                                  {ts.label}
                                </time>
                              )}
                              {(hasCopyableText || onRetryMessage) && (
                                <div className="flex items-center gap-0.5 opacity-70 transition-opacity group-hover/message:opacity-100">
                                  {hasCopyableText && (
                                    <button
                                      type="button"
                                      onClick={() => void handleCopy(msg.id, msg.text)}
                                      className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground cursor-pointer"
                                      aria-label={t(locale, "copyMessage")}
                                      title={
                                        copiedId === msg.id
                                          ? t(locale, "copied")
                                          : t(locale, "copy")
                                      }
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
                                      disabled={!retryable}
                                      onClick={() => void onRetryMessage(msg.id)}
                                      className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                                      aria-label={t(locale, "retryReply")}
                                      title={t(locale, "retryReply")}
                                    >
                                      <RotateCcw className="h-3 w-3" />
                                    </button>
                                  )}
                                </div>
                              )}
                            </MessageFooter>
                          )}
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  );
                })}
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
