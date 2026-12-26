import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, X } from "lucide-react";
import { BrowserContextEngine, stripBrowserContext } from "../shared/context-engine.ts";
import { summarizeUserMessageText } from "../shared/skill-blocks.ts";
import type {
  LocaleId,
  SessionReferenceSummary,
  ThemePreference,
} from "../shared/protocol.ts";
import { Composer } from "./components/Composer.tsx";
import { ConnectionStatus } from "./components/ConnectionStatus.tsx";
import { Header } from "./components/Header.tsx";
import { MessageList } from "./components/MessageList.tsx";
import { TooltipProvider } from "./components/ui/tooltip.tsx";
import { usePageContext } from "./hooks/usePageContext.ts";
import { useTheme } from "./hooks/useTheme.ts";
import {
  BridgeClient,
  type BridgeSnapshot,
  type QueuedPromptMode,
} from "./lib/bridge-client.ts";
import { detectInitialLocale, normalizeLocale, t } from "./lib/i18n.ts";
import { executeRetryTurn, findPrecedingUserMessage } from "./lib/message-actions.ts";
import { canCreateNewSession, isNewSessionShortcut } from "./lib/session-shortcuts.ts";
import type { FrontendQuickCommandId } from "./lib/slash-commands.ts";

const LOCALE_STORAGE_KEY = "pi_ardia_locale";

function readInitialLocale(): LocaleId {
  try {
    const saved = normalizeLocale(localStorage.getItem(LOCALE_STORAGE_KEY));
    if (saved) return saved;
  } catch {
    // Ignore storage errors.
  }
  return detectInitialLocale();
}

export function App() {
  const contextEngineRef = useRef<BrowserContextEngine | null>(null);
  if (!contextEngineRef.current) {
    contextEngineRef.current = new BrowserContextEngine({ browserName: "Ardia" });
  }

  const client = useMemo(
    () =>
      new BridgeClient({
        onSessionReset: () => {
          contextEngineRef.current?.reset();
        },
      }),
    [],
  );

  const [snapshot, setSnapshot] = useState<BridgeSnapshot>(() =>
    client.getSnapshot(),
  );
  const [locale, setLocaleState] = useState<LocaleId>(readInitialLocale);
  const [sharePage, setSharePage] = useState(true);
  const [draftRequest, setDraftRequest] = useState<{ id: number; text: string } | null>(
    null,
  );
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);
  const draftSeqRef = useRef(0);
  const pageContext = usePageContext();

  useEffect(() => {
    const unsubscribe = client.subscribe(setSnapshot);
    void client.connect();
    return () => {
      unsubscribe();
      client.dispose();
    };
  }, [client]);

  useEffect(() => {
    const remoteLocale = normalizeLocale(snapshot.config?.locale);
    if (remoteLocale && remoteLocale !== locale) {
      setLocaleState(remoteLocale);
      try {
        localStorage.setItem(LOCALE_STORAGE_KEY, remoteLocale);
      } catch {
        // Ignore storage errors.
      }
    }
    // Only sync when server config locale changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.config?.locale]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const persistTheme = useCallback(
    (nextTheme: ThemePreference) => {
      void client.patchConfig({ theme: nextTheme });
    },
    [client],
  );

  const { theme, setTheme } = useTheme(snapshot.config?.theme, persistTheme);

  const handleToggleLocale = useCallback(() => {
    const next: LocaleId = locale === "zh-CN" ? "en" : "zh-CN";
    setLocaleState(next);
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // Ignore storage errors.
    }
    void client.patchConfig({ locale: next });
  }, [client, locale]);

  const handleSend = useCallback(
    async (
      text: string,
      sessionRefs?: SessionReferenceSummary[],
      mode: "prompt" | QueuedPromptMode = "prompt",
    ): Promise<boolean> => {
      setInlineNotice(null);
      const built = contextEngineRef.current!.buildPrompt(text, pageContext, {
        includePage: sharePage,
        browserName: "Ardia",
        ...(sessionRefs && sessionRefs.length > 0
          ? { sessionReferences: sessionRefs }
          : {}),
      });
      if (mode === "steer" || mode === "followUp") {
        const res = await client.sendQueuedPrompt(built.message, mode, {
          onCommit: built.commit,
        });
        if (!res.ok) {
          if (res.error) setInlineNotice(res.error);
          return false;
        }
        return true;
      }
      const res = await client.sendPromptDetailed(built.message, text, {
        onCommit: built.commit,
      });
      return res.ok;
    },
    [client, pageContext, sharePage],
  );

  const handleEditFromHere = useCallback(
    async (messageId: string) => {
      const target = snapshot.chat.messages.find((m) => m.id === messageId);
      setInlineNotice(null);
      const res = await client.editFromHere(messageId);
      if (res.ok) {
        const prefill = (
          res.prefillText ??
          (target?.text ? summarizeUserMessageText(target.text) : "")
        ).trim();
        if (prefill) {
          draftSeqRef.current += 1;
          setDraftRequest({ id: draftSeqRef.current, text: prefill });
        }
        setInlineNotice(t(locale, "branchEditNotice"));
        return;
      }
      if (res.reason !== "cancelled" && res.reason !== "busy") {
        if (res.resyncNeeded) {
          setInlineNotice(t(locale, "branchRollbackDesyncNotice"));
          return;
        }
        const fallback = (target?.text ? summarizeUserMessageText(target.text) : "").trim();
        if (fallback) {
          draftSeqRef.current += 1;
          setDraftRequest({ id: draftSeqRef.current, text: fallback });
        }
        setInlineNotice(t(locale, "editFallbackNotice"));
      }
    },
    [client, locale, snapshot.chat.messages],
  );

  const handleNewSessionFromMessage = useCallback(
    async (messageId: string) => {
      setInlineNotice(null);
      const res = await client.newSessionFromMessage(messageId);
      if (res.ok) {
        if (res.prefillText && res.prefillText.trim()) {
          draftSeqRef.current += 1;
          setDraftRequest({ id: draftSeqRef.current, text: res.prefillText.trim() });
        }
        setInlineNotice(t(locale, "branchNewSessionNotice"));
        return;
      }
      if (res.reason !== "cancelled" && res.reason !== "busy") {
        setInlineNotice(t(locale, "branchNewSessionFailedNotice"));
      }
    },
    [client, locale],
  );

  const handleRetryMessage = useCallback(
    async (assistantMessageId: string) => {
      const userMsg = findPrecedingUserMessage(
        snapshot.chat.messages,
        assistantMessageId,
      );
      if (!userMsg) return;
      setInlineNotice(null);
      const outcome = await executeRetryTurn({
        userMessageId: userMsg.id,
        editFromHere: (id) => client.editFromHere(id),
        forkBeforeUserMessage: (id) => client.forkBeforeUserMessage(id),
        sendPrompt: async (opts) => {
          if (opts?.rawText) {
            const display = stripBrowserContext(opts.rawText) || userMsg.text;
            const res = await client.sendPromptDetailed(opts.rawText, display);
            if (!res.ok) {
              const fallback = summarizeUserMessageText(opts.rawText).trim();
              if (fallback) {
                draftSeqRef.current += 1;
                setDraftRequest({ id: draftSeqRef.current, text: fallback });
              }
            }
            return;
          }
          const built = contextEngineRef.current!.buildPrompt(userMsg.text, pageContext, {
            includePage: sharePage,
            browserName: "Ardia",
          });
          const res = await client.sendPromptDetailed(built.message, userMsg.text, {
            onCommit: built.commit,
          });
          if (!res.ok) {
            const fallback = summarizeUserMessageText(userMsg.text).trim();
            if (fallback) {
              draftSeqRef.current += 1;
              setDraftRequest({ id: draftSeqRef.current, text: fallback });
            }
          }
        },
      });
      if (!outcome.sent && outcome.reason === "branch_failed") {
        setInlineNotice(
          outcome.resyncNeeded
            ? t(locale, "branchRollbackDesyncNotice")
            : t(locale, "retryBranchFailedNotice"),
        );
      }
    },
    [client, locale, pageContext, sharePage, snapshot.chat.messages],
  );

  const handleRespondExtensionUi = useCallback(
    (response: {
      id: string;
      value?: string;
      confirmed?: boolean;
      cancelled?: true;
    }) => {
      client.respondExtensionUi(response);
    },
    [client],
  );

  const handleNewSession = useCallback(() => {
    setInlineNotice(null);
    void client.newSession();
  }, [client]);

  const handleSelectSession = useCallback(
    (sessionPath: string) => {
      void client.switchSession(sessionPath);
    },
    [client],
  );

  const handleDeleteSession = useCallback(
    (sessionPath: string) => client.deleteSession(sessionPath),
    [client],
  );

  const handleExecuteQuickCommand = useCallback(
    async (command: FrontendQuickCommandId) => {
      setInlineNotice(null);
      if (command === "new") {
        await client.newSession();
        return;
      }
      if (command === "compact") {
        const res = await client.compactSession();
        setInlineNotice(
          res.ok
            ? t(locale, "compactDoneNotice")
            : t(locale, "compactFailedNotice", { error: res.error ?? "unknown" }),
        );
        return;
      }
      if (command === "reload") {
        const ok = await client.restartPi();
        setInlineNotice(
          ok ? t(locale, "reloadDoneNotice") : t(locale, "reloadFailedNotice"),
        );
      }
    },
    [client, locale],
  );

  const handleFetchSessionSummary = useCallback(
    (sessionPath: string) => client.getSessionSummary(sessionPath),
    [client],
  );

  const isCurrentEmpty = snapshot.chat.messages.length === 0;
  const sessionKey = snapshot.sessionPath ?? snapshot.sessionId ?? "default";
  const canNewSession = canCreateNewSession({
    connected: snapshot.phase === "connected",
    isCurrentEmpty,
    isStreaming: snapshot.chat.isStreaming,
  });
  const canNewSessionRef = useRef(canNewSession);
  canNewSessionRef.current = canNewSession;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isNewSessionShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!canNewSessionRef.current) return;
      handleNewSession();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [handleNewSession]);

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex h-full flex-col bg-background text-foreground">
        <Header
          locale={locale}
          theme={theme}
          sessions={snapshot.sessions}
          currentSessionPath={snapshot.sessionPath}
          currentSessionId={snapshot.sessionId}
          connected={snapshot.phase === "connected"}
          isCurrentEmpty={isCurrentEmpty}
          isStreaming={snapshot.chat.isStreaming}
          onSelectSession={handleSelectSession}
          onDeleteSession={handleDeleteSession}
          onNewSession={handleNewSession}
          onThemeChange={setTheme}
          onToggleLocale={handleToggleLocale}
        />

        <ConnectionStatus
          locale={locale}
          phase={snapshot.phase}
          reconnectAttempt={snapshot.reconnectAttempt}
          maxReconnectAttempts={snapshot.maxReconnectAttempts}
          errorCode={snapshot.errorCode}
          errorMessage={snapshot.errorMessage}
          errorDetail={snapshot.errorDetail}
          installCommand={snapshot.installCommand}
          onRetry={() => void client.connect()}
          onRestart={() => void client.restart()}
          onReconnect={() => void client.reconnect()}
        />

        {snapshot.chat.loadErrors.length > 0 && (
          <div className="mx-3 mt-2 shrink-0 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[14px] text-amber-900 dark:text-amber-200">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <details className="min-w-0 flex-1">
                <summary className="cursor-pointer select-none font-medium">
                  {t(locale, "loadErrorsTitle", { n: snapshot.chat.loadErrors.length })}
                </summary>
                <pre className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-md border border-amber-500/25 bg-background/70 p-2 font-mono text-[13.5px] text-foreground">
                  {snapshot.chat.loadErrors.join("\n")}
                </pre>
              </details>
              <button
                type="button"
                onClick={() => client.clearLoadErrors()}
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-amber-500/20 cursor-pointer"
                aria-label={t(locale, "dismiss")}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </div>
        )}

        <MessageList
          sessionKey={sessionKey}
          messages={snapshot.chat.messages}
          locale={locale}
          // pi CLI TUI's hideThinkingBlock setting should not permanently hide
          // the side panel's collapsible reasoning trace when no toggle exists.
          hideThinkingBlock={false}
          workspace={snapshot.workspace}
          systemNotice={snapshot.chat.systemNotice}
          composerUnlocked={snapshot.composerUnlocked}
          isStreaming={snapshot.chat.isStreaming}
          compacting={Boolean(snapshot.chat.compacting)}
          pendingInteraction={snapshot.chat.pendingInteraction}
          onEditFromHere={handleEditFromHere}
          onNewSessionFromMessage={handleNewSessionFromMessage}
          onRetryMessage={handleRetryMessage}
          onRespondExtensionUi={handleRespondExtensionUi}
        />

        <Composer
          locale={locale}
          phase={snapshot.phase}
          composerUnlocked={snapshot.composerUnlocked}
          isStreaming={snapshot.chat.isStreaming}
          pageContext={pageContext}
          sharePage={sharePage}
          currentModel={snapshot.currentModel}
          availableModels={snapshot.availableModels}
          thinkingLevel={snapshot.thinkingLevel}
          availableThinkingLevels={snapshot.availableThinkingLevels}
          availableCommands={snapshot.availableCommands}
          commandsLoaded={snapshot.commandsLoaded}
          sessions={snapshot.sessions}
          currentSessionPath={snapshot.sessionPath}
          currentSessionId={snapshot.sessionId}
          sessionKey={sessionKey}
          onToggleSharePage={setSharePage}
          onSend={handleSend}
          onAbort={() => void client.abort()}
          queue={snapshot.chat.queue ?? null}
          onClearQueue={() => client.clearQueue()}
          onSelectModel={(model) => void client.setModel(model)}
          onSelectThinkingLevel={(level) => void client.setThinkingLevel(level)}
          onExecuteQuickCommand={handleExecuteQuickCommand}
          onFetchSessionSummary={handleFetchSessionSummary}
          draftRequest={draftRequest}
          inlineNotice={inlineNotice}
          onDismissNotice={() => setInlineNotice(null)}
        />
      </div>
    </TooltipProvider>
  );
}
