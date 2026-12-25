// Pure helpers for the left scroll anchor rail and non-yanking streaming auto-scroll.

import { stripBrowserContext } from "../../shared/context-engine.ts";
import { summarizeUserMessageText } from "../../shared/skill-blocks.ts";
import type { ChatMessage } from "./chat-state.ts";

export const SCROLL_ANCHOR_TOP_MARGIN = 16;
export const SCROLL_ANCHOR_PEEK_OFFSET = 64;
export const SCROLL_ANCHOR_ALIGN_TOLERANCE = 4;
export const SCROLL_ANCHOR_ACTIVE_OFFSET =
  SCROLL_ANCHOR_TOP_MARGIN +
  SCROLL_ANCHOR_PEEK_OFFSET +
  SCROLL_ANCHOR_ALIGN_TOLERANCE;

export interface ScrollAnchorNode {
  index: number;
  messageId: string;
  preview: string;
  toolCount: number;
}

export interface ScrollAnchorCandidate {
  messageId: string;
  top: number;
  bottom: number;
}

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

function sliceSafeUtf16(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  let end = Math.min(text.length, maxUnits);
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function formatPreview(raw: string, isUser = false, maxChars = 48): string {
  const cleaned = (isUser ? summarizeUserMessageText(raw) : stripBrowserContext(raw))
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${sliceSafeUtf16(cleaned, maxChars - 1)}…`;
}

/**
 * Group messages into turn-level anchor nodes. Every user message starts an
 * anchor; a leading assistant message before any user message also gets one so
 * restored or assistant-initiated threads remain navigable.
 */
export function buildScrollAnchorNodes(
  messages: readonly ChatMessage[],
): ScrollAnchorNode[] {
  const nodes: ScrollAnchorNode[] = [];
  let current: ScrollAnchorNode | null = null;

  for (const msg of messages) {
    if (msg.role === "user") {
      current = {
        index: nodes.length,
        messageId: msg.id,
        preview: formatPreview(msg.text, true),
        toolCount: 0,
      };
      nodes.push(current);
      continue;
    }
    if (msg.role === "assistant") {
      if (!current) {
        current = {
          index: nodes.length,
          messageId: msg.id,
          preview: formatPreview(msg.text || msg.thinking, false),
          toolCount: msg.toolCalls.length,
        };
        nodes.push(current);
      } else {
        current.toolCount += msg.toolCalls.length;
      }
    }
  }

  return nodes;
}

export function collectScrollAnchorCandidates(
  viewport: Pick<HTMLElement, "querySelectorAll">,
): ScrollAnchorCandidate[] {
  const elements = viewport.querySelectorAll<HTMLElement>(
    '[data-slot="message-scroller-item"][data-scroll-anchor="true"][data-message-id]',
  );
  const candidates: ScrollAnchorCandidate[] = [];
  for (const el of elements) {
    const messageId = el.dataset.messageId;
    if (!messageId) continue;
    const rect = el.getBoundingClientRect();
    candidates.push({
      messageId,
      top: rect.top,
      bottom: rect.bottom,
    });
  }
  return candidates;
}

/**
 * Choose the active scroll anchor matching `pi-web/lib/chat-scroll-position.ts`:
 * the last candidate whose `top` sits at or above `viewportTop + peekOffset`,
 * falling back to the first candidate when all candidates sit below it.
 */
export function findActiveScrollAnchorId(
  candidates: readonly ScrollAnchorCandidate[],
  viewportTop: number,
  peekOffset = SCROLL_ANCHOR_PEEK_OFFSET,
): string | null {
  let candidate = candidates[0];
  for (const item of candidates) {
    if (item.top > viewportTop + peekOffset) break;
    candidate = item;
  }
  return candidate?.messageId ?? null;
}

/**
 * Compute normalized vertical rail positions in `[0, 1]` with uniform padding
 * and capped spacing so sparse threads stay grouped near the top while dense
 * threads fill the available rail height.
 */
export function computeAnchorRailPositions(
  count: number,
  railHeight: number,
  opts: { padding?: number; maxGap?: number } = {},
): number[] {
  if (count <= 0) return [];
  const height = Math.max(1, railHeight);
  const padding = opts.padding ?? 12;
  const maxGap = opts.maxGap ?? 36;
  const effectivePadding = Math.min(Math.max(0, padding), height / 2);
  const usable = Math.max(0, height - effectivePadding * 2);
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  if (count === 1) return [clamp(effectivePadding / height)];
  const naturalGap = usable / (count - 1);
  const gap = Math.min(maxGap, naturalGap);
  return Array.from({ length: count }, (_, idx) =>
    clamp((effectivePadding + idx * gap) / height),
  );
}

export function isNearBottom(metrics: ScrollMetrics, threshold = 24): boolean {
  const distance = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return distance <= threshold;
}

/**
 * Returns true when the user deliberately scrolled upward away from the bottom
 * (content growth at the same `scrollTop` does not count as upward scrolling).
 */
export function shouldDetachAutoScroll(
  prevScrollTop: number,
  metrics: ScrollMetrics,
  threshold = 24,
): boolean {
  const movedUp = metrics.scrollTop < prevScrollTop - 1;
  return movedUp && !isNearBottom(metrics, threshold);
}
