// MV3 Service Worker for pi-ardia with POLA-118 optimizations:
// 1. Short-circuit publishTab/publishActiveTab when ports.size === 0.
// 2. Cache empty selection captures so tabs are not re-probed unnecessarily.
// 3. Debounce tabs.onUpdated by 100ms per tab.
// 4. Shallow-compare url + title + selectionKey before posting to panels.

import {
  MAX_BROWSER_SELECTION_CHARS,
  type NormalizedBrowserSelection,
  normalizeBrowserSelectionRanges,
  readPageSelection,
  safeBrowserPageUrl,
  selectionKeyOf,
} from "../shared/browser-context.ts";
import { type BrowserPageContext, PANEL_PORT_NAME } from "../shared/protocol.ts";

export { PANEL_PORT_NAME };
export const TAB_UPDATE_DEBOUNCE_MS = 100;
export const SIDEPANEL_PATH = "sidepanel.html";

export interface ChromeTabLike {
  id?: number;
  windowId?: number;
  active?: boolean;
  url?: string;
  title?: string;
  favIconUrl?: string;
}

export interface ChromePortLike {
  name: string;
  postMessage(message: unknown): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
}

export interface ChromeSidePanelOptions {
  tabId?: number;
  path?: string;
  enabled?: boolean;
}

export interface ChromeApiLike {
  runtime: {
    onConnect: { addListener(listener: (port: ChromePortLike) => void): void };
    onMessage: {
      addListener(
        listener: (
          message: unknown,
          sender: { tab?: ChromeTabLike },
        ) => void,
      ): void;
    };
    onInstalled?: { addListener(listener: () => void): void };
    onStartup?: { addListener(listener: () => void): void };
  };
  action?: {
    onClicked: { addListener(listener: (tab: ChromeTabLike) => void): void };
  };
  sidePanel?: {
    setPanelBehavior?: (opts: { openPanelOnActionClick: boolean }) => Promise<void>;
    setOptions?: (opts: ChromeSidePanelOptions) => Promise<void>;
    open?: (opts: { tabId?: number; windowId?: number }) => Promise<void>;
    close?: (opts: { tabId?: number; windowId?: number }) => Promise<void>;
  };
  tabs: {
    get(tabId: number): Promise<ChromeTabLike>;
    query(queryInfo: {
      active: boolean;
      windowId?: number;
      currentWindow?: boolean;
      lastFocusedWindow?: boolean;
    }): Promise<ChromeTabLike[]>;
    onCreated?: {
      addListener(listener: (tab: ChromeTabLike) => void): void;
    };
    onActivated: {
      addListener(listener: (info: { tabId: number; windowId?: number }) => void): void;
    };
    onUpdated: {
      addListener(
        listener: (
          tabId: number,
          changeInfo: { url?: string; title?: string; favIconUrl?: string; status?: string },
          tab: ChromeTabLike,
        ) => void,
      ): void;
    };
    onRemoved: {
      addListener(listener: (tabId: number, info: { windowId?: number }) => void): void;
    };
  };
  windows?: {
    onFocusChanged: { addListener(listener: (windowId: number) => void): void };
    onRemoved?: { addListener(listener: (windowId: number) => void): void };
  };
  scripting: {
    executeScript(injection: {
      target: { tabId: number };
      files?: string[];
      func?: (...args: never[]) => unknown;
      args?: unknown[];
    }): Promise<Array<{ result?: unknown }>>;
  };
}

interface CachedSelection {
  ranges: Array<{ text: string }>;
  selectionTruncated?: boolean;
  documentId?: string;
}

function isWebPage(url: string | undefined): boolean {
  if (!url) return false;
  return url.startsWith("http://") || url.startsWith("https://");
}

function normalizeWindowId(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : undefined;
}

export interface ServiceWorkerOptions {
  panelPortName?: string;
  debounceMs?: number;
}

export interface PublishTabOptions {
  refreshSelection?: boolean;
}

export function createServiceWorker(
  chromeApi: ChromeApiLike,
  options: ServiceWorkerOptions = {},
) {
  const panelPortName = options.panelPortName ?? PANEL_PORT_NAME;
  const debounceMs = options.debounceMs ?? TAB_UPDATE_DEBOUNCE_MS;

  const ports = new Map<ChromePortLike, number | undefined>();
  const portTabIds = new Map<ChromePortLike, number>();
  const openPanelTabs = new Set<number>();
  const selections = new Map<number, CachedSelection>();
  const selectionVersion = new Map<number, number>();
  const injectedTabs = new Set<number>();
  const activeTabsByWindow = new Map<number, number>();
  const lastPublishedByPort = new Map<ChromePortLike, string>();
  const updateTimers = new Map<number, ReturnType<typeof setTimeout>>();

  const hasPanelForWindow = (windowId?: number): boolean => {
    if (ports.size === 0) return false;
    if (windowId === undefined) return true;
    for (const portWindowId of ports.values()) {
      if (portWindowId === undefined || portWindowId === windowId) return true;
    }
    return false;
  };

  const postWithDedup = (
    message: unknown,
    dedupKey: string,
    windowId?: number,
    force = false,
  ): void => {
    for (const [port, portWindowId] of ports) {
      if (
        windowId !== undefined &&
        portWindowId !== undefined &&
        portWindowId !== windowId
      ) {
        continue;
      }
      if (!force && lastPublishedByPort.get(port) === dedupKey) {
        continue;
      }
      try {
        port.postMessage(message);
        lastPublishedByPort.set(port, dedupKey);
      } catch {
        ports.delete(port);
        lastPublishedByPort.delete(port);
      }
    }
  };

  const clearUpdateTimer = (tabId: number): void => {
    const timer = updateTimers.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      updateTimers.delete(tabId);
    }
  };

  const ensureContentScript = async (tab: ChromeTabLike): Promise<void> => {
    if (tab.id === undefined || !isWebPage(tab.url) || injectedTabs.has(tab.id)) return;
    injectedTabs.add(tab.id);
    try {
      await chromeApi.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content-script.js"],
      });
    } catch {
      injectedTabs.delete(tab.id);
    }
  };

  const captureTabSelection = async (
    tab: ChromeTabLike,
  ): Promise<NormalizedBrowserSelection | null> => {
    if (tab.id === undefined || !isWebPage(tab.url)) return null;
    try {
      const [execution] = await chromeApi.scripting.executeScript({
        target: { tabId: tab.id },
        func: readPageSelection as (...args: never[]) => unknown,
        args: [MAX_BROWSER_SELECTION_CHARS],
      });
      if (!Array.isArray(execution?.result)) return null;
      return normalizeBrowserSelectionRanges(execution.result);
    } catch {
      return null;
    }
  };

  const contextForTab = (
    tab: ChromeTabLike,
  ): { context: BrowserPageContext; shallowKey: string } | null => {
    if (tab.id === undefined || !tab.url) return null;
    const selection = selections.get(tab.id);
    const url = safeBrowserPageUrl(tab.url);
    let title = tab.title?.trim() || "";
    if (!title) {
      try {
        title = new URL(tab.url).hostname || tab.url;
      } catch {
        title = tab.url;
      }
    }
    const ranges = selection?.ranges ?? [];
    const selKey = selectionKeyOf({
      ranges,
      truncated: Boolean(selection?.selectionTruncated),
    });
    const context: BrowserPageContext = {
      url,
      title,
      ...(tab.favIconUrl ? { faviconUrl: tab.favIconUrl } : {}),
      ranges,
      ...(selection?.selectionTruncated ? { selectionTruncated: true } : {}),
      ...(selection?.documentId ? { documentId: selection.documentId } : {}),
      ...(!isWebPage(tab.url) ? { restricted: true } : {}),
    };
    return {
      context,
      shallowKey: `${url}\0${title}\0${tab.favIconUrl ?? ""}\0${selKey}`,
    };
  };

  const publishTab = async (
    tabId: number,
    windowId?: number,
    force = false,
    publishOptions: PublishTabOptions = {},
  ): Promise<void> => {
    clearUpdateTimer(tabId);
    // Optimization: skip all tab/scripting work when no side panel port is open.
    if (ports.size === 0 || !hasPanelForWindow(windowId)) return;

    let targetWindowId = normalizeWindowId(windowId);
    try {
      const tab = await chromeApi.tabs.get(tabId);
      const tabWindowId = normalizeWindowId(tab.windowId);
      if (tabWindowId !== undefined) {
        targetWindowId = tabWindowId;
        activeTabsByWindow.set(tabWindowId, tabId);
      }
      if (!hasPanelForWindow(targetWindowId)) return;

      await ensureContentScript(tab);
      const shouldCaptureSelection =
        tab.id !== undefined &&
        isWebPage(tab.url) &&
        (!selections.has(tab.id) || publishOptions.refreshSelection === true);
      if (shouldCaptureSelection && tab.id !== undefined) {
        const versionBefore = selectionVersion.get(tab.id) ?? 0;
        const captured = await captureTabSelection(tab);
        const versionAfter = selectionVersion.get(tab.id) ?? 0;
        if (
          versionAfter === versionBefore &&
          (captured !== null || !selections.has(tab.id))
        ) {
          selections.set(tab.id, {
            ranges: captured?.ranges ?? [],
            ...(captured?.truncated ? { selectionTruncated: true } : {}),
          });
        }
      }

      const built = contextForTab(tab);
      if (!built) {
        postWithDedup(
          { type: "browser_context_cleared", reason: "no-active-page" },
          "__cleared__:no-active-page",
          targetWindowId,
          force,
        );
        return;
      }

      postWithDedup(
        { type: "browser_context_changed", context: built.context },
        built.shallowKey,
        targetWindowId,
        force,
      );
    } catch {
      postWithDedup(
        { type: "browser_context_cleared", reason: "page-unavailable" },
        "__cleared__:page-unavailable",
        targetWindowId,
        force,
      );
    }
  };

  const queryFirstActiveTab = async (
    queryInfo: {
      active: boolean;
      windowId?: number;
      currentWindow?: boolean;
      lastFocusedWindow?: boolean;
    },
  ): Promise<ChromeTabLike | undefined> => {
    try {
      const result = await chromeApi.tabs.query(queryInfo);
      return result.find((tab) => tab?.id !== undefined);
    } catch {
      return undefined;
    }
  };

  const queryFallbackActiveTab = async (): Promise<ChromeTabLike | undefined> => {
    return (
      (await queryFirstActiveTab({ active: true, lastFocusedWindow: true })) ??
      (await queryFirstActiveTab({ active: true, currentWindow: true })) ??
      (await queryFirstActiveTab({ active: true }))
    );
  };

  const publishActiveTab = async (
    windowId?: number,
    force = false,
    publishOptions: PublishTabOptions = {},
  ): Promise<void> => {
    const normalizedWinId = normalizeWindowId(windowId);
    if (ports.size === 0 || !hasPanelForWindow(normalizedWinId)) return;
    const tab =
      normalizedWinId !== undefined
        ? await queryFirstActiveTab({ active: true, windowId: normalizedWinId })
        : await queryFallbackActiveTab();
    if (tab?.id !== undefined) {
      await publishTab(
        tab.id,
        normalizeWindowId(tab.windowId) ?? normalizedWinId,
        force,
        publishOptions,
      );
    }
  };

  const resolveActiveTabForPanel = async (
    port: ChromePortLike,
    rawWindowId: unknown,
    force: boolean,
    refreshSelection: boolean,
  ): Promise<void> => {
    const winId = normalizeWindowId(rawWindowId);
    let tab: ChromeTabLike | undefined;

    if (winId !== undefined) {
      tab = await queryFirstActiveTab({ active: true, windowId: winId });
      if (tab?.id !== undefined) {
        if (ports.has(port)) {
          ports.set(port, winId);
          if (force) {
            portTabIds.set(port, tab.id);
            openPanelTabs.add(tab.id);
          }
        }
        await publishTab(
          tab.id,
          normalizeWindowId(tab.windowId) ?? winId,
          force,
          { refreshSelection },
        );
        return;
      }
      // Auxiliary/Ardia side-panel window has no browser tabs: bind as wildcard.
      if (ports.has(port)) ports.set(port, undefined);
    } else if (ports.has(port)) {
      ports.set(port, undefined);
    }

    tab = await queryFallbackActiveTab();
    if (tab?.id !== undefined) {
      if (ports.has(port) && force) {
        portTabIds.set(port, tab.id);
        openPanelTabs.add(tab.id);
      }
      await publishTab(tab.id, normalizeWindowId(tab.windowId), force, {
        refreshSelection,
      });
    }
  };

  const scheduleTabPublish = (tabId: number, windowId?: number): void => {
    clearUpdateTimer(tabId);
    updateTimers.set(
      tabId,
      setTimeout(() => {
        updateTimers.delete(tabId);
        void publishTab(tabId, windowId);
      }, debounceMs),
    );
  };

  const configureDefaultSidePanel = (): void => {
    void chromeApi.sidePanel
      ?.setPanelBehavior?.({ openPanelOnActionClick: false })
      .catch(() => {});
    void chromeApi.sidePanel
      ?.setOptions?.({ enabled: false })
      .catch(() => {});
  };

  configureDefaultSidePanel();
  chromeApi.runtime.onInstalled?.addListener(configureDefaultSidePanel);
  chromeApi.runtime.onStartup?.addListener(configureDefaultSidePanel);

  chromeApi.action?.onClicked.addListener((tab) => {
    const tabId = tab.id;
    if (tabId === undefined) return;
    if (openPanelTabs.has(tabId)) {
      openPanelTabs.delete(tabId);
      const disableTabPanel = () => {
        void chromeApi.sidePanel
          ?.setOptions?.({ tabId, enabled: false })
          .catch(() => {});
      };
      if (chromeApi.sidePanel?.close) {
        void chromeApi.sidePanel
          .close({ tabId })
          .catch(() => {})
          .finally(disableTabPanel);
      } else {
        disableTabPanel();
      }
      return;
    }
    openPanelTabs.add(tabId);
    void chromeApi.sidePanel
      ?.setOptions?.({ tabId, path: SIDEPANEL_PATH, enabled: true })
      .catch(() => {});
    void chromeApi.sidePanel
      ?.open?.({ tabId })
      .catch(() => {
        openPanelTabs.delete(tabId);
      });
  });

  chromeApi.runtime.onConnect.addListener((port) => {
    if (port.name !== panelPortName) return;
    ports.set(port, undefined);
    port.onDisconnect.addListener(() => {
      const portTabId = portTabIds.get(port);
      portTabIds.delete(port);
      if (portTabId !== undefined) {
        openPanelTabs.delete(portTabId);
      }
      ports.delete(port);
      lastPublishedByPort.delete(port);
    });
    port.onMessage.addListener((message) => {
      const data = message as { type?: unknown; windowId?: unknown };
      if (data?.type === "panel_ready" || data?.type === "panel_refresh") {
        const rawWinId =
          data.windowId !== undefined ? data.windowId : ports.get(port);
        void resolveActiveTabForPanel(
          port,
          rawWinId,
          data.type === "panel_ready",
          true,
        );
      }
    });
  });

  chromeApi.runtime.onMessage.addListener((message, sender) => {
    const data = message as {
      type?: unknown;
      ranges?: Array<{ text?: unknown }>;
      truncated?: unknown;
      documentId?: unknown;
    };
    if (data?.type !== "page_selection" || sender.tab?.id === undefined) return;
    const tabId = sender.tab.id;
    selectionVersion.set(tabId, (selectionVersion.get(tabId) ?? 0) + 1);
    const normalized = normalizeBrowserSelectionRanges(data.ranges);
    const selectionTruncated = data.truncated === true || normalized.truncated;
    selections.set(tabId, {
      ranges: normalized.ranges,
      ...(selectionTruncated ? { selectionTruncated: true } : {}),
      ...(typeof data.documentId === "string" ? { documentId: data.documentId } : {}),
    });
    if (
      ports.size > 0 &&
      (sender.tab.active ||
        (sender.tab.windowId !== undefined &&
          activeTabsByWindow.get(sender.tab.windowId) === tabId))
    ) {
      void publishTab(tabId, sender.tab.windowId);
    }
  });

  chromeApi.tabs.onCreated?.addListener((tab) => {
    if (tab.id === undefined) return;
    openPanelTabs.delete(tab.id);
    void chromeApi.sidePanel
      ?.setOptions?.({ tabId: tab.id, enabled: false })
      .catch(() => {});
  });

  chromeApi.tabs.onActivated.addListener(({ tabId, windowId }) => {
    void publishTab(tabId, windowId, false, { refreshSelection: true });
  });

  chromeApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url || changeInfo.status === "loading") {
      selections.delete(tabId);
      injectedTabs.delete(tabId);
    }
    if (ports.size === 0) return;
    const activeInWindow =
      tab.windowId !== undefined && activeTabsByWindow.get(tab.windowId) === tabId;
    if (!activeInWindow && !tab.active) return;
    if (
      !changeInfo.url &&
      !changeInfo.title &&
      !changeInfo.favIconUrl &&
      changeInfo.status !== "complete"
    ) {
      return;
    }
    scheduleTabPublish(tabId, tab.windowId);
  });

  chromeApi.tabs.onRemoved.addListener((tabId, { windowId }) => {
    clearUpdateTimer(tabId);
    openPanelTabs.delete(tabId);
    selections.delete(tabId);
    selectionVersion.delete(tabId);
    injectedTabs.delete(tabId);
    if (windowId !== undefined && activeTabsByWindow.get(windowId) === tabId) {
      activeTabsByWindow.delete(windowId);
    }
  });

  chromeApi.windows?.onFocusChanged.addListener((windowId) => {
    if (windowId >= 0) void publishActiveTab(windowId);
  });

  chromeApi.windows?.onRemoved?.addListener((windowId) => {
    activeTabsByWindow.delete(windowId);
  });

  return {
    publishTab,
    publishActiveTab,
    getPortCount: () => ports.size,
    hasCachedSelection: (tabId: number) => selections.has(tabId),
    isPanelOpenForTab: (tabId: number) => openPanelTabs.has(tabId),
  };
}

const runtimeChrome = (globalThis as unknown as { chrome?: ChromeApiLike }).chrome;
if (runtimeChrome?.runtime?.onConnect) {
  createServiceWorker(runtimeChrome);
}
