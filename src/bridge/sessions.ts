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
} from "node:fs";
import { randomUUID } from "node:crypto";
import type { SessionInfo } from "../shared/protocol.ts";
import { compactHistoryEntry } from "../shared/agent-stop.ts";
import { samePath, isWindowsPath } from "../shared/paths.ts";
import { createJsonlParser } from "./jsonl.ts";

export const DEFAULT_SESSION_INFO_CACHE_LIMIT = 200;
export const DEFAULT_SESSION_LIST_LIMIT = 30;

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

function userText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((b) => (b as { type?: string; text?: string }).text ?? "")
      .join(" ")
      .trim();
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
