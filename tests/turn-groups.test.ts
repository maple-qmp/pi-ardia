import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LocaleId } from "../src/shared/protocol.ts";
import type {
  ChatMessage,
  PendingExtensionInteraction,
} from "../src/sidepanel/lib/chat-state.ts";
import {
  buildTurnRenderItems,
  formatTurnGroupSummary,
  formatTurnProgressLabel,
  resolveTurnGroupNextOpen,
} from "../src/sidepanel/lib/turn-groups.ts";

type MessageListModule = {
  MessageList: ComponentType<{
    sessionKey?: string;
    messages: ChatMessage[];
    locale: LocaleId;
    hideThinkingBlock?: boolean;
    workspace?: string | null;
    composerUnlocked?: boolean;
    isStreaming?: boolean;
    pendingInteraction?: PendingExtensionInteraction | null;
    onEditFromHere?: (messageId: string) => void;
    onNewSessionFromMessage?: (messageId: string) => void;
    onRetryMessage?: (assistantMessageId: string) => void;
    onRespondExtensionUi?: (response: {
      id: string;
      value?: string;
      confirmed?: boolean;
      cancelled?: true;
    }) => void;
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

function makeMsg(
  overrides: Partial<ChatMessage> & { id: string; role: ChatMessage["role"] },
): ChatMessage {
  return {
    text: "",
    thinking: "",
    toolCalls: [],
    timestamp: 1_700_000_000_000,
    streaming: false,
    ...overrides,
  };
}

test("buildTurnRenderItems aggregates multi-step turns without mutating messages and keeps single steps standalone", () => {
  const base = 1_700_000_000_000;

  // 1. Plain single assistant answer -> standalone message.
  const plain: ChatMessage[] = [
    makeMsg({ id: "u1", role: "user", text: "Hi", timestamp: base }),
    makeMsg({ id: "a1", role: "assistant", text: "Hello!", timestamp: base + 500 }),
  ];
  const plainItems = buildTurnRenderItems(plain, { hideThinkingBlock: false, isStreaming: false });
  assert.deepEqual(
    plainItems.map((i) => i.kind),
    ["message", "message"],
  );

  // 2. Single thinking OR single tool call -> standalone message (no double-folding).
  const singleThink: ChatMessage[] = [
    makeMsg({ id: "u1", role: "user", text: "Why?", timestamp: base }),
    makeMsg({
      id: "a1",
      role: "assistant",
      thinking: "Just thinking",
      thinkingDone: true,
      text: "Because.",
      timestamp: base + 500,
    }),
  ];
  assert.deepEqual(
    buildTurnRenderItems(singleThink, { hideThinkingBlock: false, isStreaming: false }).map(
      (i) => i.kind,
    ),
    ["message", "message"],
  );

  const singleTool: ChatMessage[] = [
    makeMsg({ id: "u1", role: "user", text: "Read", timestamp: base }),
    makeMsg({
      id: "a1",
      role: "assistant",
      toolCalls: [{ id: "t1", name: "read", args: '{"path":"a.ts"}', status: "success", durationMs: 40 }],
      text: "Done.",
      timestamp: base + 500,
    }),
  ];
  assert.deepEqual(
    buildTurnRenderItems(singleTool, { hideThinkingBlock: false, isStreaming: false }).map(
      (i) => i.kind,
    ),
    ["message", "message"],
  );

  // 3. Multi-step turn: thinking + tool1 + system retry note + tool2 + intermediate error + final reply.
  const multi: ChatMessage[] = [
    makeMsg({ id: "u1", role: "user", text: "Refactor", timestamp: base }),
    makeMsg({
      id: "a1",
      role: "assistant",
      thinking: "Plan step",
      thinkingDone: true,
      thinkingDurationMs: 1200,
      toolCalls: [
        { id: "t1", name: "read", args: '{"path":"a.ts"}', status: "success", durationMs: 300 },
      ],
      timestamp: base + 1000,
    }),
    makeMsg({ id: "sys1", role: "system", text: "Retrying (1/3)", level: "warn", timestamp: base + 1500 }),
    makeMsg({
      id: "a2",
      role: "assistant",
      thinking: "Adjust plan",
      thinkingDone: true,
      thinkingDurationMs: 800,
      toolCalls: [
        { id: "t2", name: "bash", args: '{"command":"pnpm test"}', status: "error", output: "FAIL", durationMs: 1700 },
      ],
      errorMessage: "Command failed",
      timestamp: base + 2000,
    }),
    makeMsg({
      id: "a3",
      role: "assistant",
      text: "Here is what broke.",
      timestamp: base + 5000,
    }),
  ];
  const snapshotBefore = JSON.stringify(multi);
  const items = buildTurnRenderItems(multi, { hideThinkingBlock: false, isStreaming: false });
  assert.equal(JSON.stringify(multi), snapshotBefore, "must not mutate original ChatMessage[]");
  assert.equal(items.length, 2);
  assert.equal(items[0]?.kind, "message");
  assert.equal(items[1]?.kind, "turn_group");
  if (items[1]?.kind === "turn_group") {
    const { group, finalMessage, finalMessageIndex, trailingNotices } = items[1];
    assert.equal(group.thinkingCount, 2);
    assert.equal(group.toolCount, 2);
    assert.equal(group.failedCount, 1);
    assert.equal(group.hasError, true);
    assert.equal(group.totalDurationMs, 4000);
    assert.equal(group.isExecuting, false);
    assert.equal(group.steps.length, 4);
    assert.equal(group.latestStep?.kind, "tool");
    assert.equal(finalMessage?.id, "a3");
    assert.equal(finalMessageIndex, 4);
    // System retry notice & intermediate error must NEVER be swallowed into the collapsed group.
    assert.equal(trailingNotices.length, 2);
    assert.equal(trailingNotices[0]?.kind, "system");
    assert.equal(trailingNotices[1]?.kind, "assistant_error");
  }

  // 4. Streaming trailing turn stays isExecuting=true until final answer text starts with settled tools.
  const streamingTools: ChatMessage[] = [
    makeMsg({ id: "u1", role: "user", text: "Check", timestamp: base }),
    makeMsg({
      id: "a1",
      role: "assistant",
      thinking: "Step 1",
      thinkingDone: true,
      toolCalls: [{ id: "t1", name: "read", args: '{"path":"a.ts"}', status: "success", durationMs: 200 }],
      timestamp: base + 1000,
    }),
    makeMsg({
      id: "a2",
      role: "assistant",
      toolCalls: [{ id: "t2", name: "bash", args: '{"command":"ls"}', status: "running", startedAt: base + 1500 }],
      timestamp: base + 1500,
    }),
  ];
  const execItems = buildTurnRenderItems(streamingTools, { hideThinkingBlock: false, isStreaming: true });
  assert.equal(execItems[1]?.kind, "turn_group");
  if (execItems[1]?.kind === "turn_group") {
    assert.equal(execItems[1].group.isExecuting, true);
    assert.equal(execItems[1].group.latestStep?.kind, "tool");
    assert.match(formatTurnProgressLabel(execItems[1].group, "zh-CN", undefined, 2500), /正在处理 · 第 3 步/);
    assert.match(formatTurnProgressLabel(execItems[1].group, "zh-CN", undefined, 2500), /2\.5s/);
  }

  const settledSummary = formatTurnGroupSummary(
    {
      thinkingCount: 2,
      toolCount: 3,
      failedCount: 0,
      hasError: false,
      totalDurationMs: 4200,
    },
    "zh-CN",
  );
  assert.equal(settledSummary, "已思考 2 次 · 调用 3 个工具（4.2s）");
});

test("resolveTurnGroupNextOpen collapses after completion even with errors, while preserving pending interaction and user toggle", () => {
  // Normal streaming -> completed auto-collapses.
  assert.equal(
    resolveTurnGroupNextOpen({
      wasExecuting: true,
      isExecuting: false,
      hadError: false,
      hasError: false,
      hasPendingInteraction: false,
      userToggled: false,
      currentOpen: true,
    }),
    false,
  );
  // Error present on completion also collapses.
  assert.equal(
    resolveTurnGroupNextOpen({
      wasExecuting: true,
      isExecuting: false,
      hadError: true,
      hasError: true,
      hasPendingInteraction: false,
      userToggled: false,
      currentOpen: true,
    }),
    false,
  );
  // New error respects user's collapsed choice instead of forcing open.
  assert.equal(
    resolveTurnGroupNextOpen({
      wasExecuting: false,
      isExecuting: false,
      hadError: false,
      hasError: true,
      hasPendingInteraction: false,
      userToggled: true,
      currentOpen: false,
    }),
    false,
  );
  // Pending interaction keeps group visible.
  assert.equal(
    resolveTurnGroupNextOpen({
      wasExecuting: true,
      isExecuting: false,
      hadError: false,
      hasError: false,
      hasPendingInteraction: true,
      userToggled: false,
      currentOpen: false,
    }),
    true,
  );
  // Manual user toggle preserved on normal completion.
  assert.equal(
    resolveTurnGroupNextOpen({
      wasExecuting: true,
      isExecuting: false,
      hadError: false,
      hasError: false,
      hasPendingInteraction: false,
      userToggled: true,
      currentOpen: true,
    }),
    true,
  );
});

test("MessageList SSR renders streaming latest-step, collapsed summary (even on error), visible interaction card, and branch buttons", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-turn-groups-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { MessageList } = await bundleAndImport<MessageListModule>(
    dir,
    "src/sidepanel/components/MessageList.tsx",
    "message-list-turn-groups",
  );
  const now = new Date(2026, 11, 25, 14, 0, 0).getTime();

  // 1. Streaming multi-step turn: shows progress label and ONLY latest step outside collapsed timeline.
  const streamingHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "tg-stream",
      locale: "zh-CN",
      composerUnlocked: true,
      isStreaming: true,
      messages: [
        makeMsg({ id: "u1", role: "user", text: "Inspect repo", timestamp: now }),
        makeMsg({
          id: "a1",
          role: "assistant",
          thinking: "EARLIER_HIDDEN_THOUGHT",
          thinkingDone: true,
          toolCalls: [
            { id: "t1", name: "read", args: '{"path":"early.ts"}', status: "success", durationMs: 120 },
          ],
          timestamp: now + 500,
        }),
        makeMsg({
          id: "a2",
          role: "assistant",
          toolCalls: [
            { id: "t2", name: "bash", args: '{"command":"pnpm test"}', status: "running", startedAt: now + 1000 },
          ],
          timestamp: now + 1000,
        }),
      ],
    }),
  );
  assert.ok(streamingHtml.includes('data-slot="turn-execution-group"'));
  assert.ok(streamingHtml.includes('data-executing="true"'));
  assert.match(streamingHtml, /正在处理 · 第 3 步/);
  assert.ok(streamingHtml.includes('data-slot="turn-latest-step"'));
  assert.ok(streamingHtml.includes("pnpm test"), "latest running step must be visible");
  assert.equal(streamingHtml.includes("early.ts"), false, "earlier completed step must stay hidden while streaming collapsed");

  // 2. Completed normal multi-step turn: auto-collapsed summary bar + final answer + branch buttons.
  const doneHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "tg-done",
      locale: "zh-CN",
      composerUnlocked: true,
      isStreaming: false,
      onEditFromHere: () => {},
      onNewSessionFromMessage: () => {},
      onRetryMessage: () => {},
      messages: [
        makeMsg({ id: "u1", role: "user", text: "Inspect repo", timestamp: now }),
        makeMsg({
          id: "a1",
          role: "assistant",
          thinking: "HIDDEN_PLAN",
          thinkingDone: true,
          thinkingDurationMs: 1500,
          toolCalls: [
            { id: "t1", name: "read", args: '{"path":"a.ts"}', status: "success", durationMs: 500 },
          ],
          timestamp: now + 1000,
        }),
        makeMsg({
          id: "a2",
          role: "assistant",
          toolCalls: [
            { id: "t2", name: "bash", args: '{"command":"ls"}', status: "success", durationMs: 1000 },
          ],
          timestamp: now + 2000,
        }),
        makeMsg({ id: "a3", role: "assistant", text: "FINAL_REPLY", timestamp: now + 3000 }),
      ],
    }),
  );
  assert.ok(doneHtml.includes('data-slot="turn-execution-group"'));
  assert.ok(doneHtml.includes('data-executing="false"'));
  assert.ok(doneHtml.includes('data-state="closed"'));
  assert.ok(doneHtml.includes("已思考 1 次 · 调用 2 个工具（3.0s）"));
  assert.ok(doneHtml.includes("FINAL_REPLY"));
  assert.ok(doneHtml.includes('aria-label="从此处编辑"'));
  // Both user and final assistant message footers expose New session from message.
  assert.equal(doneHtml.split('aria-label="从此消息新建会话"').length - 1, 2);

  // 3. Error step: red indicator + failed count badge shown on summary, but group stays collapsed after completion.
  const errorHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "tg-error",
      locale: "zh-CN",
      composerUnlocked: true,
      isStreaming: false,
      messages: [
        makeMsg({ id: "u1", role: "user", text: "Run tests", timestamp: now }),
        makeMsg({
          id: "a1",
          role: "assistant",
          thinking: "Check suite",
          thinkingDone: true,
          toolCalls: [
            { id: "t1", name: "read", args: '{"path":"ok.ts"}', status: "success", durationMs: 50 },
            {
              id: "t2",
              name: "bash",
              args: '{"command":"pnpm test"}',
              status: "error",
              output: "AssertionError: boom",
              durationMs: 250,
            },
          ],
          timestamp: now + 1000,
        }),
        makeMsg({ id: "a2", role: "assistant", text: "Found failure.", timestamp: now + 2000 }),
      ],
    }),
  );
  assert.ok(errorHtml.includes('data-has-error="true"'));
  assert.ok(errorHtml.includes("1 步失败"));
  const groupOpenMatch = errorHtml.match(/data-slot="turn-execution-group"[\s\S]*?data-state="(open|closed)"/);
  assert.equal(groupOpenMatch?.[1], "closed", "completed turn group must stay collapsed even with errors");
  assert.equal(errorHtml.includes("AssertionError: boom"), false, "errored tool output stays collapsed until expanded");

  // 4. Pending interaction card renders OUTSIDE any collapsible region and keeps group open.
  const interactionHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "tg-interact",
      locale: "zh-CN",
      composerUnlocked: true,
      isStreaming: false,
      pendingInteraction: {
        id: "ui-99",
        method: "confirm",
        title: "Delete temporary file?",
        message: "Confirm action",
      },
      onRespondExtensionUi: () => {},
      messages: [
        makeMsg({ id: "u1", role: "user", text: "Cleanup", timestamp: now }),
        makeMsg({
          id: "a1",
          role: "assistant",
          thinking: "Checking files",
          thinkingDone: true,
          toolCalls: [
            { id: "t1", name: "read", args: '{"path":"tmp.txt"}', status: "success", durationMs: 30 },
          ],
          timestamp: now + 1000,
        }),
      ],
    }),
  );
  assert.ok(interactionHtml.includes('data-slot="extension-interaction-card"'));
  assert.ok(interactionHtml.includes("Delete temporary file?"));
  assert.ok(interactionHtml.includes("Confirm action"));
  const interactGroupIdx = interactionHtml.indexOf('data-slot="turn-execution-group"');
  const interactCardIdx = interactionHtml.indexOf('data-slot="extension-interaction-card"');
  const interactContentEnd = interactionHtml.indexOf('data-slot="message-scroller-button"');
  assert.ok(interactCardIdx > interactGroupIdx && interactCardIdx < interactContentEnd);
  const groupStateMatch = interactionHtml.match(/data-slot="turn-execution-group"[\s\S]*?data-state="(open|closed)"/);
  assert.equal(groupStateMatch?.[1], "open", "group must stay open while interaction is pending");

  // 5. Final assistant message carrying errorMessage keeps error indicator + error text visible, while group stays collapsed.
  const finalErrMessages: ChatMessage[] = [
    makeMsg({ id: "u1", role: "user", text: "Deploy", timestamp: now }),
    makeMsg({
      id: "a1",
      role: "assistant",
      thinking: "Check state",
      thinkingDone: true,
      toolCalls: [
        { id: "t1", name: "read", args: '{"path":"ok.ts"}', status: "success", durationMs: 30 },
      ],
      timestamp: now + 500,
    }),
    makeMsg({
      id: "a2",
      role: "assistant",
      errorMessage: "Provider 503",
      timestamp: now + 1000,
    }),
  ];
  const finalErrItems = buildTurnRenderItems(finalErrMessages, {
    hideThinkingBlock: false,
    isStreaming: false,
  });
  assert.equal(finalErrItems[1]?.kind, "turn_group");
  if (finalErrItems[1]?.kind === "turn_group") {
    assert.equal(finalErrItems[1].group.hasError, true);
  }
  const finalErrHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "tg-final-err",
      locale: "zh-CN",
      composerUnlocked: true,
      isStreaming: false,
      messages: finalErrMessages,
    }),
  );
  assert.ok(finalErrHtml.includes('data-has-error="true"'));
  assert.ok(finalErrHtml.includes("Provider 503"));
  const finalErrState = finalErrHtml.match(/data-slot="turn-execution-group"[\s\S]*?data-state="(open|closed)"/);
  assert.equal(finalErrState?.[1], "closed", "completed turn group must stay collapsed even when final message errors");
});
