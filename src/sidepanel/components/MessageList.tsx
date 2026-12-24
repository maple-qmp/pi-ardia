import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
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
} from "../lib/message-actions.ts";
import { cn } from "../lib/utils.ts";
import { MarkdownRenderer } from "./MarkdownRenderer.tsx";
import { ThinkingBlock } from "./ThinkingBlock.tsx";
import { ToolCallCard } from "./ToolCallCard.tsx";
import { Button } from "./ui/button.tsx";

export interface MessageListProps {
  messages: ChatMessage[];
  locale: LocaleId;
  hideThinkingBlock: boolean;
  workspace?: string | null;
  systemNotice?: string | null;
  composerUnlocked?: boolean;
  isStreaming?: boolean;
  onEditMessage?: (messageId: string, nextText: string) => Promise<void> | void;
  onRetryMessage?: (assistantMessageId: string) => Promise<void> | void;
}

export function getUserActionBarClassName(copied: boolean): string {
  return cn(
    "flex shrink-0 items-center gap-1 whitespace-nowrap pb-0.5 text-[10.5px] text-muted-foreground/75 transition-opacity",
    copied
      ? "opacity-100 pointer-events-auto"
      : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto",
  );
}

export function MessageList({
  messages,
  locale,
  hideThinkingBlock,
  workspace,
  systemNotice,
  composerUnlocked = false,
  isStreaming = false,
  onEditMessage,
  onRetryMessage,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [submittingEdit, setSubmittingEdit] = useState(false);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distance < 72;
    pinnedRef.current = isNearBottom;
    setShowScrollBtn(!isNearBottom);
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages]);

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = true;
    setShowScrollBtn(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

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
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-3 py-4"
      >
        {systemNotice === "model_fallback" && (
          <div className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
            {t(locale, "modelFallback")}
          </div>
        )}

        {messages.length === 0 ? (
          <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-6 text-center">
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
          <div className="mx-auto flex max-w-full flex-col gap-4">
            {messages.map((msg) => {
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
                    <div key={msg.id} className="group flex flex-col items-end gap-1">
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
                          rows={Math.min(6, Math.max(2, editDraft.split("\n").length))}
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
                    </div>
                  );
                }

                return (
                  <div key={msg.id} className="group flex w-full items-end justify-end gap-1.5">
                    <div
                      data-user-message-actions=""
                      className={getUserActionBarClassName(copiedId === msg.id)}
                    >
                      {ts.label && (
                        <time dateTime={new Date(msg.timestamp).toISOString()} title={ts.full}>
                          {ts.label}
                        </time>
                      )}
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => void handleCopy(msg.id, cleanText)}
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
                    </div>
                    <div className="min-w-0 max-w-[80%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md border border-border/60 bg-secondary px-3.5 py-2 text-[13.5px] leading-relaxed text-foreground shadow-2xs">
                      {cleanText}
                    </div>
                  </div>
                );
              }

              if (msg.role === "system") {
                return (
                  <div
                    key={msg.id}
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
              }

              const showThinking = !hideThinkingBlock && Boolean(msg.thinking.trim());
              const ts = formatMessageTimestamp(msg.timestamp);
              const retryable =
                Boolean(onRetryMessage) &&
                canRetryAssistantMessage({
                  composerUnlocked,
                  isStreaming,
                  messages,
                  message: msg,
                });

              return (
                <div key={msg.id} className="group flex flex-col gap-2">
                  {showThinking && (
                    <ThinkingBlock
                      text={msg.thinking}
                      streaming={Boolean(msg.streaming && !msg.thinkingDone)}
                      locale={locale}
                    />
                  )}

                  {msg.text && (
                    <MarkdownRenderer content={msg.text} locale={locale} />
                  )}

                  {msg.streaming && !msg.text && msg.toolCalls.length === 0 && !showThinking && (
                    <div className="flex items-center gap-1 py-1">
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-muted-foreground/60" />
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-muted-foreground/60 [animation-delay:150ms]" />
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-muted-foreground/60 [animation-delay:300ms]" />
                    </div>
                  )}

                  {msg.toolCalls.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      {msg.toolCalls.map((tool) => (
                        <ToolCallCard
                          key={tool.id}
                          tool={tool}
                          locale={locale}
                          workspace={workspace}
                        />
                      ))}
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

                  <div className="flex items-center gap-1 text-[10.5px] text-muted-foreground/75">
                    {ts.label && (
                      <time dateTime={new Date(msg.timestamp).toISOString()} title={ts.full}>
                        {ts.label}
                      </time>
                    )}
                    {!msg.streaming && (
                      <div className="flex items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100">
                        {msg.text && (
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
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {showScrollBtn && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <Button
            variant="outline"
            size="icon-sm"
            onClick={scrollToBottom}
            className="pointer-events-auto h-7 w-7 rounded-full shadow-sm"
            aria-label={t(locale, "scrollToBottom")}
          >
            <ArrowDown className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}
