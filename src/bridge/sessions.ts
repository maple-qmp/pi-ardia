// Reading and managing pi session JSONL metadata with an LRU cache cap.

import { constants as bufferConstants } from "node:buffer";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  existsSync,
  realpathSync,
  statSync,
  unlinkSync,
  appendFileSync,
  writeFileSync,
} from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import type {
  BranchInSessionResult,
  ForkSessionFromEntryResult,
  SessionInfo,
  SessionReferenceSummary,
} from "../shared/protocol.ts";
import { compactHistoryEntry } from "../shared/agent-stop.ts";
import { summarizeUserMessageText } from "../shared/skill-blocks.ts";
import { samePath, isWindowsPath } from "../shared/paths.ts";
import { createJsonlParser } from "./jsonl.ts";

export const DEFAULT_SESSION_INFO_CACHE_LIMIT = 200;
export const DEFAULT_SESSION_LIST_LIMIT = 30;
export const DEFAULT_SESSION_SUMMARY_MAX_CHARS = 6_000;
export const MAX_SESSION_SUMMARY_CHARS = 12_000;
export const DEFAULT_SESSION_SUMMARY_MAX_MESSAGES = 40;
export const MAX_SESSION_SUMMARY_MESSAGES = 100;

interface SessionMetadata {
  info: SessionInfo;
  historyPrefix?: { since: string; entries: unknown[] };
}

const infoCache = new Map<string, SessionMetadata>();
let sessionInfoCacheLimit = DEFAULT_SESSION_INFO_CACHE_LIMIT;

export function setSessionInfoCacheLimit(limit: number): void {
  const next = Math.max(1, Math.floor(limit));
  sessionInfoCacheLimit = next;
  while (infoCache.size > sessionInfoCacheLimit) {
    const oldest = infoCache.keys().next().value;
    if (oldest === undefined) break;
    infoCache.delete(oldest);
  }
}

export function clearSessionInfoCache(): void {
  infoCache.clear();
}

export function sessionInfoCacheSize(): number {
  return infoCache.size;
}

export function sessionInfoCacheKeys(): string[] {
  return [...infoCache.keys()];
}

function touchCacheEntry(path: string, metadata: SessionMetadata): void {
  infoCache.delete(path);
  infoCache.set(path, metadata);
  while (infoCache.size > sessionInfoCacheLimit) {
    const oldest = infoCache.keys().next().value;
    if (oldest === undefined) break;
    infoCache.delete(oldest);
  }
}

export function defaultSessionDir(): string {
  const override = process.env.PI_ARDIA_SESSION_DIR?.trim();
  if (override) return override;
  return join(homedir(), ".pi", "agent", "sessions");
}

function isWithinRoot(root: string, candidate: string, allowEqual = false): boolean {
  const rel = relative(root, candidate);
  if (rel === "") return allowEqual;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Ensures a session file path ends with `.jsonl` and stays strictly inside
 * `rootDir` (including after symlink resolution).
 */
export function assertSessionPathWithinRoot(
  targetPath: string,
  rootDir: string = defaultSessionDir(),
): string {
  if (
    typeof targetPath !== "string" ||
    targetPath.trim().length === 0 ||
    targetPath.includes("\0") ||
    !targetPath.endsWith(".jsonl")
  ) {
    throw new Error("invalid session path");
  }
  const resolvedRoot = existsSync(rootDir) ? realpathSync(rootDir) : resolve(rootDir);
  const absTarget = resolve(targetPath);

  let existsOnDisk = false;
  try {
    lstatSync(absTarget);
    existsOnDisk = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  if (existsOnDisk) {
    let realTarget: string;
    try {
      realTarget = realpathSync(absTarget);
    } catch {
      throw new Error("session not found");
    }
    if (!isWithinRoot(resolvedRoot, realTarget, false) || !realTarget.endsWith(".jsonl")) {
      throw new Error("session path outside allowed directory");
    }
    return realTarget;
  }

  let cursor = dirname(absTarget);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (!existsSync(cursor)) {
    throw new Error("session path outside allowed directory");
  }
  const canonicalTarget = resolve(realpathSync(cursor), relative(cursor, absTarget));
  if (!isWithinRoot(resolvedRoot, canonicalTarget, false)) {
    throw new Error("session path outside allowed directory");
  }
  return canonicalTarget;
}

function normalizeSessionListLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_SESSION_LIST_LIMIT;
  if (limit === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(limit) || Math.floor(limit) <= 0) {
    return DEFAULT_SESSION_LIST_LIMIT;
  }
  return Math.floor(limit);
}

export function listSessions(
  dir: string = defaultSessionDir(),
  workspace?: string,
  limit: number = DEFAULT_SESSION_LIST_LIMIT,
): SessionInfo[] {
  let projectDirs: string[];
  try {
    projectDirs = readdirSync(dir);
  } catch {
    return [];
  }

  if (workspace) {
    const matching = projectDirs.filter((d) => projectFolderMatches(d, workspace));
    if (matching.length > 0) projectDirs = matching;
  }

  const candidates: Array<{
    path: string;
    mtimeMs: number;
    decodedWorkspace: string | null;
  }> = [];

  for (const proj of projectDirs) {
    const projPath = join(dir, proj);
    let files: string[];
    try {
      files = readdirSync(projPath);
    } catch {
      continue;
    }
    const decodedWorkspace = decodeProjectFolder(proj);
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const path = join(projPath, f);
      try {
        const st = statSync(path);
        if (!st.isFile()) continue;
        candidates.push({ path, mtimeMs: st.mtimeMs, decodedWorkspace });
      } catch {
        continue;
      }
    }
  }

  candidates.sort(
    (a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path),
  );

  const effectiveLimit = normalizeSessionListLimit(limit);
  const out: SessionInfo[] = [];
  for (const candidate of candidates) {
    if (out.length >= effectiveLimit) break;
    let info: SessionInfo;
    try {
      info = getSessionInfo(candidate.path, dir);
    } catch {
      continue;
    }
    if (
      workspace &&
      !samePath(info.cwd, workspace) &&
      !samePath(candidate.decodedWorkspace, workspace)
    ) {
      continue;
    }
    out.push(info);
  }

  out.sort(
    (a, b) =>
      (b.mtime ?? b.lastActivity ?? 0) - (a.mtime ?? a.lastActivity ?? 0) ||
      a.path.localeCompare(b.path),
  );
  return out;
}

function sessionMetadata(path: string): SessionMetadata {
  const info: SessionInfo = { path };
  if (!path) return { info };
  try {
    const { mtimeMs, size } = statSync(path);
    const hit = infoCache.get(path);
    if (hit && hit.info.mtime === mtimeMs && hit.info.sizeBytes === size) {
      touchCacheEntry(path, hit);
      return hit;
    }
    info.mtime = mtimeMs;
    info.sizeBytes = size;
    const metadata = readSessionInfo(info);
    touchCacheEntry(path, metadata);
    return metadata;
  } catch {
    infoCache.delete(path);
    return { info };
  }
}

export function getSessionInfo(
  path: string,
  allowedRoot: string = defaultSessionDir(),
): SessionInfo {
  const safePath = assertSessionPathWithinRoot(path, allowedRoot);
  return sessionMetadata(safePath).info;
}

export function sessionHistoryPrefix(
  path: string,
  sessionId: string,
  allowedRoot: string = defaultSessionDir(),
) {
  const safePath = assertSessionPathWithinRoot(path, allowedRoot);
  const metadata = sessionMetadata(safePath);
  return metadata.info.id === sessionId ? metadata.historyPrefix : undefined;
}

export function sessionPathForId(
  id: string,
  dir: string = defaultSessionDir(),
): string | undefined {
  return listSessions(dir, undefined, Number.POSITIVE_INFINITY).find(
    (session) => session.id === id,
  )?.path;
}

export function renameSessionFile(
  path: string,
  name: string,
  allowedRoot: string = defaultSessionDir(),
): void {
  const safePath = assertSessionPathWithinRoot(path, allowedRoot);
  const sanitized = name.replace(/[\r\n]+/g, " ").trim();
  if (!sanitized) throw new Error("empty session name");
  if (
    !appendSessionEntry(safePath, {
      type: "session_info",
      id: randomUUID(),
      name: sanitized,
    })
  ) {
    throw new Error("session not found");
  }
}

export function deleteSessionFile(
  path: string,
  allowedRoot: string = defaultSessionDir(),
): void {
  const safePath = assertSessionPathWithinRoot(path, allowedRoot);
  if (!existsSync(safePath)) return;
  unlinkSync(safePath);
  infoCache.delete(safePath);
}

function scanSessionLines(path: string, visit: (line: string) => void): void {
  const parser = createJsonlParser(visit);
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (!bytes) break;
      parser.push(buffer.subarray(0, bytes));
    }
    parser.flush();
  } finally {
    closeSync(fd);
  }
}

function parseSessionLine(line: string): Record<string, unknown> | undefined {
  if (!line.trim()) return;
  try {
    const entry: unknown = JSON.parse(line);
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      return entry as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed or partial JSONL lines.
  }
  return undefined;
}

function readSessionInfo(info: SessionInfo): SessionMetadata {
  const metadata: SessionMetadata = { info };
  const history: unknown[] | undefined =
    (info.sizeBytes ?? 0) >= bufferConstants.MAX_STRING_LENGTH ? [] : undefined;
  let cursor: string | undefined;
  let prefixLength = 0;
  const nodes = new Map<
    string,
    { parentId?: string; model?: { provider: string; id: string } }
  >();
  let leafId: string | undefined;
  let count = 0;
  let compactionCount = 0;
  let lastActivity: number | undefined;
  let lastEventAt: number | undefined;

  scanSessionLines(info.path, (line) => {
    const entry = parseSessionLine(line);
    if (!entry) return;
    if (entry.type !== "session" && typeof entry.timestamp === "string") {
      const eventTs = Date.parse(entry.timestamp);
      if (Number.isFinite(eventTs)) lastEventAt = eventTs;
    }
    if (entry.type === "compaction") compactionCount++;

    if (entry.type === "session") {
      info.id = typeof entry.id === "string" ? entry.id : undefined;
      info.cwd = typeof entry.cwd === "string" ? entry.cwd : undefined;
    } else if (entry.type === "session_info" && typeof entry.name === "string") {
      info.name = entry.name;
    } else if (entry.type === "message") {
      count++;
      const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
      if (Number.isFinite(ts)) lastActivity = Math.max(lastActivity ?? 0, ts);
      if (info.firstMessage === undefined) {
        const m = entry.message as { role?: string; content?: unknown } | undefined;
        if (m?.role === "user") {
          const text = userText(m.content);
          if (text) info.firstMessage = text;
        }
      }
    }

    const id = typeof entry.id === "string" ? entry.id : undefined;
    if (entry.type !== "session" && id) {
      if (history) {
        history.push(compactHistoryEntry(entry));
        if (entry.type === "message" || entry.type === "compaction") {
          cursor = id;
          prefixLength = history.length;
        }
      }
      const parentId = typeof entry.parentId === "string" ? entry.parentId : undefined;
      let model: { provider: string; id: string } | undefined;
      if (
        entry.type === "model_change" &&
        typeof entry.provider === "string" &&
        typeof entry.modelId === "string"
      ) {
        model = { provider: entry.provider, id: entry.modelId };
      } else if (entry.type === "message") {
        const message = entry.message as
          | { role?: string; provider?: string; model?: string }
          | undefined;
        if (
          message?.role === "assistant" &&
          typeof message.provider === "string" &&
          typeof message.model === "string"
        ) {
          model = { provider: message.provider, id: message.model };
        }
      }
      nodes.set(id, { ...(parentId ? { parentId } : {}), ...(model ? { model } : {}) });
      leafId = id;
    }
  });

  if (history && cursor) {
    history.length = prefixLength;
    metadata.historyPrefix = { since: cursor, entries: history };
  }
  for (let id = leafId; id;) {
    const node = nodes.get(id);
    if (!node) break;
    nodes.delete(id);
    if (node.model) {
      info.model = node.model;
      break;
    }
    id = node.parentId;
  }
  if (count > 0) info.messageCount = count;
  if (lastActivity !== undefined) info.lastActivity = lastActivity;
  if (lastEventAt !== undefined) info.lastEventAt = lastEventAt;
  info.compactionCount = compactionCount;
  return metadata;
}

export function readSessionModel(
  path: string,
  allowedRoot: string = defaultSessionDir(),
): { provider: string; id: string } | undefined {
  return getSessionInfo(path, allowedRoot).model;
}

export function sessionModelArgs(
  path: string,
  allowedRoot: string = defaultSessionDir(),
): string[] {
  const model = path ? readSessionModel(path, allowedRoot) : undefined;
  return model ? ["--provider", model.provider, "--model", model.id] : [];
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

function shortenSummaryText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  return `${sliceSafeUtf16(text, maxChars - 1)}…`;
}

function extractSummaryText(content: unknown, isUser: boolean): string {
  if (typeof content === "string") {
    return isUser ? summarizeUserMessageText(content) : content.trim();
  }
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  let hasImage = false;
  for (const item of content) {
    const block = item as { type?: string; text?: unknown } | null;
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text) {
      parts.push(block.text);
    } else if (isUser && block.type === "image") {
      hasImage = true;
    }
  }
  if (hasImage) parts.push("[image]");
  const joined = parts.join("\n").trim();
  return isUser ? summarizeUserMessageText(joined) : joined;
}

function clampSummaryOption(
  raw: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

function cutMessagesToFit(rendered: string[], indexes: number[], room: number): void {
  const shortestFirst = [...indexes].sort((a, b) => rendered[a]!.length - rendered[b]!.length);
  let remaining = Math.max(0, room);
  shortestFirst.forEach((index, position) => {
    const share = Math.max(1, Math.floor(remaining / (shortestFirst.length - position)));
    rendered[index] = shortenSummaryText(rendered[index]!, share);
    remaining = Math.max(0, remaining - rendered[index]!.length);
  });
}

interface SummaryNode {
  id?: string;
  parentId?: string;
  label?: "User:" | "Assistant:";
  text?: string;
}

/**
 * Read a referenced session JSONL strictly within `allowedRoot` and return a
 * bounded active-branch transcript containing only user prompts and final
 * assistant replies (skipping thinking, tool calls, tool results, and bash logs).
 */
function assertRegularSessionFile(safePath: string): void {
  let st;
  try {
    st = statSync(safePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("session not found");
    }
    throw error;
  }
  if (!st.isFile()) {
    throw new Error("invalid session file");
  }
}

export function readSessionSummary(
  targetPath: string,
  allowedRoot: string = defaultSessionDir(),
  options?: { maxChars?: number; maxMessages?: number },
): SessionReferenceSummary {
  const safePath = assertSessionPathWithinRoot(targetPath, allowedRoot);
  assertRegularSessionFile(safePath);
  const maxChars = clampSummaryOption(
    options?.maxChars,
    DEFAULT_SESSION_SUMMARY_MAX_CHARS,
    400,
    MAX_SESSION_SUMMARY_CHARS,
  );
  const maxMessages = clampSummaryOption(
    options?.maxMessages,
    DEFAULT_SESSION_SUMMARY_MAX_MESSAGES,
    2,
    MAX_SESSION_SUMMARY_MESSAGES,
  );

  let sessionId: string | undefined;
  let cwd: string | undefined;
  let sessionName: string | undefined;
  let updatedAt: number | undefined;
  let leafId: string | undefined;
  let leafIsBranchMarker = false;

  const nodesById = new Map<string, SummaryNode>();
  const orderedMessages: Array<{ label: "User:" | "Assistant:"; text: string }> = [];

  try {
    const st = statSync(safePath);
    updatedAt = st.mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("session not found");
    }
    // Ignore other stat errors; rely on JSONL timestamps if available.
  }

  try {
    scanSessionLines(safePath, (line) => {
      const entry = parseSessionLine(line);
      if (!entry) return;
      if (entry.type === "session") {
        sessionId = typeof entry.id === "string" ? entry.id : sessionId;
        cwd = typeof entry.cwd === "string" ? entry.cwd : cwd;
        return;
      }
      if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
        sessionName = entry.name.trim();
      }
      if (typeof entry.timestamp === "string") {
        const ts = Date.parse(entry.timestamp);
        if (Number.isFinite(ts)) updatedAt = Math.max(updatedAt ?? 0, ts);
      }

      const id = typeof entry.id === "string" && entry.id.length > 0 ? entry.id : undefined;
      const parentId =
        typeof entry.parentId === "string" && entry.parentId.length > 0
          ? entry.parentId
          : undefined;

      let label: "User:" | "Assistant:" | undefined;
      let text: string | undefined;
      if (entry.type === "message") {
        const msg = entry.message as
          | { role?: string; content?: unknown; stopReason?: string }
          | undefined;
        if (msg && typeof msg === "object") {
          if (msg.role === "user") {
            const extracted = extractSummaryText(msg.content, true);
            if (extracted) {
              label = "User:";
              text = extracted;
            }
          } else if (msg.role === "assistant" && msg.stopReason !== "toolUse") {
            const extracted = extractSummaryText(msg.content, false);
            if (extracted) {
              label = "Assistant:";
              text = extracted;
            }
          }
        }
      }

      if (label && text) {
        orderedMessages.push({ label, text });
      }

      if (id) {
        const node: SummaryNode = {
          id,
          ...(parentId ? { parentId } : {}),
          ...(label && text ? { label, text } : {}),
        };
        nodesById.set(id, node);
        const isBranchMarker =
          entry.type === "custom" && entry.customType === "pi-ardia:branch";
        if (
          isBranchMarker ||
          entry.type === "message" ||
          (parentId !== undefined && nodesById.has(parentId))
        ) {
          leafId = id;
          leafIsBranchMarker = isBranchMarker;
        }
      }
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("session not found");
    }
    throw err;
  }

  // Walk parentId chain backwards from leafId so abandoned branches stay excluded.
  let quoted: Array<{ label: "User:" | "Assistant:"; text: string }> = [];
  if (leafId && nodesById.has(leafId)) {
    const newestChain: Array<{ label: "User:" | "Assistant:"; text: string }> = [];
    const seen = new Set<string>();
    let cursor: SummaryNode | undefined = nodesById.get(leafId);
    while (cursor) {
      if (cursor.id) {
        if (seen.has(cursor.id)) break;
        seen.add(cursor.id);
      }
      if (cursor.label && cursor.text) {
        newestChain.push({ label: cursor.label, text: cursor.text });
      }
      cursor = cursor.parentId ? nodesById.get(cursor.parentId) : undefined;
    }
    quoted = newestChain.reverse();
  }

  // Fall back to orderedMessages for legacy files where messages lack id/parentId.
  // Never fall back when the active leaf is an explicit root branch marker.
  if (quoted.length === 0 && orderedMessages.length > 0 && !leafIsBranchMarker) {
    quoted = orderedMessages;
  }

  const firstMessage = quoted.find((m) => m.label === "User:")?.text;

  const title =
    sessionName ||
    (firstMessage ? shortenSummaryText(firstMessage.replace(/\s+/g, " ").trim(), 48) : "") ||
    sessionId?.slice(0, 8) ||
    "Untitled session";

  if (quoted.length === 0) {
    return {
      path: safePath,
      ...(sessionId ? { id: sessionId } : {}),
      title,
      ...(cwd ? { cwd } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      summary: "",
      messageCount: 0,
      omittedMessages: 0,
      truncated: false,
    };
  }

  const rendered = quoted.map((m) => shortenSummaryText(`${m.label} ${m.text}`, maxChars));
  const omittedNote = (count: number) =>
    `… ${count} ${count === 1 ? "message" : "messages"} omitted …`;

  const formatResult = (head: number[], tail: number[]): SessionReferenceSummary => {
    const omitted = quoted.length - head.length - tail.length;
    const pieces = [
      ...head.map((idx) => rendered[idx]!),
      ...(omitted > 0 ? [omittedNote(omitted)] : []),
      ...tail.map((idx) => rendered[idx]!),
    ];
    const summary = pieces.join("\n\n");
    return {
      path: safePath,
      ...(sessionId ? { id: sessionId } : {}),
      title,
      ...(cwd ? { cwd } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      summary,
      messageCount: quoted.length,
      omittedMessages: omitted,
      truncated: omitted > 0 || summary.length >= maxChars,
    };
  };

  const fullChars =
    rendered.reduce((sum, line) => sum + line.length, 0) + (rendered.length - 1) * 2;
  if (quoted.length <= maxMessages && fullChars <= maxChars) {
    return formatResult([], quoted.map((_, idx) => idx));
  }

  // Group into turns so a question is never kept without its reply when possible.
  const turns: number[][] = [];
  quoted.forEach((m, idx) => {
    if (m.label === "User:" || turns.length === 0) turns.push([idx]);
    else turns[turns.length - 1]!.push(idx);
  });

  const room = Math.max(1, maxChars - omittedNote(quoted.length).length);
  const cost = (turn: number[]) =>
    turn.reduce((sum, idx) => sum + rendered[idx]!.length + 2, 0);
  let chars = 0;
  let count = 0;
  const fits = (turn: number[], limitChars: number, limitMessages: number) =>
    chars + cost(turn) <= limitChars && count + turn.length <= limitMessages;
  const take = (turn: number[]) => {
    chars += cost(turn);
    count += turn.length;
  };

  let first = 0;
  while (first < turns.length - 1 && fits(turns[first]!, room / 4, maxMessages / 4)) {
    take(turns[first++]!);
  }
  let last = turns.length;
  while (last > first && fits(turns[last - 1]!, room, maxMessages)) {
    take(turns[--last]!);
  }
  if (last === turns.length) {
    first = 0;
    chars = 0;
    count = 0;
    while (last > 0 && fits(turns[last - 1]!, room, maxMessages)) {
      take(turns[--last]!);
    }
  }
  if (last === turns.length) {
    const newest = turns[turns.length - 1]!.slice(-maxMessages);
    const omitted = quoted.length > newest.length;
    cutMessagesToFit(
      rendered,
      newest,
      (omitted ? room - 2 : maxChars) - Math.max(0, newest.length - 1) * 2,
    );
    return formatResult([], newest);
  }
  while (first < last && fits(turns[first]!, room, maxMessages)) {
    take(turns[first++]!);
  }
  return formatResult(turns.slice(0, first).flat(), turns.slice(last).flat());
}

function userText(content: unknown): string {
  if (typeof content === "string") {
    return summarizeUserMessageText(content).trim();
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        if (item) parts.push(item);
        continue;
      }
      const block = item as { type?: unknown; text?: unknown } | null;
      if (block && typeof block === "object" && typeof block.text === "string" && block.text) {
        parts.push(block.text);
      }
    }
    return summarizeUserMessageText(parts.join("\n")).trim();
  }
  return "";
}

function projectFolderMatches(folder: string, workspace: string): boolean {
  const target = encodeProjectFolder(workspace);
  if (folder === target) return true;
  if (isWindowsPath(workspace) && folder.toLowerCase() === target.toLowerCase()) {
    return true;
  }
  return samePath(decodeProjectFolder(folder), workspace);
}

export function decodeProjectFolder(name: string): string | null {
  if (!name.startsWith("--") || !name.endsWith("--")) return null;
  const inner = name.slice(2, -2);
  if (!inner) return null;
  return "/" + inner.replace(/-/g, "/");
}

export function encodeProjectFolder(path: string): string {
  const inner = path.replace(/[/\\:]/g, "-").replace(/^-+/, "");
  return `--${inner}--`;
}

function sessionTail(fd: number, size: number) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fragments: Buffer[] = [];
  let needsNewline = false;

  const entryId = (first: Buffer) => {
    const line = fragments.length
      ? Buffer.concat([first, ...fragments.reverse()])
      : first;
    fragments.length = 0;
    const entry = parseSessionLine(line.toString("utf8"));
    return entry?.type !== "session" && typeof entry?.id === "string"
      ? entry.id
      : undefined;
  };

  for (let end = size; end > 0;) {
    const length = Math.min(end, buffer.length);
    const start = end - length;
    for (let offset = 0; offset < length;) {
      const bytes = readSync(fd, buffer, offset, length - offset, start + offset);
      if (!bytes) throw new Error("SESSION_TAIL_CHANGED");
      offset += bytes;
    }
    if (end === size) needsNewline = buffer[length - 1] !== 10;
    const block = buffer.subarray(0, length);
    let lineEnd = length;
    for (let newline = block.lastIndexOf(10); newline >= 0;) {
      const parentId = entryId(block.subarray(newline + 1, lineEnd));
      if (parentId) return { parentId, needsNewline };
      lineEnd = newline;
      newline = newline > 0 ? block.lastIndexOf(10, newline - 1) : -1;
    }
    if (lineEnd > 0) fragments.push(Buffer.from(block.subarray(0, lineEnd)));
    end = start;
  }
  return { parentId: entryId(Buffer.alloc(0)), needsNewline };
}

function generateShortEntryId(existingIds: { has(id: string): boolean }): string {
  for (let i = 0; i < 16; i += 1) {
    const candidate = randomBytes(4).toString("hex");
    if (!existingIds.has(candidate)) return candidate;
  }
  return randomUUID();
}

function extractUserEntryRawText(entry: Record<string, unknown>): string | undefined {
  if (entry.type !== "message") return undefined;
  const msg = entry.message as { role?: unknown; content?: unknown } | undefined;
  if (!msg || typeof msg !== "object" || msg.role !== "user") return undefined;
  const content = msg.content;
  let raw = "";
  if (typeof content === "string") {
    raw = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
        continue;
      }
      const block = item as { type?: unknown; text?: unknown } | null;
      if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string" && block.text) {
        parts.push(block.text);
      }
    }
    raw = parts.join("\n");
  }
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function extractUserEntryText(entry: Record<string, unknown>): string | undefined {
  const raw = extractUserEntryRawText(entry);
  if (!raw) return undefined;
  const stripped = summarizeUserMessageText(raw).trim();
  return stripped || undefined;
}

/**
 * Append a non-LLM `custom` marker (`pi-ardia:branch`) whose `parentId` points
 * before (or at) `entryId`. Opening the file via `pi` `switch_session` sets
 * `leafId` to the appended entry while preserving every prior branch in-place.
 */
export function branchSessionInPlace(
  targetPath: string,
  entryId: string,
  position: "before" | "at" = "before",
  allowedRoot: string = defaultSessionDir(),
): BranchInSessionResult {
  const safePath = assertSessionPathWithinRoot(targetPath, allowedRoot);
  assertRegularSessionFile(safePath);
  if (typeof entryId !== "string" || entryId.trim().length === 0) {
    throw new Error("invalid entry id");
  }

  let sessionId: string | undefined;
  let previousLeafId: string | null = null;
  const byId = new Map<string, Record<string, unknown>>();
  scanSessionLines(safePath, (line) => {
    const entry = parseSessionLine(line);
    if (!entry) return;
    if (entry.type === "session") {
      if (typeof entry.id === "string" && entry.id.length > 0) {
        sessionId = entry.id;
      }
      return;
    }
    if (typeof entry.id === "string" && entry.id.length > 0) {
      byId.set(entry.id, entry);
      previousLeafId = entry.id;
    }
  });

  const target = byId.get(entryId);
  if (!target) {
    throw new Error("entry not found");
  }

  const branchParentId =
    position === "at"
      ? entryId
      : typeof target.parentId === "string" && target.parentId.length > 0
        ? target.parentId
        : null;
  const text = extractUserEntryText(target);
  const rawText = extractUserEntryRawText(target);
  const branchEntryId = generateShortEntryId(byId);

  let fd: number;
  try {
    fd = openSync(
      safePath,
      fsConstants.O_RDWR | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error("session not found");
    }
    if (code === "ELOOP") {
      throw new Error("invalid session path");
    }
    if (code === "EISDIR") {
      throw new Error("invalid session file");
    }
    throw error;
  }

  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new Error("invalid session file");
    }
    const size = fdStat.size;
    const { needsNewline } = sessionTail(fd, size);
    if (fstatSync(fd).size !== size) throw new Error("SESSION_TAIL_CHANGED");
    const record = {
      type: "custom",
      id: branchEntryId,
      parentId: branchParentId,
      timestamp: new Date().toISOString(),
      customType: "pi-ardia:branch",
      data: { fromEntryId: entryId, position },
    };
    appendFileSync(fd, (needsNewline ? "\n" : "") + JSON.stringify(record) + "\n");
  } finally {
    infoCache.delete(safePath);
    closeSync(fd);
  }

  return {
    path: safePath,
    ...(sessionId ? { sessionId } : {}),
    branchEntryId,
    parentId: branchParentId,
    previousLeafId,
    ...(text ? { text } : {}),
    ...(rawText ? { rawText } : {}),
  };
}

/**
 * Create a new independent v3 session JSONL containing the active branch path
 * up to (or before) `entryId`, leaving the original file untouched.
 * Re-chains intermediate `label` entries to match `pi`'s `createBranchedSession`.
 */
export function createBranchedSessionFile(
  targetPath: string,
  entryId: string,
  position: "before" | "at" = "at",
  allowedRoot: string = defaultSessionDir(),
): ForkSessionFromEntryResult {
  const safePath = assertSessionPathWithinRoot(targetPath, allowedRoot);
  assertRegularSessionFile(safePath);
  if (typeof entryId !== "string" || entryId.trim().length === 0) {
    throw new Error("invalid entry id");
  }

  let cwd: string | undefined;
  const byId = new Map<string, Record<string, unknown>>();
  const labelsById = new Map<string, { label: string; timestamp?: string }>();

  scanSessionLines(safePath, (line) => {
    const entry = parseSessionLine(line);
    if (!entry) return;
    if (entry.type === "session") {
      if (typeof entry.cwd === "string" && entry.cwd.length > 0) {
        cwd = entry.cwd;
      }
      return;
    }
    const id = typeof entry.id === "string" && entry.id.length > 0 ? entry.id : undefined;
    if (id) byId.set(id, entry);
    if (entry.type === "label" && typeof entry.targetId === "string" && entry.targetId) {
      if (typeof entry.label === "string" && entry.label) {
        labelsById.set(entry.targetId, {
          label: entry.label,
          ...(typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {}),
        });
      } else {
        labelsById.delete(entry.targetId);
      }
    }
  });

  const target = byId.get(entryId);
  if (!target) {
    throw new Error("entry not found");
  }

  const text = extractUserEntryText(target);
  const targetLeafId =
    position === "at"
      ? entryId
      : typeof target.parentId === "string" && target.parentId.length > 0
        ? target.parentId
        : null;

  const branch: Record<string, unknown>[] = [];
  if (targetLeafId) {
    const reversed: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let cursorId: string | null = targetLeafId;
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
    branch.push(...reversed.reverse());
  }

  // Filter out label entries from chain and re-chain remaining nodes.
  const pathWithoutLabels: Record<string, unknown>[] = [];
  const replacementByLabelId = new Map<string, string>();
  const pendingLabelIds: string[] = [];
  let pathParentId: string | null = null;
  for (const entry of branch) {
    const id = typeof entry.id === "string" ? entry.id : "";
    if (entry.type === "label") {
      if (id) pendingLabelIds.push(id);
      continue;
    }
    for (const labelId of pendingLabelIds) {
      replacementByLabelId.set(labelId, id);
    }
    pendingLabelIds.length = 0;
    if (entry.type === "compaction") {
      const firstKept =
        typeof entry.firstKeptEntryId === "string" ? entry.firstKeptEntryId : "";
      pathWithoutLabels.push({
        ...entry,
        parentId: pathParentId,
        firstKeptEntryId:
          firstKept === id
            ? firstKept
            : (replacementByLabelId.get(firstKept) ?? firstKept),
      });
    } else {
      pathWithoutLabels.push({ ...entry, parentId: pathParentId });
    }
    pathParentId = id || null;
  }

  const pathEntryIds = new Set(
    pathWithoutLabels
      .map((e) => (typeof e.id === "string" ? e.id : ""))
      .filter(Boolean),
  );
  const existingIds = new Set<string>(pathEntryIds);
  const labelEntries: Record<string, unknown>[] = [];
  let tailParentId = pathParentId;
  for (const [targetId, info] of labelsById) {
    if (!pathEntryIds.has(targetId)) continue;
    const labelId = generateShortEntryId(existingIds);
    existingIds.add(labelId);
    labelEntries.push({
      type: "label",
      id: labelId,
      parentId: tailParentId,
      timestamp: info.timestamp ?? new Date().toISOString(),
      targetId,
      label: info.label,
    });
    tailParentId = labelId;
  }

  const newSessionId = randomUUID();
  const timestamp = new Date().toISOString();
  const fileTimestamp = timestamp.replace(/[:.]/g, "-");
  const candidatePath = join(dirname(safePath), `${fileTimestamp}_${newSessionId}.jsonl`);
  const safeNewPath = assertSessionPathWithinRoot(candidatePath, allowedRoot);

  const header = {
    type: "session",
    version: 3,
    id: newSessionId,
    timestamp,
    ...(cwd ? { cwd } : {}),
    parentSession: safePath,
  };

  const lines = [header, ...pathWithoutLabels, ...labelEntries].map((item) =>
    JSON.stringify(item),
  );
  writeFileSync(safeNewPath, lines.join("\n") + "\n", {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  infoCache.delete(safeNewPath);

  return {
    path: safeNewPath,
    sessionId: newSessionId,
    ...(text ? { text } : {}),
  };
}

function appendSessionEntry(path: string, entry: Record<string, unknown>): boolean {
  if (!path) return false;
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDWR | fsConstants.O_APPEND);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    const { parentId, needsNewline } = sessionTail(fd, size);
    if (fstatSync(fd).size !== size) throw new Error("SESSION_TAIL_CHANGED");
    const record = {
      ...entry,
      ...(parentId ? { parentId } : {}),
      timestamp: new Date().toISOString(),
    };
    appendFileSync(fd, (needsNewline ? "\n" : "") + JSON.stringify(record) + "\n");
    return true;
  } finally {
    infoCache.delete(path);
    closeSync(fd);
  }
}
