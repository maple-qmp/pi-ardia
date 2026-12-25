import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { LocaleId } from "../../shared/protocol.ts";
import { t } from "../lib/i18n.ts";
import {
  SCROLL_ANCHOR_ACTIVE_OFFSET,
  collectScrollAnchorCandidates,
  computeAnchorRailPositions,
  findActiveScrollAnchorId,
  type ScrollAnchorNode,
} from "../lib/scroll-anchors.ts";
import { cn } from "../lib/utils.ts";
import {
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
} from "./ui/message-scroller.tsx";

export interface ScrollAnchorRailProps {
  anchors: readonly ScrollAnchorNode[];
  locale: LocaleId;
  viewportRef?: RefObject<HTMLDivElement | null>;
  onJumpToAnchor?: (anchor: ScrollAnchorNode) => void;
}

const ACTIVE_LOCK_MS = 1200;

export function ScrollAnchorRail({
  anchors,
  locale,
  viewportRef,
  onJumpToAnchor,
}: ScrollAnchorRailProps) {
  const { scrollToMessage } = useMessageScroller();
  const scrollable = useMessageScrollerScrollable();
  const visibility = useMessageScrollerVisibility();
  const railRef = useRef<HTMLElement | null>(null);
  const lockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const measureFrameRef = useRef<number | null>(null);
  const [railHeight, setRailHeight] = useState(320);
  const [lockedId, setLockedId] = useState<string | null>(null);
  const [measuredActiveId, setMeasuredActiveId] = useState<string | null>(null);

  const visible =
    anchors.length >= 2 ||
    (anchors.length === 1 && (scrollable.start || scrollable.end));

  const measureActiveAnchor = useCallback(() => {
    const viewport = viewportRef?.current;
    if (!viewport) {
      setMeasuredActiveId(null);
      return;
    }
    const candidates = collectScrollAnchorCandidates(viewport);
    if (candidates.length === 0) {
      setMeasuredActiveId(null);
      return;
    }
    const viewportTop = viewport.getBoundingClientRect().top;
    const nextId = findActiveScrollAnchorId(
      candidates,
      viewportTop,
      SCROLL_ANCHOR_ACTIVE_OFFSET,
    );
    setMeasuredActiveId((prev) => (prev === nextId ? prev : nextId));
  }, [viewportRef]);

  const scheduleMeasureActiveAnchor = useCallback(() => {
    if (typeof window === "undefined") return;
    if (measureFrameRef.current !== null) return;
    measureFrameRef.current = window.requestAnimationFrame(() => {
      measureFrameRef.current = null;
      measureActiveAnchor();
    });
  }, [measureActiveAnchor]);

  useEffect(() => {
    const el = railRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      if (el.clientHeight > 0) setRailHeight(el.clientHeight);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    const viewport = viewportRef?.current;
    if (!viewport) return;
    viewport.addEventListener("scroll", scheduleMeasureActiveAnchor, {
      passive: true,
    });
    return () => {
      viewport.removeEventListener("scroll", scheduleMeasureActiveAnchor);
    };
  }, [visible, viewportRef, scheduleMeasureActiveAnchor]);

  const anchorSignature = useMemo(
    () => anchors.map((a) => a.messageId).join("\0"),
    [anchors],
  );

  useEffect(() => {
    if (!visible) return;
    scheduleMeasureActiveAnchor();
  }, [visible, anchorSignature, visibility, scheduleMeasureActiveAnchor]);

  useEffect(() => {
    return () => {
      if (measureFrameRef.current !== null) {
        window.cancelAnimationFrame(measureFrameRef.current);
        measureFrameRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    return () => {
      if (lockTimerRef.current !== null) {
        clearTimeout(lockTimerRef.current);
        lockTimerRef.current = null;
      }
    };
  }, []);

  const positions = useMemo(
    () => computeAnchorRailPositions(anchors.length, railHeight),
    [anchors.length, railHeight],
  );

  const activeId = useMemo(() => {
    if (lockedId && anchors.some((a) => a.messageId === lockedId)) return lockedId;
    if (measuredActiveId && anchors.some((a) => a.messageId === measuredActiveId)) {
      return measuredActiveId;
    }
    if (
      visibility.currentAnchorId &&
      anchors.some((a) => a.messageId === visibility.currentAnchorId)
    ) {
      return visibility.currentAnchorId;
    }
    const visibleSet = new Set(visibility.visibleMessageIds);
    const firstVisible = anchors.find((a) => visibleSet.has(a.messageId));
    if (firstVisible) return firstVisible.messageId;
    if (!scrollable.end && anchors.length > 0) {
      return anchors[anchors.length - 1]!.messageId;
    }
    return anchors[0]?.messageId ?? null;
  }, [
    anchors,
    lockedId,
    measuredActiveId,
    scrollable.end,
    visibility.currentAnchorId,
    visibility.visibleMessageIds,
  ]);

  if (!visible) return null;

  const lastPos = positions[positions.length - 1] ?? 0;
  const trackTop = Math.round((positions[0] ?? 0) * railHeight);
  const trackHeight = Math.max(0, Math.round(lastPos * railHeight) - trackTop);

  const handleJump = (anchor: ScrollAnchorNode) => {
    if (lockTimerRef.current !== null) clearTimeout(lockTimerRef.current);
    setLockedId(anchor.messageId);
    lockTimerRef.current = setTimeout(() => {
      lockTimerRef.current = null;
      setLockedId(null);
    }, ACTIVE_LOCK_MS);
    onJumpToAnchor?.(anchor);
    scrollToMessage(anchor.messageId, { align: "start", behavior: "smooth" });
  };

  return (
    <aside
      ref={railRef}
      data-slot="scroll-anchor-rail"
      aria-label={t(locale, "scrollAnchors")}
      className="relative z-10 w-4 shrink-0 select-none"
    >
      {anchors.length > 1 && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute left-1/2 w-px -translate-x-1/2 bg-border/80"
          style={{ top: trackTop, height: trackHeight }}
        />
      )}

      {anchors.map((anchor, idx) => {
        const isActive = activeId === anchor.messageId;
        const turnNumber = anchor.index + 1;
        const label = anchor.preview
          ? t(locale, "scrollAnchorTurn", { n: turnNumber, preview: anchor.preview })
          : t(locale, "scrollAnchorTurn", { n: turnNumber, preview: `#${turnNumber}` });
        const topPct = (positions[idx] ?? 0) * 100;

        return (
          <button
            key={anchor.messageId}
            type="button"
            data-slot="scroll-anchor-node"
            data-anchor-id={anchor.messageId}
            data-active={isActive ? "true" : "false"}
            aria-current={isActive ? "location" : undefined}
            aria-label={label}
            title={label}
            onClick={() => handleJump(anchor)}
            style={{ top: `${topPct}%` }}
            className="group/anchor absolute left-1/2 flex h-4 w-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
          >
            <span
              className={cn(
                "block rounded-full transition-all duration-150",
                isActive
                  ? "h-2.5 w-2.5 bg-foreground ring-2 ring-background shadow-2xs"
                  : "h-1.5 w-1.5 bg-muted-foreground/45 group-hover/anchor:h-2 group-hover/anchor:w-2 group-hover/anchor:bg-foreground/80",
              )}
            />
            {anchor.preview && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-full top-1/2 ml-1.5 hidden max-w-[200px] -translate-y-1/2 truncate rounded-md border border-border bg-popover px-2 py-0.5 text-[13.5px] font-medium text-popover-foreground shadow-sm group-hover/anchor:block group-focus-visible/anchor:block"
              >
                <span className="mr-1 font-mono text-muted-foreground">
                  {String(turnNumber).padStart(2, "0")}
                </span>
                {anchor.preview}
              </span>
            )}
          </button>
        );
      })}
    </aside>
  );
}
