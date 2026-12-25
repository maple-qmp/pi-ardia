import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BrowserPageContext, LocaleId } from "../src/shared/protocol.ts";
import type { ConnectionPhase, ModelDescriptor } from "../src/sidepanel/lib/bridge-client.ts";
import type { ChatMessage } from "../src/sidepanel/lib/chat-state.ts";

type MessageListModule = {
  MessageList: ComponentType<{
    sessionKey?: string;
    messages: ChatMessage[];
    locale: LocaleId;
    hideThinkingBlock: boolean;
    composerUnlocked?: boolean;
    isStreaming?: boolean;
    onEditMessage?: (messageId: string, nextText: string) => void;
    onRetryMessage?: (assistantMessageId: string) => void;
  }>;
};

type ComposerModule = {
  Composer: ComponentType<{
    locale: LocaleId;
    phase: ConnectionPhase;
    composerUnlocked: boolean;
    isStreaming: boolean;
    pageContext: BrowserPageContext | null;
    sharePage: boolean;
    currentModel: ModelDescriptor | null;
    availableModels: ModelDescriptor[];
    thinkingLevel: string;
    availableThinkingLevels: string[];
    onToggleSharePage: (enabled: boolean) => void;
    onSend: (text: string) => void;
    onAbort: () => void;
    onSelectModel: (model: ModelDescriptor) => void;
    onSelectThinkingLevel: (level: string) => void;
  }>;
};

type TooltipModule = {
  TooltipProvider: ComponentType<{ children?: ReactNode }>;
};

type SessionDeleteConfirmState = {
  confirmingPath: string | null;
  deletingPath: string | null;
};

type SessionDeleteConfirmAction =
  | { type: "request"; path: string }
  | { type: "cancel" }
  | { type: "menu_closed" }
  | { type: "start_delete"; path: string }
  | { type: "finish_delete"; path: string };

type HeaderModule = {
  INITIAL_SESSION_DELETE_STATE: SessionDeleteConfirmState;
  sessionDeleteConfirmReducer: (
    state: SessionDeleteConfirmState,
    action: SessionDeleteConfirmAction,
  ) => SessionDeleteConfirmState;
  SessionDeleteControls: ComponentType<{
    locale: LocaleId;
    relTime: string;
    canDelete: boolean;
    isConfirming: boolean;
    isDeleting: boolean;
  }>;
};

async function bundleAndImport<T>(tempDir: string, entry: string, name: string): Promise<T> {
  const outfile = join(tempDir, `${name}.mjs`);
  await esbuild({
    entryPoints: [resolve(entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    packages: "external",
    outfile,
    logLevel: "silent",
  });
  return (await import(pathToFileURL(outfile).href)) as T;
}

test("MessageList renders AI Elements Radix native structure while preserving context stripping, trace gating, and image safety", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-ui-polish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { MessageList } = await bundleAndImport<MessageListModule>(
    dir,
    "src/sidepanel/components/MessageList.tsx",
    "message-list",
  );

  // Empty state renders welcome copy without mounting the scroller.
  const emptyHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "empty-session",
      messages: [],
      locale: "zh-CN",
      hideThinkingBlock: false,
    }),
  );
  assert.match(emptyHtml, /开始对话/);
  assert.equal(emptyHtml.includes('data-slot="message-scroller"'), false);

  const now = new Date(2026, 11, 25, 10, 15, 0).getTime();
  const messages: ChatMessage[] = [
    {
      id: "u1",
      role: "user",
      text: '<browser_context browser="Ardia">\nurl: https://example.com\n</browser_context>\n\nUSER_BUBBLE_TEXT',
      thinking: "",
      toolCalls: [],
      timestamp: now,
    },
    {
      id: "a1",
      role: "assistant",
      text: "ASSISTANT_BODY_TEXT\n\n![Remote diagram](https://example.com/diagram.png)",
      thinking: "PRIVATE_REASONING_STEP",
      thinkingDone: true,
      toolCalls: [
        {
          id: "t1",
          name: "read",
          args: '{"path":"src/index.ts"}',
          status: "success",
          output: "ok",
          durationMs: 42,
        },
      ],
      timestamp: now + 1000,
      streaming: false,
    },
  ];

  const html = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "session-1",
      messages,
      locale: "zh-CN",
      hideThinkingBlock: false,
      composerUnlocked: true,
      isStreaming: false,
      onEditMessage: () => {},
      onRetryMessage: () => {},
    }),
  );

  // AI Elements MessageScroller native slots and ARIA semantics.
  for (const marker of [
    'role="log"',
    'data-slot="message-scroller"',
    'data-slot="message-scroller-viewport"',
    'data-slot="message-scroller-content"',
    'data-slot="message-scroller-item"',
    'data-slot="message-scroller-button"',
  ]) {
    assert.ok(html.includes(marker), `expected ${marker} in MessageList markup`);
  }

  // User turn: native Message align="end" + Bubble + MessageFooter below bubble.
  assert.ok(html.includes('data-slot="message" data-align="end"'));
  assert.match(html, /data-slot="bubble"[^>]*class="[^"]*max-w-\[80%\][^"]*min-w-0/);
  assert.ok(html.includes('data-slot="bubble-content"'));
  assert.ok(html.includes("USER_BUBBLE_TEXT"));
  assert.equal(html.includes("<browser_context"), false);
  assert.equal(html.includes("example.com</browser_context>"), false);

  const bubbleIdx = html.indexOf("USER_BUBBLE_TEXT");
  const userFooterIdx = html.indexOf('data-slot="message-footer"', bubbleIdx);
  const copyIdx = html.indexOf('aria-label="复制消息"', userFooterIdx);
  const editIdx = html.indexOf('aria-label="编辑"', userFooterIdx);
  assert.ok(bubbleIdx >= 0 && userFooterIdx > bubbleIdx);
  assert.ok(copyIdx > userFooterIdx && editIdx > userFooterIdx);

  // Assistant turn: native Message align="start" + Trace + ThinkingBlock + ToolCallCard + footer.
  assert.ok(html.includes('data-slot="message" data-align="start"'));
  assert.ok(html.includes('data-slot="trace"'));
  assert.ok(html.includes('data-slot="trace-collapsible"'));
  assert.ok(html.includes("思考过程"));
  assert.ok(html.includes("read"));
  assert.ok(html.includes("42ms"));
  assert.ok(html.includes("ASSISTANT_BODY_TEXT"));

  // Remote HTTPS image must stay a click-to-load placeholder (no auto <img>).
  assert.equal(html.includes('<img src="https://example.com/diagram.png"'), false);
  assert.ok(html.includes("加载图片"));

  const assistantBodyIdx = html.indexOf("ASSISTANT_BODY_TEXT");
  const assistantFooterIdx = html.indexOf('data-slot="message-footer"', assistantBodyIdx);
  const retryBtnIdx = html.indexOf('aria-label="重试"', assistantFooterIdx);
  assert.ok(assistantBodyIdx >= 0 && assistantFooterIdx > assistantBodyIdx);
  assert.ok(retryBtnIdx > assistantFooterIdx);

  // hideThinkingBlock must omit ThinkingBlock while keeping ToolCallCard trace.
  const hiddenThinkingHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "session-1",
      messages,
      locale: "zh-CN",
      hideThinkingBlock: true,
      composerUnlocked: true,
      isStreaming: false,
      onEditMessage: () => {},
      onRetryMessage: () => {},
    }),
  );
  assert.equal(hiddenThinkingHtml.includes("思考过程"), false);
  assert.ok(hiddenThinkingHtml.includes('data-slot="trace"'));
  assert.ok(hiddenThinkingHtml.includes("read"));
});

test("Composer renders InputGroup Radix primitives with active page context, restore pill, and toolbar controls", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-composer-polish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { Composer } = await bundleAndImport<ComposerModule>(
    dir,
    "src/sidepanel/components/Composer.tsx",
    "composer",
  );
  const { TooltipProvider } = await bundleAndImport<TooltipModule>(
    dir,
    "src/sidepanel/components/ui/tooltip.tsx",
    "tooltip",
  );

  const pageContext: BrowserPageContext = {
    url: "https://example.com/article",
    title: "Example Article",
    ranges: [{ text: "Selected quote text" }],
  };

  const sharedHtml = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(Composer, {
        locale: "zh-CN",
        phase: "connected",
        composerUnlocked: true,
        isStreaming: false,
        pageContext,
        sharePage: true,
        currentModel: { id: "claude-sonnet", name: "Claude Sonnet", provider: "anthropic" },
        availableModels: [{ id: "claude-sonnet", name: "Claude Sonnet", provider: "anthropic" }],
        thinkingLevel: "medium",
        availableThinkingLevels: ["off", "low", "medium", "high"],
        onToggleSharePage: () => {},
        onSend: () => {},
        onAbort: () => {},
        onSelectModel: () => {},
        onSelectThinkingLevel: () => {},
      }),
    ),
  );

  assert.ok(sharedHtml.includes('data-slot="input-group"'));
  assert.ok(sharedHtml.includes('data-slot="input-group-addon" data-align="block-start"'));
  assert.ok(sharedHtml.includes('data-slot="input-group-addon" data-align="block-end"'));
  assert.match(sharedHtml, /<textarea[^>]*data-slot="input-group-control"/);
  assert.ok(sharedHtml.includes("Example Article"));
  assert.ok(sharedHtml.includes("Selected quote text"));
  assert.ok(sharedHtml.includes('aria-label="关闭当前页面共享"'));
  assert.ok(sharedHtml.includes("Claude Sonnet"));
  assert.ok(sharedHtml.includes('aria-label="思考级别"'));
  assert.ok(sharedHtml.includes('aria-label="发送"'));

  const unsharedHtml = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(Composer, {
        locale: "zh-CN",
        phase: "connected",
        composerUnlocked: true,
        isStreaming: false,
        pageContext,
        sharePage: false,
        currentModel: null,
        availableModels: [],
        thinkingLevel: "off",
        availableThinkingLevels: ["off"],
        onToggleSharePage: () => {},
        onSend: () => {},
        onAbort: () => {},
        onSelectModel: () => {},
        onSelectThinkingLevel: () => {},
      }),
    ),
  );

  assert.equal(unsharedHtml.includes('data-align="block-start"'), false);
  assert.ok(unsharedHtml.includes("恢复共享当前页面"));
  assert.ok(unsharedHtml.includes('data-slot="input-group"'));
});

test("Header session delete confirmation reducer and SessionDeleteControls render idle/confirm states cleanly", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-header-polish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const {
    INITIAL_SESSION_DELETE_STATE,
    sessionDeleteConfirmReducer,
    SessionDeleteControls,
  } = await bundleAndImport<HeaderModule>(
    dir,
    "src/sidepanel/components/Header.tsx",
    "header",
  );

  // State machine transitions.
  let state = INITIAL_SESSION_DELETE_STATE;
  state = sessionDeleteConfirmReducer(state, { type: "request", path: "/s/1.jsonl" });
  assert.deepEqual(state, { confirmingPath: "/s/1.jsonl", deletingPath: null });

  state = sessionDeleteConfirmReducer(state, { type: "request", path: "/s/2.jsonl" });
  assert.deepEqual(state, { confirmingPath: "/s/2.jsonl", deletingPath: null });

  state = sessionDeleteConfirmReducer(state, { type: "cancel" });
  assert.deepEqual(state, { confirmingPath: null, deletingPath: null });

  state = sessionDeleteConfirmReducer(state, { type: "request", path: "/s/2.jsonl" });
  state = sessionDeleteConfirmReducer(state, { type: "menu_closed" });
  assert.deepEqual(state, { confirmingPath: null, deletingPath: null });

  state = sessionDeleteConfirmReducer(state, { type: "request", path: "/s/2.jsonl" });
  state = sessionDeleteConfirmReducer(state, { type: "start_delete", path: "/s/2.jsonl" });
  assert.deepEqual(state, { confirmingPath: "/s/2.jsonl", deletingPath: "/s/2.jsonl" });

  // While deleting, cancel and menu_closed must not drop the in-flight state.
  state = sessionDeleteConfirmReducer(state, { type: "cancel" });
  state = sessionDeleteConfirmReducer(state, { type: "menu_closed" });
  assert.deepEqual(state, { confirmingPath: "/s/2.jsonl", deletingPath: "/s/2.jsonl" });

  state = sessionDeleteConfirmReducer(state, { type: "finish_delete", path: "/s/2.jsonl" });
  assert.deepEqual(state, { confirmingPath: null, deletingPath: null });

  // Idle hover controls (zh-CN and en).
  const idleZh = renderToStaticMarkup(
    createElement(SessionDeleteControls, {
      locale: "zh-CN",
      relTime: "2 分钟前",
      canDelete: true,
      isConfirming: false,
      isDeleting: false,
    }),
  );
  assert.match(idleZh, /2 分钟前/);
  assert.match(idleZh, /aria-label="删除会话"/);
  assert.match(idleZh, /opacity-0 pointer-events-none/);
  assert.match(idleZh, /group-hover\/session:opacity-100/);

  const idleEn = renderToStaticMarkup(
    createElement(SessionDeleteControls, {
      locale: "en",
      relTime: "2m ago",
      canDelete: true,
      isConfirming: false,
      isDeleting: false,
    }),
  );
  assert.match(idleEn, /aria-label="Delete session"/);

  // Confirming controls (zh-CN and en).
  const confirmZh = renderToStaticMarkup(
    createElement(SessionDeleteControls, {
      locale: "zh-CN",
      relTime: "2 分钟前",
      canDelete: true,
      isConfirming: true,
      isDeleting: false,
    }),
  );
  assert.match(confirmZh, /aria-label="确认删除会话"/);
  assert.match(confirmZh, />确定</);
  assert.match(confirmZh, /aria-label="取消"/);

  const confirmEn = renderToStaticMarkup(
    createElement(SessionDeleteControls, {
      locale: "en",
      relTime: "2m ago",
      canDelete: true,
      isConfirming: true,
      isDeleting: false,
    }),
  );
  assert.match(confirmEn, /aria-label="Confirm delete session"/);
  assert.match(confirmEn, />Confirm</);
  assert.match(confirmEn, /aria-label="Cancel"/);
});
