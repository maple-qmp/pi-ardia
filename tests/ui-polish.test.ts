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
    compacting?: boolean;
    onEditFromHere?: (messageId: string) => void;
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
      onEditFromHere: () => {},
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
  const editIdx = html.indexOf('aria-label="从此处编辑"', userFooterIdx);
  assert.ok(bubbleIdx >= 0 && userFooterIdx > bubbleIdx);
  assert.ok(copyIdx > userFooterIdx && editIdx > userFooterIdx);

  // Assistant turn: native Message align="start" + TurnExecutionGroup (2 steps: thinking + tool) + body + footer.
  assert.ok(html.includes('data-slot="message" data-align="start"'));
  assert.ok(html.includes('data-slot="turn-execution-group"'));
  assert.ok(html.includes('data-slot="trace-collapsible"'));
  assert.ok(html.includes("已思考 1 次 · 调用 1 个工具"));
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
      onEditFromHere: () => {},
      onRetryMessage: () => {},
    }),
  );
  assert.equal(hiddenThinkingHtml.includes("思考过程"), false);
  assert.ok(hiddenThinkingHtml.includes('data-slot="trace"'));
  assert.ok(hiddenThinkingHtml.includes("read"));
});

test("MessageList renders ThinkingBlock expanded while streaming and collapsed when completed", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-thinking-polish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { MessageList } = await bundleAndImport<MessageListModule>(
    dir,
    "src/sidepanel/components/MessageList.tsx",
    "message-list-thinking",
  );

  const now = new Date(2026, 11, 25, 10, 20, 0).getTime();
  const streamingHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "think-stream",
      messages: [
        {
          id: "u1",
          role: "user",
          text: "Why?",
          thinking: "",
          toolCalls: [],
          timestamp: now,
        },
        {
          id: "a1",
          role: "assistant",
          text: "",
          thinking: "LIVE_THINKING_CONTENT",
          thinkingDone: false,
          toolCalls: [],
          timestamp: now + 1000,
          streaming: true,
        },
      ],
      locale: "zh-CN",
      hideThinkingBlock: false,
      composerUnlocked: true,
      isStreaming: true,
      onRetryMessage: () => {},
    }),
  );

  assert.ok(streamingHtml.includes("正在思考…"));
  assert.ok(streamingHtml.includes('data-state="open"'));
  assert.ok(streamingHtml.includes("LIVE_THINKING_CONTENT"));

  const completedHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "think-done",
      messages: [
        {
          id: "u1",
          role: "user",
          text: "Why?",
          thinking: "",
          toolCalls: [],
          timestamp: now,
        },
        {
          id: "a1",
          role: "assistant",
          text: "Because.",
          thinking: "DONE_THINKING_CONTENT",
          thinkingDone: true,
          toolCalls: [],
          timestamp: now + 1000,
          streaming: false,
        },
      ],
      locale: "zh-CN",
      hideThinkingBlock: false,
      composerUnlocked: true,
      isStreaming: false,
      onRetryMessage: () => {},
    }),
  );

  assert.ok(completedHtml.includes("思考过程"));
  assert.ok(completedHtml.includes('data-state="closed"'));
});

test("MessageList shows timestamp and retry only on final assistant answer or terminal abort/error", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-footer-polish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { MessageList } = await bundleAndImport<MessageListModule>(
    dir,
    "src/sidepanel/components/MessageList.tsx",
    "message-list-footer",
  );

  const countOccurrences = (haystack: string, needle: string): number =>
    haystack.split(needle).length - 1;

  const extractAssistantSection = (html: string): string => {
    const start = html.indexOf('data-slot="message" data-align="start"');
    assert.ok(start >= 0, "expected assistant message markup");
    return html.slice(start);
  };

  const now = new Date(2026, 11, 25, 10, 30, 0).getTime();

  // 1. Multi-step turn: toolCall -> toolCall -> final answer.
  const multiStepHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "multi-step",
      messages: [
        {
          id: "u1",
          role: "user",
          text: "Inspect project",
          thinking: "",
          toolCalls: [],
          timestamp: now,
        },
        {
          id: "a1",
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [{ id: "t1", name: "read", args: '{"path":"a.ts"}', status: "success" }],
          timestamp: now + 1000,
          streaming: false,
        },
        {
          id: "a2",
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [{ id: "t2", name: "bash", args: '{"command":"ls"}', status: "success" }],
          timestamp: now + 2000,
          streaming: false,
        },
        {
          id: "a3",
          role: "assistant",
          text: "FINAL_ANSWER_TEXT",
          thinking: "",
          toolCalls: [],
          timestamp: now + 3000,
          streaming: false,
        },
      ],
      locale: "zh-CN",
      hideThinkingBlock: false,
      composerUnlocked: true,
      isStreaming: false,
      onRetryMessage: () => {},
    }),
  );

  const multiAssistantHtml = extractAssistantSection(multiStepHtml);
  assert.ok(multiAssistantHtml.includes('data-slot="turn-execution-group"'));
  assert.ok(multiAssistantHtml.includes("调用 2 个工具"));
  assert.ok(multiAssistantHtml.includes("FINAL_ANSWER_TEXT"));
  assert.equal(countOccurrences(multiAssistantHtml, 'data-slot="message-footer"'), 1);
  assert.equal(countOccurrences(multiAssistantHtml, "<time"), 1);
  assert.equal(countOccurrences(multiAssistantHtml, 'aria-label="重试"'), 1);
  assert.equal(countOccurrences(multiAssistantHtml, 'aria-label="复制消息"'), 1);

  const finalIdx = multiAssistantHtml.indexOf("FINAL_ANSWER_TEXT");
  assert.ok(multiAssistantHtml.indexOf('data-slot="message-footer"') > finalIdx);

  // 2. Trailing pure tool-call message while streaming and when idle: no assistant footer.
  for (const isStreaming of [true, false]) {
    const trailingToolHtml = renderToStaticMarkup(
      createElement(MessageList, {
        sessionKey: `trailing-${String(isStreaming)}`,
        messages: [
          {
            id: "u1",
            role: "user",
            text: "Run command",
            thinking: "",
            toolCalls: [],
            timestamp: now,
          },
          {
            id: "a1",
            role: "assistant",
            text: "",
            thinking: "",
            toolCalls: [{ id: "t1", name: "bash", args: '{"command":"sleep 1"}', status: "running" }],
            timestamp: now + 1000,
            streaming: false,
          },
        ],
        locale: "zh-CN",
        hideThinkingBlock: false,
        composerUnlocked: true,
        isStreaming,
        onRetryMessage: () => {},
      }),
    );

    const assistantHtml = extractAssistantSection(trailingToolHtml);
    assert.equal(countOccurrences(assistantHtml, 'data-slot="message-footer"'), 0);
    assert.equal(countOccurrences(assistantHtml, "<time"), 0);
    assert.equal(countOccurrences(assistantHtml, 'aria-label="重试"'), 0);
  }

  // 3. Aborted trailing pure tool-call message shows footer + enabled retry (no copy button).
  const abortedHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "aborted-turn",
      messages: [
        {
          id: "u1",
          role: "user",
          text: "Run command",
          thinking: "",
          toolCalls: [],
          timestamp: now,
        },
        {
          id: "a1",
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [{ id: "t1", name: "bash", args: '{"command":"ls"}', status: "running" }],
          aborted: true,
          timestamp: now + 1000,
          streaming: false,
        },
      ],
      locale: "zh-CN",
      hideThinkingBlock: false,
      composerUnlocked: true,
      isStreaming: false,
      onRetryMessage: () => {},
    }),
  );
  const abortedAssistantHtml = extractAssistantSection(abortedHtml);
  assert.equal(countOccurrences(abortedAssistantHtml, 'data-slot="message-footer"'), 1);
  assert.equal(countOccurrences(abortedAssistantHtml, "<time"), 1);
  assert.equal(countOccurrences(abortedAssistantHtml, 'aria-label="重试"'), 1);
  assert.equal(countOccurrences(abortedAssistantHtml, 'aria-label="复制消息"'), 0);
  assert.match(abortedAssistantHtml, /<button[^>]*aria-label="重试"[^>]*>/);
  assert.doesNotMatch(abortedAssistantHtml, /<button[^>]*disabled=""[^>]*aria-label="重试"/);

  // 4. Errored terminal message after intermediate tool call: only error message gets footer + retry.
  const erroredHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "errored-turn",
      messages: [
        {
          id: "u1",
          role: "user",
          text: "Run command",
          thinking: "",
          toolCalls: [],
          timestamp: now,
        },
        {
          id: "a1",
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [{ id: "t1", name: "read", args: '{"path":"x.ts"}', status: "success" }],
          timestamp: now + 1000,
          streaming: false,
        },
        {
          id: "a2",
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [],
          errorMessage: "Provider 503",
          timestamp: now + 2000,
          streaming: false,
        },
      ],
      locale: "zh-CN",
      hideThinkingBlock: false,
      composerUnlocked: true,
      isStreaming: false,
      onRetryMessage: () => {},
    }),
  );
  const erroredAssistantHtml = extractAssistantSection(erroredHtml);
  assert.equal(countOccurrences(erroredAssistantHtml, 'data-slot="message-footer"'), 1);
  assert.equal(countOccurrences(erroredAssistantHtml, "<time"), 1);
  assert.equal(countOccurrences(erroredAssistantHtml, 'aria-label="重试"'), 1);
  assert.equal(countOccurrences(erroredAssistantHtml, 'aria-label="复制消息"'), 0);
  const errIdx = erroredAssistantHtml.indexOf("Provider 503");
  assert.ok(erroredAssistantHtml.indexOf('data-slot="message-footer"') > errIdx);
  assert.doesNotMatch(erroredAssistantHtml, /<button[^>]*disabled=""[^>]*aria-label="重试"/);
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

test("ThinkingBlock and ToolCallCard render cohesive collapsible cards with preview, duration, and status badges", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-cards-polish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { MessageList } = await bundleAndImport<MessageListModule>(
    dir,
    "src/sidepanel/components/MessageList.tsx",
    "message-list-cards",
  );

  const now = new Date(2026, 11, 25, 11, 0, 0).getTime();
  const html = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "cards-1",
      messages: [
        {
          id: "u1",
          role: "user",
          text: "Plan",
          thinking: "",
          toolCalls: [],
          timestamp: now,
        },
        {
          id: "a1",
          role: "assistant",
          text: "Done.",
          thinking: "## **Plan**: inspect `src/main.ts`\nmore details",
          thinkingDone: true,
          thinkingDurationMs: 2400,
          toolCalls: [],
          timestamp: now + 500,
          streaming: false,
        },
        {
          id: "u2",
          role: "user",
          text: "Run",
          thinking: "",
          toolCalls: [],
          timestamp: now + 900,
        },
        {
          id: "a2",
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [
            {
              id: "t-run",
              name: "bash",
              args: '{"command":"npm test"}',
              status: "running",
            },
          ],
          timestamp: now + 1000,
          streaming: false,
        },
        {
          id: "u3",
          role: "user",
          text: "Read missing",
          thinking: "",
          toolCalls: [],
          timestamp: now + 1400,
        },
        {
          id: "a3",
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [
            {
              id: "t-err",
              name: "read",
              args: '{"path":"missing.ts"}',
              status: "error",
              output: "ENOENT",
              durationMs: 18,
            },
          ],
          timestamp: now + 1500,
          streaming: false,
        },
        {
          id: "u4",
          role: "user",
          text: "Abort",
          thinking: "",
          toolCalls: [],
          timestamp: now + 1900,
        },
        {
          id: "a4",
          role: "assistant",
          text: "",
          thinking: "",
          aborted: true,
          toolCalls: [
            {
              id: "t-abort",
              name: "bash",
              args: '{"command":"sleep 99"}',
              status: "running",
            },
          ],
          timestamp: now + 2000,
          streaming: false,
        },
      ],
      locale: "zh-CN",
      hideThinkingBlock: false,
      composerUnlocked: true,
      isStreaming: false,
    }),
  );

  assert.ok(html.includes('data-slot="thinking-card"'));
  assert.ok(html.includes("Plan: inspect src/main.ts"), "collapsed thinking card shows concise preview");
  assert.ok(html.includes("2.4s"), "thinking card shows formatted duration");

  assert.ok(html.includes('data-slot="tool-call-card"'));
  assert.ok(html.includes("执行中…"), "running tool card shows running status badge");
  assert.ok(html.includes("失败"), "errored tool card shows error status badge");
  assert.ok(html.includes("18ms"), "settled tool card shows duration");
  assert.ok(html.includes("已中止"), "aborted tool card shows stopped status instead of spinner");
  // All completed tool cards (including errored ones) stay collapsed by default until expanded.
  const toolCardChunks = html.split('data-slot="tool-call-card"').slice(1);
  assert.equal(toolCardChunks.length, 3);
  assert.ok(toolCardChunks[0]!.includes('data-state="closed"'));
  assert.ok(toolCardChunks[1]!.includes('data-state="closed"'));
  assert.ok(toolCardChunks[1]!.includes("失败"));
  assert.ok(toolCardChunks[2]!.includes('data-state="closed"'));

  const compactingHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "cards-compacting",
      messages: [
        {
          id: "u1",
          role: "user",
          text: "Continue",
          thinking: "",
          toolCalls: [],
          timestamp: now,
        },
      ],
      locale: "zh-CN",
      hideThinkingBlock: false,
      composerUnlocked: true,
      isStreaming: true,
      compacting: true,
    }),
  );
  assert.ok(compactingHtml.includes('data-slot="compacting-banner"'));
  assert.ok(compactingHtml.includes("正在压缩会话上下文"));
});
