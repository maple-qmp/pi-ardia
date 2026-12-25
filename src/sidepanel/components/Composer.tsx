import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  Globe,
  RotateCcw,
  Search,
  Square,
  X,
} from "lucide-react";
import { joinBrowserSelectionText } from "../../shared/browser-context.ts";
import type { BrowserPageContext, LocaleId } from "../../shared/protocol.ts";
import type { ConnectionPhase, ModelDescriptor } from "../lib/bridge-client.ts";
import { t, translateThinkingLevel } from "../lib/i18n.ts";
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
  onToggleSharePage: (enabled: boolean) => void;
  onSend: (text: string) => void;
  onAbort: () => void;
  onSelectModel: (model: ModelDescriptor) => void;
  onSelectThinkingLevel: (level: string) => void;
  draftRequest?: { id: number; text: string } | null;
  inlineNotice?: string | null;
  onDismissNotice?: () => void;
}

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
  onToggleSharePage,
  onSend,
  onAbort,
  onSelectModel,
  onSelectThinkingLevel,
  draftRequest,
  inlineNotice,
  onDismissNotice,
}: ComposerProps) {
  const [draft, setDraft] = useState("");
  const [modelOpen, setModelOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [faviconFailed, setFaviconFailed] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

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
    textareaRef.current?.focus();
  }, [draftRequest]);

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

  const canSend = composerUnlocked && !isStreaming && draft.trim().length > 0;
  const inputDisabled = !composerUnlocked;

  const placeholder =
    phase === "stopped"
      ? t(locale, "placeholderStopped")
      : phase === "error" || phase === "disconnected" || phase === "taken_over"
        ? t(locale, "placeholderError")
        : !composerUnlocked
          ? t(locale, "placeholderConnecting")
          : t(locale, "placeholder");

  const handleSubmit = () => {
    if (!canSend) return;
    const text = draft.trim();
    setDraft("");
    onSend(text);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      handleSubmit();
    }
  };

  const modelLabel =
    currentModel?.name ?? currentModel?.id ?? t(locale, "selectModel");

  return (
    <div className="shrink-0 bg-gradient-to-t from-background via-background to-transparent px-3 pb-3 pt-1">
      {inlineNotice && (
        <div className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-900 dark:text-amber-200">
          <span className="min-w-0 flex-1">{inlineNotice}</span>
          {onDismissNotice && (
            <button
              type="button"
              onClick={onDismissNotice}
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
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-[11px] text-muted-foreground shadow-2xs transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
          >
            <RotateCcw className="h-3 w-3 shrink-0" />
            <span>{t(locale, "sharePageRestore")}</span>
          </button>
        </div>
      )}

      <InputGroup className="overflow-hidden rounded-2xl border-border bg-card shadow-sm">
        {pageContext && sharePage && (
          <InputGroupAddon
            align="block-start"
            className="cursor-default flex-col items-stretch gap-1.5 border-b border-border/80 bg-muted/40 px-2.5 py-1.5"
          >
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
                className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-foreground/90"
                title={pageContext.url}
              >
                {pageContext.title || pageContext.url}
              </span>
              {pageContext.restricted && (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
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
                <p className="min-w-0 flex-1 truncate text-[11px] font-normal italic text-muted-foreground">
                  {selectionText}
                </p>
                {pageContext.selectionTruncated && (
                  <span className="shrink-0 text-[10px] font-normal text-muted-foreground/80">
                    {t(locale, "selectionTruncated")}
                  </span>
                )}
              </div>
            )}
          </InputGroupAddon>
        )}

        <InputGroupTextarea
          ref={textareaRef}
          rows={2}
          value={draft}
          disabled={inputDisabled}
          onChange={(e) => setDraft(e.target.value)}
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
                              <div className="truncate text-[10px] text-muted-foreground">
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
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <InputGroupButton
                  size="icon-sm"
                  variant="default"
                  disabled={!canSend}
                  onClick={handleSubmit}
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
  );
}
