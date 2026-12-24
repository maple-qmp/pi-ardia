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

type MessageListModule = {
  MessageList: ComponentType<{
    messages: ChatMessage[];
    locale: LocaleId;
    hideThinkingBlock: boolean;
    onEditMessage?: (messageId: string, nextText: string) => void;
    onRetryMessage?: (assistantMessageId: string) => void;
  }>;
  getUserActionBarClassName: (copied: boolean) => string;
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

test("MessageList places user action bar on the left with hover/focus hiding and narrow-sidebar guards while keeping assistant footer visible", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-ui-polish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { MessageList, getUserActionBarClassName } = await bundleAndImport<MessageListModule>(
    dir,
    "src/sidepanel/components/MessageList.tsx",
    "message-list",
  );

  const now = new Date(2026, 11, 25, 10, 15, 0).getTime();
  const messages: ChatMessage[] = [
    {
      id: "u1",
      role: "user",
      text: "USER_BUBBLE_TEXT",
      thinking: "",
      toolCalls: [],
      timestamp: now,
    },
    {
      id: "a1",
      role: "assistant",
      text: "ASSISTANT_BODY_TEXT",
      thinking: "",
      toolCalls: [],
      timestamp: now + 1000,
      streaming: false,
    },
  ];

  const html = renderToStaticMarkup(
    createElement(MessageList, {
      messages,
      locale: "zh-CN",
      hideThinkingBlock: false,
      onEditMessage: () => {},
      onRetryMessage: () => {},
    }),
  );

  // User action bar must precede user bubble text (left side of bubble).
  const actionsIdx = html.indexOf("data-user-message-actions");
  const bubbleTextIdx = html.indexOf("USER_BUBBLE_TEXT");
  assert.ok(actionsIdx >= 0, "expected user action bar marker");
  assert.ok(bubbleTextIdx > actionsIdx, "user action bar must appear to the left of user bubble");

  const defaultBarClass = getUserActionBarClassName(false);
  for (const cls of [
    "shrink-0",
    "whitespace-nowrap",
    "opacity-0",
    "pointer-events-none",
    "group-hover:opacity-100",
    "group-hover:pointer-events-auto",
    "group-focus-within:opacity-100",
    "group-focus-within:pointer-events-auto",
  ]) {
    assert.ok(defaultBarClass.includes(cls), `missing class ${cls} in ${defaultBarClass}`);
  }

  const copiedBarClass = getUserActionBarClassName(true);
  assert.ok(copiedBarClass.includes("opacity-100"));
  assert.ok(copiedBarClass.includes("pointer-events-auto"));
  assert.equal(copiedBarClass.includes("opacity-0"), false);

  // User bubble must allow shrinking and cap width at 80% for narrow side panels.
  assert.match(html, /class="[^"]*min-w-0[^"]*max-w-\[80%\][^"]*">USER_BUBBLE_TEXT</);

  // Assistant footer remains after assistant body and keeps existing visible classes.
  const assistantBodyIdx = html.indexOf("ASSISTANT_BODY_TEXT");
  const retryBtnIdx = html.indexOf('aria-label="重试"');
  assert.ok(assistantBodyIdx >= 0 && retryBtnIdx > assistantBodyIdx);
  const assistantSlice = html.slice(assistantBodyIdx, retryBtnIdx + 40);
  assert.equal(assistantSlice.includes("opacity-0 pointer-events-none"), false);
  assert.ok(assistantSlice.includes("opacity-70"));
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
