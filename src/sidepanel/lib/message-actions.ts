import { stripBrowserContext } from "../../shared/context-engine.ts";
import type { ChatMessage } from "./chat-state.ts";

export interface ForkMessageEntry {
  entryId: string;
  text: string;
}

export interface SessionEntryLike {
  type?: string;
  id?: string;
  parentId?: string | null;
  firstKeptEntryId?: string;
  message?: {
    role?: string;
    content?: unknown;
    stopReason?: string;
    errorMessage?: string;
  };
}

function asRec(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractEntryText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    const block = asRec(item);
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function extractEntryToolIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const item of content) {
    const block = asRec(item);
    if (
      block?.type === "toolCall" &&
      typeof block.name === "string" &&
      typeof block.id === "string" &&
      block.id.length > 0
    ) {
      ids.push(block.id);
    }
  }
  return ids;
}

function isNonEmptyAssistantEntry(msg: NonNullable<SessionEntryLike["message"]>): boolean {
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  let hasText = false;
  let hasThinking = false;
  let hasToolCall = false;
  for (const item of blocks) {
    const block = asRec(item);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      hasText = true;
    } else if (
      block.type === "thinking" &&
      typeof block.thinking === "string" &&
      block.thinking.trim()
    ) {
      hasThinking = true;
    } else if (block.type === "toolCall" && typeof block.name === "string") {
      hasToolCall = true;
    }
  }
  const aborted = msg.stopReason === "aborted";
  const hasErr =
    (typeof msg.errorMessage === "string" && msg.errorMessage.length > 0) ||
    msg.stopReason === "error";
  return hasText || hasThinking || hasToolCall || aborted || hasErr;
}

function buildActiveContextEntries(
  entries: readonly SessionEntryLike[],
  leafId: string | null | undefined,
): SessionEntryLike[] {
  if (entries.length === 0) return [];
  const byId = new Map<string, SessionEntryLike>();
  for (const entry of entries) {
    if (typeof entry.id === "string" && entry.id.length > 0) {
      byId.set(entry.id, entry);
    }
  }
  const resolvedLeaf =
    typeof leafId === "string" && leafId.length > 0 && byId.has(leafId)
      ? leafId
      : entries.at(-1)?.id;
  if (!resolvedLeaf || !byId.has(resolvedLeaf)) {
    return [...entries];
  }

  const reversed: SessionEntryLike[] = [];
  const seen = new Set<string>();
  let cursorId: string | null = resolvedLeaf;
  while (cursorId) {
    if (seen.has(cursorId)) break;
    seen.add(cursorId);
    const node = byId.get(cursorId);
    if (!node) break;
    reversed.push(node);
    cursorId =
      typeof node.parentId === "string" && node.parentId.length > 0
        ? node.parentId
        : null;
  }
  const path = reversed.reverse();

  // Mirror pi's buildContextEntries: keep entries from the latest compaction's
  // firstKeptEntryId onward so ordinals align with get_messages.
  let latestCompactIdx = -1;
  for (let i = path.length - 1; i >= 0; i -= 1) {
    if (path[i]?.type === "compaction") {
      latestCompactIdx = i;
      break;
    }
  }
  if (latestCompactIdx < 0) return path;
  const compact = path[latestCompactIdx]!;
  const firstKeptId = compact.firstKeptEntryId;
  if (typeof firstKeptId === "string" && firstKeptId.length > 0) {
    if (firstKeptId === compact.id) {
      return path.slice(latestCompactIdx);
    }
    const keptIdx = path.findIndex((e, idx) => idx < latestCompactIdx && e.id === firstKeptId);
    if (keptIdx >= 0) {
      return path.slice(keptIdx);
    }
  }
  return path;
}

/**
 * Resolve the JSONL entryId on the active branch corresponding to a rendered
 * ChatMessage (`user` or `assistant`), ignoring abandoned branches and handling
 * compaction boundaries + browser-context-wrapped user prompts.
 */
export function resolveActiveBranchEntryId(
  entries: readonly SessionEntryLike[],
  leafId: string | null | undefined,
  messages: readonly ChatMessage[],
  targetMessageId: string,
): string | null {
  const target = messages.find((m) => m.id === targetMessageId);
  if (!target || (target.role !== "user" && target.role !== "assistant")) return null;

  const activePath = buildActiveContextEntries(entries, leafId);
  if (activePath.length === 0) return null;

  if (target.role === "user") {
    const forkEntries: ForkMessageEntry[] = [];
    for (const entry of activePath) {
      if (entry.type !== "message" || !entry.id || entry.message?.role !== "user") continue;
      const cleaned = stripBrowserContext(extractEntryText(entry.message.content));
      if (!cleaned) continue;
      forkEntries.push({ entryId: entry.id, text: cleaned });
    }
    return matchForkEntryId(forkEntries, messages, targetMessageId);
  }

  // Assistant message matching (same non-empty filter as parseHistoryMessages).
  const assistantEntries: Array<{
    entryId: string;
    text: string;
    toolIds: string[];
  }> = [];
  for (const entry of activePath) {
    if (entry.type !== "message" || !entry.id || entry.message?.role !== "assistant") {
      continue;
    }
    if (!isNonEmptyAssistantEntry(entry.message)) continue;
    assistantEntries.push({
      entryId: entry.id,
      text: extractEntryText(entry.message.content).trim(),
      toolIds: extractEntryToolIds(entry.message.content),
    });
  }
  if (assistantEntries.length === 0) return null;

  const renderedAssistants = messages.filter((m) => m.role === "assistant");
  const ordinal = renderedAssistants.findIndex((m) => m.id === targetMessageId);
  if (ordinal < 0) return null;

  const targetText = target.text.trim();
  const targetToolIds = target.toolCalls.map((tc) => tc.id).filter(Boolean);

  // 1. Exact toolCall ID overlap (unambiguous across multi-step turns).
  if (targetToolIds.length > 0) {
    const toolMatch = assistantEntries.find((entry) =>
      targetToolIds.some((id) => entry.toolIds.includes(id)),
    );
    if (toolMatch) return toolMatch.entryId;
  }

  // 2. Exact ordinal + trimmed text match.
  const atOrdinal = assistantEntries[ordinal];
  if (atOrdinal && atOrdinal.text === targetText) {
    return atOrdinal.entryId;
  }

  // 3. Closest trimmed text match (only when non-empty).
  if (targetText) {
    let best: { entryId: string; distance: number } | null = null;
    for (let i = 0; i < assistantEntries.length; i += 1) {
      const entry = assistantEntries[i];
      if (!entry || entry.text !== targetText) continue;
      const distance = Math.abs(i - ordinal);
      if (!best || distance < best.distance) {
        best = { entryId: entry.entryId, distance };
      }
    }
    if (best) return best.entryId;
  }

  // 4. Positional fallback when counts match.
  if (assistantEntries.length === renderedAssistants.length && atOrdinal) {
    return atOrdinal.entryId;
  }

  return null;
}

export function canBranchFromMessage(opts: {
  composerUnlocked: boolean;
  isStreaming: boolean;
  message: ChatMessage;
}): boolean {
  if (!opts.composerUnlocked || opts.isStreaming) return false;
  if (opts.message.role === "user") {
    return stripBrowserContext(opts.message.text).length > 0;
  }
  if (opts.message.role === "assistant") {
    return !opts.message.streaming;
  }
  return false;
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
