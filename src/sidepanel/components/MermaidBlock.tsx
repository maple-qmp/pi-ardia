import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Eye,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  X,
} from "lucide-react";
import type { LocaleId } from "../../shared/protocol.ts";
import { useResolvedTheme } from "../hooks/useResolvedTheme.ts";
import { t } from "../lib/i18n.ts";
import {
  MERMAID_ZOOM_MAX,
  MERMAID_ZOOM_MIN,
  createInitialMermaidState,
  createMermaidLifecycleRunner,
  mermaidBlockReducer,
  type MermaidBlockState,
  type MermaidLifecycleController,
  type MermaidRenderFn,
} from "../lib/mermaid-fence.ts";
import {
  parseSvgDimensions,
  renderMermaidSvg,
  type ResolvedTheme,
} from "../lib/mermaid-runtime.ts";

export interface MermaidBlockViewProps {
  code: string;
  locale: LocaleId;
  state: MermaidBlockState;
  copied: boolean;
  onToggleViewMode?: () => void;
  onOpenZoom?: () => void;
  onCloseZoom?: () => void;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  onZoomReset?: () => void;
  onZoomFit?: () => void;
  onCopy?: () => void;
}

export interface MermaidZoomModalProps {
  svg: string;
  locale: LocaleId;
  zoomMode: MermaidBlockState["zoomMode"];
  zoomScale: number;
  copied: boolean;
  onClose: () => void;
  onZoomIn: (baseScale?: number) => void;
  onZoomOut: (baseScale?: number) => void;
  onZoomReset: () => void;
  onZoomFit: () => void;
  onCopy: () => void;
}

export function MermaidZoomModal({
  svg,
  locale,
  zoomMode,
  zoomScale,
  copied,
  onClose,
  onZoomIn,
  onZoomOut,
  onZoomReset,
  onZoomFit,
  onCopy,
}: MermaidZoomModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const svgHostRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const previousActive =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    closeBtnRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === "Tab" && modalRef.current) {
        const focusables = Array.from(
          modalRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !modalRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !modalRef.current.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (previousActive?.isConnected) {
        previousActive.focus();
      }
    };
  }, []);

  const dims = useMemo(() => parseSvgDimensions(svg), [svg]);
  const zoomPercent = Math.round(zoomScale * 100);
  const manualStyle =
    zoomMode === "manual"
      ? dims
        ? { width: `${Math.round(dims.width * zoomScale)}px` }
        : { width: `${zoomPercent}%` }
      : undefined;

  const readFitBaseScale = (): number | undefined => {
    if (zoomMode !== "fit" || !dims || dims.width <= 0) return undefined;
    const svgEl = svgHostRef.current?.querySelector("svg");
    if (!svgEl) return undefined;
    const rectWidth = svgEl.getBoundingClientRect().width;
    if (!Number.isFinite(rectWidth) || rectWidth <= 0) return undefined;
    return rectWidth / dims.width;
  };

  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-label={t(locale, "mermaidExpand")}
      data-slot="mermaid-zoom-modal"
      className="fixed inset-0 z-50 flex flex-col bg-background/95 backdrop-blur-xs"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border bg-card/90 px-3">
        <span className="truncate font-mono text-[12px] font-medium text-foreground">
          mermaid
        </span>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onZoomOut(readFitBaseScale())}
            disabled={zoomMode === "manual" && zoomScale <= MERMAID_ZOOM_MIN}
            className="inline-flex h-6 w-6 items-center justify-center rounded border border-border bg-background text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
            aria-label={t(locale, "mermaidZoomOut")}
            title={t(locale, "mermaidZoomOut")}
          >
            <Minus className="h-3 w-3" />
          </button>

          <button
            type="button"
            onClick={onZoomFit}
            className={`inline-flex h-6 items-center justify-center rounded border px-1.5 text-[10.5px] font-medium transition-colors cursor-pointer ${
              zoomMode === "fit"
                ? "border-foreground/30 bg-accent text-foreground"
                : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
            aria-pressed={zoomMode === "fit"}
          >
            {t(locale, "mermaidZoomFit")}
          </button>

          <button
            type="button"
            onClick={onZoomReset}
            className={`inline-flex h-6 min-w-[44px] items-center justify-center rounded border px-1.5 font-mono text-[10.5px] transition-colors cursor-pointer ${
              zoomMode === "manual"
                ? "border-foreground/30 bg-accent text-foreground"
                : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
            title={t(locale, "mermaidZoomReset")}
            aria-label={t(locale, "mermaidZoomReset")}
          >
            {zoomMode === "fit" ? t(locale, "mermaidZoomReset") : `${zoomPercent}%`}
          </button>

          <button
            type="button"
            onClick={() => onZoomIn(readFitBaseScale())}
            disabled={zoomMode === "manual" && zoomScale >= MERMAID_ZOOM_MAX}
            className="inline-flex h-6 w-6 items-center justify-center rounded border border-border bg-background text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
            aria-label={t(locale, "mermaidZoomIn")}
            title={t(locale, "mermaidZoomIn")}
          >
            <Plus className="h-3 w-3" />
          </button>

          <span className="mx-1 h-4 w-px bg-border" aria-hidden="true" />

          <button
            type="button"
            onClick={onCopy}
            className="inline-flex h-6 items-center gap-1 rounded border border-border bg-background px-2 text-[10.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
            aria-label={t(locale, "mermaidCopySource")}
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                <span>{t(locale, "copied")}</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                <span>{t(locale, "copy")}</span>
              </>
            )}
          </button>

          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            className="inline-flex h-6 w-6 items-center justify-center rounded border border-border bg-background text-foreground transition-colors hover:bg-accent cursor-pointer"
            aria-label={t(locale, "mermaidClose")}
            title={t(locale, "mermaidClose")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div
        className="flex flex-1 overflow-auto p-4"
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            onClose();
          }
        }}
      >
        <div
          ref={svgHostRef}
          className={
            zoomMode === "fit"
              ? "pi-mermaid-zoom-fit m-auto flex max-h-full max-w-full items-center justify-center"
              : "pi-mermaid-zoom-manual m-auto shrink-0"
          }
          style={manualStyle}
          data-zoom-mode={zoomMode}
          data-zoom-scale={String(zoomScale)}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>,
    document.body,
  );
}

export function MermaidBlockView({
  code,
  locale,
  state,
  copied,
  onToggleViewMode,
  onOpenZoom,
  onCopy,
}: MermaidBlockViewProps) {
  const trimmedCode = code.replace(/\n$/, "");
  const hasSvg = Boolean(state.svg);
  const showingDiagram = hasSvg && state.viewMode === "diagram" && state.phase !== "error";

  const handleDiagramClick = () => {
    if (!hasSvg || !onOpenZoom) return;
    const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
    if (selection && selection.trim().length > 0) return;
    onOpenZoom();
  };

  return (
    <div
      data-slot="mermaid-block"
      data-mermaid-phase={state.phase}
      data-mermaid-view={state.viewMode}
      className="my-2 overflow-hidden rounded-xl border border-border bg-muted/40"
    >
      <div className="flex h-8 items-center justify-between gap-2 border-b border-border bg-muted/75 px-2.5 text-[11px] text-muted-foreground">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 font-mono lowercase">mermaid</span>
          {state.phase === "streaming" && (
            <span className="truncate rounded bg-background/70 px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {t(locale, "mermaidStreaming")}
            </span>
          )}
          {state.phase === "rendering" && !hasSvg && (
            <span className="inline-flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              <span>{t(locale, "mermaidRendering")}</span>
            </span>
          )}
          {state.phase === "error" && (
            <span className="inline-flex min-w-0 items-center gap-1 truncate rounded border border-destructive/25 bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
              <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{t(locale, "mermaidErrorBadge")}</span>
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {hasSvg && state.phase !== "error" && (
            <>
              <button
                type="button"
                onClick={onToggleViewMode}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
                aria-pressed={state.viewMode === "source"}
                aria-label={
                  state.viewMode === "diagram"
                    ? t(locale, "mermaidViewSource")
                    : t(locale, "mermaidViewDiagram")
                }
                title={
                  state.viewMode === "diagram"
                    ? t(locale, "mermaidViewSource")
                    : t(locale, "mermaidViewDiagram")
                }
              >
                {state.viewMode === "diagram" ? (
                  <>
                    <Code2 className="h-3 w-3 shrink-0" />
                    <span>{t(locale, "mermaidViewSource")}</span>
                  </>
                ) : (
                  <>
                    <Eye className="h-3 w-3 shrink-0" />
                    <span>{t(locale, "mermaidViewDiagram")}</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={onOpenZoom}
                className="inline-flex h-5 w-5 items-center justify-center rounded transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
                aria-label={t(locale, "mermaidExpand")}
                title={t(locale, "mermaidExpand")}
              >
                <Maximize2 className="h-3 w-3 shrink-0" />
              </button>
            </>
          )}

          <button
            type="button"
            onClick={onCopy}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
            aria-label={t(locale, "mermaidCopySource")}
            title={copied ? t(locale, "copied") : t(locale, "mermaidCopySource")}
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                <span>{t(locale, "copied")}</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                <span>{t(locale, "copy")}</span>
              </>
            )}
          </button>
        </div>
      </div>

      {state.phase === "error" ? (
        <div>
          {state.errorMessage && (
            <div className="border-b border-destructive/20 bg-destructive/5 px-2.5 py-1.5 font-mono text-[11px] leading-snug text-destructive break-words">
              {state.errorMessage}
            </div>
          )}
          <pre className="overflow-x-auto p-2.5 font-mono text-[12px] leading-relaxed">
            <code className="hljs language-mermaid">{trimmedCode}</code>
          </pre>
        </div>
      ) : showingDiagram ? (
        <div
          className="max-h-[420px] overflow-x-auto overflow-y-auto bg-background/70 p-3"
          data-slot="mermaid-scroll-container"
        >
          <div
            className="pi-mermaid-svg inline-block min-w-fit cursor-zoom-in"
            role="button"
            tabIndex={0}
            aria-label={t(locale, "mermaidExpand")}
            onClick={handleDiagramClick}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onOpenZoom?.();
              }
            }}
            dangerouslySetInnerHTML={{ __html: state.svg! }}
          />
        </div>
      ) : (
        <pre className="overflow-x-auto p-2.5 font-mono text-[12px] leading-relaxed">
          <code className="hljs language-mermaid">{trimmedCode}</code>
        </pre>
      )}
    </div>
  );
}

export interface MermaidBlockProps {
  code: string;
  isClosed: boolean;
  streaming?: boolean;
  locale: LocaleId;
  resolvedTheme?: ResolvedTheme;
  renderSvg?: MermaidRenderFn;
}

export const MermaidBlock = memo(function MermaidBlock({
  code,
  isClosed,
  streaming = false,
  locale,
  resolvedTheme: resolvedThemeProp,
  renderSvg = renderMermaidSvg,
}: MermaidBlockProps) {
  const docTheme = useResolvedTheme();
  const theme = resolvedThemeProp ?? docTheme;
  const [state, dispatch] = useReducer(
    mermaidBlockReducer,
    undefined,
    () => createInitialMermaidState(isClosed, streaming),
  );
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const renderSvgRef = useRef(renderSvg);
  renderSvgRef.current = renderSvg;
  const runnerRef = useRef<MermaidLifecycleController | null>(null);

  useEffect(() => {
    const runner = createMermaidLifecycleRunner(
      (diagramCode, targetTheme) => renderSvgRef.current(diagramCode, targetTheme),
      dispatch,
    );
    runnerRef.current = runner;
    return () => {
      runner.dispose();
      if (runnerRef.current === runner) {
        runnerRef.current = null;
      }
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    void runnerRef.current?.sync({ code, isClosed, streaming, theme });
  }, [code, isClosed, streaming, theme]);

  const handleCloseZoom = useCallback(() => {
    dispatch({ type: "close_zoom" });
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code.replace(/\n$/, ""));
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1600);
    } catch {
      // Ignore clipboard failures.
    }
  };

  return (
    <>
      <MermaidBlockView
        code={code}
        locale={locale}
        state={state}
        copied={copied}
        onToggleViewMode={() =>
          dispatch({
            type: "set_view_mode",
            viewMode: state.viewMode === "diagram" ? "source" : "diagram",
          })
        }
        onOpenZoom={() => dispatch({ type: "open_zoom" })}
        onCloseZoom={handleCloseZoom}
        onZoomIn={() => dispatch({ type: "zoom_in" })}
        onZoomOut={() => dispatch({ type: "zoom_out" })}
        onZoomReset={() => dispatch({ type: "zoom_reset" })}
        onZoomFit={() => dispatch({ type: "zoom_fit" })}
        onCopy={() => void handleCopy()}
      />
      {state.zoomOpen && state.svg && (
        <MermaidZoomModal
          svg={state.svg}
          locale={locale}
          zoomMode={state.zoomMode}
          zoomScale={state.zoomScale}
          copied={copied}
          onClose={handleCloseZoom}
          onZoomIn={(baseScale) => dispatch({ type: "zoom_in", baseScale })}
          onZoomOut={(baseScale) => dispatch({ type: "zoom_out", baseScale })}
          onZoomReset={() => dispatch({ type: "zoom_reset" })}
          onZoomFit={() => dispatch({ type: "zoom_fit" })}
          onCopy={() => void handleCopy()}
        />
      )}
    </>
  );
});
