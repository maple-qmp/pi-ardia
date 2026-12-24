import assert from "node:assert/strict";
import test from "node:test";
import {
  appendOptimisticUserMessage,
  applyRpcEvent,
  createEmptyChatState,
  parseHistoryMessages,
  replayLiveEvents,
} from "../src/sidepanel/lib/chat-state.ts";
import {
  canEditUserMessage,
  canRetryAssistantMessage,
  findPrecedingUserMessage,
  formatMessageTimestamp,
  matchForkEntryId,
} from "../src/sidepanel/lib/message-actions.ts";
import { canUnlockComposer } from "../src/sidepanel/lib/session-loading.ts";
import {
  clampThinkingLevel,
  deriveThinkingLevelsFromModel,
  resolveAvailableThinkingLevels,
} from "../src/sidepanel/lib/thinking-levels.ts";
import { streamedToolPath, toolSummary } from "../src/sidepanel/lib/tool-summary.ts";

test("parseHistoryMessages strips browser context, attaches tool results, and handles errors/aborts", () => {
  const baseTs = 1_700_000_000_000;
  const messages = parseHistoryMessages([
    {
      role: "user",
      timestamp: baseTs,
      content: [
        {
          type: "text",
          text: "Explain this\n\n<pi-ardia-browser-context>\nurl: https://example.com\ntitle: Ex\n</pi-ardia-browser-context>",
        },
      ],
    },
    {
      role: "assistant",
      timestamp: baseTs + 100,
      content: [
        { type: "thinking", thinking: "Let me check the file." },
        { type: "text", text: "Reading now." },
        {
          type: "toolCall",
          id: "tc-1",
          name: "read",
          arguments: { path: "/repo/src/app.ts", startLine: 1, endLine: 20 },
        },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "tc-1",
      timestamp: baseTs + 350,
      isError: false,
      content: [{ type: "text", text: "export const ok = true;" }],
      details: { diff: "+1 -0" },
    },
    {
      role: "assistant",
      timestamp: baseTs + 500,
      stopReason: "aborted",
      content: [{ type: "text", text: "Partial" }],
    },
    {
      role: "assistant",
      timestamp: baseTs + 600,
      stopReason: "error",
      errorMessage: "Provider 503",
      content: [],
    },
  ]);

  assert.equal(messages.length, 4);
  assert.equal(messages[0]?.role, "user");
  assert.equal(messages[0]?.text, "Explain this");

  assert.equal(messages[1]?.role, "assistant");
  assert.equal(messages[1]?.thinking, "Let me check the file.");
  assert.equal(messages[1]?.text, "Reading now.");
  assert.equal(messages[1]?.toolCalls.length, 1);
  assert.equal(messages[1]?.toolCalls[0]?.status, "success");
  assert.equal(messages[1]?.toolCalls[0]?.output, "export const ok = true;");
  assert.equal(messages[1]?.toolCalls[0]?.diff, "+1 -0");
  assert.equal(messages[1]?.toolCalls[0]?.durationMs, 250);

  assert.equal(messages[2]?.aborted, true);
  assert.equal(messages[2]?.errorMessage, undefined);

  assert.equal(messages[3]?.errorMessage, "Provider 503");
});

test("applyRpcEvent streams text, thinking, tools, deduplicates optimistic user msg, and records stderr", () => {
  let state = createEmptyChatState();
  state = appendOptimisticUserMessage(state, "Hello");
  assert.equal(state.messages.length, 1);
  assert.equal(state.isStreaming, true);

  // Matching user echo should not duplicate the optimistic bubble.
  state = applyRpcEvent(state, {
    type: "message_start",
    message: {
      role: "user",
      content: [
        {
          type: "text",
          text: "Hello\n\n<pi-ardia-browser-context>\nurl: https://example.com\n</pi-ardia-browser-context>",
        },
      ],
    },
  });
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0]?.optimistic, false);

  state = applyRpcEvent(state, { type: "message_start", message: { role: "assistant" } });
  state = applyRpcEvent(state, {
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "plan " },
  });
  state = applyRpcEvent(state, {
    type: "message_update",
    assistantMessageEvent: { type: "thinking_end", contentIndex: 0 },
  });
  state = applyRpcEvent(state, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Hi " },
  });
  state = applyRpcEvent(state, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "there" },
  });
  state = applyRpcEvent(state, {
    type: "message_update",
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex: 2,
      id: "call-1",
      toolName: "bash",
    },
  });
  state = applyRpcEvent(state, {
    type: "message_update",
    assistantMessageEvent: {
      type: "toolcall_end",
      contentIndex: 2,
      toolCall: { id: "call-1", name: "bash", arguments: { command: "ls -la" } },
    },
  });
  state = applyRpcEvent(state, { type: "tool_execution_start", toolCallId: "call-1" });
  state = applyRpcEvent(state, {
    type: "tool_execution_end",
    toolCallId: "call-1",
    isError: false,
    result: { content: [{ type: "text", text: "README.md" }] },
  });
  state = applyRpcEvent(state, { type: "pi_stderr", line: "warning: slow startup" });
  state = applyRpcEvent(state, {
    type: "message_end",
    message: { role: "assistant" },
  });
  state = applyRpcEvent(state, { type: "agent_settled" });

  assert.equal(state.messages.length, 2);
  const assistant = state.messages[1]!;
  assert.equal(assistant.thinking, "plan ");
  assert.equal(assistant.thinkingDone, true);
  assert.equal(assistant.text, "Hi there");
  assert.equal(assistant.streaming, false);
  assert.equal(assistant.toolCalls.length, 1);
  assert.equal(assistant.toolCalls[0]?.status, "success");
  assert.equal(assistant.toolCalls[0]?.output, "README.md");
  assert.equal(state.isStreaming, false);
  assert.deepEqual(state.loadErrors, ["warning: slow startup"]);
});

test("replayLiveEvents restores in-flight streaming snapshot after reattach", () => {
  const base = createEmptyChatState();
  const replayed = replayLiveEvents(base, [
    { type: "agent_start" },
    { type: "message_start", message: { role: "assistant" } },
    {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "still working" },
    },
  ]);

  assert.equal(replayed.isStreaming, true);
  assert.equal(replayed.messages.length, 1);
  assert.equal(replayed.messages[0]?.text, "still working");
  assert.equal(replayed.messages[0]?.streaming, true);
});

test("replayLiveEvents marks tool call running even if tool_execution_start arrives before message_start", () => {
  const replayed = replayLiveEvents(createEmptyChatState(), [
    { type: "agent_start" },
    { type: "tool_execution_start", toolCallId: "tc-early" },
    { type: "message_start", message: { role: "assistant" } },
    {
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 0,
        id: "tc-early",
        toolName: "bash",
      },
    },
  ]);

  assert.equal(replayed.messages[0]?.toolCalls[0]?.id, "tc-early");
  assert.equal(replayed.messages[0]?.toolCalls[0]?.status, "running");
  assert.equal(replayed.pendingToolStarts, undefined);
});

test("toolSummary, streamedToolPath, clampThinkingLevel, and canUnlockComposer behave correctly", () => {
  assert.deepEqual(
    toolSummary("bash", JSON.stringify({ command: "pnpm test" })),
    { name: "$", args: "pnpm test" },
  );
  assert.deepEqual(
    toolSummary(
      "read",
      JSON.stringify({ path: "/repo/src/index.ts", startLine: 10, endLine: 30 }),
      "/repo",
    ),
    { name: "read", args: "./src/index.ts [10-30]", filePath: "/repo/src/index.ts" },
  );
  assert.equal(
    streamedToolPath("edit", '{"path":"/repo/src/app.ts","oldText":"a', "/repo"),
    "./src/app.ts",
  );
  assert.equal(clampThinkingLevel("xhigh", ["off", "low", "medium"]), "medium");
  assert.equal(clampThinkingLevel("low", ["off", "low", "medium"]), "low");
  assert.equal(clampThinkingLevel("low", []), "");

  assert.equal(
    canUnlockComposer({ connected: true, stateLoaded: true, historyLoaded: true }),
    true,
  );
  assert.equal(
    canUnlockComposer({ connected: true, stateLoaded: true, historyLoaded: false }),
    false,
  );
  assert.equal(
    canUnlockComposer({ connected: false, stateLoaded: true, historyLoaded: true }),
    false,
  );
});

test("thinking-levels resolves real pi model schemas accurately", () => {
  assert.deepEqual(deriveThinkingLevelsFromModel({ reasoning: false }), ["off"]);
  assert.deepEqual(deriveThinkingLevelsFromModel({ reasoning: true }), [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
  ]);
  assert.deepEqual(
    deriveThinkingLevelsFromModel({
      reasoning: true,
      thinkingLevelMap: { xhigh: "xhigh", max: "max", minimal: null },
    }),
    ["off", "low", "medium", "high", "xhigh", "max"],
  );
  assert.deepEqual(
    deriveThinkingLevelsFromModel({
      supportedThinkingLevels: ["off", "low", "high", "low"],
    }),
    ["off", "low", "high"],
  );
  assert.deepEqual(
    deriveThinkingLevelsFromModel({
      thinkingLevels: ["off", "medium"],
    }),
    ["off", "medium"],
  );
  assert.deepEqual(deriveThinkingLevelsFromModel({}), []);

  // RPC response takes priority when non-empty; falls back to model metadata otherwise.
  assert.deepEqual(
    resolveAvailableThinkingLevels(["off", "high"], { reasoning: false }),
    ["off", "high"],
  );
  assert.deepEqual(
    resolveAvailableThinkingLevels([], { reasoning: true }),
    ["off", "minimal", "low", "medium", "high"],
  );
  assert.deepEqual(
    resolveAvailableThinkingLevels(undefined, { reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }),
    ["off", "minimal", "low", "medium", "high", "xhigh"],
  );
});

test("message-actions handles copy/edit/retry gating, fork matching, and timestamp formatting", () => {
  const baseTs = new Date(2026, 11, 25, 9, 5, 42).getTime();
  const sameDayNow = new Date(2026, 11, 25, 14, 30, 0).getTime();
  const nextDayNow = new Date(2026, 11, 26, 8, 0, 0).getTime();

  assert.deepEqual(formatMessageTimestamp(baseTs, sameDayNow), {
    label: "09:05",
    full: "2026-12-25 09:05:42",
  });
  assert.deepEqual(formatMessageTimestamp(baseTs, nextDayNow), {
    label: "12-25 09:05",
    full: "2026-12-25 09:05:42",
  });
  assert.deepEqual(formatMessageTimestamp(0, sameDayNow), { label: "", full: "" });

  const messages = [
    {
      id: "u1",
      role: "user" as const,
      text: "First question",
      thinking: "",
      toolCalls: [],
      timestamp: baseTs,
    },
    {
      id: "a1",
      role: "assistant" as const,
      text: "First reply",
      thinking: "",
      toolCalls: [],
      timestamp: baseTs + 1000,
    },
    {
      id: "u2",
      role: "user" as const,
      text: "Explain this",
      thinking: "",
      toolCalls: [],
      timestamp: baseTs + 2000,
    },
    {
      id: "a2",
      role: "assistant" as const,
      text: "Streaming reply",
      thinking: "",
      toolCalls: [],
      timestamp: baseTs + 3000,
      streaming: false,
    },
  ];

  assert.equal(findPrecedingUserMessage(messages, "a2")?.id, "u2");
  assert.equal(findPrecedingUserMessage(messages, "u1"), null);

  assert.equal(
    canEditUserMessage({ composerUnlocked: true, isStreaming: false, message: messages[0]! }),
    true,
  );
  assert.equal(
    canEditUserMessage({ composerUnlocked: true, isStreaming: true, message: messages[0]! }),
    false,
  );
  assert.equal(
    canRetryAssistantMessage({
      composerUnlocked: true,
      isStreaming: false,
      messages,
      message: messages[3]!,
    }),
    true,
  );
  assert.equal(
    canRetryAssistantMessage({
      composerUnlocked: true,
      isStreaming: true,
      messages,
      message: messages[3]!,
    }),
    false,
  );

  // Fork matching strips <pi-ardia-browser-context> from pi's entry text.
  const forkEntries = [
    { entryId: "e-1", text: "First question" },
    {
      entryId: "e-2",
      text: "Explain this\n\n<pi-ardia-browser-context>\nurl: https://example.com\n</pi-ardia-browser-context>",
    },
  ];
  assert.equal(matchForkEntryId(forkEntries, messages, "u2"), "e-2");
  assert.equal(matchForkEntryId(forkEntries, messages, "missing"), null);
});

test("applyRpcEvent preserves first-received timestamp when stream omits timestamp", () => {
  let state = createEmptyChatState();
  state = appendOptimisticUserMessage(state, "Ping");
  const initialUserTs = state.messages[0]!.timestamp;

  // Echo without timestamp keeps the optimistic first-received timestamp.
  state = applyRpcEvent(state, {
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: "Ping" }] },
  });
  assert.equal(state.messages[0]!.timestamp, initialUserTs);

  state = applyRpcEvent(state, {
    type: "message_start",
    message: { role: "assistant" },
  });
  const initialAsstTs = state.messages[1]!.timestamp;
  state = applyRpcEvent(state, {
    type: "message_end",
    message: { role: "assistant" },
  });
  assert.equal(state.messages[1]!.timestamp, initialAsstTs);

  // Explicit timestamp on message_end wins when provided.
  state = applyRpcEvent(state, {
    type: "message_start",
    message: { role: "assistant", timestamp: 1_700_000_123_000 },
  });
  state = applyRpcEvent(state, {
    type: "message_end",
    message: { role: "assistant", timestamp: 1_700_000_456_000 },
  });
  assert.equal(state.messages[2]!.timestamp, 1_700_000_456_000);
});
