import type { ResolvedTheme } from "./mermaid-runtime.ts";

export interface MarkdownPosition {
  start?: { line?: number; column?: number; offset?: number };
  end?: { line?: number; column?: number; offset?: number };
}

export function isMermaidLanguage(language: string): boolean {
  return language.trim().toLowerCase() === "mermaid";
}

function extractNodeSlice(markdown: string, position?: MarkdownPosition): string | null {
  if (!position) return null;

  const startOffset = position.start?.offset;
  const endOffset = position.end?.offset;
  if (
    typeof startOffset === "number" &&
    typeof endOffset === "number" &&
    startOffset >= 0 &&
    endOffset >= startOffset &&
    endOffset <= markdown.length
  ) {
    return markdown.slice(startOffset, endOffset);
  }

  const startLine = position.start?.line;
  const endLine = position.end?.line;
  if (
    typeof startLine === "number" &&
    typeof endLine === "number" &&
    startLine >= 1 &&
    endLine >= startLine
  ) {
    const lines = markdown.split("\n");
    if (startLine <= lines.length) {
      return lines.slice(startLine - 1, Math.min(endLine, lines.length)).join("\n");
    }
  }

  return null;
}

/**
 * Determines whether a fenced Markdown code block has an explicit closing fence.
 * Used during streaming to avoid invoking Mermaid on incomplete diagrams.
 */
export function isFencedCodeBlockClosed(
  markdown: string,
  position?: MarkdownPosition,
): boolean {
  const slice = extractNodeSlice(markdown, position);
  if (slice === null) return false;

  const endsWithNewline = slice.endsWith("\n");
  const lines = slice.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (endsWithNewline && lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (lines.length < 2) return false;

  const openLine = lines[0] ?? "";
  const openMatch = /^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})/.exec(openLine);
  if (!openMatch?.[1]) {
    // Not a fenced code block (e.g., indented code block).
    return true;
  }

  const fenceToken = openMatch[1];
  const fenceChar = fenceToken[0]!;
  const openLen = fenceToken.length;
  const closeRe = new RegExp(`^[ \\t]*(?:>[ \\t]*)*\\${fenceChar}{${openLen},}[ \\t]*$`);
  const lastLine = lines[lines.length - 1] ?? "";
  return closeRe.test(lastLine);
}

export type MermaidBlockPhase =
  | "streaming"
  | "unclosed"
  | "rendering"
  | "rendered"
  | "error";
export type MermaidViewMode = "diagram" | "source";
export type MermaidZoomMode = "fit" | "manual";

export const MERMAID_ZOOM_MIN = 0.25;
export const MERMAID_ZOOM_MAX = 3;
export const MERMAID_ZOOM_STEP = 0.25;

export interface MermaidBlockState {
  phase: MermaidBlockPhase;
  viewMode: MermaidViewMode;
  svg: string | null;
  errorMessage: string | null;
  zoomOpen: boolean;
  zoomMode: MermaidZoomMode;
  zoomScale: number;
}

export type MermaidBlockAction =
  | { type: "fence_unclosed"; streaming?: boolean }
  | { type: "render_start" }
  | { type: "render_success"; svg: string }
  | { type: "render_error"; errorMessage: string }
  | { type: "set_view_mode"; viewMode: MermaidViewMode }
  | { type: "open_zoom" }
  | { type: "close_zoom" }
  | { type: "zoom_in"; baseScale?: number }
  | { type: "zoom_out"; baseScale?: number }
  | { type: "zoom_reset" }
  | { type: "zoom_fit" };

function clampZoom(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Math.min(MERMAID_ZOOM_MAX, Math.max(MERMAID_ZOOM_MIN, rounded));
}

export function createInitialMermaidState(
  isClosed: boolean,
  streaming = false,
): MermaidBlockState {
  return {
    phase: isClosed ? "rendering" : streaming ? "streaming" : "unclosed",
    viewMode: "diagram",
    svg: null,
    errorMessage: null,
    zoomOpen: false,
    zoomMode: "fit",
    zoomScale: 1,
  };
}

export function mermaidBlockReducer(
  state: MermaidBlockState,
  action: MermaidBlockAction,
): MermaidBlockState {
  switch (action.type) {
    case "fence_unclosed":
      return {
        ...state,
        phase: action.streaming ? "streaming" : "unclosed",
        svg: null,
        errorMessage: null,
        zoomOpen: false,
      };
    case "render_start":
      return {
        ...state,
        phase: "rendering",
        errorMessage: null,
      };
    case "render_success":
      return {
        ...state,
        phase: "rendered",
        svg: action.svg,
        viewMode: state.svg === null ? "diagram" : state.viewMode,
        errorMessage: null,
      };
    case "render_error":
      return {
        ...state,
        phase: "error",
        svg: null,
        errorMessage: action.errorMessage,
        zoomOpen: false,
        viewMode: "source",
      };
    case "set_view_mode":
      if (action.viewMode === "diagram" && !state.svg) {
        return state;
      }
      return {
        ...state,
        viewMode: action.viewMode,
      };
    case "open_zoom":
      if (state.phase !== "rendered" || !state.svg) {
        return state;
      }
      return {
        ...state,
        zoomOpen: true,
        zoomMode: "fit",
        zoomScale: 1,
      };
    case "close_zoom":
      return {
        ...state,
        zoomOpen: false,
      };
    case "zoom_in": {
      const nextScale =
        state.zoomMode === "fit" &&
        typeof action.baseScale === "number" &&
        Number.isFinite(action.baseScale)
          ? clampZoom(
              Math.ceil((action.baseScale + 0.01) / MERMAID_ZOOM_STEP) * MERMAID_ZOOM_STEP,
            )
          : clampZoom(state.zoomScale + MERMAID_ZOOM_STEP);
      return {
        ...state,
        zoomMode: "manual",
        zoomScale: nextScale,
      };
    }
    case "zoom_out": {
      const nextScale =
        state.zoomMode === "fit" &&
        typeof action.baseScale === "number" &&
        Number.isFinite(action.baseScale)
          ? clampZoom(
              Math.floor((action.baseScale - 0.01) / MERMAID_ZOOM_STEP) * MERMAID_ZOOM_STEP,
            )
          : clampZoom(state.zoomScale - MERMAID_ZOOM_STEP);
      return {
        ...state,
        zoomMode: "manual",
        zoomScale: nextScale,
      };
    }
    case "zoom_reset":
      return {
        ...state,
        zoomMode: "manual",
        zoomScale: 1,
      };
    case "zoom_fit":
      return {
        ...state,
        zoomMode: "fit",
        zoomScale: 1,
      };
    default:
      return state;
  }
}

export type MermaidRenderFn = (code: string, theme: ResolvedTheme) => Promise<string>;

export interface MermaidSyncInput {
  code: string;
  isClosed: boolean;
  streaming?: boolean;
  theme: ResolvedTheme;
}

export interface MermaidLifecycleController {
  sync: (input: MermaidSyncInput) => Promise<void>;
  dispose: () => void;
}

function normalizeLifecycleError(error: unknown): string {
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

/**
 * Coordinates streaming unclosed-fence gating, deduplicated re-renders on theme/code
 * changes, stale async result cancellation, and clean error fallback.
 */
export function createMermaidLifecycleRunner(
  renderFn: MermaidRenderFn,
  dispatch: (action: MermaidBlockAction) => void,
): MermaidLifecycleController {
  let seq = 0;
  let lastSucceededKey: string | null = null;
  let disposed = false;

  return {
    async sync({ code, isClosed, streaming = false, theme }: MermaidSyncInput): Promise<void> {
      if (disposed) return;

      if (!isClosed) {
        seq += 1;
        lastSucceededKey = null;
        dispatch({ type: "fence_unclosed", streaming: Boolean(streaming) });
        return;
      }

      const trimmedCode = code.trim();
      const key = `${theme}\0${trimmedCode}`;
      if (lastSucceededKey === key) {
        return;
      }

      const mySeq = ++seq;
      dispatch({ type: "render_start" });

      try {
        const svg = await renderFn(trimmedCode, theme);
        if (disposed || mySeq !== seq) return;
        lastSucceededKey = key;
        dispatch({ type: "render_success", svg });
      } catch (error) {
        if (disposed || mySeq !== seq) return;
        lastSucceededKey = null;
        dispatch({
          type: "render_error",
          errorMessage: normalizeLifecycleError(error),
        });
      }
    },
    dispose(): void {
      disposed = true;
      seq += 1;
    },
  };
}
