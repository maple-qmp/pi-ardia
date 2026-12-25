// Centralized keyboard action resolver for Composer completion menus and send shortcut.
// Keeps IME composition safe and enforces consistent menu precedence.

import type { SlashCommandDescriptor } from "../../shared/protocol.ts";
import { isExactBuiltinSlashCommand } from "./slash-commands.ts";

/** Enter immediately after `compositionend` still belongs to the IME commit. */
export const COMPOSITION_END_ENTER_GRACE_MS = 100;

export function cycleMenuIndex(index: number, length: number, delta: number): number {
  if (length <= 0) return 0;
  return (((index + delta) % length) + length) % length;
}

/** A bare trigger (`/` or `#`) shows its empty state; typed misses stay draft text. */
export function showCompletionMenu(
  query: string | null,
  count: number,
  loading = false,
): boolean {
  return query !== null && (query === "" || loading || count > 0);
}

export interface ComposerKeyInput {
  key: string;
  shiftKey: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing: boolean;
  keyCode: number;
}

export interface ComposerKeyMenuState<T = unknown> {
  open: boolean;
  index: number;
  items: readonly T[];
}

export interface ComposerKeyState {
  now: number;
  lastCompositionEndAt: number;
  isStreaming: boolean;
  hasSessionRefs?: boolean;
  slash: ComposerKeyMenuState<SlashCommandDescriptor>;
  hash: ComposerKeyMenuState;
  value: string;
}

export type ComposerKeyAction =
  | { type: "native" }
  | { type: "prevent" }
  | { type: "selectSlash"; index: number }
  | { type: "closeSlash" }
  | { type: "applySlash"; index: number }
  | { type: "sendSlash"; index: number }
  | { type: "selectHash"; index: number }
  | { type: "closeHash" }
  | { type: "applyHash"; index: number }
  | { type: "send" }
  | { type: "sendSteer" }
  | { type: "sendFollowUp" }
  | { type: "abort" };

export function resolveComposerKeyAction(
  event: ComposerKeyInput,
  state: ComposerKeyState,
): ComposerKeyAction {
  const isComposing = event.isComposing || event.keyCode === 229;
  const enterKey = event.key === "Enter" && !event.shiftKey;
  const recentlyComposed =
    state.now - state.lastCompositionEndAt < COMPOSITION_END_ENTER_GRACE_MS;

  if (enterKey && (isComposing || recentlyComposed)) {
    return recentlyComposed ? { type: "prevent" } : { type: "native" };
  }

  const menusTakeKeys = !isComposing;
  const accepts = event.key === "Tab" || enterKey;

  if (state.slash.open && menusTakeKeys) {
    if (event.key === "Escape") return { type: "closeSlash" };
    const { items, index } = state.slash;
    const selected = items[index];
    if (selected) {
      if (event.key === "ArrowDown") {
        return { type: "selectSlash", index: cycleMenuIndex(index, items.length, 1) };
      }
      if (event.key === "ArrowUp") {
        return { type: "selectSlash", index: cycleMenuIndex(index, items.length, -1) };
      }
      if (event.key === "Tab") {
        return { type: "applySlash", index };
      }
      if (enterKey) {
        return !state.isStreaming &&
          !state.hasSessionRefs &&
          isExactBuiltinSlashCommand(state.value, selected)
          ? { type: "sendSlash", index }
          : { type: "applySlash", index };
      }
    }
  }

  if (state.hash.open && menusTakeKeys) {
    if (event.key === "Escape") return { type: "closeHash" };
    const { items, index } = state.hash;
    if (items[index]) {
      if (event.key === "ArrowDown") {
        return { type: "selectHash", index: cycleMenuIndex(index, items.length, 1) };
      }
      if (event.key === "ArrowUp") {
        return { type: "selectHash", index: cycleMenuIndex(index, items.length, -1) };
      }
      if (accepts) {
        return { type: "applyHash", index };
      }
    }
  }

  if (enterKey) {
    if (state.isStreaming) {
      const queueFollowUp = Boolean(event.altKey || event.ctrlKey || event.metaKey);
      return { type: queueFollowUp ? "sendFollowUp" : "sendSteer" };
    }
    return { type: "send" };
  }

  if (state.isStreaming && menusTakeKeys && event.key === "Escape") {
    return { type: "abort" };
  }

  return { type: "native" };
}
