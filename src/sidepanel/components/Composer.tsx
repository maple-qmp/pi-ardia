import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  Globe,
  Hash,
  ListPlus,
  Loader2,
  RotateCcw,
  Search,
  Square,
  X,
} from "lucide-react";
import { joinBrowserSelectionText } from "../../shared/browser-context.ts";
import type {
  BrowserPageContext,
  LocaleId,
  SessionInfo,
  SessionReferenceSummary,
  SlashCommandDescriptor,
  SlashCommandSource,
} from "../../shared/protocol.ts";
import type { ConnectionPhase, ModelDescriptor, QueuedPromptMode } from "../lib/bridge-client.ts";
import { hasQueuedMessages, type PendingMessageQueue } from "../lib/chat-state.ts";
import { resolveComposerKeyAction, showCompletionMenu } from "../lib/composer-keys.ts";
import { formatRelativeTime, t, translateThinkingLevel, type I18nKey } from "../lib/i18n.ts";
import {
  MAX_SESSION_REFERENCES,
  canSubmitWithSessionRefs,
  clampMenuIndex,
  extractHashQuery,
  filterReferenceSessions,
  isCurrentSummaryFetch,
  removeHashToken,
  resolveSessionDisplayTitle,
} from "../lib/session-references.ts";
import {
  applySlashCompletion,
  extractSlashQuery,
  filterSlashCommands,
  matchFrontendQuickCommand,
  mergeSlashCommands,
  type FrontendQuickCommandId,
} from "../lib/slash-commands.ts";
import { isSafeFaviconUrl } from "../lib/url-safety.ts";
import { cn } from "../lib/utils.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "./ui/input-group.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

interface SelectedSessionRef {
  path: string;
  id?: string;
  title: string;
  status: "loading" | "ready" | "error";
  summary?: SessionReferenceSummary;
}

export interface ComposerProps {
  locale: LocaleId;
  phase: ConnectionPhase;
  composerUnlocked: boolean;
  isStreaming: boolean;
  pageContext: BrowserPageContext | null;
  sharePage: boolean;
  currentModel: ModelDescriptor | null;
  availableModels: ModelDescriptor[];
  thinkingLevel: string;
  availableThinkingLevels: string[];
  availableCommands?: SlashCommandDescriptor[];
  commandsLoaded?: boolean;
  sessions?: SessionInfo[];
  currentSessionPath?: string | null;
  currentSessionId?: string | null;
  sessionKey?: string;
  initialDraft?: string;
  onToggleSharePage: (enabled: boolean) => void;
  onSend: (
    text: string,
    sessionRefs?: SessionReferenceSummary[],
    mode?: "prompt" | QueuedPromptMode,
  ) => Promise<boolean> | boolean | void;
  onAbort: () => void;
  queue?: PendingMessageQueue | null;
  onClearQueue?: () => Promise<{ steering: string[]; followUp: string[] } | null> | void;
  onSelectModel: (model: ModelDescriptor) => void;
  onSelectThinkingLevel: (level: string) => void;
  onExecuteQuickCommand?: (command: FrontendQuickCommandId) => Promise<void> | void;
  onFetchSessionSummary?: (sessionPath: string) => Promise<SessionReferenceSummary | null>;
  draftRequest?: { id: number; text: string } | null;
  inlineNotice?: string | null;
  onDismissNotice?: () => void;
}

const SLASH_SOURCE_KEYS: Record<SlashCommandSource, I18nKey> = {
  extension: "slashSourceExtension",
  prompt: "slashSourcePrompt",
  skill: "slashSourceSkill",
  builtin: "slashSourceBuiltin",
};

export function Composer({
  locale,
  phase,
  composerUnlocked,
  isStreaming,
  pageContext,
  sharePage,
  currentModel,
  availableModels,
  thinkingLevel,
  availableThinkingLevels,
  availableCommands = [],
  commandsLoaded = true,
  sessions = [],
  currentSessionPath = null,
  currentSessionId = null,
  sessionKey,
  initialDraft = "",
  onToggleSharePage,
  onSend,
  onAbort,
  queue = null,
  onClearQueue,
  onSelectModel,
  onSelectThinkingLevel,
  onExecuteQuickCommand,
  onFetchSessionSummary,
  draftRequest,
  inlineNotice,
  onDismissNotice,
}: ComposerProps) {
  const [draft, setDraft] = useState(initialDraft);
  const [caretPos, setCaretPos] = useState(initialDraft.length);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(null);
  const [hashIndex, setHashIndex] = useState(0);
  const [hashDismissedFor, setHashDismissedFor] = useState<string | null>(null);
  const [selectedSessionRefs, setSelectedSessionRefs] = useState<SelectedSessionRef[]>([]);
  const [composerNotice, setComposerNotice] = useState<string | null>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [faviconFailed, setFaviconFailed] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const hashMenuRef = useRef<HTMLDivElement | null>(null);
  const pendingSummariesRef = useRef<Map<string, Promise<SessionReferenceSummary | null>>>(
    new Map(),
  );
  const lastCompositionEndRef = useRef(0);
  const submittingRef = useRef(false);
  const prevSessionKeyRef = useRef(sessionKey);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const selectedSessionRefsRef = useRef(selectedSessionRefs);
  selectedSessionRefsRef.current = selectedSessionRefs;
  const prevUnlockedRef = useRef(false);

  useEffect(() => {
    if (composerUnlocked && !prevUnlockedRef.current) {
      textareaRef.current?.focus();
    }
    prevUnlockedRef.current = composerUnlocked;
  }, [composerUnlocked]);

  useEffect(() => {
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey;
      setSelectedSessionRefs([]);
      pendingSummariesRef.current.clear();
      setHashDismissedFor(null);
      setComposerNotice(null);
    }
  }, [sessionKey]);

  useEffect(() => {
    setFaviconFailed(false);
  }, [pageContext?.faviconUrl]);

  useEffect(() => {
    if (!composerUnlocked) setModelOpen(false);
  }, [composerUnlocked]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
  }, [draft]);

  useEffect(() => {
    if (!draftRequest) return;
    setDraft(draftRequest.text);
    setCaretPos(draftRequest.text.length);
    setSlashDismissedFor(null);
    textareaRef.current?.focus();
  }, [draftRequest]);

  const mergedCommands = useMemo(
    () => mergeSlashCommands(availableCommands, locale),
    [availableCommands, locale],
  );

  const slashMatch = useMemo(
    () => (composerUnlocked ? extractSlashQuery(draft, caretPos) : null),
    [caretPos, composerUnlocked, draft],
  );

  const filteredSlashCommands = useMemo(
    () => (slashMatch ? filterSlashCommands(mergedCommands, slashMatch.query) : []),
    [mergedCommands, slashMatch],
  );

  const slashMenuOpen = Boolean(
    slashMatch &&
      slashDismissedFor !== draft &&
      showCompletionMenu(
        slashMatch.query,
        filteredSlashCommands.length,
        !commandsLoaded,
      ),
  );

  useEffect(() => {
    setSlashIndex(0);
  }, [slashMatch?.query]);

  const activeSlashIndex = clampMenuIndex(slashIndex, filteredSlashCommands.length);

  useEffect(() => {
    if (!slashMenuOpen) return;
    const active = slashMenuRef.current?.querySelector<HTMLElement>(
      `[data-slash-index="${activeSlashIndex}"]`,
    );
    active?.scrollIntoView({ block: "nearest" });
  }, [activeSlashIndex, slashMenuOpen]);

  const hashMatch = useMemo(() => {
    if (!composerUnlocked || slashMenuOpen) return null;
    return extractHashQuery(draft.slice(0, Math.min(draft.length, caretPos)));
  }, [caretPos, composerUnlocked, draft, slashMenuOpen]);

  const filteredRefSessions = useMemo(() => {
    if (!hashMatch) return [];
    return filterReferenceSessions(sessions, hashMatch.query, {
      currentSessionPath,
      currentSessionId,
      excludePaths: selectedSessionRefs.map((ref) => ref.path),
    });
  }, [currentSessionId, currentSessionPath, hashMatch, selectedSessionRefs, sessions]);

  const hashMenuOpen = Boolean(
    hashMatch &&
      hashDismissedFor !== draft &&
      showCompletionMenu(hashMatch.query, filteredRefSessions.length, false),
  );

  useEffect(() => {
    setHashIndex(0);
  }, [hashMatch?.query]);

  const activeHashIndex = clampMenuIndex(hashIndex, filteredRefSessions.length);

  useEffect(() => {
    if (!hashMenuOpen) return;
    const active = hashMenuRef.current?.querySelector<HTMLElement>(
      `[data-hash-index="${activeHashIndex}"]`,
    );
    active?.scrollIntoView({ block: "nearest" });
  }, [activeHashIndex, hashMenuOpen]);

  const selectionText = useMemo(() => {
    if (!pageContext?.ranges?.length) return "";
    return joinBrowserSelectionText(pageContext.ranges).replace(/\s+/g, " ").trim();
  }, [pageContext]);

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return availableModels;
    return availableModels.filter(
      (m) =>
        (m.name ?? "").toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.provider ?? "").toLowerCase().includes(q),
    );
  }, [availableModels, modelQuery]);

  const canSend = canSubmitWithSessionRefs({
    composerUnlocked,
    isStreaming,
    allowStreaming: true,
    draft,
    refs: selectedSessionRefs,
  });
  const inputDisabled = !composerUnlocked;
  const displayedNotice = composerNotice ?? inlineNotice;

  const placeholder =
    phase === "stopped"
      ? t(locale, "placeholderStopped")
      : phase === "error" || phase === "disconnected" || phase === "taken_over"
        ? t(locale, "placeholderError")
        : !composerUnlocked
          ? t(locale, "placeholderConnecting")
          : isStreaming
            ? t(locale, "placeholderStreaming")
            : t(locale, "placeholder");

  const restoreFailedSubmission = (
    submitSessionKey: string | undefined,
    prevDraft: string,
    prevRefs: SelectedSessionRef[],
  ) => {
    if (prevSessionKeyRef.current !== submitSessionKey) return;
    if (draftRef.current === "" && prevDraft) {
      setDraft(prevDraft);
      setCaretPos(prevDraft.length);
    }
    if (selectedSessionRefsRef.current.length === 0 && prevRefs.length > 0) {
      setSelectedSessionRefs(prevRefs);
    }
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  const submitText = async (
    rawText: string,
    explicitMode?: "prompt" | QueuedPromptMode,
  ) => {
    const trimmed = rawText.trim();
    const refsSnapshot = selectedSessionRefs;
    if (!composerUnlocked || submittingRef.current) return;
    if (!trimmed && refsSnapshot.length === 0) return;

    if (refsSnapshot.some((ref) => ref.status === "error")) {
      setComposerNotice(t(locale, "sessionRefSendBlockedNotice"));
      return;
    }

    const submitSessionKey = prevSessionKeyRef.current;
    const mode: "prompt" | QueuedPromptMode =
      explicitMode && (explicitMode !== "prompt" || !isStreaming)
        ? explicitMode
        : isStreaming
          ? "steer"
          : "prompt";

    if (mode === "prompt" && trimmed && refsSnapshot.length === 0) {
      const quick = matchFrontendQuickCommand(trimmed, availableCommands);
      if (quick && onExecuteQuickCommand) {
        setDraft("");
        setCaretPos(0);
        setSlashDismissedFor(null);
        setHashDismissedFor(null);
        setComposerNotice(null);
        void onExecuteQuickCommand(quick);
        return;
      }
    }

    if (refsSnapshot.length === 0) {
      setDraft("");
      setCaretPos(0);
      setSlashDismissedFor(null);
      setHashDismissedFor(null);
      setComposerNotice(null);
      const sent = await onSend(trimmed, undefined, mode);
      if (sent === false) {
        restoreFailedSubmission(submitSessionKey, rawText, []);
      }
      return;
    }

    submittingRef.current = true;
    const resolvedSummaries: SessionReferenceSummary[] = [];
    const resolvedRefs: SelectedSessionRef[] = [];
    const failedPaths = new Set<string>();
    let firstFailedTitle = "";
    try {
      for (const ref of refsSnapshot) {
        if (ref.summary) {
          resolvedSummaries.push(ref.summary);
          resolvedRefs.push(ref);
          pendingSummariesRef.current.delete(ref.path);
          continue;
        }
        const inflight = pendingSummariesRef.current.get(ref.path);
        if (!inflight) {
          failedPaths.add(ref.path);
          resolvedRefs.push(ref);
          if (!firstFailedTitle) firstFailedTitle = ref.title;
          continue;
        }
        const fetched = await inflight.catch(() => null);
        if (
          isCurrentSummaryFetch({
            activePromise: pendingSummariesRef.current.get(ref.path),
            expectedPromise: inflight,
            activeSessionKey: prevSessionKeyRef.current,
            fetchSessionKey: submitSessionKey,
          })
        ) {
          pendingSummariesRef.current.delete(ref.path);
        }
        if (fetched) {
          resolvedSummaries.push(fetched);
          resolvedRefs.push({
            ...ref,
            status: "ready",
            title: fetched.title || ref.title,
            summary: fetched,
          });
        } else {
          failedPaths.add(ref.path);
          resolvedRefs.push(ref);
          if (!firstFailedTitle) firstFailedTitle = ref.title;
        }
      }
    } finally {
      submittingRef.current = false;
    }

    if (prevSessionKeyRef.current !== submitSessionKey) {
      return;
    }

    if (failedPaths.size > 0) {
      setSelectedSessionRefs((prev) =>
        prev.map((item) =>
          failedPaths.has(item.path) ? { ...item, status: "error" } : item,
        ),
      );
      setComposerNotice(
        t(locale, "sessionRefLoadFailedSendNotice", { title: firstFailedTitle }),
      );
      return;
    }

    setDraft("");
    setCaretPos(0);
    setSlashDismissedFor(null);
    setHashDismissedFor(null);
    setComposerNotice(null);
    setSelectedSessionRefs([]);

    const visibleText =
      trimmed || refsSnapshot.map((ref) => `#${ref.title}`).join(" ");
    const sent = await onSend(visibleText, resolvedSummaries, mode);
    if (sent === false) {
      restoreFailedSubmission(submitSessionKey, rawText, resolvedRefs);
    }
  };

  const handleSubmit = (mode?: "prompt" | QueuedPromptMode) => {
    if (!canSend) return;
    void submitText(draft, mode);
  };

  const handleClearQueueClick = async () => {
    if (!onClearQueue) return;
    const cleared = await onClearQueue();
    if (cleared && draftRef.current === "") {
      const combined = [...cleared.steering, ...cleared.followUp].join("\n");
      if (combined) {
        setDraft(combined);
        setCaretPos(combined.length);
        requestAnimationFrame(() => textareaRef.current?.focus());
      }
    }
  };

  const applySelectedHash = (index: number) => {
    const session = filteredRefSessions[index];
    if (!session || !hashMatch) return;
    if (selectedSessionRefs.length >= MAX_SESSION_REFERENCES) {
      setComposerNotice(
        t(locale, "sessionRefLimitNotice", { n: MAX_SESSION_REFERENCES }),
      );
      setHashDismissedFor(draft);
      return;
    }
    if (selectedSessionRefs.some((ref) => ref.path === session.path)) return;

    const nextDraft = removeHashToken(draft, hashMatch);
    const nextCaret = Math.min(hashMatch.start, nextDraft.length);
    setDraft(nextDraft);
    setCaretPos(nextCaret);
    setHashDismissedFor(null);
    setComposerNotice(null);

    const title = resolveSessionDisplayTitle(session, t(locale, "untitledSession"));
    const nextRef: SelectedSessionRef = {
      path: session.path,
      ...(session.id ? { id: session.id } : {}),
      title,
      status: onFetchSessionSummary ? "loading" : "error",
    };
    setSelectedSessionRefs((prev) => [...prev, nextRef]);

    if (onFetchSessionSummary) {
      const fetchSessionKey = prevSessionKeyRef.current;
      const promise = onFetchSessionSummary(session.path);
      pendingSummariesRef.current.set(session.path, promise);
      void promise
        .then((summary) => {
          if (
            !isCurrentSummaryFetch({
              activePromise: pendingSummariesRef.current.get(session.path),
              expectedPromise: promise,
              activeSessionKey: prevSessionKeyRef.current,
              fetchSessionKey,
            })
          ) {
            return;
          }
          pendingSummariesRef.current.delete(session.path);
          setSelectedSessionRefs((prev) =>
            prev.map((item) =>
              item.path === session.path
                ? summary
                  ? { ...item, status: "ready", title: summary.title || item.title, summary }
                  : { ...item, status: "error" }
                : item,
            ),
          );
        })
        .catch(() => {
          if (
            !isCurrentSummaryFetch({
              activePromise: pendingSummariesRef.current.get(session.path),
              expectedPromise: promise,
              activeSessionKey: prevSessionKeyRef.current,
              fetchSessionKey,
            })
          ) {
            return;
          }
          pendingSummariesRef.current.delete(session.path);
          setSelectedSessionRefs((prev) =>
            prev.map((item) =>
              item.path === session.path ? { ...item, status: "error" } : item,
            ),
          );
        });
    }

    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const removeSelectedRef = (sessionPath: string) => {
    pendingSummariesRef.current.delete(sessionPath);
    setSelectedSessionRefs((prev) => prev.filter((item) => item.path !== sessionPath));
    setComposerNotice(null);
  };

  const applySelectedSlash = (index: number) => {
    const command = filteredSlashCommands[index];
    if (!command || !slashMatch) return;
    const { nextDraft, nextCaret } = applySlashCompletion(draft, slashMatch, command);
    setDraft(nextDraft);
    setCaretPos(nextCaret);
    setSlashDismissedFor(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const action = resolveComposerKeyAction(
      {
        key: event.key,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        isComposing: event.nativeEvent.isComposing,
        keyCode: event.keyCode,
      },
      {
        now: Date.now(),
        lastCompositionEndAt: lastCompositionEndRef.current,
        isStreaming,
        hasSessionRefs: selectedSessionRefs.length > 0,
        slash: {
          open: slashMenuOpen,
          index: activeSlashIndex,
          items: filteredSlashCommands,
        },
        hash: {
          open: hashMenuOpen,
          index: activeHashIndex,
          items: filteredRefSessions,
        },
        value: draft,
      },
    );

    if (action.type === "native") return;
    event.preventDefault();

    switch (action.type) {
      case "prevent":
        return;
      case "selectSlash":
        setSlashIndex(action.index);
        return;
      case "closeSlash":
        setSlashDismissedFor(draft);
        return;
      case "applySlash":
        applySelectedSlash(action.index);
        return;
      case "sendSlash": {
        const command = filteredSlashCommands[action.index];
        void submitText(command ? `/${command.name}` : draft);
        return;
      }
      case "selectHash":
        setHashIndex(action.index);
        return;
      case "closeHash":
        setHashDismissedFor(draft);
        return;
      case "applyHash":
        applySelectedHash(action.index);
        return;
      case "send":
        handleSubmit("prompt");
        return;
      case "sendSteer":
        handleSubmit("steer");
        return;
      case "sendFollowUp":
        handleSubmit("followUp");
        return;
      case "abort":
        onAbort();
        return;
    }
  };

  const modelLabel =
    currentModel?.name ?? currentModel?.id ?? t(locale, "selectModel");

  return (
    <div className="shrink-0 bg-gradient-to-t from-background via-background to-transparent px-3 pb-3 pt-1">
      {hasQueuedMessages(queue) && queue && (
        <div
          data-slot="composer-queue-bar"
          className="mb-1.5 flex items-start gap-2 rounded-xl border border-border bg-muted/50 px-2.5 py-1.5 text-[13.5px] text-foreground"
        >
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {queue.steering.map((item, idx) => (
              <div key={`steer-${idx}`} className="flex items-center gap-1.5 min-w-0">
                <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[12px] font-medium text-primary">
                  {t(locale, "queueSteerTag")}
                </span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {item}
                </span>
              </div>
            ))}
            {queue.followUp.map((item, idx) => (
              <div key={`follow-${idx}`} className="flex items-center gap-1.5 min-w-0">
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[12px] font-medium text-muted-foreground">
                  {t(locale, "queueFollowUpTag")}
                </span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {item}
                </span>
              </div>
            ))}
          </div>
          {onClearQueue && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => void handleClearQueueClick()}
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
                  aria-label={t(locale, "queueClear")}
                >
                  <X className="h-3 w-3" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">{t(locale, "queueClear")}</TooltipContent>
            </Tooltip>
          )}
        </div>
      )}
      {displayedNotice && (
        <div className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[14px] text-amber-900 dark:text-amber-200">
          <span className="min-w-0 flex-1">{displayedNotice}</span>
          {(composerNotice !== null || onDismissNotice) && (
            <button
              type="button"
              onClick={() => {
                setComposerNotice(null);
                if (composerNotice === null) onDismissNotice?.();
              }}
              className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-amber-500/20 cursor-pointer"
              aria-label={t(locale, "dismiss")}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      )}
      {pageContext && !sharePage && (
        <div className="mb-1.5 flex justify-start">
          <button
            type="button"
            onClick={() => onToggleSharePage(true)}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-[14px] text-muted-foreground shadow-2xs transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
          >
            <RotateCcw className="h-3 w-3 shrink-0" />
            <span>{t(locale, "sharePageRestore")}</span>
          </button>
        </div>
      )}

      <div className="relative">
        {slashMenuOpen && (
          <div
            ref={slashMenuRef}
            data-slot="slash-command-menu"
            role="listbox"
            aria-label={t(locale, "slashMenuLabel")}
            className="absolute bottom-full left-0 right-0 z-30 mb-1.5 max-h-56 overflow-y-auto rounded-xl border border-border bg-popover p-1 shadow-md"
          >
            {!commandsLoaded && filteredSlashCommands.length === 0 ? (
              <div className="px-2.5 py-2 text-xs text-muted-foreground">
                {t(locale, "slashLoading")}
              </div>
            ) : (
              filteredSlashCommands.map((command, idx) => {
                const selected = idx === activeSlashIndex;
                return (
                  <button
                    key={`${command.source}:${command.name}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-slash-index={idx}
                    onMouseDown={(e) => {
                      e.preventDefault();
                    }}
                    onClick={() => applySelectedSlash(idx)}
                    onMouseEnter={() => setSlashIndex(idx)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent cursor-pointer",
                      selected && "bg-accent text-accent-foreground",
                    )}
                  >
                    <span className="shrink-0 font-mono font-medium text-foreground">
                      /{command.name}
                    </span>
                    {command.description && (
                      <span className="min-w-0 flex-1 truncate text-[14px] text-muted-foreground">
                        {command.description}
                      </span>
                    )}
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[13px] text-muted-foreground">
                      {t(locale, SLASH_SOURCE_KEYS[command.source])}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        )}
        {hashMenuOpen && (
          <div
            ref={hashMenuRef}
            data-slot="session-reference-menu"
            role="listbox"
            aria-label={t(locale, "sessionRefMenuLabel")}
            className="absolute bottom-full left-0 right-0 z-30 mb-1.5 max-h-56 overflow-y-auto rounded-xl border border-border bg-popover p-1 shadow-md"
          >
            {filteredRefSessions.length === 0 ? (
              <div className="px-2.5 py-2 text-xs text-muted-foreground">
                {t(locale, "sessionRefEmpty")}
              </div>
            ) : (
              filteredRefSessions.map((session, idx) => {
                const selected = idx === activeHashIndex;
                const title = resolveSessionDisplayTitle(
                  session,
                  t(locale, "untitledSession"),
                );
                const relTime = formatRelativeTime(
                  locale,
                  session.lastActivity ?? session.lastEventAt ?? session.mtime,
                );
                return (
                  <button
                    key={session.path}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-hash-index={idx}
                    onMouseDown={(e) => {
                      e.preventDefault();
                    }}
                    onClick={() => applySelectedHash(idx)}
                    onMouseEnter={() => setHashIndex(idx)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent cursor-pointer",
                      selected && "bg-accent text-accent-foreground",
                    )}
                  >
                    <Hash className="h-3 w-3 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                      {title}
                    </span>
                    {relTime && (
                      <span className="shrink-0 text-[13px] text-muted-foreground">
                        {relTime}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        )}
        <InputGroup className="overflow-hidden rounded-2xl border-border bg-card shadow-sm">
        {((pageContext && sharePage) || selectedSessionRefs.length > 0) && (
          <InputGroupAddon
            align="block-start"
            className="cursor-default flex-col items-stretch gap-1.5 border-b border-border/80 bg-muted/40 px-2.5 py-1.5"
          >
            {pageContext && sharePage && (
              <>
                <div className="flex items-center gap-2">
                  {isSafeFaviconUrl(pageContext.faviconUrl) && !faviconFailed ? (
                    <img
                      src={pageContext.faviconUrl}
                      alt=""
                      referrerPolicy="no-referrer"
                      className="h-3.5 w-3.5 shrink-0 rounded-xs object-contain"
                      onError={() => setFaviconFailed(true)}
                    />
                  ) : (
                    <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span
                    className="min-w-0 flex-1 truncate text-[14.5px] font-medium text-foreground/90"
                    title={pageContext.url}
                  >
                    {pageContext.title || pageContext.url}
                  </span>
                  {pageContext.restricted && (
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[13px] text-muted-foreground">
                      {t(locale, "restrictedPage")}
                    </span>
                  )}
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        onClick={() => onToggleSharePage(false)}
                        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
                        aria-label={t(locale, "sharePageClose")}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top">
                      {t(locale, "sharePageClose")}
                    </TooltipContent>
                  </Tooltip>
                </div>

                {selectionText && (
                  <div className="flex items-center gap-2 border-l-2 border-dashed border-muted-foreground/45 pl-2">
                    <p className="min-w-0 flex-1 truncate text-[14px] font-normal italic text-muted-foreground">
                      {selectionText}
                    </p>
                    {pageContext.selectionTruncated && (
                      <span className="shrink-0 text-[13px] font-normal text-muted-foreground/80">
                        {t(locale, "selectionTruncated")}
                      </span>
                    )}
                  </div>
                )}
              </>
            )}

            {selectedSessionRefs.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                {selectedSessionRefs.map((ref) => (
                  <span
                    key={ref.path}
                    data-slot="session-reference-chip"
                    className={cn(
                      "inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-[14px] text-foreground/90",
                      ref.status === "error" && "border-destructive/40 text-destructive",
                    )}
                    title={
                      ref.status === "loading"
                        ? t(locale, "sessionRefLoading")
                        : ref.status === "error"
                          ? t(locale, "sessionRefFailed")
                          : ref.title
                    }
                  >
                    {ref.status === "loading" ? (
                      <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin text-muted-foreground" />
                    ) : (
                      <Hash className="h-2.5 w-2.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="max-w-[150px] truncate">{ref.title}</span>
                    <button
                      type="button"
                      onClick={() => removeSelectedRef(ref.path)}
                      aria-label={t(locale, "sessionRefRemove", { title: ref.title })}
                      className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </InputGroupAddon>
        )}

        <InputGroupTextarea
          ref={textareaRef}
          rows={2}
          value={draft}
          disabled={inputDisabled}
          onChange={(e) => {
            const nextVal = e.target.value;
            setDraft(nextVal);
            setCaretPos(e.target.selectionStart ?? nextVal.length);
            if (slashDismissedFor !== null && nextVal !== slashDismissedFor) {
              setSlashDismissedFor(null);
            }
            if (hashDismissedFor !== null && nextVal !== hashDismissedFor) {
              setHashDismissedFor(null);
            }
          }}
          onSelect={(e) => {
            setCaretPos(e.currentTarget.selectionStart ?? draft.length);
          }}
          onCompositionEnd={() => {
            lastCompositionEndRef.current = Date.now();
          }}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
        />

        <InputGroupAddon
          align="block-end"
          className="justify-between gap-2 px-2 pb-2 pt-1"
        >
          <div className="flex min-w-0 items-center gap-1">
            <Popover open={modelOpen} onOpenChange={setModelOpen}>
              <PopoverTrigger asChild>
                <InputGroupButton
                  variant="ghost"
                  size="xs"
                  disabled={!composerUnlocked}
                  className="max-w-[160px] justify-start gap-1 rounded-lg px-2 font-normal text-muted-foreground hover:text-foreground"
                >
                  <span className="truncate">{modelLabel}</span>
                  <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
                </InputGroupButton>
              </PopoverTrigger>
              <PopoverContent align="start" side="top" className="w-72 p-1.5">
                <div className="mb-1.5 flex items-center gap-1.5 rounded-lg border border-border bg-background px-2 py-1">
                  <Search className="h-3 w-3 shrink-0 text-muted-foreground" />
                  <input
                    type="text"
                    value={modelQuery}
                    onChange={(e) => setModelQuery(e.target.value)}
                    placeholder={t(locale, "searchModels")}
                    autoFocus
                    className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                  />
                </div>
                <div className="max-h-56 overflow-y-auto">
                  {filteredModels.length === 0 ? (
                    <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                      {t(locale, "noModels")}
                    </div>
                  ) : (
                    filteredModels.map((model) => {
                      const active =
                        currentModel?.id === model.id &&
                        (!currentModel.provider ||
                          !model.provider ||
                          currentModel.provider === model.provider);
                      return (
                        <button
                          key={`${model.provider ?? "default"}:${model.id}`}
                          type="button"
                          onClick={() => {
                            onSelectModel(model);
                            setModelOpen(false);
                            setModelQuery("");
                          }}
                          className={cn(
                            "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent cursor-pointer",
                            active && "bg-accent/70 font-medium",
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-foreground">
                              {model.name ?? model.id}
                            </div>
                            {model.provider && (
                              <div className="truncate text-[13px] text-muted-foreground">
                                {model.provider}
                              </div>
                            )}
                          </div>
                          {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                        </button>
                      );
                    })
                  )}
                </div>
              </PopoverContent>
            </Popover>

            {availableThinkingLevels.length === 1 &&
            availableThinkingLevels[0] === "off" ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <InputGroupButton
                      variant="ghost"
                      size="xs"
                      disabled
                      className="gap-1 rounded-lg px-2 font-normal text-muted-foreground opacity-60"
                      aria-label={t(locale, "thinkingLevel")}
                    >
                      <Brain className="h-3 w-3 shrink-0" />
                      <span className="max-w-[72px] truncate">
                        {translateThinkingLevel(locale, "off")}
                      </span>
                    </InputGroupButton>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {t(locale, "thinkingUnsupported")}
                </TooltipContent>
              </Tooltip>
            ) : (
              availableThinkingLevels.length > 0 && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <InputGroupButton
                      variant="ghost"
                      size="xs"
                      disabled={!composerUnlocked}
                      className="gap-1 rounded-lg px-2 font-normal text-muted-foreground hover:text-foreground"
                      aria-label={t(locale, "thinkingLevel")}
                    >
                      <Brain className="h-3 w-3 shrink-0" />
                      <span className="max-w-[72px] truncate">
                        {thinkingLevel
                          ? translateThinkingLevel(locale, thinkingLevel)
                          : t(locale, "thinkingLevel")}
                      </span>
                    </InputGroupButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" side="top" className="min-w-[8.5rem]">
                    {availableThinkingLevels.map((lvl) => (
                      <DropdownMenuItem
                        key={lvl}
                        onSelect={() => onSelectThinkingLevel(lvl)}
                      >
                        <span className="flex-1">
                          {translateThinkingLevel(locale, lvl)}
                        </span>
                        {lvl === thinkingLevel && (
                          <Check className="h-3.5 w-3.5 shrink-0" />
                        )}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )
            )}
          </div>

          {isStreaming ? (
            <div className="flex items-center gap-1">
              {canSend && (
                <>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <InputGroupButton
                        size="icon-sm"
                        variant="ghost"
                        onClick={() => handleSubmit("followUp")}
                        className="h-7 w-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
                        aria-label={t(locale, "followUpSend")}
                      >
                        <ListPlus className="h-3.5 w-3.5" />
                      </InputGroupButton>
                    </TooltipTrigger>
                    <TooltipContent side="top">{t(locale, "followUpSend")}</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <InputGroupButton
                        size="icon-sm"
                        variant="secondary"
                        onClick={() => handleSubmit("steer")}
                        className="h-7 w-7 shrink-0 rounded-full"
                        aria-label={t(locale, "steerSend")}
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </InputGroupButton>
                    </TooltipTrigger>
                    <TooltipContent side="top">{t(locale, "steerSend")}</TooltipContent>
                  </Tooltip>
                </>
              )}
              <Tooltip>
                <TooltipTrigger asChild>
                  <InputGroupButton
                    size="icon-sm"
                    variant="default"
                    onClick={onAbort}
                    className="h-7 w-7 shrink-0 rounded-full"
                    aria-label={t(locale, "stop")}
                  >
                    <Square className="h-3 w-3 fill-current" />
                  </InputGroupButton>
                </TooltipTrigger>
                <TooltipContent side="top">{t(locale, "stop")}</TooltipContent>
              </Tooltip>
            </div>
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <InputGroupButton
                  size="icon-sm"
                  variant="default"
                  disabled={!canSend}
                  onClick={() => handleSubmit("prompt")}
                  className="h-7 w-7 shrink-0 rounded-full"
                  aria-label={t(locale, "send")}
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </InputGroupButton>
              </TooltipTrigger>
              <TooltipContent side="top">{t(locale, "send")}</TooltipContent>
            </Tooltip>
          )}
        </InputGroupAddon>
        </InputGroup>
      </div>
    </div>
  );
}
