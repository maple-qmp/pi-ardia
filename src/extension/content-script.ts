// Content script with selectionKey deduplication and early truncation (POLA-118).

import {
  MAX_BROWSER_SELECTION_CHARS,
  normalizeBrowserSelectionRanges,
  readPageSelection,
  selectionKeyOf,
} from "../shared/browser-context.ts";
import { randomId } from "../shared/random-id.ts";

export interface ContentScriptDeps {
  documentId?: string;
  debounceMs?: number;
  readSelection?: (maxChars: number) => Array<{ text: string }>;
  sendMessage?: (message: unknown) => Promise<unknown>;
  addDocumentListener?: (type: string, listener: () => void, options?: AddEventListenerOptions) => void;
  removeDocumentListener?: (type: string, listener: () => void) => void;
  addWindowListener?: (type: string, listener: () => void, options?: AddEventListenerOptions) => void;
  removeWindowListener?: (type: string, listener: () => void) => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface ContentScriptHandle {
  publishSelection: () => boolean;
  scheduleSelection: () => void;
  dispose: () => void;
}

export function createContentScript(deps: ContentScriptDeps = {}): ContentScriptHandle {
  const documentId = deps.documentId ?? randomId();
  const debounceMs = deps.debounceMs ?? 80;
  const readSelection = deps.readSelection ?? readPageSelection;
  const sendMessage =
    deps.sendMessage ??
    ((message: unknown) => {
      try {
        const runtime = (
          globalThis as unknown as {
            chrome?: { runtime?: { sendMessage?: (msg: unknown) => Promise<unknown> } };
          }
        ).chrome?.runtime;
        return Promise.resolve(runtime?.sendMessage?.(message)).catch(() => undefined);
      } catch {
        return Promise.resolve(undefined);
      }
    });
  const addDoc =
    deps.addDocumentListener ??
    ((type, listener, opts) => document.addEventListener(type, listener, opts));
  const removeDoc =
    deps.removeDocumentListener ??
    ((type, listener) => document.removeEventListener(type, listener));
  const addWin =
    deps.addWindowListener ??
    ((type, listener, opts) => window.addEventListener(type, listener, opts));
  const removeWin =
    deps.removeWindowListener ??
    ((type, listener) => window.removeEventListener(type, listener));
  const setTimer = deps.setTimer ?? setTimeout;
  const clearTimer = deps.clearTimer ?? clearTimeout;

  let selectionTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSelectionKey: string | null = null;

  const publishSelection = (): boolean => {
    const normalized = normalizeBrowserSelectionRanges(
      readSelection(MAX_BROWSER_SELECTION_CHARS),
      MAX_BROWSER_SELECTION_CHARS,
    );
    const key = selectionKeyOf(normalized);
    if (key === lastSelectionKey) {
      return false;
    }
    lastSelectionKey = key;
    void sendMessage({
      type: "page_selection",
      documentId,
      ranges: normalized.ranges,
      truncated: normalized.truncated,
    });
    return true;
  };

  const scheduleSelection = (): void => {
    if (selectionTimer !== undefined) clearTimer(selectionTimer);
    selectionTimer = setTimer(() => {
      selectionTimer = undefined;
      publishSelection();
    }, debounceMs);
  };

  const handlePageShow = (): void => {
    publishSelection();
  };

  addDoc("selectionchange", scheduleSelection, { passive: true });
  addDoc("mouseup", scheduleSelection, { passive: true });
  addDoc("keyup", scheduleSelection, { passive: true });
  addWin("pageshow", handlePageShow, { passive: true });
  publishSelection();

  return {
    publishSelection,
    scheduleSelection,
    dispose: () => {
      if (selectionTimer !== undefined) {
        clearTimer(selectionTimer);
        selectionTimer = undefined;
      }
      removeDoc("selectionchange", scheduleSelection);
      removeDoc("mouseup", scheduleSelection);
      removeDoc("keyup", scheduleSelection);
      removeWin("pageshow", handlePageShow);
    },
  };
}

const contentScope = globalThis as typeof globalThis & {
  __piArdiaContentScriptCleanup?: () => void;
  chrome?: { runtime?: { sendMessage?: (msg: unknown) => Promise<unknown> } };
};

if (
  typeof document !== "undefined" &&
  typeof window !== "undefined" &&
  typeof contentScope.chrome?.runtime?.sendMessage === "function"
) {
  try {
    contentScope.__piArdiaContentScriptCleanup?.();
  } catch {
    // Ignore stale extension context cleanup error.
  }
  const instance = createContentScript();
  contentScope.__piArdiaContentScriptCleanup = instance.dispose;
}
