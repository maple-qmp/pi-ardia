import { stripBrowserContext } from "./context-engine.ts";

export interface ParsedSkillBlock {
  name: string;
  location?: string;
  content: string;
  raw: string;
}

export interface ParsedSkillMessage {
  skills: ParsedSkillBlock[];
  userText: string;
}

interface FenceMarker {
  char: "`" | "~";
  length: number;
}

const SKILL_OPEN_LINE_RE = /^<skill\s+([^>\r\n]+)>[ \t]*$/;
const SKILL_CLOSE_LINE_RE = /^<\/skill>[ \t]*$/;
const ATTR_PAIR_RE = /^([a-zA-Z_:][\w:.-]*)=(?:"([^"]*)"|'([^']*)')/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const LEADING_SKILL_TOKEN_RE = /^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/;

function matchFenceOpen(line: string): FenceMarker | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return null;
  const marker = match[1];
  const info = match[2] ?? "";
  if (!marker) return null;
  const char = marker[0] === "~" ? "~" : "`";
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length };
}

function isFenceClose(line: string, fence: FenceMarker): boolean {
  const match = FENCE_CLOSE_RE.exec(line);
  if (!match) return false;
  const marker = match[1];
  if (!marker) return false;
  return marker[0] === fence.char && marker.length >= fence.length;
}

function parseSkillOpenTag(line: string): { name: string; location?: string } | null {
  const match = SKILL_OPEN_LINE_RE.exec(line);
  if (!match) return null;
  let rest = (match[1] ?? "").trim();
  if (!rest) return null;

  let name: string | undefined;
  let location: string | undefined;

  while (rest.length > 0) {
    const pair = ATTR_PAIR_RE.exec(rest);
    if (!pair) return null;
    const key = pair[1];
    const value = pair[2] ?? pair[3] ?? "";
    if (key === "name") {
      name = value;
    } else if (key === "location" && value.length > 0) {
      location = value;
    }
    const consumed = pair[0].length;
    const after = rest.slice(consumed);
    if (after.length > 0 && !/^\s/.test(after)) {
      return null;
    }
    rest = after.trimStart();
  }

  if (!name || /\s/.test(name)) return null;
  return location !== undefined ? { name, location } : { name };
}

function trimEdgeEmptyLines(lines: readonly string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start] ?? "").trim() === "") start += 1;
  while (end > start && (lines[end - 1] ?? "").trim() === "") end -= 1;
  return lines.slice(start, end).join("\n");
}

function findSkillCloseIndex(lines: readonly string[], openIdx: number): number {
  let innerFence: FenceMarker | null = null;
  let fallbackCloseIdx = -1;

  for (let i = openIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (innerFence !== null) {
      if (isFenceClose(line, innerFence)) {
        innerFence = null;
        // Any </skill> inside a properly closed fence was a literal example, not a fallback close.
        fallbackCloseIdx = -1;
      } else if (fallbackCloseIdx < 0 && SKILL_CLOSE_LINE_RE.test(line)) {
        fallbackCloseIdx = i;
      }
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened !== null) {
      innerFence = opened;
      continue;
    }
    if (SKILL_CLOSE_LINE_RE.test(line)) {
      return i;
    }
  }

  return fallbackCloseIdx;
}

/**
 * Parse Pi CLI expanded `<skill name="..." location="...">...</skill>` blocks
 * from user message text while ignoring literal tags inside fenced code blocks,
 * inline prose, unclosed tags, and malformed attributes.
 */
export function parseSkillBlocks(text: string): ParsedSkillMessage {
  if (!text.includes("<skill")) {
    return { skills: [], userText: text };
  }

  const lines = text.split(/\r?\n/);
  const skills: ParsedSkillBlock[] = [];
  const segments: string[] = [];
  let currentLines: string[] = [];
  let outerFence: FenceMarker | null = null;

  const flushSegment = (): void => {
    const trimmed = trimEdgeEmptyLines(currentLines);
    if (trimmed.length > 0) {
      segments.push(trimmed);
    }
    currentLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (outerFence !== null) {
      currentLines.push(line);
      if (isFenceClose(line, outerFence)) {
        outerFence = null;
      }
      continue;
    }

    const openedFence = matchFenceOpen(line);
    if (openedFence !== null) {
      outerFence = openedFence;
      currentLines.push(line);
      continue;
    }

    const openTag = parseSkillOpenTag(line);
    if (openTag !== null) {
      const closeIdx = findSkillCloseIndex(lines, i);
      if (closeIdx > i) {
        flushSegment();
        const content = lines.slice(i + 1, closeIdx).join("\n");
        const raw = lines.slice(i, closeIdx + 1).join("\n");
        skills.push({
          name: openTag.name,
          ...(openTag.location !== undefined ? { location: openTag.location } : {}),
          content,
          raw,
        });
        i = closeIdx;
        continue;
      }
    }

    currentLines.push(line);
  }

  if (skills.length === 0) {
    return { skills: [], userText: text };
  }

  flushSegment();
  return {
    skills,
    userText: segments.join("\n\n"),
  };
}

/** Build compact `/skill:<name> ...` summary from a parsed skill message. */
export function formatSkillInvocationSummary(parsed: ParsedSkillMessage): string {
  if (parsed.skills.length === 0) {
    return parsed.userText.trim();
  }
  const prefix = parsed.skills.map((skill) => `/skill:${skill.name}`).join(" ");
  const userText = parsed.userText.trim();
  return userText ? `${prefix} ${userText}` : prefix;
}

/**
 * Strip injected browser/session context and collapse expanded `<skill>` blocks
 * into compact `/skill:<name>` invocation summaries for plain-text consumers.
 */
export function summarizeUserMessageText(message: string): string {
  const withoutContext = stripBrowserContext(message);
  const parsed = parseSkillBlocks(withoutContext);
  return parsed.skills.length === 0
    ? withoutContext
    : formatSkillInvocationSummary(parsed);
}

/**
 * Match an optimistic user message (e.g. `/skill:ardia summarize`) against Pi's
 * expanded `message_start` echo carrying `<skill name="ardia" ...>...</skill>`.
 */
export function isOptimisticSkillMatch(
  optimisticText: string,
  incomingText: string,
): boolean {
  if (optimisticText === incomingText) return true;
  const incomingParsed = parseSkillBlocks(incomingText);
  if (incomingParsed.skills.length === 0) return false;

  let rest = optimisticText.trim();
  for (const skill of incomingParsed.skills) {
    const match = LEADING_SKILL_TOKEN_RE.exec(rest);
    if (!match || match[1] !== skill.name) return false;
    rest = (match[2] ?? "").trim();
  }
  return rest === incomingParsed.userText.trim();
}

/** Compare two user prompts across compact `/skill:*` and expanded `<skill>` forms. */
export function matchesUserPromptText(a: string, b: string): boolean {
  const cleanA = stripBrowserContext(a);
  const cleanB = stripBrowserContext(b);
  if (cleanA === cleanB) return true;
  return summarizeUserMessageText(cleanA) === summarizeUserMessageText(cleanB);
}
