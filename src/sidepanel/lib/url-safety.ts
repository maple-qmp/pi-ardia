// URL safety helpers for Markdown links/images and active-tab favicons.

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?!svg\+xml(?:[;,]|$))[a-z0-9.+-]+(?:;[a-z0-9.+-]+=[a-z0-9.+-]+)*(?:;base64)?,/i;

/** Returns a normalized URL string only for `http:` / `https:` URLs. */
export function sanitizeMarkdownHttpUrl(raw?: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export type ClassifiedMarkdownImage =
  | { kind: "https"; href: string; host: string }
  | { kind: "http"; href: string; host: string }
  | { kind: "blocked" };

/** Classifies a Markdown image URL strictly by protocol (`https:`, `http:`, or blocked). */
export function classifyMarkdownImageUrl(raw?: string): ClassifiedMarkdownImage {
  if (typeof raw !== "string") return { kind: "blocked" };
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "blocked" };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") {
      return { kind: "https", href: parsed.href, host: parsed.host };
    }
    if (parsed.protocol === "http:") {
      return { kind: "http", href: parsed.href, host: parsed.host };
    }
    return { kind: "blocked" };
  } catch {
    return { kind: "blocked" };
  }
}

/**
 * Allows only `https:` favicons or non-SVG `data:image/*` raster URIs,
 * aligned with manifest CSP `img-src 'self' data: https:`.
 */
export function isSafeFaviconUrl(url?: string): url is string {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "data:") {
    if (trimmed.toLowerCase().startsWith("data:image/svg+xml")) return false;
    return SAFE_DATA_IMAGE_RE.test(trimmed);
  }
  return false;
}
