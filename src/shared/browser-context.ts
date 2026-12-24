const SENSITIVE_QUERY_KEY =
  /^(?:(?:access|refresh|id|auth|oauth|session|csrf|xsrf|security|bearer|private|client|app|user|api|x[-_]amz[-_]security)[_-]?token|token|(?:client|app|api|shared|webhook|signing|private|consumer)[_-]?secret(?:[_-]?key)?|secret|(?:x[-_])?api[_-]?key|apikey|key|(?:access|private|signing)[_-]?key|auth|authorization|(?:oauth[_-])?code|password|passwd|pwd|pass|(?:x[-_](?:amz|goog)[-_])?signature|sig|jwt|(?:x[-_](?:amz|goog)[-_])?credentials?|session(?:[_-]?id|id)?|sid|phpsessid|jsessionid|_?csrf(?:[_-]?token)?|_?xsrf(?:[_-]?token)?)$/i;

function hasSensitiveHashParam(hash: string): boolean {
  if (!hash || !hash.includes("=")) return false;
  const paramRe = /(?:^|[#&?;])([^=&?;#]+)=/g;
  for (let match = paramRe.exec(hash); match !== null; match = paramRe.exec(hash)) {
    const rawKey = match[1] ?? "";
    let decodedKey = rawKey;
    try {
      decodedKey = decodeURIComponent(rawKey);
    } catch {
      // Test raw key if percent-encoding is malformed.
    }
    if (SENSITIVE_QUERY_KEY.test(decodedKey)) return true;
  }
  return false;
}

export const MAX_BROWSER_NAME_LENGTH = 64;
export const MAX_BROWSER_SELECTION_CHARS = 8_000;

export interface BrowserIdentityHints {
  userAgent?: string;
  userAgentData?: {
    brands?: ReadonlyArray<{ brand?: string; version?: string }>;
  } | null;
  hasBraveApi?: boolean;
  hasArdiaMarker?: boolean;
}

export interface NormalizedBrowserSelection {
  ranges: Array<{ text: string }>;
  truncated: boolean;
}

export function safeBrowserPageUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY.test(key)) url.searchParams.set(key, "[redacted]");
    }
    if (hasSensitiveHashParam(url.hash)) {
      url.hash = "#[redacted]";
    }
    return url.toString();
  } catch {
    return value
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/i, "$1")
      .replace(/[?#][\s\S]*$/, "")
      .replace(/([^&\s=]+)=([^&\s]*)/g, (full, key: string) =>
        SENSITIVE_QUERY_KEY.test(key) ? `${key}=[redacted]` : full,
      );
  }
}

export function normalizeBrowserNameOverride(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_BROWSER_NAME_LENGTH);
}

export function readRuntimeBrowserIdentityHints(): BrowserIdentityHints {
  const nav =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & {
          userAgentData?: {
            brands?: ReadonlyArray<{ brand?: string; version?: string }>;
          };
          brave?: unknown;
        })
      : undefined;
  const scope = globalThis as Record<string, unknown>;
  return {
    userAgent: typeof nav?.userAgent === "string" ? nav.userAgent : undefined,
    userAgentData: nav?.userAgentData ?? null,
    hasBraveApi: Boolean(nav?.brave),
    hasArdiaMarker: Boolean(scope.ardia || scope.__ardia__),
  };
}

export function detectBrowserName(hints?: BrowserIdentityHints): string {
  const resolved = hints ?? readRuntimeBrowserIdentityHints();
  const ua = resolved.userAgent ?? "";
  const brands = (resolved.userAgentData?.brands ?? [])
    .map((entry) => (typeof entry?.brand === "string" ? entry.brand.trim() : ""))
    .filter((brand) => brand.length > 0 && !/not[^a-z]*brand/i.test(brand));
  const brandList = brands.join(" | ");

  if (resolved.hasArdiaMarker || /\bardia\b/i.test(brandList) || /\bardia\b/i.test(ua)) {
    return "Ardia";
  }
  if (/\barc\b/i.test(brandList) || /\barc\b/i.test(ua)) return "Arc";
  if (resolved.hasBraveApi || /\bbrave\b/i.test(brandList) || /\bbrave\b/i.test(ua)) {
    return "Brave";
  }
  if (/microsoft edge/i.test(brandList) || /\bedg(?:a|ios|e)?\//i.test(ua)) return "Edge";
  if (/\bopera\b/i.test(brandList) || /\bopr\//i.test(ua)) return "Opera";
  if (/\bvivaldi\b/i.test(brandList) || /\bvivaldi\//i.test(ua)) return "Vivaldi";
  if (/\bdia\b/i.test(brandList) || /\bdia\//i.test(ua)) return "Dia";
  if (/\bcomet\b/i.test(brandList) || /\bcomet\//i.test(ua)) return "Comet";
  if (/\bfirefox\//i.test(ua)) return "Firefox";
  if (/\bsafari\//i.test(ua) && !/chrome|crios|chromium|edg|opr/i.test(ua)) return "Safari";
  if (/google chrome/i.test(brandList) || /\b(?:chrome|crios)\//i.test(ua)) return "Chrome";
  if (/\bchromium\b/i.test(brandList) || /\bchromium\//i.test(ua)) return "Chromium";
  if (/applewebkit/i.test(ua) || brands.length > 0) return "Chromium";
  return "Browser";
}

export function resolveBrowserName(
  override?: unknown,
  hints?: BrowserIdentityHints,
): string {
  return (
    normalizeBrowserNameOverride(override) ||
    detectBrowserName(hints ?? readRuntimeBrowserIdentityHints())
  );
}

export function normalizeBrowserSelectionRanges(
  rawRanges: ReadonlyArray<{ text?: unknown } | string> | null | undefined,
  maxChars: number = MAX_BROWSER_SELECTION_CHARS,
): NormalizedBrowserSelection {
  if (!Array.isArray(rawRanges) || rawRanges.length === 0 || maxChars <= 0) {
    return { ranges: [], truncated: false };
  }
  const ranges: Array<{ text: string }> = [];
  let remaining = maxChars;
  let truncated = false;

  for (const item of rawRanges) {
    const raw =
      typeof item === "string"
        ? item
        : item && typeof item === "object" && typeof item.text === "string"
          ? item.text
          : "";
    if (raw.trim().length === 0) continue;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    if (raw.length > remaining) {
      ranges.push({ text: raw.slice(0, remaining) });
      truncated = true;
      remaining = 0;
      break;
    }
    ranges.push({ text: raw });
    remaining -= raw.length;
  }

  return { ranges, truncated };
}

export function joinBrowserSelectionText(
  ranges: ReadonlyArray<{ text: string }>,
): string {
  return ranges.map((range) => range.text).join("\n\n");
}

export function selectionKeyOf(selection: NormalizedBrowserSelection): string {
  return `${selection.truncated ? "1" : "0"}:${joinBrowserSelectionText(selection.ranges)}`;
}

/**
 * Self-contained helper injected via chrome.scripting.executeScript and reused
 * by the content script. Must not reference any outer module bindings.
 * Early-truncates at maxChars + 1 so callers can detect truncation without
 * copying megabytes of selected DOM text across IPC.
 */
export function readPageSelection(maxChars = 8_000): Array<{ text: string }> {
  try {
    const limit = Math.max(1, maxChars) + 1;
    let remaining = limit;
    const ranges: Array<{ text: string }> = [];

    const pushText = (raw: string): void => {
      if (!raw || raw.trim().length === 0 || remaining <= 0) return;
      const chunk = raw.length > remaining ? raw.slice(0, remaining) : raw;
      ranges.push({ text: chunk });
      remaining -= chunk.length;
    };

    const selection = window.getSelection?.();
    if (selection && typeof selection.rangeCount === "number" && selection.rangeCount > 0) {
      for (let index = 0; index < selection.rangeCount && remaining > 0; index += 1) {
        pushText(selection.getRangeAt(index).toString());
      }
    }
    if (ranges.length === 0 && selection && typeof selection.toString === "function") {
      pushText(selection.toString());
    }
    if (ranges.length === 0 && typeof document !== "undefined") {
      const active = document.activeElement as {
        tagName?: string;
        type?: string;
        value?: unknown;
        selectionStart?: unknown;
        selectionEnd?: unknown;
      } | null;
      const tag = active?.tagName?.toUpperCase();
      const inputType =
        typeof active?.type === "string" ? active.type.toLowerCase() : "";
      if (
        (tag === "TEXTAREA" || (tag === "INPUT" && inputType !== "password")) &&
        typeof active?.value === "string" &&
        typeof active?.selectionStart === "number" &&
        typeof active?.selectionEnd === "number" &&
        active.selectionEnd > active.selectionStart
      ) {
        const end = Math.min(active.selectionEnd, active.selectionStart + limit);
        pushText(active.value.slice(active.selectionStart, end));
      }
    }
    return ranges;
  } catch {
    return [];
  }
}
