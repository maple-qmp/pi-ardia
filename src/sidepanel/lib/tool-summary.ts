// Compact summary helpers for collapsible tool call cards.

export interface ToolSummary {
  name: string;
  args: string;
  filePath?: string;
}

function relativeToolPath(path: string, workspace?: string): string {
  if (!workspace || !path) return path;
  const ws = workspace.replace(/[\\/]+$/, "");
  if (path.startsWith(ws)) {
    const rest = path.slice(ws.length).replace(/^[\\/]+/, "");
    return rest ? `./${rest}` : "./";
  }
  return path;
}

function partialJsonString(fragment: string, key: string): string {
  const match = new RegExp(`"${key}"\\s*:\\s*"`).exec(fragment);
  if (!match || match.index === undefined) return "";
  const start = match.index + match[0].length - 1;
  for (let index = start + 1; index < fragment.length; index += 1) {
    const char = fragment[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char !== '"') continue;
    try {
      const value = JSON.parse(fragment.slice(start, index + 1)) as unknown;
      return typeof value === "string" ? value : "";
    } catch {
      return "";
    }
  }
  return "";
}

export function streamedToolPath(
  name: string,
  argsFragment: string,
  workspace?: string,
): string {
  if (name !== "read" && name !== "edit" && name !== "edit-diff" && name !== "write") {
    return "";
  }
  const raw =
    partialJsonString(argsFragment, "path") || partialJsonString(argsFragment, "filePath");
  return relativeToolPath(raw, workspace);
}

export function toolSummary(
  name: string,
  argsJson: string,
  workspace?: string,
): ToolSummary {
  let args: Record<string, unknown>;
  try {
    const parsed = JSON.parse(argsJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { name, args: "" };
    }
    args = parsed as Record<string, unknown>;
  } catch {
    return { name, args: streamedToolPath(name, argsJson, workspace) };
  }

  const str = (k: string): string =>
    typeof args[k] === "string" ? (args[k] as string) : "";
  const num = (k: string): number | undefined =>
    typeof args[k] === "number" ? (args[k] as number) : undefined;
  const rel = (path: string): string => relativeToolPath(path, workspace);

  switch (name) {
    case "bash": {
      const cmd = str("command");
      return { name: "$", args: cmd };
    }
    case "read": {
      const filePath = str("path") || str("filePath");
      const path = rel(filePath);
      const startLine = num("startLine");
      const endLine = num("endLine");
      const offset = num("offset");
      const length = num("length");
      const hasRange =
        startLine !== undefined ||
        endLine !== undefined ||
        offset !== undefined ||
        length !== undefined;
      if (hasRange) {
        const start = startLine ?? offset ?? 0;
        const end =
          endLine ??
          (offset !== undefined && length !== undefined ? offset + length : undefined);
        const range = end !== undefined ? `[${start}-${end}]` : `[${start}-…]`;
        return {
          name,
          args: `${path} ${range}`.trim(),
          ...(filePath ? { filePath } : {}),
        };
      }
      return { name, args: path, ...(filePath ? { filePath } : {}) };
    }
    case "edit":
    case "edit-diff":
    case "write": {
      const filePath = str("path") || str("filePath");
      return { name, args: rel(filePath), ...(filePath ? { filePath } : {}) };
    }
    case "grep":
    case "find": {
      const pattern = str("pattern");
      const path = rel(str("path") || str("filePath"));
      return { name, args: [pattern, path].filter(Boolean).join(" · ") };
    }
    case "ls": {
      return { name, args: rel(str("path")) };
    }
    default: {
      for (const v of Object.values(args)) {
        if (typeof v === "string" && v.trim()) {
          return { name, args: v.trim() };
        }
      }
      return { name, args: "" };
    }
  }
}

export function formatToolDuration(durationMs?: number): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return "";
  }
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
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

/** Concise single-line preview of a collapsed thinking trace. */
export function getThinkingPreview(text: string, maxChars = 72): string {
  if (!text) return "";
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";

  const cleaned = firstLine
    .replace(/^(?:>\s*)+/, "")
    .replace(/^#{1,6}\s+/, "")
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${sliceSafeUtf16(cleaned, maxChars - 1)}…`;
}
