import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LocaleId } from "../src/shared/protocol.ts";
import type { ChatMessage } from "../src/sidepanel/lib/chat-state.ts";
import {
  SCROLL_ANCHOR_ACTIVE_OFFSET,
  SCROLL_ANCHOR_PEEK_OFFSET,
  SCROLL_ANCHOR_TOP_MARGIN,
  buildScrollAnchorNodes,
  collectScrollAnchorCandidates,
  computeAnchorRailPositions,
  findActiveScrollAnchorId,
  isNearBottom,
  shouldDetachAutoScroll,
} from "../src/sidepanel/lib/scroll-anchors.ts";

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

function makeMsg(overrides: Partial<ChatMessage> & { id: string; role: ChatMessage["role"] }): ChatMessage {
  return {
    text: "",
    thinking: "",
    toolCalls: [],
    timestamp: 1_700_000_000_000,
    ...overrides,
  };
}

test("buildScrollAnchorNodes groups turns, strips injected context, and handles leading assistant messages", () => {
  const messages: ChatMessage[] = [
    makeMsg({
      id: "a0",
      role: "assistant",
      text: "Welcome reply",
      toolCalls: [{ id: "t0", name: "ls", args: "{}", status: "success" }],
    }),
    makeMsg({
      id: "u1",
      role: "user",
      text: "Inspect this page\n\n<pi-ardia-browser-context>\nurl: https://example.com\n</pi-ardia-browser-context>",
    }),
    makeMsg({
      id: "a1",
      role: "assistant",
      toolCalls: [
        { id: "t1", name: "read", args: "{}", status: "success" },
        { id: "t2", name: "grep", args: "{}", status: "success" },
      ],
    }),
    makeMsg({
      id: "a2",
      role: "assistant",
      text: "Done inspecting.",
    }),
    makeMsg({
      id: "u2",
      role: "user",
      text: "A".repeat(80),
    }),
  ];

  const nodes = buildScrollAnchorNodes(messages);
  assert.equal(nodes.length, 3);
  assert.deepEqual(nodes[0], {
    index: 0,
    messageId: "a0",
    preview: "Welcome reply",
    toolCount: 1,
  });
  assert.deepEqual(nodes[1], {
    index: 1,
    messageId: "u1",
    preview: "Inspect this page",
    toolCount: 2,
  });
  assert.equal(nodes[2]?.messageId, "u2");
  assert.equal(nodes[2]?.preview.length, 48);
  assert.equal(nodes[2]?.preview.endsWith("…"), true);
});

test("findActiveScrollAnchorId and computeAnchorRailPositions compute bounded positions", () => {
  assert.equal(findActiveScrollAnchorId([], 100), null);
  const candidates = [
    { messageId: "m1", top: 0, bottom: 120 },
    { messageId: "m2", top: 140, bottom: 300 },
    { messageId: "m3", top: 320, bottom: 600 },
  ];
  assert.equal(findActiveScrollAnchorId(candidates, 0, 64), "m1");
  assert.equal(findActiveScrollAnchorId(candidates, 100, 64), "m2");
  assert.equal(findActiveScrollAnchorId(candidates, 300, 64), "m3");

  assert.deepEqual(computeAnchorRailPositions(0, 300), []);
  const single = computeAnchorRailPositions(1, 200, { padding: 12, maxGap: 36 });
  assert.equal(single.length, 1);
  assert.equal(single[0], 12 / 200);

  const sparse = computeAnchorRailPositions(3, 400, { padding: 12, maxGap: 36 });
  assert.equal(sparse.length, 3);
  assert.equal(sparse[0], 12 / 400);
  assert.equal(sparse[1], 48 / 400);
  assert.equal(sparse[2], 84 / 400);

  const dense = computeAnchorRailPositions(20, 200, { padding: 12, maxGap: 36 });
  assert.equal(dense.length, 20);
  assert.ok(dense[0]! >= 0 && dense[0]! < dense.at(-1)! && dense.at(-1)! <= 1);

  // Extremely short containers (< 2 * padding) must stay clamped within [0, 1].
  const tinyMulti = computeAnchorRailPositions(3, 10, { padding: 12, maxGap: 36 });
  assert.equal(tinyMulti.length, 3);
  for (const pos of tinyMulti) {
    assert.ok(pos >= 0 && pos <= 1, `expected clamped position in [0, 1], got ${pos}`);
  }
  const tinySingle = computeAnchorRailPositions(1, 4, { padding: 12, maxGap: 36 });
  assert.equal(tinySingle.length, 1);
  assert.ok(tinySingle[0]! >= 0 && tinySingle[0]! <= 1);
});

test("isNearBottom and shouldDetachAutoScroll detect deliberate upward scrolling", () => {
  assert.equal(isNearBottom({ scrollTop: 980, scrollHeight: 1500, clientHeight: 500 }, 24), true);
  assert.equal(isNearBottom({ scrollTop: 900, scrollHeight: 1500, clientHeight: 500 }, 24), false);

  // Moving up while leaving bottom detaches auto-scroll.
  assert.equal(
    shouldDetachAutoScroll(1000, { scrollTop: 950, scrollHeight: 1500, clientHeight: 500 }, 24),
    true,
  );
  // Scrolling down near bottom does NOT detach.
  assert.equal(
    shouldDetachAutoScroll(800, { scrollTop: 990, scrollHeight: 1500, clientHeight: 500 }, 24),
    false,
  );
  // Content growth while still at old scrollTop is NOT upward scroll.
  assert.equal(
    shouldDetachAutoScroll(1000, { scrollTop: 1000, scrollHeight: 1800, clientHeight: 500 }, 24),
    false,
  );
});

test("MessageList renders left ScrollAnchorRail before viewport for multi-turn chats without TooltipProvider", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-rail-ui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { MessageList } = await bundleAndImport<{
    MessageList: ComponentType<{
      sessionKey?: string;
      messages: ChatMessage[];
      locale: LocaleId;
      hideThinkingBlock?: boolean;
      isStreaming?: boolean;
    }>;
  }>(dir, "src/sidepanel/components/MessageList.tsx", "message-list-rail");

  const html = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "rail-1",
      locale: "zh-CN",
      messages: [
        makeMsg({ id: "u1", role: "user", text: "First question" }),
        makeMsg({ id: "a1", role: "assistant", text: "First answer" }),
        makeMsg({ id: "u2", role: "user", text: "Second question" }),
        makeMsg({ id: "a2", role: "assistant", text: "Second answer" }),
      ],
    }),
  );

  const railIdx = html.indexOf('data-slot="scroll-anchor-rail"');
  const viewportIdx = html.indexOf('data-slot="message-scroller-viewport"');
  assert.ok(railIdx >= 0, "expected left scroll anchor rail");
  assert.ok(viewportIdx > railIdx, "rail must sit on the left before viewport");
  assert.equal(html.split('data-slot="scroll-anchor-node"').length - 1, 2);
  assert.ok(html.includes('data-anchor-id="u1"'));
  assert.ok(html.includes('data-anchor-id="u2"'));
  assert.ok(html.includes('data-slot="message-scroller-button"'));

  // Single-turn non-scrollable SSR render omits rail clutter.
  const singleTurnHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "rail-single",
      locale: "zh-CN",
      messages: [
        makeMsg({ id: "u1", role: "user", text: "Only one" }),
        makeMsg({ id: "a1", role: "assistant", text: "Reply" }),
      ],
    }),
  );
  assert.equal(singleTurnHtml.includes('data-slot="scroll-anchor-rail"'), false);
});

test("collectScrollAnchorCandidates and SCROLL_ANCHOR_ACTIVE_OFFSET select newly anchored turn with subpixel rounding", () => {
  const viewport = {
    querySelectorAll: () =>
      [
        {
          dataset: { messageId: "u1" },
          getBoundingClientRect: () => ({ top: -180, bottom: -120 }),
        },
        {
          dataset: { messageId: "u2" },
          getBoundingClientRect: () => ({ top: -40, bottom: 20 }),
        },
        {
          dataset: { messageId: "u3" },
          // Anchored by MessageScroller at viewportTop(20) + topMargin(16) + peek(64) + subpixel rounding(0.8) = 100.8
          getBoundingClientRect: () => ({
            top: 20 + SCROLL_ANCHOR_TOP_MARGIN + SCROLL_ANCHOR_PEEK_OFFSET + 0.8,
            bottom: 150,
          }),
        },
      ] as unknown as NodeListOf<HTMLElement>,
  };

  const candidates = collectScrollAnchorCandidates(viewport);
  assert.equal(candidates.length, 3);
  assert.equal(
    findActiveScrollAnchorId(candidates, 20, SCROLL_ANCHOR_ACTIVE_OFFSET),
    "u3",
  );
  // Scrolling down so u3 is well below the anchor line keeps u2 active.
  assert.equal(
    findActiveScrollAnchorId(
      [
        { messageId: "u1", top: -300, bottom: -240 },
        { messageId: "u2", top: -40, bottom: 20 },
        { messageId: "u3", top: 220, bottom: 280 },
      ],
      20,
      SCROLL_ANCHOR_ACTIVE_OFFSET,
    ),
    "u2",
  );
});

test("MessageList aligns scroller top spacing and keeps stable MessageScrollerItem ids across TurnGroupRow transition", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-rail-stable-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { MessageList } = await bundleAndImport<{
    MessageList: ComponentType<{
      sessionKey?: string;
      messages: ChatMessage[];
      locale: LocaleId;
      hideThinkingBlock?: boolean;
      isStreaming?: boolean;
    }>;
  }>(dir, "src/sidepanel/components/MessageList.tsx", "message-list-stable");

  const singleStepHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "stable-1",
      locale: "zh-CN",
      isStreaming: true,
      messages: [
        makeMsg({ id: "u1", role: "user", text: "First" }),
        makeMsg({ id: "a1", role: "assistant", text: "Answer 1" }),
        makeMsg({ id: "u2", role: "user", text: "Second" }),
        makeMsg({ id: "a2", role: "assistant", thinking: "Thinking...", streaming: true }),
      ],
    }),
  );

  // Content uses pt-0 pb-4 with first:mt-4 on items so scrollMargin=16 matches MessageScroller visibility.
  assert.match(singleStepHtml, /data-slot="message-scroller-content"[^>]*class="[^"]*pt-0 pb-4/);
  assert.ok(singleStepHtml.includes('data-message-id="a2"'));

  // Trailing newly sent user message must be the last MessageScrollerItem so MessageScroller
  // detects and anchors to it natively instead of scanning a trailing placeholder.
  const trailingUserHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "stable-1",
      locale: "zh-CN",
      isStreaming: true,
      messages: [
        makeMsg({ id: "u1", role: "user", text: "First" }),
        makeMsg({ id: "a1", role: "assistant", text: "Answer 1" }),
        makeMsg({ id: "u2", role: "user", text: "Second" }),
      ],
    }),
  );
  const lastMsgIdMatch = [...trailingUserHtml.matchAll(/data-message-id="([^"]+)"/g)].at(-1);
  assert.equal(lastMsgIdMatch?.[1], "u2");

  const multiStepHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "stable-1",
      locale: "zh-CN",
      isStreaming: true,
      messages: [
        makeMsg({ id: "u1", role: "user", text: "First" }),
        makeMsg({ id: "a1", role: "assistant", text: "Answer 1" }),
        makeMsg({ id: "u2", role: "user", text: "Second" }),
        makeMsg({
          id: "a2",
          role: "assistant",
          thinking: "Thinking...",
          toolCalls: [{ id: "tc1", name: "read", args: "{}", status: "running" }],
          streaming: true,
        }),
      ],
    }),
  );

  assert.ok(multiStepHtml.includes('data-slot="turn-execution-group"'));
  assert.ok(multiStepHtml.includes('data-message-id="a2"'));
  assert.equal(
    singleStepHtml.split('data-slot="message-scroller-item"').length,
    multiStepHtml.split('data-slot="message-scroller-item"').length,
  );
});
