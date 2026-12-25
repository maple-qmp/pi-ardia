import { stripBrowserContext } from "../../shared/context-engine.ts";
import type { ChatMessage } from "./chat-state.ts";

export interface ForkMessageEntry {
  entryId: string;
  text: string;
}

export function getUserMessageOrdinal(
  messages: readonly ChatMessage[],
  targetMessageId: string,
): number {
  let ordinal = 0;
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    if (msg.id === targetMessageId) return ordinal;
    ordinal += 1;
  }
  return -1;
}

export function findPrecedingUserMessage(
  messages: readonly ChatMessage[],
  assistantMessageId: string,
): ChatMessage | null {
  const idx = messages.findIndex((msg) => msg.id === assistantMessageId);
  if (idx <= 0) return null;
  for (let i = idx - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (candidate?.role === "user") return candidate;
  }
  return null;
}

export function matchForkEntryId(
  forkMessages: readonly ForkMessageEntry[],
  userMessages: readonly ChatMessage[],
  targetMessageId: string,
): string | null {
  if (forkMessages.length === 0) return null;
  const ordinal = getUserMessageOrdinal(userMessages, targetMessageId);
  if (ordinal < 0) return null;

  const targetUser = userMessages.find(
    (msg) => msg.role === "user" && msg.id === targetMessageId,
  );
  if (!targetUser) return null;
  const targetClean = stripBrowserContext(targetUser.text);

  // 1. Exact ordinal + stripped text match.
  const atOrdinal = forkMessages[ordinal];
  if (atOrdinal && stripBrowserContext(atOrdinal.text) === targetClean) {
    return atOrdinal.entryId;
  }

  // 2. Closest stripped text match to the ordinal position.
  let best: { entryId: string; distance: number } | null = null;
  for (let i = 0; i < forkMessages.length; i += 1) {
    const entry = forkMessages[i];
    if (!entry) continue;
    if (stripBrowserContext(entry.text) !== targetClean) continue;
    const distance = Math.abs(i - ordinal);
    if (!best || distance < best.distance) {
      best = { entryId: entry.entryId, distance };
    }
  }
  if (best) return best.entryId;

  // 3. Fallback to positional ordinal when counts align (e.g. minor whitespace normalization).
  if (forkMessages.length === userMessages.filter((m) => m.role === "user").length && atOrdinal) {
    return atOrdinal.entryId;
  }

  return null;
}

export function canEditUserMessage(opts: {
  composerUnlocked: boolean;
  isStreaming: boolean;
  message: ChatMessage;
}): boolean {
  return (
    opts.composerUnlocked &&
    !opts.isStreaming &&
    opts.message.role === "user" &&
    stripBrowserContext(opts.message.text).length > 0
  );
}

export function canRetryAssistantMessage(opts: {
  composerUnlocked: boolean;
  isStreaming: boolean;
  messages: readonly ChatMessage[];
  message: ChatMessage;
}): boolean {
  if (!opts.composerUnlocked || opts.isStreaming) return false;
  if (opts.message.role !== "assistant" || opts.message.streaming) return false;
  return findPrecedingUserMessage(opts.messages, opts.message.id) !== null;
}

export function isLastAssistantInTurn(
  messages: readonly ChatMessage[],
  index: number,
): boolean {
  if (messages[index]?.role !== "assistant") return false;
  for (let i = index + 1; i < messages.length; i += 1) {
    const role = messages[i]?.role;
    if (role === "user") return true;
    if (role === "assistant") return false;
  }
  return true;
}

export function isInTrailingTurn(
  messages: readonly ChatMessage[],
  index: number,
): boolean {
  for (let i = index + 1; i < messages.length; i += 1) {
    if (messages[i]?.role === "user") return false;
  }
  return true;
}

export function shouldShowAssistantFooter(opts: {
  messages: readonly ChatMessage[];
  index: number;
  isStreaming: boolean;
}): boolean {
  const msg = opts.messages[opts.index];
  if (!msg || msg.role !== "assistant") return false;
  if (msg.streaming) return false;
  if (!isLastAssistantInTurn(opts.messages, opts.index)) return false;
  if (opts.isStreaming && isInTrailingTurn(opts.messages, opts.index)) return false;
  if (msg.aborted || Boolean(msg.errorMessage)) return true;
  if (msg.toolCalls.some((tc) => tc.status === "pending" || tc.status === "running")) {
    return false;
  }
  if (msg.toolCalls.length > 0 && msg.text.trim().length === 0) return false;
  return true;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatMessageTimestamp(
  timestamp: number,
  now: number = Date.now(),
): { label: string; full: string } {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return { label: "", full: "" };
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return { label: "", full: "" };
  }
  const ref = new Date(now);
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const full = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hhmm}:${pad2(date.getSeconds())}`;
  const sameDay =
    date.getFullYear() === ref.getFullYear() &&
    date.getMonth() === ref.getMonth() &&
    date.getDate() === ref.getDate();
  const label = sameDay ? hhmm : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hhmm}`;
  return { label, full };
}
