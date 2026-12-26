import { useReducer } from "react";
import {
  Check,
  ChevronDown,
  Languages,
  Monitor,
  Moon,
  Plus,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { summarizeUserMessageText } from "../../shared/skill-blocks.ts";
import type { LocaleId, SessionInfo, ThemePreference } from "../../shared/protocol.ts";
import { formatRelativeTime, t } from "../lib/i18n.ts";
import { canCreateNewSession } from "../lib/session-shortcuts.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

export interface HeaderProps {
  locale: LocaleId;
  theme: ThemePreference;
  sessions: SessionInfo[];
  currentSessionPath: string | null;
  currentSessionId: string | null;
  connected: boolean;
  isCurrentEmpty: boolean;
  isStreaming: boolean;
  onSelectSession: (sessionPath: string) => void;
  onDeleteSession?: (sessionPath: string) => Promise<boolean | void> | boolean | void;
  onNewSession: () => void;
  onThemeChange: (theme: ThemePreference) => void;
  onToggleLocale: () => void;
}

export interface SessionDeleteConfirmState {
  confirmingPath: string | null;
  deletingPath: string | null;
}

export type SessionDeleteConfirmAction =
  | { type: "request"; path: string }
  | { type: "cancel" }
  | { type: "menu_closed" }
  | { type: "start_delete"; path: string }
  | { type: "finish_delete"; path: string };

export const INITIAL_SESSION_DELETE_STATE: SessionDeleteConfirmState = {
  confirmingPath: null,
  deletingPath: null,
};

export function sessionDeleteConfirmReducer(
  state: SessionDeleteConfirmState,
  action: SessionDeleteConfirmAction,
): SessionDeleteConfirmState {
  switch (action.type) {
    case "request":
      if (state.deletingPath !== null) return state;
      return { ...state, confirmingPath: action.path };
    case "cancel":
      if (state.deletingPath !== null) return state;
      return { ...state, confirmingPath: null };
    case "menu_closed":
      if (state.deletingPath !== null) return state;
      return { ...state, confirmingPath: null };
    case "start_delete":
      return { confirmingPath: action.path, deletingPath: action.path };
    case "finish_delete":
      return {
        confirmingPath: state.confirmingPath === action.path ? null : state.confirmingPath,
        deletingPath: state.deletingPath === action.path ? null : state.deletingPath,
      };
  }
}

export interface SessionDeleteControlsProps {
  locale: LocaleId;
  relTime: string;
  canDelete: boolean;
  isConfirming: boolean;
  isDeleting: boolean;
  onRequestDelete?: () => void;
  onConfirmDelete?: () => void;
  onCancelDelete?: () => void;
}

export function SessionDeleteControls({
  locale,
  relTime,
  canDelete,
  isConfirming,
  isDeleting,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: SessionDeleteControlsProps) {
  if (isConfirming) {
    return (
      <div className="flex shrink-0 items-center gap-0.5 pr-1">
        <button
          type="button"
          disabled={isDeleting}
          onClick={(e) => {
            e.stopPropagation();
            onConfirmDelete?.();
          }}
          aria-label={t(locale, "confirmDeleteSession")}
          title={t(locale, "confirmDeleteSession")}
          className="inline-flex h-5 items-center gap-0.5 rounded px-1 text-[13px] font-medium text-destructive transition-colors hover:bg-destructive/15 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
        >
          <Check className="h-3 w-3 shrink-0" />
          <span>{t(locale, "confirm")}</span>
        </button>
        <button
          type="button"
          disabled={isDeleting}
          onClick={(e) => {
            e.stopPropagation();
            onCancelDelete?.();
          }}
          aria-label={t(locale, "cancel")}
          title={t(locale, "cancel")}
          className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-background/70 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    );
  }

  return (
    <div className="relative flex shrink-0 items-center justify-end pr-1.5">
      {relTime && (
        <span
          className={cn(
            "shrink-0 whitespace-nowrap text-[13px] text-muted-foreground transition-opacity",
            canDelete &&
              "group-hover/session:opacity-0 group-focus-within/session:opacity-0",
          )}
        >
          {relTime}
        </span>
      )}
      {canDelete && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRequestDelete?.();
          }}
          aria-label={t(locale, "deleteSession")}
          title={t(locale, "deleteSession")}
          className={cn(
            "inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground opacity-0 pointer-events-none transition-opacity hover:bg-destructive/15 hover:text-destructive group-hover/session:opacity-100 group-hover/session:pointer-events-auto group-focus-within/session:opacity-100 group-focus-within/session:pointer-events-auto cursor-pointer",
            relTime && "absolute right-1",
          )}
        >
          <Trash2 className="h-3 w-3" />
        </button>
      )}
    </div>
  );
}

function sessionLabel(session: SessionInfo, locale: LocaleId): string {
  const name = session.name?.trim();
  if (name) return name;
  if (session.firstMessage) {
    const cleaned = summarizeUserMessageText(session.firstMessage).replace(/\s+/g, " ").trim();
    if (cleaned) return cleaned.length > 48 ? `${cleaned.slice(0, 48)}…` : cleaned;
  }
  return t(locale, "untitledSession");
}

function sessionTimestamp(session: SessionInfo): number {
  return session.lastActivity ?? session.lastEventAt ?? session.mtime ?? 0;
}

export function Header({
  locale,
  theme,
  sessions,
  currentSessionPath,
  currentSessionId,
  connected,
  isCurrentEmpty,
  isStreaming,
  onSelectSession,
  onDeleteSession,
  onNewSession,
  onThemeChange,
  onToggleLocale,
}: HeaderProps) {
  const [deleteState, dispatchDelete] = useReducer(
    sessionDeleteConfirmReducer,
    INITIAL_SESSION_DELETE_STATE,
  );
  const sorted = [...sessions].sort(
    (a, b) => sessionTimestamp(b) - sessionTimestamp(a),
  );
  const activeSession = sorted.find(
    (s) =>
      (currentSessionPath && s.path === currentSessionPath) ||
      (currentSessionId && s.id === currentSessionId),
  );
  const currentTitle = activeSession
    ? sessionLabel(activeSession, locale)
    : t(locale, "newSession");

  const newSessionDisabled = !canCreateNewSession({
    connected,
    isCurrentEmpty,
    isStreaming,
  });
  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;

  const handleConfirmDelete = async (sessionPath: string) => {
    if (!onDeleteSession) return;
    dispatchDelete({ type: "start_delete", path: sessionPath });
    try {
      await onDeleteSession(sessionPath);
    } finally {
      dispatchDelete({ type: "finish_delete", path: sessionPath });
    }
  };

  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-border bg-card/80 px-2.5 backdrop-blur-sm">
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <DropdownMenu
          onOpenChange={(open) => {
            if (!open) dispatchDelete({ type: "menu_closed" });
          }}
        >
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 min-w-0 max-w-[220px] justify-start gap-1.5 px-2 text-foreground"
              aria-label={t(locale, "switchSession")}
            >
              <span className="truncate font-medium">{currentTitle}</span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64 max-h-80 overflow-y-auto">
            <DropdownMenuItem
              disabled={newSessionDisabled}
              onSelect={() => {
                if (!newSessionDisabled) onNewSession();
              }}
              className="font-medium"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" />
              <span className="flex-1">{t(locale, "newSession")}</span>
              <kbd className="ml-auto text-[11px] font-sans text-muted-foreground">Ctrl+N</kbd>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t(locale, "sessions")}</DropdownMenuLabel>
            {sorted.length === 0 ? (
              <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                {t(locale, "noSessions")}
              </div>
            ) : (
              sorted.map((session) => {
                const isActive =
                  (currentSessionPath && session.path === currentSessionPath) ||
                  (currentSessionId && session.id === currentSessionId);
                const relTime = formatRelativeTime(locale, sessionTimestamp(session));
                const isConfirming = deleteState.confirmingPath === session.path;
                const isDeleting = deleteState.deletingPath === session.path;
                const canDelete = Boolean(onDeleteSession) && connected;
                return (
                  <div
                    key={session.path}
                    className={cn(
                      "group/session relative flex items-center gap-1 rounded-lg transition-colors hover:bg-accent/80 focus-within:bg-accent/80",
                      isActive && "bg-accent/70",
                    )}
                  >
                    <DropdownMenuItem
                      onSelect={(e) => {
                        if (isConfirming || isDeleting) {
                          e.preventDefault();
                          return;
                        }
                        if (!isActive) onSelectSession(session.path);
                      }}
                      className={cn(
                        "min-w-0 flex-1 items-center gap-1.5 bg-transparent pr-1 hover:bg-transparent focus:bg-transparent",
                        isActive && "font-medium",
                      )}
                    >
                      <Check
                        className={cn(
                          "h-3.5 w-3.5 shrink-0 text-foreground",
                          isActive ? "opacity-100" : "opacity-0",
                        )}
                      />
                      <span className="truncate">{sessionLabel(session, locale)}</span>
                    </DropdownMenuItem>
                    <SessionDeleteControls
                      locale={locale}
                      relTime={relTime}
                      canDelete={canDelete}
                      isConfirming={isConfirming}
                      isDeleting={isDeleting}
                      onRequestDelete={() =>
                        dispatchDelete({ type: "request", path: session.path })
                      }
                      onConfirmDelete={() => void handleConfirmDelete(session.path)}
                      onCancelDelete={() => dispatchDelete({ type: "cancel" })}
                    />
                  </div>
                );
              })
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex">
              <Button
                variant="ghost"
                size="icon"
                disabled={newSessionDisabled}
                onClick={onNewSession}
                aria-label={t(locale, "newSession")}
              >
                <Plus className="h-4 w-4" />
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {isCurrentEmpty && connected && !isStreaming
              ? t(locale, "emptySessionDisabled")
              : t(locale, "newSessionTooltip")}
          </TooltipContent>
        </Tooltip>
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-1.5 text-[14px] font-medium"
              onClick={onToggleLocale}
              aria-label={t(locale, "language")}
            >
              <Languages className="h-3.5 w-3.5" />
              <span>{locale === "zh-CN" ? "中" : "EN"}</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {locale === "zh-CN" ? "Switch to English" : "切换为中文"}
          </TooltipContent>
        </Tooltip>

        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label={t(locale, "theme")}>
                  <ThemeIcon className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t(locale, "theme")}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end" className="min-w-[8.5rem]">
            {(
              [
                { value: "system", label: t(locale, "themeSystem"), Icon: Monitor },
                { value: "light", label: t(locale, "themeLight"), Icon: Sun },
                { value: "dark", label: t(locale, "themeDark"), Icon: Moon },
              ] as const
            ).map(({ value, label, Icon }) => (
              <DropdownMenuItem key={value} onSelect={() => onThemeChange(value)}>
                <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1">{label}</span>
                {theme === value && <Check className="h-3.5 w-3.5 shrink-0" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
