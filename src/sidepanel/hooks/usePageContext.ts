import { useEffect, useState } from "react";
import {
  type BrowserPageContext,
  type IdeEvent,
  PANEL_PORT_NAME,
} from "../../shared/protocol.ts";
import {
  type ChromeRuntimeLike,
  type ChromeRuntimePort,
  type ChromeWindowsLike,
  getChromeRuntime,
  getChromeWindows,
} from "../lib/chrome.ts";

const INITIAL_RECONNECT_DELAY_MS = 250;
const MAX_RECONNECT_DELAY_MS = 2_000;

export interface PageContextPortDeps {
  runtime: ChromeRuntimeLike | null;
  windows: ChromeWindowsLike | null;
  onContext: (context: BrowserPageContext | null) => void;
  addWindowListener?: (type: string, listener: () => void) => void;
  removeWindowListener?: (type: string, listener: () => void) => void;
  addDocumentListener?: (type: string, listener: () => void) => void;
  removeDocumentListener?: (type: string, listener: () => void) => void;
  isDocumentVisible?: () => boolean;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
}

export function isExtensionContextInvalidated(message?: string): boolean {
  return typeof message === "string" && /extension context invalidated/i.test(message);
}

export function resolveNormalWindowId(
  win: { id?: number; type?: string } | null | undefined,
): number | undefined {
  if (!win || typeof win.id !== "number" || !Number.isInteger(win.id) || win.id < 0) {
    return undefined;
  }
  if (typeof win.type === "string" && win.type.length > 0 && win.type !== "normal") {
    return undefined;
  }
  return win.id;
}

export function connectPageContextPort(deps: PageContextPortDeps): {
  dispose: () => void;
} {
  const { runtime, windows, onContext } = deps;
  if (!runtime?.connect) {
    return { dispose: () => {} };
  }

  const addWin =
    deps.addWindowListener ??
    ((type, fn) => {
      if (typeof window !== "undefined") window.addEventListener(type, fn);
    });
  const removeWin =
    deps.removeWindowListener ??
    ((type, fn) => {
      if (typeof window !== "undefined") window.removeEventListener(type, fn);
    });
  const addDoc =
    deps.addDocumentListener ??
    ((type, fn) => {
      if (typeof document !== "undefined") document.addEventListener(type, fn);
    });
  const removeDoc =
    deps.removeDocumentListener ??
    ((type, fn) => {
      if (typeof document !== "undefined") document.removeEventListener(type, fn);
    });
  const isVisible =
    deps.isDocumentVisible ??
    (() => typeof document === "undefined" || document.visibilityState === "visible");
  const setTimer = deps.setTimer ?? setTimeout;
  const clearTimer = deps.clearTimer ?? clearTimeout;
  const initialDelay = deps.initialReconnectDelayMs ?? INITIAL_RECONNECT_DELAY_MS;
  const maxDelay = deps.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS;

  let disposed = false;
  let port: ChromeRuntimePort | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectDelay = initialDelay;
  let cachedWindowId: number | undefined;

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const cleanupPort = (target: ChromeRuntimePort | null) => {
    if (!target) return;
    try {
      target.onMessage.removeListener(onMessage);
      target.onDisconnect.removeListener(onDisconnect);
      target.disconnect();
    } catch {
      // Already disconnected.
    }
  };

  const postSafely = (target: ChromeRuntimePort, message: unknown): boolean => {
    try {
      target.postMessage(message);
      return true;
    } catch {
      return false;
    }
  };

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer !== null) return;
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, maxDelay);
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const announce = (target: ChromeRuntimePort, type: "panel_ready" | "panel_refresh") => {
    const sendWithId = (windowId?: number) => {
      if (disposed || port !== target) return;
      const payload =
        windowId !== undefined ? { type, windowId } : { type };
      if (!postSafely(target, payload)) {
        port = null;
        cleanupPort(target);
        scheduleReconnect();
      }
    };

    if (windows?.getCurrent) {
      void windows
        .getCurrent()
        .then((win) => {
          const validId = resolveNormalWindowId(win);
          cachedWindowId = validId;
          sendWithId(validId);
        })
        .catch(() => {
          sendWithId(cachedWindowId);
        });
    } else {
      sendWithId(cachedWindowId);
    }
  };

  const onMessage = (raw: unknown) => {
    if (disposed || !raw || typeof raw !== "object") return;
    reconnectDelay = initialDelay;
    const evt = raw as IdeEvent;
    if (evt.type === "browser_context_changed" && evt.context) {
      onContext(evt.context);
    } else if (evt.type === "browser_context_cleared") {
      onContext(null);
    }
  };

  const onDisconnect = () => {
    if (disposed) return;
    const prev = port;
    port = null;
    if (prev) {
      try {
        prev.onMessage.removeListener(onMessage);
        prev.onDisconnect.removeListener(onDisconnect);
      } catch {
        // Ignore cleanup errors.
      }
    }
    if (isExtensionContextInvalidated(runtime.lastError?.message)) {
      disposed = true;
      clearReconnectTimer();
      return;
    }
    scheduleReconnect();
  };

  const connect = () => {
    if (disposed || port) return;
    try {
      const next = runtime.connect!({ name: PANEL_PORT_NAME });
      port = next;
      reconnectDelay = initialDelay;
      next.onMessage.addListener(onMessage);
      next.onDisconnect.addListener(onDisconnect);
      announce(next, "panel_ready");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isExtensionContextInvalidated(message)) {
        disposed = true;
        clearReconnectTimer();
        return;
      }
      scheduleReconnect();
    }
  };

  const requestRefresh = () => {
    if (disposed) return;
    if (port) {
      announce(port, "panel_refresh");
    } else {
      clearReconnectTimer();
      reconnectDelay = initialDelay;
      connect();
    }
  };

  const handleFocus = () => {
    requestRefresh();
  };

  const handleVisibilityChange = () => {
    if (isVisible()) requestRefresh();
  };

  addWin("focus", handleFocus);
  addDoc("visibilitychange", handleVisibilityChange);
  connect();

  return {
    dispose: () => {
      disposed = true;
      clearReconnectTimer();
      removeWin("focus", handleFocus);
      removeDoc("visibilitychange", handleVisibilityChange);
      const current = port;
      port = null;
      cleanupPort(current);
    },
  };
}

export function usePageContext(): BrowserPageContext | null {
  const [context, setContext] = useState<BrowserPageContext | null>(null);

  useEffect(() => {
    const connection = connectPageContextPort({
      runtime: getChromeRuntime(),
      windows: getChromeWindows(),
      onContext: setContext,
    });
    return () => {
      connection.dispose();
    };
  }, []);

  return context;
}
