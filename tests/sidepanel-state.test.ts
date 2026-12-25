import assert from "node:assert/strict";
import test from "node:test";
import {
  appendOptimisticUserMessage,
  applyRpcEvent,
  createEmptyChatState,
  parseHistoryMessages,
  replayLiveEvents,
  resetStreamingState,
} from "../src/sidepanel/lib/chat-state.ts";
import {
  canBranchFromMessage,
  canEditUserMessage,
  canRetryAssistantMessage,
  executeRetryTurn,
  findPrecedingUserMessage,
  formatMessageTimestamp,
  isLastAssistantInTurn,
  matchForkEntryId,
  resolveActiveBranchEntryId,
  shouldShowAssistantFooter,
} from "../src/sidepanel/lib/message-actions.ts";
import { canUnlockComposer } from "../src/sidepanel/lib/session-loading.ts";
import {
  clampThinkingLevel,
  deriveThinkingLevelsFromModel,
  resolveAvailableThinkingLevels,
} from "../src/sidepanel/lib/thinking-levels.ts";
import { getThinkingPreview, streamedToolPath, toolSummary } from "../src/sidepanel/lib/tool-summary.ts";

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

test("applyRpcEvent handles thinking_end content, implicit thinkingDone, and message_end content fallback", () => {
  // 1. thinking_end carrying content without prior thinking_delta.
  let s1 = createEmptyChatState();
  s1 = applyRpcEvent(s1, { type: "message_start", message: { role: "assistant" } });
  s1 = applyRpcEvent(s1, {
    type: "message_update",
    assistantMessageEvent: {
      type: "thinking_end",
      contentIndex: 0,
      content: "Full reasoning from thinking_end",
    },
  });
  assert.equal(s1.messages[0]?.thinking, "Full reasoning from thinking_end");
  assert.equal(s1.messages[0]?.thinkingDone, true);

  // 2. text_delta after thinking_delta marks thinkingDone = true even without thinking_end.
  let s2 = createEmptyChatState();
  s2 = applyRpcEvent(s2, { type: "message_start", message: { role: "assistant" } });
  s2 = applyRpcEvent(s2, {
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "draft " },
  });
  assert.equal(s2.messages[0]?.thinkingDone, false);
  s2 = applyRpcEvent(s2, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Answer" },
  });
  assert.equal(s2.messages[0]?.thinkingDone, true);

  // 3. toolcall_start after thinking_delta also marks thinkingDone = true.
  let s3 = createEmptyChatState();
  s3 = applyRpcEvent(s3, { type: "message_start", message: { role: "assistant" } });
  s3 = applyRpcEvent(s3, {
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "plan" },
  });
  assert.equal(s3.messages[0]?.thinkingDone, false);
  s3 = applyRpcEvent(s3, {
    type: "message_update",
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex: 1,
      id: "tc-1",
      toolName: "read",
    },
  });
  assert.equal(s3.messages[0]?.thinkingDone, true);

  // 4. message_end carrying message.content thinking/text blocks fills empty buffer.
  let s4 = createEmptyChatState();
  s4 = applyRpcEvent(s4, { type: "message_start", message: { role: "assistant" } });
  s4 = applyRpcEvent(s4, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Fallback reasoning" },
        { type: "text", text: "Fallback answer" },
      ],
    },
  });
  assert.equal(s4.messages[0]?.thinking, "Fallback reasoning");
  assert.equal(s4.messages[0]?.text, "Fallback answer");
  assert.equal(s4.messages[0]?.thinkingDone, true);
  assert.equal(s4.messages[0]?.streaming, false);
});

test("shouldShowAssistantFooter and isLastAssistantInTurn handle multi-step, streaming, abort, and error turns", () => {
  const ts = 1_700_000_000_000;
  const makeMsg = (overrides: Record<string, unknown> & { id: string; role: "user" | "assistant" | "system" }) => ({
    text: "",
    thinking: "",
    toolCalls: [],
    timestamp: ts,
    streaming: false,
    ...overrides,
  });

  // Multi-step turn: user -> toolCall -> toolCall -> final answer.
  const multiStep = [
    makeMsg({ id: "u1", role: "user", text: "Check repo" }),
    makeMsg({
      id: "a1",
      role: "assistant",
      toolCalls: [{ id: "t1", name: "read", args: "{}", status: "success" }],
    }),
    makeMsg({
      id: "a2",
      role: "assistant",
      toolCalls: [{ id: "t2", name: "bash", args: "{}", status: "success" }],
    }),
    makeMsg({ id: "a3", role: "assistant", text: "All good." }),
  ];
  assert.equal(isLastAssistantInTurn(multiStep, 1), false);
  assert.equal(isLastAssistantInTurn(multiStep, 2), false);
  assert.equal(isLastAssistantInTurn(multiStep, 3), true);
  assert.equal(shouldShowAssistantFooter({ messages: multiStep, index: 1, isStreaming: false }), false);
  assert.equal(shouldShowAssistantFooter({ messages: multiStep, index: 2, isStreaming: false }), false);
  assert.equal(shouldShowAssistantFooter({ messages: multiStep, index: 3, isStreaming: false }), true);
  assert.equal(findPrecedingUserMessage(multiStep, "a3")?.id, "u1");

  // System retry notice between tool call and final answer.
  const withSystem = [
    makeMsg({ id: "u1", role: "user", text: "Run" }),
    makeMsg({
      id: "a1",
      role: "assistant",
      toolCalls: [{ id: "t1", name: "bash", args: "{}", status: "success" }],
    }),
    makeMsg({ id: "sys1", role: "system", text: "Retrying (1/3)", level: "warn" }),
    makeMsg({ id: "a2", role: "assistant", text: "Done." }),
  ];
  assert.equal(shouldShowAssistantFooter({ messages: withSystem, index: 1, isStreaming: false }), false);
  assert.equal(shouldShowAssistantFooter({ messages: withSystem, index: 3, isStreaming: false }), true);
  assert.equal(findPrecedingUserMessage(withSystem, "a2")?.id, "u1");

  // Active streaming trailing turn hides trailing tool-call footer while keeping earlier turn footer.
  const twoTurnsStreaming = [
    makeMsg({ id: "u1", role: "user", text: "Q1" }),
    makeMsg({
      id: "a1",
      role: "assistant",
      toolCalls: [{ id: "t1", name: "read", args: "{}", status: "success" }],
    }),
    makeMsg({ id: "a2", role: "assistant", text: "Answer 1" }),
    makeMsg({ id: "u2", role: "user", text: "Q2" }),
    makeMsg({
      id: "a3",
      role: "assistant",
      toolCalls: [{ id: "t2", name: "bash", args: "{}", status: "success" }],
    }),
  ];
  assert.equal(shouldShowAssistantFooter({ messages: twoTurnsStreaming, index: 1, isStreaming: true }), false);
  assert.equal(shouldShowAssistantFooter({ messages: twoTurnsStreaming, index: 2, isStreaming: true }), true);
  assert.equal(shouldShowAssistantFooter({ messages: twoTurnsStreaming, index: 4, isStreaming: true }), false);

  // Pure tool-call trailing message with running/pending or no text when idle.
  const runningTool = [
    makeMsg({ id: "u1", role: "user", text: "Inspect" }),
    makeMsg({
      id: "a1",
      role: "assistant",
      toolCalls: [{ id: "t1", name: "bash", args: "{}", status: "running" }],
    }),
  ];
  assert.equal(shouldShowAssistantFooter({ messages: runningTool, index: 1, isStreaming: false }), false);
  assert.equal(shouldShowAssistantFooter({ messages: runningTool, index: 1, isStreaming: true }), false);

  const pendingTool = [
    makeMsg({ id: "u1", role: "user", text: "Inspect" }),
    makeMsg({
      id: "a1",
      role: "assistant",
      toolCalls: [{ id: "t1", name: "bash", args: "{}", status: "pending" }],
    }),
  ];
  assert.equal(shouldShowAssistantFooter({ messages: pendingTool, index: 1, isStreaming: false }), false);

  const donePureTool = [
    makeMsg({ id: "u1", role: "user", text: "Inspect" }),
    makeMsg({
      id: "a1",
      role: "assistant",
      toolCalls: [{ id: "t1", name: "bash", args: "{}", status: "success" }],
    }),
  ];
  assert.equal(shouldShowAssistantFooter({ messages: donePureTool, index: 1, isStreaming: false }), false);

  // Aborted pure tool-call message stays retryable with footer.
  const abortedTurn = [
    makeMsg({ id: "u1", role: "user", text: "Inspect" }),
    makeMsg({
      id: "a1",
      role: "assistant",
      toolCalls: [{ id: "t1", name: "read", args: "{}", status: "success" }],
    }),
    makeMsg({
      id: "a2",
      role: "assistant",
      toolCalls: [{ id: "t2", name: "bash", args: "{}", status: "running" }],
      aborted: true,
    }),
  ];
  assert.equal(shouldShowAssistantFooter({ messages: abortedTurn, index: 1, isStreaming: false }), false);
  assert.equal(shouldShowAssistantFooter({ messages: abortedTurn, index: 2, isStreaming: false }), true);
  assert.equal(
    canRetryAssistantMessage({
      composerUnlocked: true,
      isStreaming: false,
      messages: abortedTurn,
      message: abortedTurn[2]!,
    }),
    true,
  );

  // Errored terminal message after intermediate tool call stays retryable with footer.
  const erroredTurn = [
    makeMsg({ id: "u1", role: "user", text: "Inspect" }),
    makeMsg({
      id: "a1",
      role: "assistant",
      toolCalls: [{ id: "t1", name: "read", args: "{}", status: "success" }],
    }),
    makeMsg({
      id: "a2",
      role: "assistant",
      errorMessage: "Provider 503",
    }),
  ];
  assert.equal(shouldShowAssistantFooter({ messages: erroredTurn, index: 1, isStreaming: false }), false);
  assert.equal(shouldShowAssistantFooter({ messages: erroredTurn, index: 2, isStreaming: false }), true);
  assert.equal(
    canRetryAssistantMessage({
      composerUnlocked: true,
      isStreaming: false,
      messages: erroredTurn,
      message: erroredTurn[2]!,
    }),
    true,
  );

  // Two completed turns with tool calls + final answers: only the two final answers show footer.
  const twoCompleted = [
    makeMsg({ id: "u1", role: "user", text: "Q1" }),
    makeMsg({
      id: "a1",
      role: "assistant",
      toolCalls: [{ id: "t1", name: "read", args: "{}", status: "success" }],
    }),
    makeMsg({ id: "a2", role: "assistant", text: "A1" }),
    makeMsg({ id: "u2", role: "user", text: "Q2" }),
    makeMsg({
      id: "a3",
      role: "assistant",
      toolCalls: [{ id: "t2", name: "bash", args: "{}", status: "success" }],
    }),
    makeMsg({ id: "a4", role: "assistant", text: "A2" }),
  ];
  assert.deepEqual(
    twoCompleted.map((_, index) =>
      shouldShowAssistantFooter({ messages: twoCompleted, index, isStreaming: false }),
    ),
    [false, false, true, false, false, true],
  );
});

test("getThinkingPreview strips markdown prefixes, collapses whitespace, and preserves surrogate pairs", () => {
  assert.equal(getThinkingPreview(""), "");
  assert.equal(getThinkingPreview("   \n\t  "), "");
  assert.equal(
    getThinkingPreview("\n## **Analyze** `src/app.ts`\nsecond line"),
    "Analyze src/app.ts",
  );
  assert.equal(
    getThinkingPreview("> - Check _edge_   cases"),
    "Check edge cases",
  );
  const emojiText = `${"a".repeat(9)}😀${"b".repeat(5)}`;
  const truncated = getThinkingPreview(emojiText, 11);
  assert.equal(truncated.endsWith("…"), true);
  assert.equal(truncated.includes("\uD83D"), false, "must not split UTF-16 surrogate pair");
  assert.equal(truncated, `${"a".repeat(9)}…`);
});

test("applyRpcEvent records thinkingStartedAt and computes thinkingDurationMs when thinking finishes", () => {
  let state = createEmptyChatState();
  state = applyRpcEvent(state, { type: "message_start", message: { role: "assistant" } });
  state = applyRpcEvent(state, {
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Step 1" },
  });
  const mid = state.messages[0]!;
  assert.equal(typeof mid.thinkingStartedAt, "number");
  assert.equal(mid.thinkingDurationMs, undefined);

  // Backdate thinkingStartedAt to verify deterministic duration calculation.
  const startedAt = mid.thinkingStartedAt! - 1250;
  state = {
    ...state,
    messages: [{ ...mid, thinkingStartedAt: startedAt }],
  };

  state = applyRpcEvent(state, {
    type: "message_update",
    assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "Step 1" },
  });
  const done = state.messages[0]!;
  assert.equal(done.thinkingDone, true);
  assert.equal(typeof done.thinkingDurationMs, "number");
  assert.ok(done.thinkingDurationMs! >= 1250);

  // Duration must not be overwritten by subsequent text deltas or message_end.
  const settledDuration = done.thinkingDurationMs;
  state = applyRpcEvent(state, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Answer" },
  });
  state = applyRpcEvent(state, {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "Answer" }] },
  });
  assert.equal(state.messages[0]!.thinkingDurationMs, settledDuration);
});

test("resolveActiveBranchEntryId tracks active branch, handles compaction, and distinguishes assistant steps", () => {
  const entries = [
    {
      type: "message",
      id: "e-u1",
      parentId: null,
      message: {
        role: "user",
        content: "First\n\n<pi-ardia-browser-context>\nurl: https://example.com\n</pi-ardia-browser-context>",
      },
    },
    // Abandoned branch off e-u1 — must be ignored when leafId is on the main branch.
    {
      type: "message",
      id: "e-a1-dead",
      parentId: "e-u1",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Dead answer" }],
      },
    },
    // Active branch off e-u1: intermediate tool call + final answer.
    {
      type: "message",
      id: "e-a1-tool",
      parentId: "e-u1",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } },
        ],
      },
    },
    {
      type: "message",
      id: "e-tr1",
      parentId: "e-a1-tool",
      message: { role: "toolResult", toolCallId: "tc-1", content: [{ type: "text", text: "ok" }] },
    },
    {
      type: "message",
      id: "e-a1-final",
      parentId: "e-tr1",
      message: { role: "assistant", content: [{ type: "text", text: "Final reply 1" }] },
    },
    {
      type: "compaction",
      id: "e-cmp",
      parentId: "e-a1-final",
      firstKeptEntryId: "e-a1-final",
      summary: "summary",
    },
    {
      type: "message",
      id: "e-u2",
      parentId: "e-cmp",
      message: { role: "user", content: "Second" },
    },
    {
      type: "message",
      id: "e-a2",
      parentId: "e-u2",
      message: { role: "assistant", content: [{ type: "text", text: "Reply 2" }] },
    },
  ];

  // Full history matching (before compaction filter or matching active path).
  const postCompactMessages = [
    {
      id: "m-a1-final",
      role: "assistant" as const,
      text: "Final reply 1",
      thinking: "",
      toolCalls: [],
      timestamp: 1000,
    },
    {
      id: "m-u2",
      role: "user" as const,
      text: "Second",
      thinking: "",
      toolCalls: [],
      timestamp: 2000,
    },
    {
      id: "m-a2",
      role: "assistant" as const,
      text: "Reply 2",
      thinking: "",
      toolCalls: [],
      timestamp: 3000,
    },
  ];
  assert.equal(resolveActiveBranchEntryId(entries, "e-a2", postCompactMessages, "m-a1-final"), "e-a1-final");
  assert.equal(resolveActiveBranchEntryId(entries, "e-a2", postCompactMessages, "m-u2"), "e-u2");
  assert.equal(resolveActiveBranchEntryId(entries, "e-a2", postCompactMessages, "m-a2"), "e-a2");

  // Without compaction: distinguishes tool-call assistant step from final assistant step, ignores dead branch.
  const preCompactEntries = entries.slice(0, 5);
  const preCompactMessages = [
    {
      id: "mu1",
      role: "user" as const,
      text: "First",
      thinking: "",
      toolCalls: [],
      timestamp: 100,
    },
    {
      id: "ma1-tool",
      role: "assistant" as const,
      text: "",
      thinking: "",
      toolCalls: [{ id: "tc-1", name: "read", args: '{"path":"a.ts"}', status: "success" as const }],
      timestamp: 200,
    },
    {
      id: "ma1-final",
      role: "assistant" as const,
      text: "Final reply 1",
      thinking: "",
      toolCalls: [],
      timestamp: 300,
    },
  ];
  assert.equal(resolveActiveBranchEntryId(preCompactEntries, "e-a1-final", preCompactMessages, "mu1"), "e-u1");
  assert.equal(resolveActiveBranchEntryId(preCompactEntries, "e-a1-final", preCompactMessages, "ma1-tool"), "e-a1-tool");
  assert.equal(resolveActiveBranchEntryId(preCompactEntries, "e-a1-final", preCompactMessages, "ma1-final"), "e-a1-final");
  assert.equal(resolveActiveBranchEntryId(preCompactEntries, "e-a1-final", preCompactMessages, "missing"), null);

  // canBranchFromMessage gating.
  assert.equal(
    canBranchFromMessage({ composerUnlocked: true, isStreaming: false, message: preCompactMessages[0]! }),
    true,
  );
  assert.equal(
    canBranchFromMessage({ composerUnlocked: true, isStreaming: false, message: preCompactMessages[2]! }),
    true,
  );
  assert.equal(
    canBranchFromMessage({ composerUnlocked: true, isStreaming: true, message: preCompactMessages[2]! }),
    false,
  );
  assert.equal(
    canBranchFromMessage({ composerUnlocked: false, isStreaming: false, message: preCompactMessages[2]! }),
    false,
  );
  assert.equal(
    canBranchFromMessage({
      composerUnlocked: true,
      isStreaming: false,
      message: { ...preCompactMessages[2]!, streaming: true },
    }),
    false,
  );
});

test("applyRpcEvent tracks interactive extension_ui_request in pendingInteraction and clears on turn settle", () => {
  let state = createEmptyChatState();
  // Non-interactive notifications must not set pendingInteraction.
  state = applyRpcEvent(state, {
    type: "extension_ui_request",
    id: "ui-note",
    method: "notify",
    message: "Info",
  });
  assert.equal(state.pendingInteraction ?? null, null);
  assert.equal(state.messages.length, 0);

  // Interactive confirm request sets pendingInteraction without mutating messages.
  state = applyRpcEvent(state, {
    type: "extension_ui_request",
    id: "ui-confirm",
    method: "confirm",
    title: "Approve write?",
    message: "Write config.json",
  });
  assert.deepEqual(state.pendingInteraction, {
    id: "ui-confirm",
    method: "confirm",
    title: "Approve write?",
    message: "Write config.json",
  });
  assert.equal(state.messages.length, 0);

  // Select request replaces pendingInteraction with options.
  state = applyRpcEvent(state, {
    type: "extension_ui_request",
    id: "ui-select",
    method: "select",
    title: "Choose mode",
    options: ["Fast", "Safe"],
  });
  assert.deepEqual(state.pendingInteraction, {
    id: "ui-select",
    method: "select",
    title: "Choose mode",
    options: ["Fast", "Safe"],
  });

  // agent_settled clears pendingInteraction.
  state = applyRpcEvent(state, { type: "agent_settled" });
  assert.equal(state.pendingInteraction, null);
});

test("executeRetryTurn never calls sendPrompt unless branching succeeds", async () => {
  const runCase = async (
    editRes: { ok: boolean; reason?: "busy" | "entry_not_found" | "cancelled" | "branch_failed"; resyncNeeded?: boolean },
    forkRes?: { forked: boolean; reason?: "busy" | "entry_not_found" | "cancelled" | "fork_failed" },
  ) => {
    let forkCalls = 0;
    let sendCalls = 0;
    const outcome = await executeRetryTurn({
      userMessageId: "u1",
      editFromHere: async () => editRes,
      forkBeforeUserMessage: async () => {
        forkCalls += 1;
        return forkRes ?? { forked: false, reason: "fork_failed" };
      },
      sendPrompt: async () => {
        sendCalls += 1;
      },
    });
    return { outcome, forkCalls, sendCalls };
  };

  // 1. In-session branch succeeds -> sends once, no fork fallback.
  assert.deepEqual(await runCase({ ok: true }), {
    outcome: { sent: true },
    forkCalls: 0,
    sendCalls: 1,
  });

  // 2. entry_not_found -> MUST NOT fallback or send duplicate prompt.
  assert.deepEqual(await runCase({ ok: false, reason: "entry_not_found" }), {
    outcome: { sent: false, reason: "branch_failed" },
    forkCalls: 0,
    sendCalls: 0,
  });

  // 3. branch_failed + fork_failed -> MUST NOT send duplicate prompt.
  assert.deepEqual(
    await runCase({ ok: false, reason: "branch_failed" }, { forked: false, reason: "fork_failed" }),
    {
      outcome: { sent: false, reason: "branch_failed" },
      forkCalls: 1,
      sendCalls: 0,
    },
  );

  // 4. branch_failed + fork entry_not_found -> MUST NOT send duplicate prompt.
  assert.deepEqual(
    await runCase({ ok: false, reason: "branch_failed" }, { forked: false, reason: "entry_not_found" }),
    {
      outcome: { sent: false, reason: "branch_failed" },
      forkCalls: 1,
      sendCalls: 0,
    },
  );

  // 5. branch_failed + fork succeeds -> sends once.
  assert.deepEqual(
    await runCase({ ok: false, reason: "branch_failed" }, { forked: true }),
    {
      outcome: { sent: true },
      forkCalls: 1,
      sendCalls: 1,
    },
  );

  // 6. cancelled / busy -> aborts cleanly without sending.
  assert.deepEqual(await runCase({ ok: false, reason: "cancelled" }), {
    outcome: { sent: false, reason: "cancelled" },
    forkCalls: 0,
    sendCalls: 0,
  });
  assert.deepEqual(await runCase({ ok: false, reason: "busy" }), {
    outcome: { sent: false, reason: "busy" },
    forkCalls: 0,
    sendCalls: 0,
  });
  // 7. branch_failed with resyncNeeded -> does NOT fork over desynced file.
  assert.deepEqual(
    await runCase({ ok: false, reason: "branch_failed", resyncNeeded: true }, { forked: true }),
    {
      outcome: { sent: false, reason: "branch_failed", resyncNeeded: true },
      forkCalls: 0,
      sendCalls: 0,
    },
  );
});

test("resolveActiveBranchEntryId matches real compacted get_entries (content stripped by bridge) via timestamp and ordinal", () => {
  // Exact shape produced by compactHistoryEntry in src/shared/agent-stop.ts
  const compacted = [
    { id: "3b4ae5fb", parentId: null, type: "message", timestamp: "2026-12-25T09:38:42.187Z", message: { role: "user", timestamp: 1798191522187 } },
    { id: "1e926b8d", parentId: "3b4ae5fb", type: "message", timestamp: "2026-12-25T09:38:42.640Z", message: { role: "assistant", timestamp: 1798191522187 } },
    { id: "c77e3b40", parentId: "1e926b8d", type: "message", timestamp: "2026-12-25T09:38:42.641Z", message: { role: "toolResult", timestamp: 1798191522640, toolCallId: "tc-1" } },
    { id: "ff529e1d", parentId: "c77e3b40", type: "message", timestamp: "2026-12-25T09:38:45.243Z", message: { role: "assistant", timestamp: 1798191522641 } },
    { id: "8cb5747d", parentId: "ff529e1d", type: "message", timestamp: "2026-12-25T09:38:45.244Z", message: { role: "toolResult", timestamp: 1798191525244, toolCallId: "tc-2" } },
    { id: "060427ca", parentId: "8cb5747d", type: "message", timestamp: "2026-12-25T09:38:45.244Z", message: { role: "assistant", timestamp: 1798191525244 } },
  ];
  const messages = [
    { id: "u-live", role: "user" as const, text: "Diag turn", thinking: "", toolCalls: [], timestamp: 1798191522187 },
    { id: "a1-live", role: "assistant" as const, text: "", thinking: "Step 1", toolCalls: [{ id: "tc-1", name: "read", args: "{}", status: "success" as const }], timestamp: 1798191522187 },
    { id: "a2-live", role: "assistant" as const, text: "", thinking: "", toolCalls: [{ id: "tc-2", name: "bash", args: "{}", status: "success" as const }], timestamp: 1798191522641 },
    { id: "af-live", role: "assistant" as const, text: "Final answer", thinking: "", toolCalls: [], timestamp: 1798191525244 },
  ];
  assert.equal(resolveActiveBranchEntryId(compacted, "060427ca", messages, "u-live"), "3b4ae5fb");
  assert.equal(resolveActiveBranchEntryId(compacted, "060427ca", messages, "a1-live"), "1e926b8d");
  assert.equal(resolveActiveBranchEntryId(compacted, "060427ca", messages, "a2-live"), "ff529e1d");
  assert.equal(resolveActiveBranchEntryId(compacted, "060427ca", messages, "af-live"), "060427ca");

  // Also works when an assistant entry's timestamp omits/differs from live message timestamp (ordinal fallback).
  const shiftedMessages = messages.map((m, idx) => (idx === 3 ? { ...m, timestamp: 1798191999999 } : m));
  assert.equal(resolveActiveBranchEntryId(compacted, "060427ca", shiftedMessages, "af-live"), "060427ca");
});

test("applyRpcEvent tracks queue_update and compaction_start/end and resets on stream end", () => {
  let state = createEmptyChatState();
  state = applyRpcEvent(state, { type: "agent_start" });
  state = applyRpcEvent(state, {
    type: "queue_update",
    steering: ["Focus on tests\n\n<pi-ardia-browser-context>\nurl: https://x\n</pi-ardia-browser-context>"],
    followUp: ["Then summarize"],
  });
  assert.deepEqual(state.queue, {
    steering: ["Focus on tests"],
    followUp: ["Then summarize"],
  });

  state = applyRpcEvent(state, { type: "compaction_start", reason: "threshold" });
  assert.equal(state.compacting, true);
  state = applyRpcEvent(state, { type: "compaction_end", reason: "threshold" });
  assert.equal(state.compacting, false);

  state = applyRpcEvent(state, { type: "queue_update", steering: [], followUp: [] });
  assert.equal(state.queue, null);

  state = applyRpcEvent(state, { type: "compaction_start", reason: "overflow" });
  state = applyRpcEvent(state, {
    type: "queue_update",
    steering: ["Still queued"],
    followUp: [],
  });
  state = resetStreamingState(state);
  assert.equal(state.compacting, false);
  assert.equal(state.queue, null);
});

test("executeRetryTurn forwards rawText from editFromHere to sendPrompt", async () => {
  let receivedRaw: string | undefined;
  const outcome = await executeRetryTurn({
    userMessageId: "u1",
    editFromHere: async () => ({
      ok: true,
      rawText: "Check this\n\n<pi-ardia-browser-context>\nurl: https://old.example\n</pi-ardia-browser-context>",
    }),
    forkBeforeUserMessage: async () => ({ forked: false }),
    sendPrompt: async (opts) => {
      receivedRaw = opts?.rawText;
    },
  });
  assert.deepEqual(outcome, { sent: true });
  assert.match(receivedRaw ?? "", /https:\/\/old\.example/);
});
