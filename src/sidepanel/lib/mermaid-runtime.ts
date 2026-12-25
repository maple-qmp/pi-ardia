export type ResolvedTheme = "light" | "dark";

export interface SvgDimensions {
  width: number;
  height: number;
}

type MermaidApi = typeof import("mermaid").default;

const MAX_CACHE_ENTRIES = 50;

let mermaidLoader: Promise<MermaidApi> | null = null;
let renderQueue: Promise<void> = Promise.resolve();
let renderSeq = 0;

const svgCache = new Map<string, string>();

function makeCacheKey(code: string, theme: ResolvedTheme): string {
  return `${theme}\0${code}`;
}

function getCachedSvg(key: string): string | undefined {
  const hit = svgCache.get(key);
  if (hit === undefined) return undefined;
  // Refresh LRU order.
  svgCache.delete(key);
  svgCache.set(key, hit);
  return hit;
}

function setCachedSvg(key: string, svg: string): void {
  if (svgCache.has(key)) {
    svgCache.delete(key);
  } else if (svgCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) {
      svgCache.delete(oldest);
    }
  }
  svgCache.set(key, svg);
}

export function clearMermaidCacheForTests(): void {
  svgCache.clear();
}

export function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidLoader) {
    mermaidLoader = import("mermaid")
      .then((mod) => mod.default)
      .catch((error) => {
        // Reset on failure so subsequent attempts can retry cleanly.
        mermaidLoader = null;
        throw error;
      });
  }
  return mermaidLoader;
}

function cleanupMermaidTempNodes(id: string): void {
  if (typeof document === "undefined") return;
  for (const candidateId of [id, `d${id}`]) {
    const el = document.getElementById(candidateId);
    if (el) {
      el.remove();
    }
  }
}

export function normalizeMermaidError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error ?? "Unknown Mermaid render error");
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "Unknown Mermaid render error";
  return collapsed.length > 240 ? `${collapsed.slice(0, 237)}...` : collapsed;
}

export function parseSvgDimensions(svg: string): SvgDimensions | null {
  const openTagMatch = /<svg\b[^>]*>/i.exec(svg);
  if (!openTagMatch) return null;
  const tag = openTagMatch[0];

  const viewBoxMatch = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(tag);
  if (viewBoxMatch?.[1]) {
    const parts = viewBoxMatch[1]
      .trim()
      .split(/[\s,]+/)
      .map((n) => Number.parseFloat(n));
    if (
      parts.length === 4 &&
      parts.every((n) => Number.isFinite(n)) &&
      parts[2]! > 0 &&
      parts[3]! > 0
    ) {
      return { width: parts[2]!, height: parts[3]! };
    }
  }

  const widthMatch = /\bwidth\s*=\s*["']([0-9.]+)(?:px)?["']/i.exec(tag);
  const heightMatch = /\bheight\s*=\s*["']([0-9.]+)(?:px)?["']/i.exec(tag);
  if (widthMatch?.[1] && heightMatch?.[1]) {
    const width = Number.parseFloat(widthMatch[1]);
    const height = Number.parseFloat(heightMatch[1]);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height };
    }
  }

  return null;
}

export async function renderMermaidSvg(
  code: string,
  theme: ResolvedTheme,
): Promise<string> {
  const trimmedCode = code.trim();
  if (!trimmedCode) {
    throw new Error("Empty Mermaid diagram");
  }

  const cacheKey = makeCacheKey(trimmedCode, theme);
  const cached = getCachedSvg(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const run = async (): Promise<string> => {
    const rechecked = getCachedSvg(cacheKey);
    if (rechecked !== undefined) {
      return rechecked;
    }

    const mermaid = await loadMermaid();
    const id = `pi-mermaid-${++renderSeq}`;

    const noMaxWidth = { useMaxWidth: false };
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      theme: theme === "dark" ? "dark" : "default",
      flowchart: noMaxWidth,
      sequence: noMaxWidth,
      gantt: noMaxWidth,
      journey: noMaxWidth,
      timeline: noMaxWidth,
      class: noMaxWidth,
      state: noMaxWidth,
      er: noMaxWidth,
      pie: noMaxWidth,
      quadrantChart: noMaxWidth,
      xyChart: noMaxWidth,
      requirement: noMaxWidth,
      architecture: noMaxWidth,
      mindmap: noMaxWidth,
      gitGraph: noMaxWidth,
      c4: noMaxWidth,
      sankey: noMaxWidth,
      packet: noMaxWidth,
      block: noMaxWidth,
      kanban: noMaxWidth,
      radar: noMaxWidth,
      venn: noMaxWidth,
      fontFamily:
        'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif',
    });

    try {
      const result = await mermaid.render(id, trimmedCode);
      setCachedSvg(cacheKey, result.svg);
      return result.svg;
    } finally {
      cleanupMermaidTempNodes(id);
    }
  };

  // Serialize calls because mermaid.initialize() mutates global config state.
  const pending = renderQueue.then(run, run);
  renderQueue = pending.then(
    () => undefined,
    () => undefined,
  );
  return pending;
}
