import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createContentScript } from "../src/extension/content-script.ts";
import {
  type ChromeApiLike,
  type ChromePortLike,
  type ChromeTabLike,
  PANEL_PORT_NAME,
  createServiceWorker,
} from "../src/extension/service-worker.ts";
import {
  MAX_BROWSER_SELECTION_CHARS,
  readPageSelection,
} from "../src/shared/browser-context.ts";
import { connectPageContextPort } from "../src/sidepanel/hooks/usePageContext.ts";
import type { ChromeRuntimePort } from "../src/sidepanel/lib/chrome.ts";

test("readPageSelection early-truncates at MAX_BROWSER_SELECTION_CHARS + 1", () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const huge = "x".repeat(MAX_BROWSER_SELECTION_CHARS * 5);
  (globalThis as Record<string, unknown>).window = {
    getSelection: () => ({
      rangeCount: 1,
      getRangeAt: () => ({ toString: () => huge }),
      toString: () => huge,
    }),
  };
  try {
    const result = readPageSelection(MAX_BROWSER_SELECTION_CHARS);
    assert.equal(result.length, 1);
    assert.equal(result[0]?.text.length, MAX_BROWSER_SELECTION_CHARS + 1);
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
  }
});

test("content-script deduplicates identical selectionKey (including repeated empty selections)", () => {
  const sent: unknown[] = [];
  let currentText = "";
  const docListeners = new Map<string, () => void>();
  const winListeners = new Map<string, () => void>();

  const cs = createContentScript({
    documentId: "doc-1",
    readSelection: () => (currentText ? [{ text: currentText }] : []),
    sendMessage: async (msg) => {
      sent.push(msg);
    },
    addDocumentListener: (type, fn) => docListeners.set(type, fn),
    removeDocumentListener: (type) => docListeners.delete(type),
    addWindowListener: (type, fn) => winListeners.set(type, fn),
    removeWindowListener: (type) => winListeners.delete(type),
  });

  // Initial empty selection emitted once; 4 more identical empty attempts suppressed.
  assert.equal(sent.length, 1);
  for (let i = 0; i < 4; i++) {
    assert.equal(cs.publishSelection(), false);
  }
  assert.equal(sent.length, 1);

  // Changed selection publishes once; repeat suppressed.
  currentText = "selected text";
  assert.equal(cs.publishSelection(), true);
  assert.equal(cs.publishSelection(), false);
  assert.equal(sent.length, 2);

  cs.dispose();
  assert.equal(docListeners.size, 0);
  assert.equal(winListeners.size, 0);
});

function createMockChrome() {
  let connectListener!: (port: ChromePortLike) => void;
  let messageListener!: (msg: unknown, sender: { tab?: ChromeTabLike }) => void;
  let activatedListener!: (info: { tabId: number; windowId?: number }) => void;
  let updatedListener!: (
    tabId: number,
    changeInfo: { url?: string; title?: string; favIconUrl?: string },
    tab: ChromeTabLike,
  ) => void;
  let removedListener!: (tabId: number, info: { windowId?: number }) => void;
  let focusListener!: (windowId: number) => void;

  const tabs = new Map<number, ChromeTabLike>();
  let tabsGetCalls = 0;
  let executeScriptCalls = 0;

  const api: ChromeApiLike = {
    runtime: {
      onConnect: { addListener: (fn) => (connectListener = fn) },
      onMessage: { addListener: (fn) => (messageListener = fn) },
    },
    tabs: {
      get: async (tabId) => {
        tabsGetCalls += 1;
        const tab = tabs.get(tabId);
        if (!tab) throw new Error("missing tab");
        return tab;
      },
      query: async () => [...tabs.values()].filter((t) => t.active),
      onActivated: { addListener: (fn) => (activatedListener = fn) },
      onUpdated: { addListener: (fn) => (updatedListener = fn) },
      onRemoved: { addListener: (fn) => (removedListener = fn) },
    },
    windows: {
      onFocusChanged: { addListener: (fn) => (focusListener = fn) },
    },
    scripting: {
      executeScript: async (injection) => {
        executeScriptCalls += 1;
        if (injection.func) return [{ result: [] }];
        return [{ result: undefined }];
      },
    },
  };

  return {
    api,
    tabs,
    getTabsGetCalls: () => tabsGetCalls,
    getExecuteScriptCalls: () => executeScriptCalls,
    connectPanel: (windowId: number) => {
      const posted: Array<{ type: string; context?: Record<string, unknown> }> = [];
      let onMsg!: (msg: unknown) => void;
      let onDisc!: () => void;
      const port: ChromePortLike = {
        name: PANEL_PORT_NAME,
        postMessage: (msg) => posted.push(msg as { type: string; context?: Record<string, unknown> }),
        onMessage: { addListener: (fn) => (onMsg = fn) },
        onDisconnect: { addListener: (fn) => (onDisc = fn) },
      };
      connectListener(port);
      onMsg({ type: "panel_ready", windowId });
      return { posted, disconnect: () => onDisc() };
    },
    emitSelection: (tab: ChromeTabLike, text: string) =>
      messageListener(
        { type: "page_selection", ranges: text ? [{ text }] : [], documentId: "d1" },
        { tab },
      ),
    emitActivated: (tabId: number, windowId: number) =>
      activatedListener({ tabId, windowId }),
    emitUpdated: (
      tabId: number,
      changeInfo: { url?: string; title?: string; favIconUrl?: string },
      tab: ChromeTabLike,
    ) => updatedListener(tabId, changeInfo, tab),
    emitRemoved: (tabId: number, windowId: number) =>
      removedListener(tabId, { windowId }),
    emitFocus: (windowId: number) => focusListener(windowId),
  };
}

test("service-worker skips work when ports.size === 0, caches empty selections, debounces onUpdated, and deduplicates", async () => {
  const mock = createMockChrome();
  const sw = createServiceWorker(mock.api, { debounceMs: 50 });

  const tab: ChromeTabLike = {
    id: 10,
    windowId: 1,
    active: true,
    url: "https://example.com/a",
    title: "Initial",
  };
  mock.tabs.set(10, tab);

  // 1. No panel port open → zero tabs.get and zero executeScript calls.
  mock.emitSelection(tab, "ignored while closed");
  mock.emitUpdated(10, { title: "Loading..." }, tab);
  mock.emitActivated(10, 1);
  await delay(80);
  assert.equal(mock.getTabsGetCalls(), 0);
  assert.equal(mock.getExecuteScriptCalls(), 0);

  // 2. Open panel → publishes initial context and caches empty selection.
  const panel = mock.connectPanel(1);
  await delay(20);
  assert.equal(panel.posted.length, 1);
  assert.equal(panel.posted[0]?.type, "browser_context_changed");
  assert.equal(sw.hasCachedSelection(10), true);
  const execCallsAfterOpen = mock.getExecuteScriptCalls();

  // Re-publishing with unchanged url + title + selectionKey does not post again
  // and does not re-execute selection capture because empty selection is cached.
  await sw.publishTab(10, 1);
  assert.equal(panel.posted.length, 1);
  assert.equal(mock.getExecuteScriptCalls(), execCallsAfterOpen);

  // 3. 4 rapid tabs.onUpdated events within debounce window coalesce into 1 publish.
  tab.title = "Step 1";
  mock.emitUpdated(10, { title: "Step 1" }, tab);
  tab.title = "Step 2";
  mock.emitUpdated(10, { title: "Step 2" }, tab);
  tab.title = "Step 3";
  mock.emitUpdated(10, { title: "Step 3" }, tab);
  tab.title = "Final Title";
  mock.emitUpdated(10, { title: "Final Title" }, tab);
  assert.equal(panel.posted.length, 1, "updates should wait for debounce timer");

  await delay(90);
  assert.equal(panel.posted.length, 2, "4 rapid updates must coalesce into 1 message");
  assert.equal(panel.posted[1]?.context?.title, "Final Title");

  // 4. Duplicate update with identical title does not emit.
  mock.emitUpdated(10, { title: "Final Title" }, tab);
  await delay(90);
  assert.equal(panel.posted.length, 2);

  panel.disconnect();
  assert.equal(sw.getPortCount(), 0);
});

test("service-worker publishes late favIconUrl updates and deduplicates repeated favicon", async () => {
  const mock = createMockChrome();
  createServiceWorker(mock.api, { debounceMs: 30 });

  const tab: ChromeTabLike = {
    id: 20,
    windowId: 1,
    active: true,
    url: "https://example.com/icon-page",
    title: "Icon Page",
  };
  mock.tabs.set(20, tab);

  const panel = mock.connectPanel(1);
  await delay(20);
  assert.equal(panel.posted.length, 1);
  assert.equal(panel.posted[0]?.context?.faviconUrl, undefined);

  tab.favIconUrl = "https://example.com/favicon.ico";
  mock.emitUpdated(20, { favIconUrl: tab.favIconUrl }, tab);
  await delay(60);
  assert.equal(panel.posted.length, 2, "late favIconUrl update must not be dropped");
  assert.equal(panel.posted[1]?.context?.faviconUrl, "https://example.com/favicon.ico");

  // Duplicate update with identical favIconUrl should be deduplicated.
  mock.emitUpdated(20, { favIconUrl: tab.favIconUrl }, tab);
  await delay(60);
  assert.equal(panel.posted.length, 2);

  panel.disconnect();
});

test("service-worker handles Ardia windowId mismatch, tab switch selection refresh, focus return, and reload", async () => {
  let connectListener!: (port: ChromePortLike) => void;
  let messageListener!: (msg: unknown, sender: { tab?: ChromeTabLike }) => void;
  let activatedListener!: (info: { tabId: number; windowId?: number }) => void;
  let updatedListener!: (
    tabId: number,
    changeInfo: { url?: string; title?: string; favIconUrl?: string; status?: string },
    tab: ChromeTabLike,
  ) => void;
  let focusListener!: (windowId: number) => void;

  const tabs = new Map<number, ChromeTabLike>([
    [
      101,
      {
        id: 101,
        windowId: 1,
        active: true,
        url: "https://one.example/page",
        title: "Tab One",
      },
    ],
    [
      102,
      {
        id: 102,
        windowId: 1,
        active: false,
        url: "https://two.example/page",
        title: "Tab Two",
      },
    ],
    [
      201,
      {
        id: 201,
        windowId: 2,
        active: true,
        url: "https://win2.example/page",
        title: "Window Two Tab",
      },
    ],
  ]);

  const selectionsByTab = new Map<number, string>([
    [101, ""],
    [102, "selected on pre-existing tab"],
    [201, "win2 quote"],
  ]);
  const executedFiles: Array<{ tabId: number; files?: string[] }> = [];

  const api: ChromeApiLike = {
    runtime: {
      onConnect: { addListener: (fn) => (connectListener = fn) },
      onMessage: { addListener: (fn) => (messageListener = fn) },
    },
    tabs: {
      get: async (tabId) => {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error("missing tab");
        return tab;
      },
      query: async (q) => {
        const all = [...tabs.values()].filter((t) => t.active);
        if (q.windowId !== undefined) return all.filter((t) => t.windowId === q.windowId);
        if (q.lastFocusedWindow) return all.filter((t) => t.windowId === 1);
        return all;
      },
      onActivated: { addListener: (fn) => (activatedListener = fn) },
      onUpdated: { addListener: (fn) => (updatedListener = fn) },
      onRemoved: { addListener: () => {} },
    },
    windows: {
      onFocusChanged: { addListener: (fn) => (focusListener = fn) },
    },
    scripting: {
      executeScript: async (injection) => {
        if (injection.files) {
          executedFiles.push({ tabId: injection.target.tabId, files: injection.files });
          return [{ result: undefined }];
        }
        const text = selectionsByTab.get(injection.target.tabId) ?? "";
        return [{ result: text ? [{ text }] : [] }];
      },
    },
  };

  createServiceWorker(api, { debounceMs: 25 });

  const posted: Array<{
    type: string;
    context?: { url?: string; title?: string; ranges?: Array<{ text: string }> };
  }> = [];
  let onMsg!: (msg: unknown) => void;
  let onDisc!: () => void;
  const port: ChromePortLike = {
    name: PANEL_PORT_NAME,
    postMessage: (msg) => posted.push(msg as (typeof posted)[number]),
    onMessage: { addListener: (fn) => (onMsg = fn) },
    onDisconnect: { addListener: (fn) => (onDisc = fn) },
  };
  connectListener(port);
  // Panel reports auxiliary Ardia windowId=999 that has NO browser tabs.
  onMsg({ type: "panel_ready", windowId: 999 });
  await delay(25);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.context?.url, "https://one.example/page");

  // Switch to pre-existing tab 102 in window 1 → must NOT be filtered out and must read selection.
  tabs.get(101)!.active = false;
  tabs.get(102)!.active = true;
  activatedListener({ tabId: 102, windowId: 1 });
  await delay(25);
  assert.equal(posted.length, 2);
  assert.equal(posted[1]?.context?.url, "https://two.example/page");
  assert.deepEqual(posted[1]?.context?.ranges, [{ text: "selected on pre-existing tab" }]);
  assert.ok(
    executedFiles.some((c) => c.tabId === 102 && c.files?.includes("content-script.js")),
    "must inject content-script.js on pre-existing tab",
  );

  // Content script sends updated selection on tab 102 → wildcard port receives it.
  messageListener(
    { type: "page_selection", ranges: [{ text: "live highlight" }], documentId: "doc-2" },
    { tab: tabs.get(102)! },
  );
  await delay(25);
  assert.equal(posted.length, 3);
  assert.deepEqual(posted[2]?.context?.ranges, [{ text: "live highlight" }]);

  // Focus window 2, then return to window 1 → per-port dedup must re-publish window 1.
  focusListener(2);
  await delay(25);
  assert.equal(posted.at(-1)?.context?.url, "https://win2.example/page");
  focusListener(1);
  await delay(25);
  assert.equal(posted.at(-1)?.context?.url, "https://two.example/page");

  // Same-URL reload (status: loading then complete) clears stale selection and re-injects/re-reads.
  const injectedCountBeforeReload = executedFiles.filter((c) => c.tabId === 102).length;
  selectionsByTab.set(102, "post-reload selection");
  updatedListener(102, { status: "loading" }, tabs.get(102)!);
  updatedListener(102, { status: "complete" }, tabs.get(102)!);
  await delay(60);
  const injectedCountAfterReload = executedFiles.filter((c) => c.tabId === 102).length;
  assert.equal(injectedCountAfterReload, injectedCountBeforeReload + 1);
  assert.deepEqual(posted.at(-1)?.context?.ranges, [{ text: "post-reload selection" }]);

  onDisc();
});

test("connectPageContextPort reconnects after disconnect and ignores auxiliary window ids", async () => {
  const ports: Array<{
    posted: unknown[];
    emitMessage: (msg: unknown) => void;
    emitDisconnect: () => void;
  }> = [];
  const timers: Array<() => void> = [];
  const winListeners = new Map<string, () => void>();
  const contexts: unknown[] = [];

  const handle = connectPageContextPort({
    runtime: {
      connect: () => {
        const posted: unknown[] = [];
        const msgListeners = new Set<(m: unknown) => void>();
        const discListeners = new Set<() => void>();
        const port: ChromeRuntimePort = {
          name: PANEL_PORT_NAME,
          postMessage: (m) => posted.push(m),
          disconnect: () => {},
          onMessage: {
            addListener: (fn) => msgListeners.add(fn),
            removeListener: (fn) => msgListeners.delete(fn),
          },
          onDisconnect: {
            addListener: (fn) => discListeners.add(fn),
            removeListener: (fn) => discListeners.delete(fn),
          },
        };
        ports.push({
          posted,
          emitMessage: (m) => {
            for (const fn of msgListeners) fn(m);
          },
          emitDisconnect: () => {
            for (const fn of discListeners) fn();
          },
        });
        return port;
      },
    },
    windows: {
      getCurrent: async () => ({ id: 77, type: "popup" }),
    },
    onContext: (ctx) => contexts.push(ctx),
    addWindowListener: (type, fn) => winListeners.set(type, fn),
    removeWindowListener: (type) => winListeners.delete(type),
    addDocumentListener: () => {},
    removeDocumentListener: () => {},
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {},
  });

  await delay(10);
  assert.equal(ports.length, 1);
  // Popup/auxiliary window id must be omitted so SW binds as wildcard.
  assert.deepEqual(ports[0]!.posted[0], { type: "panel_ready" });

  // Simulate MV3 service-worker suspend/disconnect → reconnect fires and sends panel_ready again.
  ports[0]!.emitDisconnect();
  assert.equal(timers.length, 1);
  timers.shift()!();
  await delay(10);
  assert.equal(ports.length, 2);
  assert.deepEqual(ports[1]!.posted[0], { type: "panel_ready" });

  ports[1]!.emitMessage({
    type: "browser_context_changed",
    context: { url: "https://fresh.example", title: "Fresh", ranges: [] },
  });
  assert.equal(contexts.length, 1);

  handle.dispose();
  assert.equal(winListeners.size, 0);
});

test("service-worker isolates sidePanel per tab: new tabs disabled by default, action click toggles current tab", async () => {
  let installedListener!: () => void;
  let startupListener!: () => void;
  let actionClickedListener!: (tab: ChromeTabLike) => void;
  let createdListener!: (tab: ChromeTabLike) => void;
  let removedListener!: (tabId: number, info: { windowId?: number }) => void;
  let connectListener!: (port: ChromePortLike) => void;

  const panelBehaviorCalls: Array<{ openPanelOnActionClick: boolean }> = [];
  const setOptionsCalls: Array<{ tabId?: number; path?: string; enabled?: boolean }> = [];
  const openCalls: Array<{ tabId?: number; windowId?: number }> = [];
  const closeCalls: Array<{ tabId?: number; windowId?: number }> = [];
  let rejectNextOpen = false;

  const tabs = new Map<number, ChromeTabLike>([
    [10, { id: 10, windowId: 1, active: true, url: "https://example.com/10", title: "Tab 10" }],
    [11, { id: 11, windowId: 1, active: false, url: "https://example.com/11", title: "Tab 11" }],
  ]);

  const api: ChromeApiLike = {
    runtime: {
      onConnect: { addListener: (fn) => (connectListener = fn) },
      onMessage: { addListener: () => {} },
      onInstalled: { addListener: (fn) => (installedListener = fn) },
      onStartup: { addListener: (fn) => (startupListener = fn) },
    },
    action: {
      onClicked: { addListener: (fn) => (actionClickedListener = fn) },
    },
    sidePanel: {
      setPanelBehavior: async (opts) => {
        panelBehaviorCalls.push(opts);
      },
      setOptions: async (opts) => {
        setOptionsCalls.push(opts);
      },
      open: async (opts) => {
        openCalls.push(opts);
        if (rejectNextOpen) {
          rejectNextOpen = false;
          throw new Error("cannot open");
        }
      },
      close: async (opts) => {
        closeCalls.push(opts);
      },
    },
    tabs: {
      get: async (tabId) => {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error("missing tab");
        return tab;
      },
      query: async () => [...tabs.values()].filter((t) => t.active),
      onCreated: { addListener: (fn) => (createdListener = fn) },
      onActivated: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      onRemoved: { addListener: (fn) => (removedListener = fn) },
    },
    scripting: {
      executeScript: async () => [{ result: [] }],
    },
  };

  const sw = createServiceWorker(api, { debounceMs: 25 });

  // 1. Startup disables global sidePanel and turns off automatic action click.
  assert.deepEqual(panelBehaviorCalls, [{ openPanelOnActionClick: false }]);
  assert.deepEqual(setOptionsCalls, [{ enabled: false }]);

  installedListener();
  startupListener();
  assert.equal(panelBehaviorCalls.length, 3);
  assert.equal(setOptionsCalls.length, 3);

  // 2. Click action icon on Tab 10 -> enables and opens synchronously for tabId 10.
  actionClickedListener(tabs.get(10)!);
  assert.equal(sw.isPanelOpenForTab(10), true);
  assert.deepEqual(setOptionsCalls.at(-1), {
    tabId: 10,
    path: "sidepanel.html",
    enabled: true,
  });
  assert.deepEqual(openCalls.at(-1), { tabId: 10 });

  // 3. Creating a new Tab 12 while Tab 10 is open explicitly disables Tab 12.
  const tab12: ChromeTabLike = { id: 12, windowId: 1, active: true, url: "chrome://newtab" };
  tabs.set(12, tab12);
  createdListener(tab12);
  assert.equal(sw.isPanelOpenForTab(12), false);
  assert.equal(sw.isPanelOpenForTab(10), true);
  assert.deepEqual(setOptionsCalls.at(-1), { tabId: 12, enabled: false });

  // 4. Click action icon again on Tab 10 -> closes and disables Tab 10.
  actionClickedListener(tabs.get(10)!);
  await delay(10);
  assert.equal(sw.isPanelOpenForTab(10), false);
  assert.deepEqual(closeCalls.at(-1), { tabId: 10 });
  assert.deepEqual(setOptionsCalls.at(-1), { tabId: 10, enabled: false });

  // 5. Panel port connects on active Tab 10 and disconnects (user clicks X) -> resets open state.
  tabs.get(10)!.active = true;
  let onMsg!: (msg: unknown) => void;
  let onDisc!: () => void;
  connectListener({
    name: PANEL_PORT_NAME,
    postMessage: () => {},
    onMessage: { addListener: (fn) => (onMsg = fn) },
    onDisconnect: { addListener: (fn) => (onDisc = fn) },
  });
  onMsg({ type: "panel_ready", windowId: 1 });
  await delay(20);
  assert.equal(sw.isPanelOpenForTab(10), true);
  onDisc();
  assert.equal(sw.isPanelOpenForTab(10), false);

  // 6. Failed open() rolls back openPanelTabs state, and tabs.onRemoved cleans up.
  rejectNextOpen = true;
  actionClickedListener(tabs.get(11)!);
  await delay(10);
  assert.equal(sw.isPanelOpenForTab(11), false);

  actionClickedListener(tabs.get(11)!);
  assert.equal(sw.isPanelOpenForTab(11), true);
  removedListener(11, { windowId: 1 });
  assert.equal(sw.isPanelOpenForTab(11), false);
});
