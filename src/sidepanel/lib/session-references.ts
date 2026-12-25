// Helpers for `#` session reference autocomplete and chip management.
// Mirrors `pi-web/lib/session-fuzzy.ts` rules: ignores Markdown headings and
// bare issue numbers (`#12`), supports multi-word narrowing, excludes current
// and already-attached sessions.

import { summarizeUserMessageText } from "../../shared/skill-blocks.ts";
import type { SessionInfo } from "../../shared/protocol.ts";

export const MAX_SESSION_REFERENCES = 4;

export interface HashQueryMatch {
  /** Character index of `#` in the draft string. */
  start: number;
  /** Query text after `#` (may be empty). */
  query: string;
}

/**
 * Detect a `#` session query immediately before the cursor.
 * Ignores Markdown headings (`# `, `## `) and bare issue numbers (`#12`),
 * while allowing multi-word queries (`#auth refactor`) and alphanumeric tags
 * (`#2026-12`).
 */
export function extractHashQuery(textBeforeCursor: string): HashQueryMatch | null {
  const token = /(?:^|\s)#((?:(?!\s#)[^\n])*)$/.exec(textBeforeCursor);
  if (!token) return null;
  const query = token[1] ?? "";
  if (/^#*\s/.test(query)) return null;
  if (/^\d+(?![\w-])/.test(query)) return null;
  return {
    start: textBeforeCursor.length - (query.length + 1),
    query,
  };
}

export function resolveSessionDisplayTitle(
  session: SessionInfo,
  fallback: string,
): string {
  const name = session.name?.trim();
  if (name) return name;
  if (session.firstMessage) {
    const cleaned = summarizeUserMessageText(session.firstMessage).replace(/\s+/g, " ").trim();
    if (cleaned) return cleaned.length > 48 ? `${cleaned.slice(0, 48)}…` : cleaned;
  }
  return fallback;
}

function sessionRecency(session: SessionInfo): number {
  return session.lastActivity ?? session.lastEventAt ?? session.mtime ?? 0;
}

function scoreSession(session: SessionInfo, lowerTerm: string): number {
  const name = (session.name ?? "").toLowerCase();
  const firstMessage = session.firstMessage
    ? summarizeUserMessageText(session.firstMessage).toLowerCase()
    : "";
  const cwdBase = session.cwd
    ? (session.cwd.split(/[\\/]/).pop() ?? session.cwd).toLowerCase()
    : "";
  if (name === lowerTerm) return 100;
  if (name.startsWith(lowerTerm)) return 80;
  if (firstMessage.startsWith(lowerTerm)) return 70;
  if (name.includes(lowerTerm)) return 50;
  if (firstMessage.includes(lowerTerm)) return 40;
  if (cwdBase.startsWith(lowerTerm)) return 30;
  if (cwdBase.includes(lowerTerm)) return 20;
  return 0;
}

export function filterReferenceSessions(
  sessions: readonly SessionInfo[],
  query: string,
  opts: {
    currentSessionPath?: string | null;
    currentSessionId?: string | null;
    excludePaths?: readonly string[];
    limit?: number;
  } = {},
): SessionInfo[] {
  const limit = opts.limit ?? 30;
  const excluded = new Set(opts.excludePaths ?? []);
  const eligible = sessions.filter((s) => {
    if (excluded.has(s.path)) return false;
    if (opts.currentSessionPath && s.path === opts.currentSessionPath) return false;
    if (opts.currentSessionId && s.id && s.id === opts.currentSessionId) return false;
    return true;
  });

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    return [...eligible]
      .sort((a, b) => sessionRecency(b) - sessionRecency(a))
      .slice(0, limit);
  }

  return eligible
    .map((session) => {
      let score = 0;
      for (const term of terms) {
        const termScore = scoreSession(session, term);
        if (termScore === 0) return { session, score: 0 };
        score += termScore;
      }
      return { session, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || sessionRecency(b.session) - sessionRecency(a.session))
    .slice(0, limit)
    .map((entry) => entry.session);
}

/** Remove the `#query` token from `draft` while avoiding double spaces. */
export function removeHashToken(draft: string, match: HashQueryMatch): string {
  const tokenEnd = match.start + 1 + match.query.length;
  const before = draft.slice(0, match.start);
  const after = draft.slice(tokenEnd);
  if (before.endsWith(" ") && after.startsWith(" ")) {
    return `${before}${after.slice(1)}`;
  }
  const combined = `${before}${after}`;
  return before.length === 0 ? combined.trimStart() : combined;
}

/** Clamp a menu highlight index into `[0, length - 1]` (or `0` when empty). */
export function clampMenuIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(index, length - 1));
}

/** Ensures a settling summary fetch still belongs to the active session and slot. */
export function isCurrentSummaryFetch(args: {
  activePromise: unknown;
  expectedPromise: unknown;
  activeSessionKey: string | undefined;
  fetchSessionKey: string | undefined;
}): boolean {
  return (
    args.activePromise === args.expectedPromise &&
    args.activeSessionKey === args.fetchSessionKey
  );
}

/**
 * Gates sending when `#` session reference chips are attached:
 * blocks sending if any attached reference failed to load its summary,
 * avoiding silently sending a bare `#Title` without context.
 */
export function canSubmitWithSessionRefs(args: {
  composerUnlocked: boolean;
  isStreaming: boolean;
  allowStreaming?: boolean;
  draft: string;
  refs: readonly { status: "loading" | "ready" | "error" }[];
}): boolean {
  if (!args.composerUnlocked || (args.isStreaming && !args.allowStreaming)) return false;
  if (args.refs.some((ref) => ref.status === "error")) return false;
  return args.draft.trim().length > 0 || args.refs.length > 0;
}
