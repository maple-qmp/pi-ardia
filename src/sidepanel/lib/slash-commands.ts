// Slash command helpers backed by `pi --mode rpc` `get_commands`
// with minimal frontend quick-command fallbacks when CLI does not expose them.

import type {
  LocaleId,
  SlashCommandDescriptor,
  SlashCommandSource,
} from "../../shared/protocol.ts";
import { t, type I18nKey } from "./i18n.ts";

export type FrontendQuickCommandId = "new" | "compact" | "reload";

export interface FrontendQuickCommandDef {
  id: FrontendQuickCommandId;
  name: FrontendQuickCommandId;
  descriptionKey: I18nKey;
}

export const FRONTEND_QUICK_COMMANDS: readonly FrontendQuickCommandDef[] = [
  { id: "new", name: "new", descriptionKey: "cmdNewDesc" },
  { id: "compact", name: "compact", descriptionKey: "cmdCompactDesc" },
  { id: "reload", name: "reload", descriptionKey: "cmdReloadDesc" },
] as const;

export interface SlashQueryMatch {
  start: number;
  end: number;
  query: string;
}

const SLASH_SOURCE_ORDER: Record<SlashCommandSource, number> = {
  extension: 0,
  prompt: 1,
  skill: 2,
  builtin: 3,
};

/**
 * Detect a leading single-token `/command` query immediately before `caretPos`.
 * Closes once whitespace or a newline follows the command name.
 */
export function extractSlashQuery(text: string, caretPos: number): SlashQueryMatch | null {
  const safeCaret = Math.max(0, Math.min(text.length, caretPos));
  const before = text.slice(0, safeCaret);
  const match = /^\/([^\s]*)$/.exec(before);
  if (!match) return null;
  return {
    start: 0,
    end: safeCaret,
    query: match[1] ?? "",
  };
}

/**
 * Merge RPC commands (higher priority) with frontend quick commands (filled in
 * only when no RPC command defines the same name, case-insensitively).
 */
export function mergeSlashCommands(
  rpcCommands: readonly SlashCommandDescriptor[],
  locale: LocaleId,
): SlashCommandDescriptor[] {
  const seen = new Set<string>();
  const merged: SlashCommandDescriptor[] = [];

  for (const cmd of rpcCommands) {
    const key = cmd.name.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(cmd);
  }

  for (const quick of FRONTEND_QUICK_COMMANDS) {
    const key = quick.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      name: quick.name,
      description: t(locale, quick.descriptionKey),
      source: "builtin",
    });
  }

  return merged;
}

function slashMatchRank(command: SlashCommandDescriptor, lowerQuery: string): number {
  const name = command.name.toLowerCase();
  const bareName =
    command.source === "skill" && name.startsWith("skill:")
      ? name.slice("skill:".length)
      : name;
  if (bareName === lowerQuery || name === lowerQuery) return 0;
  if (bareName.startsWith(lowerQuery) || name.startsWith(lowerQuery)) return 1;
  if (name.includes(lowerQuery)) return 2;
  return 3;
}

/**
 * Rank slash commands by name (and bare skill name) first, falling back to
 * description matching only when no command name matches the query.
 */
export function filterSlashCommands(
  commands: readonly SlashCommandDescriptor[],
  query: string,
): SlashCommandDescriptor[] {
  const lowerQuery = query.trim().toLowerCase();
  if (!lowerQuery) {
    return [...commands].sort(
      (a, b) =>
        SLASH_SOURCE_ORDER[a.source] - SLASH_SOURCE_ORDER[b.source] ||
        a.name.localeCompare(b.name),
    );
  }

  const ranked = commands.map((command) => ({
    command,
    rank: slashMatchRank(command, lowerQuery),
  }));
  const byName = ranked.filter(({ rank }) => rank < 3);
  const matches =
    byName.length > 0
      ? byName
      : ranked.filter(({ command }) =>
          (command.description ?? "").toLowerCase().includes(lowerQuery),
        );

  return matches
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        SLASH_SOURCE_ORDER[a.command.source] - SLASH_SOURCE_ORDER[b.command.source] ||
        a.command.name.localeCompare(b.command.name),
    )
    .map(({ command }) => command);
}

/** Replace the matched `/query` token with `/${command.name} `. */
export function applySlashCompletion(
  draft: string,
  match: SlashQueryMatch,
  command: SlashCommandDescriptor,
): { nextDraft: string; nextCaret: number } {
  const inserted = `/${command.name} `;
  const nextDraft = `${draft.slice(0, match.start)}${inserted}${draft.slice(match.end)}`;
  return {
    nextDraft,
    nextCaret: match.start + inserted.length,
  };
}

/**
 * Matches exact frontend fallback commands (`/new`, `/compact`, `/reload`)
 * only when no RPC command already claims that name.
 */
export function matchFrontendQuickCommand(
  text: string,
  rpcCommands: readonly SlashCommandDescriptor[],
): FrontendQuickCommandId | null {
  const match = /^\/([^\s]+)\s*$/.exec(text.trim());
  if (!match) return null;
  const name = (match[1] ?? "").toLowerCase();
  const isQuick = FRONTEND_QUICK_COMMANDS.some((cmd) => cmd.name === name);
  if (!isQuick) return null;
  const overriddenByRpc = rpcCommands.some((cmd) => cmd.name.toLowerCase() === name);
  if (overriddenByRpc) return null;
  return name as FrontendQuickCommandId;
}

export function isExactBuiltinSlashCommand(
  text: string,
  command: SlashCommandDescriptor | undefined,
): boolean {
  if (!command || command.source !== "builtin") return false;
  return text.trim() === `/${command.name}`;
}
