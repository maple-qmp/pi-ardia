import assert from "node:assert/strict";
import test from "node:test";
import { NativeLaunchError } from "../src/extension/native-launcher.ts";
import { BrowserContextEngine } from "../src/shared/context-engine.ts";
import {
  BRIDGE_CLOSE_CODE_STOPPED,
  BRIDGE_CLOSE_CODE_TAKEN_OVER,
} from "../src/shared/protocol.ts";
import {
  BridgeClient,
  WS_OPEN,
  type WebSocketLike,
} from "../src/sidepanel/lib/bridge-client.ts";
import type { KeyValueStorage } from "../src/sidepanel/lib/chrome.ts";

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }
  async remove(key: string): Promise<void> {
    this.data.delete(key);
  }
}

class FakeWebSocket implements WebSocketLike {
  readonly url: string;
  readonly sent: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  emitOpen(): void {
    this.readyState = WS_OPEN;
    this.onopen?.({});
  }

  emitFrame(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  emitClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

function replyStandardBootstrap(ws: FakeWebSocket, sessionId = "sess-1"): void {
  for (const frame of ws.sent) {
    const id = frame.payload.id as string | undefined;
    const type = frame.payload.type as string;
    if (!id) continue;
    if (frame.channel === "rpc") {
      if (type === "get_state") {
        ws.emitFrame({
          channel: "rpc",
          payload: {
            type: "response",
            command: "get_state",
            id,
            success: true,
            data: { sessionId, thinkingLevel: "medium", model: { id: "claude", provider: "anthropic" } },
          },
        });
      } else if (type === "get_messages") {
        ws.emitFrame({
          channel: "rpc",
          payload: {
            type: "response",
            command: "get_messages",
            id,
            success: true,
            data: { messages: [] },
          },
        });
      } else if (type === "get_available_models") {
        ws.emitFrame({
          channel: "rpc",
          payload: { type: "response", command: type, id, success: true, data: { models: [] } },
        });
      } else if (type === "get_available_thinking_levels") {
        ws.emitFrame({
          channel: "rpc",
          payload: {
            type: "response",
            command: type,
            id,
            success: true,
            data: { levels: ["off", "low", "medium", "high"] },
          },
        });
      } else if (type === "get_commands") {
        ws.emitFrame({
          channel: "rpc",
          payload: {
            type: "response",
            command: type,
            id,
            success: true,
            data: { commands: [] },
          },
        });
      }
    } else if (frame.channel === "ide") {
      ws.emitFrame({
        channel: "ide",
        payload: {
          id,
          ok: true,
          data:
            type === "listSessions"
              ? { sessions: [], workspace: "/repo" }
              : type === "getWorkspace"
                ? { workspace: "/repo" }
                : type === "getConfig"
                  ? { theme: "dark", locale: "zh-CN" }
                  : { hideThinkingBlock: false },
        },
      });
    }
  }
}

test("BridgeClient attaches client=browser, unlocks composer at 0ms, and replays live events", async () => {
  const sockets: FakeWebSocket[] = [];
  const storage = new MemoryStorage();
  const client = new BridgeClient({
    storage,
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=abc",
      port: 7362,
      started: true,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  const startedAt = Date.now();
  await client.connect();
  assert.equal(sockets.length, 1);
  const parsedUrl = new URL(sockets[0]!.url);
  assert.equal(parsedUrl.searchParams.get("client"), "browser");
  assert.equal(parsedUrl.searchParams.get("token"), "abc");

  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();

  // Reply to get_state.
  const stateReq = ws.sent.find((f) => f.payload.type === "get_state");
  assert.ok(stateReq);
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: stateReq.payload.id,
      success: true,
      data: { sessionId: "sess-live" },
    },
  });
  await flushMicrotasks();

  // Reply to get_messages with a live snapshot event.
  const msgReq = ws.sent.find((f) => f.payload.type === "get_messages");
  assert.ok(msgReq);
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: msgReq.payload.id,
      success: true,
      data: { messages: [] },
      live: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant" } },
        {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "resumed" },
        },
      ],
    },
  });
  await flushMicrotasks();

  const snap = client.getSnapshot();
  const elapsedMs = Date.now() - startedAt;
  assert.equal(snap.phase, "connected");
  assert.equal(snap.composerUnlocked, true);
  assert.ok(elapsedMs < 500, `expected 0ms unlock without 1500ms wait, got ${elapsedMs}ms`);
  assert.equal(snap.chat.isStreaming, true);
  assert.equal(snap.chat.messages[0]?.text, "resumed");
  assert.equal(await storage.get("pi_ardia_session_id"), "sess-live");

  client.dispose();
});

test("switchSession and newSession issue follow-up get_state when response omits sessionId", async () => {
  const sockets: FakeWebSocket[] = [];
  let resets = 0;
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    onSessionReset: () => {
      resets += 1;
    },
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-initial");
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-initial");
  await flushMicrotasks();

  // Trigger switchSession whose response omits sessionId.
  const stateCountBeforeSwitch = ws.sent.filter((f) => f.payload.type === "get_state").length;
  const switchPromise = client.switchSession("/sessions/second.jsonl");
  await flushMicrotasks();
  const switchReq = ws.sent.find((f) => f.payload.type === "switch_session");
  assert.ok(switchReq);
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "switch_session",
      id: switchReq.payload.id,
      success: true,
      data: { cancelled: false }, // intentionally no sessionId
    },
  });
  await flushMicrotasks();
  const stateAfterSwitch = ws.sent.filter((f) => f.payload.type === "get_state");
  assert.equal(stateAfterSwitch.length, stateCountBeforeSwitch + 1);
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: stateAfterSwitch.at(-1)!.payload.id,
      success: true,
      data: { sessionId: "sess-second", sessionFile: "/sessions/second.jsonl" },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-second");
  assert.equal(await switchPromise, true);
  assert.equal(client.getSnapshot().sessionId, "sess-second");
  assert.equal(resets, 1);

  // Trigger newSession whose response omits sessionId.
  const stateCountBeforeNew = ws.sent.filter((f) => f.payload.type === "get_state").length;
  const newPromise = client.newSession();
  await flushMicrotasks();
  const newReq = ws.sent.find((f) => f.payload.type === "new_session");
  assert.ok(newReq);
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "new_session",
      id: newReq.payload.id,
      success: true,
      data: {}, // intentionally no sessionId
    },
  });
  await flushMicrotasks();
  const stateAfterNew = ws.sent.filter((f) => f.payload.type === "get_state");
  assert.equal(stateAfterNew.length, stateCountBeforeNew + 1);
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: stateAfterNew.at(-1)!.payload.id,
      success: true,
      data: { sessionId: "sess-new" },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-new");
  assert.equal(await newPromise, true);
  assert.equal(client.getSnapshot().sessionId, "sess-new");
  assert.equal(resets, 2);

  client.dispose();
});

test("close code 4002 pauses auto-reconnect until restart() is called; 4001 enters taken_over", async () => {
  let launches = 0;
  const sockets: FakeWebSocket[] = [];
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    reconnectBackoffMs: [20, 40],
    ensureBridge: async () => {
      launches += 1;
      return {
        url: "http://127.0.0.1:7362",
        wsUrl: `ws://127.0.0.1:7362?token=t${launches}`,
        port: 7362,
        started: true,
      };
    },
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  sockets[0]!.emitOpen();
  sockets[0]!.emitClose(BRIDGE_CLOSE_CODE_STOPPED, "bridge_stopped");
  assert.equal(client.getSnapshot().phase, "stopped");

  await new Promise((r) => setTimeout(r, 100));
  assert.equal(launches, 1, "must not auto-reconnect after 4002");
  assert.equal(sockets.length, 1);

  await client.restart();
  assert.equal(launches, 2);
  assert.equal(sockets.length, 2);
  sockets[1]!.emitOpen();
  sockets[1]!.emitClose(BRIDGE_CLOSE_CODE_TAKEN_OVER, "session taken over");
  assert.equal(client.getSnapshot().phase, "taken_over");

  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sockets.length, 2, "must not auto-reconnect after 4001");

  client.dispose();
});

test("NativeLaunchError does not auto-retry and exposes --browser ardia install command", async () => {
  let launches = 0;
  const client = new BridgeClient({
    extensionId: "abcdefghijklmnopabcdefghijklmnop",
    storage: new MemoryStorage(),
    reconnectBackoffMs: [15, 30],
    ensureBridge: async () => {
      launches += 1;
      throw new NativeLaunchError(
        "native-host-not-installed",
        "Native messaging host is not installed.",
      );
    },
    createWebSocket: () => {
      throw new Error("should not open websocket on launch failure");
    },
  });

  await client.connect();
  await new Promise((r) => setTimeout(r, 80));

  const snap = client.getSnapshot();
  assert.equal(launches, 1, "must not auto-retry native launch failure");
  assert.equal(snap.phase, "error");
  assert.equal(snap.errorCode, "native-host-not-installed");
  assert.equal(
    snap.installCommand,
    "pnpm native-host:install --extension-id abcdefghijklmnopabcdefghijklmnop --browser ardia",
  );

  client.dispose();
});

test("newSession and switchSession keep previous state on cancelled or failed RPC", async () => {
  const sockets: FakeWebSocket[] = [];
  const storage = new MemoryStorage();
  let resets = 0;
  const client = new BridgeClient({
    storage,
    onSessionReset: () => {
      resets += 1;
    },
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();

  const stateReq = ws.sent.find((f) => f.payload.type === "get_state")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: stateReq.payload.id,
      success: true,
      data: { sessionId: "sess-keep", sessionFile: "/sessions/keep.jsonl" },
    },
  });
  await flushMicrotasks();
  const msgReq = ws.sent.find((f) => f.payload.type === "get_messages")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: msgReq.payload.id,
      success: true,
      data: {
        messages: [
          { role: "user", timestamp: 1000, content: [{ type: "text", text: "keep me" }] },
        ],
      },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-keep");
  await flushMicrotasks();

  assert.equal(client.getSnapshot().sessionId, "sess-keep");
  assert.equal(client.getSnapshot().chat.messages[0]?.text, "keep me");
  assert.equal(await storage.get("pi_ardia_session_id"), "sess-keep");

  // 1. newSession cancelled
  const newCancelPromise = client.newSession();
  await flushMicrotasks();
  const newReq1 = ws.sent.filter((f) => f.payload.type === "new_session").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "new_session",
      id: newReq1.payload.id,
      success: true,
      data: { cancelled: true },
    },
  });
  assert.equal(await newCancelPromise, false);
  assert.equal(client.getSnapshot().sessionId, "sess-keep");
  assert.equal(client.getSnapshot().sessionPath, "/sessions/keep.jsonl");
  assert.equal(client.getSnapshot().chat.messages[0]?.text, "keep me");
  assert.equal(client.getSnapshot().composerUnlocked, true);
  assert.equal(await storage.get("pi_ardia_session_id"), "sess-keep");
  assert.equal(resets, 0);

  // 2. newSession failed
  const newFailPromise = client.newSession();
  await flushMicrotasks();
  const newReq2 = ws.sent.filter((f) => f.payload.type === "new_session").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "new_session",
      id: newReq2.payload.id,
      success: false,
      error: "busy",
    },
  });
  assert.equal(await newFailPromise, false);
  assert.equal(client.getSnapshot().sessionId, "sess-keep");
  assert.equal(client.getSnapshot().sessionPath, "/sessions/keep.jsonl");
  assert.equal(client.getSnapshot().chat.messages[0]?.text, "keep me");
  assert.equal(client.getSnapshot().composerUnlocked, true);
  assert.equal(await storage.get("pi_ardia_session_id"), "sess-keep");

  // 3. switchSession cancelled
  const switchCancelPromise = client.switchSession("/sessions/other.jsonl");
  await flushMicrotasks();
  const swReq1 = ws.sent.filter((f) => f.payload.type === "switch_session").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "switch_session",
      id: swReq1.payload.id,
      success: true,
      data: { cancelled: true },
    },
  });
  assert.equal(await switchCancelPromise, false);
  assert.equal(client.getSnapshot().sessionId, "sess-keep");
  assert.equal(client.getSnapshot().sessionPath, "/sessions/keep.jsonl");
  assert.equal(client.getSnapshot().chat.messages[0]?.text, "keep me");
  assert.equal(client.getSnapshot().composerUnlocked, true);

  // 4. switchSession failed
  const switchFailPromise = client.switchSession("/sessions/bad.jsonl");
  await flushMicrotasks();
  const swReq2 = ws.sent.filter((f) => f.payload.type === "switch_session").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "switch_session",
      id: swReq2.payload.id,
      success: false,
      error: "not found",
    },
  });
  assert.equal(await switchFailPromise, false);
  assert.equal(client.getSnapshot().sessionId, "sess-keep");
  assert.equal(client.getSnapshot().sessionPath, "/sessions/keep.jsonl");
  assert.equal(client.getSnapshot().chat.messages[0]?.text, "keep me");
  assert.equal(client.getSnapshot().composerUnlocked, true);
  assert.equal(await storage.get("pi_ardia_session_id"), "sess-keep");
  assert.equal(resets, 0);

  client.dispose();
});

test("sessionEpoch discards stale loadHistory and refreshMetadata responses after switchSession", async () => {
  const sockets: FakeWebSocket[] = [];
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();

  // Complete initial get_state, then leave initial get_messages + refreshMetadata pending.
  const stateReq1 = ws.sent.find((f) => f.payload.type === "get_state")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: stateReq1.payload.id,
      success: true,
      data: { sessionId: "sess-old" },
    },
  });
  await flushMicrotasks();
  const oldMsgReq = ws.sent.find((f) => f.payload.type === "get_messages")!;
  // Respond with old history briefly so bootstrap triggers refreshMetadata, then check stale metadata too.
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: oldMsgReq.payload.id,
      success: true,
      data: { messages: [] },
    },
  });
  await flushMicrotasks();
  const oldModelsReq = ws.sent.find((f) => f.payload.type === "get_available_models")!;
  const oldSessionsReq = ws.sent.find((f) => f.payload.type === "listSessions")!;
  assert.ok(oldModelsReq && oldSessionsReq);

  // Start switchSession to sess-new BEFORE old metadata responds.
  const switchPromise = client.switchSession("/sessions/new.jsonl");
  await flushMicrotasks();
  const swReq = ws.sent.find((f) => f.payload.type === "switch_session")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "switch_session",
      id: swReq.payload.id,
      success: true,
      data: { sessionId: "sess-new", sessionFile: "/sessions/new.jsonl" },
    },
  });
  await flushMicrotasks();

  // Leave new get_messages pending, then simulate stale metadata arriving late.
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_available_models",
      id: oldModelsReq.payload.id,
      success: true,
      data: { models: [{ id: "stale-model" }] },
    },
  });
  ws.emitFrame({
    channel: "ide",
    payload: {
      id: oldSessionsReq.payload.id,
      ok: true,
      data: { sessions: [{ path: "/sessions/stale.jsonl" }], workspace: "/stale" },
    },
  });
  await flushMicrotasks();
  assert.deepEqual(client.getSnapshot().availableModels, [], "stale models must be dropped");
  assert.deepEqual(client.getSnapshot().sessions, [], "stale sessions must be dropped");
  assert.equal(client.getSnapshot().workspace, null);

  // Complete new session history & metadata.
  const newMsgReq = ws.sent.filter((f) => f.payload.type === "get_messages").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: newMsgReq.payload.id,
      success: true,
      data: {
        messages: [
          { role: "user", timestamp: 2000, content: [{ type: "text", text: "new-msg" }] },
        ],
      },
    },
  });
  await flushMicrotasks();
  const newModelsReq = ws.sent.filter((f) => f.payload.type === "get_available_models").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_available_models",
      id: newModelsReq.payload.id,
      success: true,
      data: { models: [{ id: "fresh-model" }] },
    },
  });
  await flushMicrotasks();
  assert.equal(await switchPromise, true);
  assert.equal(client.getSnapshot().sessionId, "sess-new");
  assert.equal(client.getSnapshot().chat.messages[0]?.text, "new-msg");
  assert.deepEqual(client.getSnapshot().availableModels, [{ id: "fresh-model" }]);

  // Also test stale loadHistory after reconnect() is discarded.
  await client.reconnect();
  const ws2 = sockets[1]!;
  ws2.emitOpen();
  await flushMicrotasks();
  const stateReq2 = ws2.sent.find((f) => f.payload.type === "get_state")!;
  ws2.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: stateReq2.payload.id,
      success: true,
      data: { sessionId: "sess-reconn-1" },
    },
  });
  await flushMicrotasks();
  const staleLoadMsgReq = ws2.sent.find((f) => f.payload.type === "get_messages")!;
  // Trigger another reconnect before staleLoadMsgReq resolves.
  await client.reconnect();
  const ws3 = sockets[2]!;
  ws3.emitOpen();
  await flushMicrotasks();
  const stateReq3 = ws3.sent.find((f) => f.payload.type === "get_state")!;
  ws3.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: stateReq3.payload.id,
      success: true,
      data: { sessionId: "sess-reconn-2" },
    },
  });
  await flushMicrotasks();
  const freshLoadMsgReq = ws3.sent.find((f) => f.payload.type === "get_messages")!;
  ws3.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: freshLoadMsgReq.payload.id,
      success: true,
      data: {
        messages: [
          { role: "user", timestamp: 3000, content: [{ type: "text", text: "fresh-after-reconnect" }] },
        ],
      },
    },
  });
  await flushMicrotasks();
  // Now resolve the old socket's frame (even if delivered directly).
  ws2.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: staleLoadMsgReq.payload.id,
      success: true,
      data: {
        messages: [
          { role: "user", timestamp: 1000, content: [{ type: "text", text: "stale-after-reconnect" }] },
        ],
      },
    },
  });
  await flushMicrotasks();
  assert.equal(client.getSnapshot().chat.messages[0]?.text, "fresh-after-reconnect");

  client.dispose();
});

test("close 4002/4001/disconnect reset isStreaming and message streaming flag; initial WS failure stops without retrying", async () => {
  const sockets: FakeWebSocket[] = [];
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    reconnectBackoffMs: [15, 30, 60],
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: true,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  // Initial WS failure before onopen must fail immediately with zero blind retries.
  await client.connect();
  assert.equal(sockets.length, 1);
  sockets[0]!.emitClose(1006, "handshake failed");
  assert.equal(client.getSnapshot().phase, "error");
  assert.ok(client.getSnapshot().installCommand);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(sockets.length, 1, "must not retry initial failed WS connection");

  // Once connected and streaming, close 4002 must clear isStreaming and msg.streaming.
  await client.connect();
  const ws = sockets[1]!;
  ws.emitOpen();
  ws.emitFrame({ channel: "rpc", payload: { type: "agent_start" } });
  ws.emitFrame({ channel: "rpc", payload: { type: "message_start", message: { role: "assistant" } } });
  ws.emitFrame({ channel: "rpc", payload: { type: "pi_stderr", line: "boot warning" } });
  assert.equal(client.getSnapshot().chat.isStreaming, true);
  assert.equal(client.getSnapshot().chat.messages[0]?.streaming, true);
  assert.deepEqual(client.getSnapshot().chat.loadErrors, ["boot warning"]);

  client.clearLoadErrors();
  assert.deepEqual(client.getSnapshot().chat.loadErrors, []);

  ws.emitClose(BRIDGE_CLOSE_CODE_STOPPED, "bridge_stopped");
  assert.equal(client.getSnapshot().phase, "stopped");
  assert.equal(client.getSnapshot().chat.isStreaming, false);
  assert.equal(client.getSnapshot().chat.messages[0]?.streaming, false);

  // Close 4001 also resets streaming state.
  await client.connect();
  const ws2 = sockets[2]!;
  ws2.emitOpen();
  ws2.emitFrame({ channel: "rpc", payload: { type: "message_start", message: { role: "assistant" } } });
  ws2.emitClose(BRIDGE_CLOSE_CODE_TAKEN_OVER, "taken_over");
  assert.equal(client.getSnapshot().phase, "taken_over");
  assert.equal(client.getSnapshot().chat.isStreaming, false);

  client.dispose();
});

test("invalid_session fallback calls onSessionReset, clears stored sessionId, and reconnects", async () => {
  const sockets: FakeWebSocket[] = [];
  const storage = new MemoryStorage();
  await storage.set("pi_ardia_session_id", "stale-id");
  let resets = 0;

  const client = new BridgeClient({
    storage,
    onSessionReset: () => {
      resets += 1;
    },
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  assert.equal(new URL(sockets[0]!.url).searchParams.get("sessionId"), "stale-id");
  sockets[0]!.emitOpen();
  sockets[0]!.emitFrame({
    channel: "rpc",
    payload: { type: "connection_closed", reason: "invalid_session" },
  });
  await flushMicrotasks();

  assert.equal(resets, 1);
  assert.equal(await storage.get("pi_ardia_session_id"), null);
  assert.equal(sockets.length, 2);
  assert.equal(new URL(sockets[1]!.url).searchParams.has("sessionId"), false);

  client.dispose();
});

test("BridgeClient.setModel syncs thinking levels via RPC/model fallback and updates state", async () => {
  const sockets: FakeWebSocket[] = [];
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-model");
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-model");
  await flushMicrotasks();

  const setPromise = client.setModel({ id: "reason-x", provider: "prov" });
  await flushMicrotasks();
  const setReq = ws.sent.filter((f) => f.payload.type === "set_model").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "set_model",
      id: setReq.payload.id,
      success: true,
      data: {
        id: "reason-x",
        provider: "prov",
        reasoning: true,
        thinkingLevelMap: { xhigh: "xhigh" },
      },
    },
  });
  await flushMicrotasks();

  // Simulate get_available_thinking_levels returning empty → fallback derives from model metadata.
  const levelsReq = ws.sent
    .filter((f) => f.payload.type === "get_available_thinking_levels")
    .at(-1)!;
  const stateReq = ws.sent.filter((f) => f.payload.type === "get_state").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_available_thinking_levels",
      id: levelsReq.payload.id,
      success: true,
      data: { levels: [] },
    },
  });
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: stateReq.payload.id,
      success: true,
      data: { sessionId: "sess-model", thinkingLevel: "xhigh" },
    },
  });
  await setPromise;

  assert.deepEqual(client.getSnapshot().availableThinkingLevels, [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  assert.equal(client.getSnapshot().thinkingLevel, "xhigh");

  // Clamping: requesting unsupported level on reasoning=true model clamps to highest valid level.
  const thinkPromise = client.setThinkingLevel("bogus");
  await flushMicrotasks();
  const thinkReq = ws.sent.filter((f) => f.payload.type === "set_thinking_level").at(-1)!;
  assert.equal(thinkReq.payload.level, "xhigh");
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "set_thinking_level",
      id: thinkReq.payload.id,
      success: true,
    },
  });
  await thinkPromise;
  assert.equal(client.getSnapshot().thinkingLevel, "xhigh");

  client.dispose();
});

test("BridgeClient.forkBeforeUserMessage runs get_fork_messages → fork → get_state/get_messages and restores on cancel", async () => {
  const sockets: FakeWebSocket[] = [];
  let resets = 0;
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    onSessionReset: () => {
      resets += 1;
    },
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();
  const initState = ws.sent.find((f) => f.payload.type === "get_state")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: initState.payload.id,
      success: true,
      data: { sessionId: "sess-orig", sessionFile: "/s/orig.jsonl" },
    },
  });
  await flushMicrotasks();
  const initMsg = ws.sent.find((f) => f.payload.type === "get_messages")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: initMsg.payload.id,
      success: true,
      data: {
        messages: [
          { id: "u1", role: "user", timestamp: 1000, content: [{ type: "text", text: "Hello" }] },
          { id: "a1", role: "assistant", timestamp: 2000, content: [{ type: "text", text: "Hi" }] },
        ],
      },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-orig");
  await flushMicrotasks();

  // 1. Cancel path keeps original session state untouched.
  const cancelPromise = client.forkBeforeUserMessage("u1");
  await flushMicrotasks();
  const listReq1 = ws.sent.filter((f) => f.payload.type === "get_fork_messages").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_fork_messages",
      id: listReq1.payload.id,
      success: true,
      data: { messages: [{ entryId: "entry-u1", text: "Hello" }] },
    },
  });
  await flushMicrotasks();
  const forkReq1 = ws.sent.filter((f) => f.payload.type === "fork").at(-1)!;
  assert.equal(forkReq1.payload.entryId, "entry-u1");
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "fork",
      id: forkReq1.payload.id,
      success: true,
      data: { text: "Hello", cancelled: true },
    },
  });
  assert.deepEqual(await cancelPromise, { forked: false, reason: "cancelled" });
  assert.equal(client.getSnapshot().sessionId, "sess-orig");
  assert.equal(client.getSnapshot().composerUnlocked, true);
  assert.equal(resets, 0);

  // 2. Success path syncs new sessionId via follow-up get_state + get_messages + onSessionReset.
  const okPromise = client.forkBeforeUserMessage("u1");
  await flushMicrotasks();
  const listReq2 = ws.sent.filter((f) => f.payload.type === "get_fork_messages").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_fork_messages",
      id: listReq2.payload.id,
      success: true,
      data: {
        messages: [
          {
            entryId: "entry-u1",
            text: "Hello\n\n<pi-ardia-browser-context>\nurl: https://example.com\n</pi-ardia-browser-context>",
          },
        ],
      },
    },
  });
  await flushMicrotasks();
  const forkReq2 = ws.sent.filter((f) => f.payload.type === "fork").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "fork",
      id: forkReq2.payload.id,
      success: true,
      data: { text: "Hello", cancelled: false },
    },
  });
  await flushMicrotasks();
  const followState = ws.sent.filter((f) => f.payload.type === "get_state").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: followState.payload.id,
      success: true,
      data: { sessionId: "sess-forked", sessionFile: "/s/forked.jsonl" },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-forked");
  assert.deepEqual(await okPromise, { forked: true });
  assert.equal(client.getSnapshot().sessionId, "sess-forked");
  assert.equal(resets, 1);

  client.dispose();
});

test("BridgeClient.deleteSession removes non-active session or falls back to new session when deleting active session", async () => {
  const sockets: FakeWebSocket[] = [];
  const storage = new MemoryStorage();
  let resets = 0;
  const client = new BridgeClient({
    storage,
    onSessionReset: () => {
      resets += 1;
    },
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();

  const stateReq = ws.sent.find((f) => f.payload.type === "get_state")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: stateReq.payload.id,
      success: true,
      data: { sessionId: "sess-a", sessionFile: "/s/a.jsonl" },
    },
  });
  await flushMicrotasks();
  const msgReq = ws.sent.find((f) => f.payload.type === "get_messages")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: msgReq.payload.id,
      success: true,
      data: { messages: [] },
    },
  });
  await flushMicrotasks();

  const listReq = ws.sent.find((f) => f.payload.type === "listSessions")!;
  ws.emitFrame({
    channel: "ide",
    payload: {
      id: listReq.payload.id,
      ok: true,
      data: {
        workspace: "/repo",
        sessions: [
          { path: "/s/a.jsonl", id: "sess-a", mtime: 200 },
          { path: "/s/b.jsonl", id: "sess-b", mtime: 100 },
        ],
      },
    },
  });
  replyStandardBootstrap(ws, "sess-a");
  await flushMicrotasks();
  assert.equal(client.getSnapshot().sessions.length, 2);

  // 1. Delete non-active session: no new_session, no onSessionReset.
  const delOtherPromise = client.deleteSession("/s/b.jsonl");
  await flushMicrotasks();
  const delOtherReq = ws.sent.filter((f) => f.payload.type === "deleteSession").at(-1)!;
  assert.equal(delOtherReq.payload.path, "/s/b.jsonl");
  ws.emitFrame({
    channel: "ide",
    payload: { id: delOtherReq.payload.id, ok: true },
  });
  await flushMicrotasks();
  const refreshAfterOther = ws.sent.filter((f) => f.payload.type === "listSessions").at(-1)!;
  ws.emitFrame({
    channel: "ide",
    payload: {
      id: refreshAfterOther.payload.id,
      ok: true,
      data: { workspace: "/repo", sessions: [{ path: "/s/a.jsonl", id: "sess-a", mtime: 200 }] },
    },
  });
  assert.equal(await delOtherPromise, true);
  assert.equal(client.getSnapshot().sessions.length, 1);
  assert.equal(client.getSnapshot().sessionId, "sess-a");
  assert.equal(resets, 0);
  assert.equal(ws.sent.filter((f) => f.payload.type === "new_session").length, 0);

  // 2. Delete active session: clears storage, calls new_session and resets context.
  const delActivePromise = client.deleteSession("/s/a.jsonl");
  await flushMicrotasks();
  const delActiveReq = ws.sent.filter((f) => f.payload.type === "deleteSession").at(-1)!;
  assert.equal(delActiveReq.payload.path, "/s/a.jsonl");
  ws.emitFrame({
    channel: "ide",
    payload: { id: delActiveReq.payload.id, ok: true },
  });
  await flushMicrotasks();
  assert.equal(await storage.get("pi_ardia_session_id"), null);
  const newReq = ws.sent.filter((f) => f.payload.type === "new_session").at(-1)!;
  assert.ok(newReq);
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "new_session",
      id: newReq.payload.id,
      success: true,
      data: { sessionId: "sess-fresh", sessionFile: "/s/fresh.jsonl" },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-fresh");
  assert.equal(await delActivePromise, true);
  assert.equal(client.getSnapshot().sessionId, "sess-fresh");
  assert.equal(client.getSnapshot().sessionPath, "/s/fresh.jsonl");
  assert.equal(resets, 1);

  // 3. Delete active session when new_session fails still clears state & calls onSessionReset.
  const delFallbackPromise = client.deleteSession("/s/fresh.jsonl");
  await flushMicrotasks();
  const delFallbackReq = ws.sent.filter((f) => f.payload.type === "deleteSession").at(-1)!;
  ws.emitFrame({
    channel: "ide",
    payload: { id: delFallbackReq.payload.id, ok: true },
  });
  await flushMicrotasks();
  const newReq2 = ws.sent.filter((f) => f.payload.type === "new_session").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "new_session",
      id: newReq2.payload.id,
      success: false,
      error: "failed",
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-fresh");
  assert.equal(await delFallbackPromise, true);
  assert.equal(client.getSnapshot().sessionId, null);
  assert.equal(client.getSnapshot().sessionPath, null);
  assert.equal(resets, 2);

  client.dispose();
});

test("BridgeClient.sendPrompt commits BrowserContextEngine fingerprint only on RPC success", async () => {
  const sockets: FakeWebSocket[] = [];
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-ctx");
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-ctx");
  await flushMicrotasks();

  const engine = new BrowserContextEngine({ browserName: "Ardia" });
  const ctx = {
    url: "https://example.com/guide",
    title: "Guide",
    ranges: [{ text: "important excerpt" }],
  };

  // 1. Failed RPC must NOT commit fingerprint.
  const b1 = engine.buildPrompt("Try 1", ctx);
  assert.equal(b1.injected, true);
  const p1 = client.sendPrompt(b1.message, "Try 1", { onCommit: b1.commit });
  const req1 = ws.sent.filter((f) => f.payload.type === "prompt").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "prompt",
      id: req1.payload.id,
      success: false,
      error: "rate limited",
    },
  });
  assert.equal(await p1, false);
  assert.equal(engine.getFingerprint().lastUrl, null);
  assert.equal(engine.getFingerprint().browserSent, false);

  // 2. Cancelled RPC must NOT commit fingerprint.
  const b2 = engine.buildPrompt("Try 2", ctx);
  assert.equal(b2.injected, true);
  const p2 = client.sendPrompt(b2.message, "Try 2", { onCommit: b2.commit });
  const req2 = ws.sent.filter((f) => f.payload.type === "prompt").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "prompt",
      id: req2.payload.id,
      success: true,
      data: { cancelled: true },
    },
  });
  assert.equal(await p2, false);
  assert.equal(engine.getFingerprint().lastUrl, null);

  // 3. Successful RPC commits fingerprint and deduplicates next turn.
  const b3 = engine.buildPrompt("Try 3", ctx);
  assert.equal(b3.injected, true);
  const p3 = client.sendPrompt(b3.message, "Try 3", { onCommit: b3.commit });
  const req3 = ws.sent.filter((f) => f.payload.type === "prompt").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "prompt",
      id: req3.payload.id,
      success: true,
    },
  });
  assert.equal(await p3, true);
  assert.equal(engine.getFingerprint().lastUrl, "https://example.com/guide");
  assert.equal(engine.getFingerprint().browserSent, true);
  assert.equal(engine.buildPrompt("Follow up", ctx).injected, false);

  // 4. Socket disconnect while prompt is in flight must NOT commit fingerprint.
  const nextCtx = {
    url: "https://example.com/next",
    title: "Next",
    ranges: [{ text: "new text" }],
  };
  const b4 = engine.buildPrompt("Try 4", nextCtx);
  assert.equal(b4.injected, true);
  const p4 = client.sendPrompt(b4.message, "Try 4", { onCommit: b4.commit });
  ws.emitClose(1006, "network drop");
  assert.equal(await p4, false);
  assert.equal(engine.getFingerprint().lastUrl, "https://example.com/guide");

  client.dispose();
});

test("BridgeClient loads get_commands, handles compactSession, and sends restartPi", async () => {
  const sockets: FakeWebSocket[] = [];
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: true,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();
  // Reply get_state
  const stateReq = ws.sent.find((f) => f.channel === "rpc" && f.payload.type === "get_state")!;
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "response", command: "get_state", id: stateReq.payload.id, success: true, data: { sessionId: "s-cmd" } },
  });
  await flushMicrotasks();
  // Reply get_messages
  const msgReq = ws.sent.find((f) => f.channel === "rpc" && f.payload.type === "get_messages")!;
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "response", command: "get_messages", id: msgReq.payload.id, success: true, data: { messages: [] } },
  });
  await flushMicrotasks();

  // Answer metadata requests with custom get_commands payload.
  for (const frame of ws.sent) {
    if (frame.channel === "rpc" && frame.payload.type === "get_commands") {
      ws.emitFrame({
        channel: "rpc",
        payload: {
          type: "response",
          command: "get_commands",
          id: frame.payload.id,
          success: true,
          data: {
            commands: [
              { name: "/review", description: "Review diff", source: "extension" },
              { name: "skill:tdd", description: "Run TDD", source: "skill" },
              { name: "summarize", description: "Summary template", source: "prompt" },
              { bad: true },
            ],
          },
        },
      });
    } else if (frame.channel === "rpc" && (frame.payload.type === "get_available_models" || frame.payload.type === "get_available_thinking_levels")) {
      ws.emitFrame({
        channel: "rpc",
        payload: { type: "response", command: frame.payload.type, id: frame.payload.id, success: true, data: {} },
      });
    } else if (frame.channel === "ide") {
      ws.emitFrame({ channel: "ide", payload: { id: frame.payload.id, ok: true, data: {} } });
    }
  }
  await flushMicrotasks();

  const snap = client.getSnapshot();
  assert.equal(snap.commandsLoaded, true);
  assert.deepEqual(snap.availableCommands, [
    { name: "review", description: "Review diff", source: "extension" },
    { name: "skill:tdd", description: "Run TDD", source: "skill" },
    { name: "summarize", description: "Summary template", source: "prompt" },
  ]);

  // compactSession
  const compactPromise = client.compactSession();
  const compactReq = ws.sent.filter((f) => f.channel === "rpc" && f.payload.type === "compact").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "response", command: "compact", id: compactReq.payload.id, success: true, data: {} },
  });
  assert.deepEqual(await compactPromise, { ok: true });

  // restartPi
  const restartPromise = client.restartPi();
  const restartReq = ws.sent.filter((f) => f.channel === "ide" && f.payload.type === "restartPi").at(-1)!;
  ws.emitFrame({ channel: "ide", payload: { id: restartReq.payload.id, ok: true } });
  assert.equal(await restartPromise, true);

  // getSessionSummary
  const summaryPromise = client.getSessionSummary("/sessions/auth.jsonl", { maxChars: 2000 });
  const sumReq = ws.sent.filter((f) => f.channel === "ide" && f.payload.type === "getSessionSummary").at(-1)!;
  assert.equal(sumReq.payload.path, "/sessions/auth.jsonl");
  assert.equal(sumReq.payload.maxChars, 2000);
  ws.emitFrame({
    channel: "ide",
    payload: {
      id: sumReq.payload.id,
      ok: true,
      data: {
        path: "/sessions/auth.jsonl",
        id: "auth-1",
        title: "Auth",
        summary: "User: hi\n\nAssistant: hello",
        messageCount: 2,
        omittedMessages: 0,
        truncated: false,
      },
    },
  });
  const sumResult = await summaryPromise;
  assert.equal(sumResult?.id, "auth-1");
  assert.equal(sumResult?.summary, "User: hi\n\nAssistant: hello");

  client.dispose();
});

test("BridgeClient.editFromHere performs in-session branch + reload keeping sessionId, with get_fork_messages fallback", async () => {
  const sockets: FakeWebSocket[] = [];
  let resets = 0;
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    onSessionReset: () => {
      resets += 1;
    },
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();
  const initState = ws.sent.find((f) => f.payload.type === "get_state")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: initState.payload.id,
      success: true,
      data: { sessionId: "sess-in", sessionFile: "/s/in.jsonl" },
    },
  });
  await flushMicrotasks();
  const initMsg = ws.sent.find((f) => f.payload.type === "get_messages")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: initMsg.payload.id,
      success: true,
      data: {
        messages: [
          { id: "u1", role: "user", timestamp: 1000, content: [{ type: "text", text: "Hello" }] },
          { id: "a1", role: "assistant", timestamp: 2000, content: [{ type: "text", text: "World" }] },
          { id: "u2", role: "user", timestamp: 3000, content: [{ type: "text", text: "Second" }] },
          { id: "a2", role: "assistant", timestamp: 4000, content: [{ type: "text", text: "Two" }] },
        ],
      },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-in");
  await flushMicrotasks();

  // 1. Happy path via get_entries -> ide:branchInSession -> rpc:switch_session(same path).
  const editPromise = client.editFromHere("u2");
  await flushMicrotasks();
  const entriesReq = ws.sent.filter((f) => f.payload.type === "get_entries").at(-1)!;
  assert.ok(entriesReq);
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_entries",
      id: entriesReq.payload.id,
      success: true,
      data: {
        leafId: "e-a2",
        entries: [
          { type: "message", id: "e-u1", parentId: null, message: { role: "user", content: "Hello" } },
          { type: "message", id: "e-a1", parentId: "e-u1", message: { role: "assistant", content: [{ type: "text", text: "World" }] } },
          { type: "message", id: "e-u2", parentId: "e-a1", message: { role: "user", content: "Second" } },
          { type: "message", id: "e-a2", parentId: "e-u2", message: { role: "assistant", content: [{ type: "text", text: "Two" }] } },
        ],
      },
    },
  });
  await flushMicrotasks();
  const branchReq = ws.sent.filter((f) => f.channel === "ide" && f.payload.type === "branchInSession").at(-1)!;
  assert.equal(branchReq.payload.path, "/s/in.jsonl");
  assert.equal(branchReq.payload.entryId, "e-u2");
  assert.equal(branchReq.payload.position, "before");
  ws.emitFrame({
    channel: "ide",
    payload: {
      id: branchReq.payload.id,
      ok: true,
      data: { path: "/s/in.jsonl", sessionId: "sess-in", branchEntryId: "br1", parentId: "e-a1", text: "Second" },
    },
  });
  await flushMicrotasks();
  const swReq = ws.sent.filter((f) => f.channel === "rpc" && f.payload.type === "switch_session").at(-1)!;
  assert.equal(swReq.payload.sessionPath, "/s/in.jsonl");
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "switch_session",
      id: swReq.payload.id,
      success: true,
      data: { cancelled: false },
    },
  });
  await flushMicrotasks();
  const followState = ws.sent.filter((f) => f.payload.type === "get_state").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: followState.payload.id,
      success: true,
      data: { sessionId: "sess-in", sessionFile: "/s/in.jsonl" },
    },
  });
  await flushMicrotasks();
  const followMsgs = ws.sent.filter((f) => f.payload.type === "get_messages").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: followMsgs.payload.id,
      success: true,
      data: {
        messages: [
          { id: "u1", role: "user", timestamp: 1000, content: [{ type: "text", text: "Hello" }] },
          { id: "a1", role: "assistant", timestamp: 2000, content: [{ type: "text", text: "World" }] },
        ],
      },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-in");

  const editRes = await editPromise;
  assert.deepEqual(editRes, {
    ok: true,
    mode: "in_session",
    prefillText: "Second",
    sessionId: "sess-in",
    sessionPath: "/s/in.jsonl",
  });
  assert.equal(client.getSnapshot().sessionId, "sess-in");
  assert.equal(client.getSnapshot().chat.messages.length, 2);
  assert.equal(resets, 1);

  // 2. Fallback to get_fork_messages when get_entries fails.
  const fbPromise = client.editFromHere("u1");
  await flushMicrotasks();
  const entriesReq2 = ws.sent.filter((f) => f.payload.type === "get_entries").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "response", command: "get_entries", id: entriesReq2.payload.id, success: false, error: "unsupported" },
  });
  await flushMicrotasks();
  const forkList = ws.sent.filter((f) => f.payload.type === "get_fork_messages").at(-1)!;
  assert.ok(forkList);
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_fork_messages",
      id: forkList.payload.id,
      success: true,
      data: { messages: [{ entryId: "e-u1", text: "Hello" }] },
    },
  });
  await flushMicrotasks();
  const branchReq2 = ws.sent.filter((f) => f.channel === "ide" && f.payload.type === "branchInSession").at(-1)!;
  assert.equal(branchReq2.payload.entryId, "e-u1");
  ws.emitFrame({
    channel: "ide",
    payload: { id: branchReq2.payload.id, ok: false, error: "branch failed" },
  });
  assert.deepEqual(await fbPromise, { ok: false, reason: "branch_failed" });
  assert.equal(client.getSnapshot().sessionId, "sess-in");

  client.dispose();
});

test("BridgeClient.newSessionFromMessage forks user via rpc:fork and assistant via ide:forkSessionFromEntry + switch_session", async () => {
  const sockets: FakeWebSocket[] = [];
  let resets = 0;
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    onSessionReset: () => {
      resets += 1;
    },
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();
  const initState = ws.sent.find((f) => f.payload.type === "get_state")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: initState.payload.id,
      success: true,
      data: { sessionId: "sess-a", sessionFile: "/s/a.jsonl" },
    },
  });
  await flushMicrotasks();
  const initMsg = ws.sent.find((f) => f.payload.type === "get_messages")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: initMsg.payload.id,
      success: true,
      data: {
        messages: [
          { id: "u1", role: "user", timestamp: 1000, content: [{ type: "text", text: "Prompt 1" }] },
          { id: "a1", role: "assistant", timestamp: 2000, content: [{ type: "text", text: "Answer 1" }] },
        ],
      },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-a");
  await flushMicrotasks();

  // 1. Assistant message -> ide:forkSessionFromEntry(position: "at") -> switch_session(newPath).
  const asstPromise = client.newSessionFromMessage("a1");
  await flushMicrotasks();
  const eReq1 = ws.sent.filter((f) => f.payload.type === "get_entries").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_entries",
      id: eReq1.payload.id,
      success: true,
      data: {
        leafId: "e-a1",
        entries: [
          { type: "message", id: "e-u1", parentId: null, message: { role: "user", content: "Prompt 1" } },
          { type: "message", id: "e-a1", parentId: "e-u1", message: { role: "assistant", content: [{ type: "text", text: "Answer 1" }] } },
        ],
      },
    },
  });
  await flushMicrotasks();
  const forkIdeReq = ws.sent.filter((f) => f.channel === "ide" && f.payload.type === "forkSessionFromEntry").at(-1)!;
  assert.equal(forkIdeReq.payload.path, "/s/a.jsonl");
  assert.equal(forkIdeReq.payload.entryId, "e-a1");
  assert.equal(forkIdeReq.payload.position, "at");
  ws.emitFrame({
    channel: "ide",
    payload: {
      id: forkIdeReq.payload.id,
      ok: true,
      data: { path: "/s/a-fork.jsonl", sessionId: "sess-a-fork" },
    },
  });
  await flushMicrotasks();
  const swReq = ws.sent.filter((f) => f.channel === "rpc" && f.payload.type === "switch_session").at(-1)!;
  assert.equal(swReq.payload.sessionPath, "/s/a-fork.jsonl");
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "switch_session",
      id: swReq.payload.id,
      success: true,
      data: { cancelled: false },
    },
  });
  await flushMicrotasks();
  const followState = ws.sent.filter((f) => f.payload.type === "get_state").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: followState.payload.id,
      success: true,
      data: { sessionId: "sess-a-fork", sessionFile: "/s/a-fork.jsonl" },
    },
  });
  await flushMicrotasks();
  const followMsgs = ws.sent.filter((f) => f.payload.type === "get_messages").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: followMsgs.payload.id,
      success: true,
      data: {
        messages: [
          { id: "u1", role: "user", timestamp: 1000, content: [{ type: "text", text: "Prompt 1" }] },
          { id: "a1", role: "assistant", timestamp: 2000, content: [{ type: "text", text: "Answer 1" }] },
        ],
      },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-a-fork");
  const asstRes = await asstPromise;
  assert.deepEqual(asstRes, {
    ok: true,
    mode: "new_session",
    sessionId: "sess-a-fork",
    sessionPath: "/s/a-fork.jsonl",
  });
  assert.equal(client.getSnapshot().sessionId, "sess-a-fork");
  assert.equal(resets, 1);

  // 2. User message -> rpc:fork(entryId) -> returns prefillText.
  const userPromise = client.newSessionFromMessage("u1");
  await flushMicrotasks();
  const eReq2 = ws.sent.filter((f) => f.payload.type === "get_entries").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_entries",
      id: eReq2.payload.id,
      success: true,
      data: {
        leafId: "e-a1",
        entries: [
          { type: "message", id: "e-u1", parentId: null, message: { role: "user", content: "Prompt 1" } },
          { type: "message", id: "e-a1", parentId: "e-u1", message: { role: "assistant", content: [{ type: "text", text: "Answer 1" }] } },
        ],
      },
    },
  });
  await flushMicrotasks();
  const forkRpcReq = ws.sent.filter((f) => f.channel === "rpc" && f.payload.type === "fork").at(-1)!;
  assert.equal(forkRpcReq.payload.entryId, "e-u1");
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "fork",
      id: forkRpcReq.payload.id,
      success: true,
      data: { text: "Prompt 1", cancelled: false },
    },
  });
  await flushMicrotasks();
  const followState2 = ws.sent.filter((f) => f.payload.type === "get_state").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_state",
      id: followState2.payload.id,
      success: true,
      data: { sessionId: "sess-user-fork", sessionFile: "/s/u-fork.jsonl" },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-user-fork");
  const userRes = await userPromise;
  assert.deepEqual(userRes, {
    ok: true,
    mode: "new_session",
    prefillText: "Prompt 1",
    sessionId: "sess-user-fork",
    sessionPath: "/s/u-fork.jsonl",
  });
  assert.equal(resets, 2);

  // 3. respondExtensionUi sends extension_ui_response and clears pendingInteraction.
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Proceed?" },
  });
  assert.equal(client.getSnapshot().chat.pendingInteraction?.id, "ui-1");
  assert.equal(client.respondExtensionUi({ id: "ui-1", confirmed: true }), true);
  const uiResp = ws.sent.filter((f) => f.payload.type === "extension_ui_response").at(-1)!;
  assert.deepEqual(uiResp.payload, { type: "extension_ui_response", id: "ui-1", confirmed: true });
  assert.equal(client.getSnapshot().chat.pendingInteraction, null);

  client.dispose();
});

test("BridgeClient.editFromHere compensates disk branch marker on switch_session cancel/fail and reports resyncNeeded when compensation fails", async () => {
  const sockets: FakeWebSocket[] = [];
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();
  const initState = ws.sent.find((f) => f.payload.type === "get_state")!;
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "response", command: "get_state", id: initState.payload.id, success: true, data: { sessionId: "sess-rb", sessionFile: "/s/rb.jsonl" } },
  });
  await flushMicrotasks();
  const initMsg = ws.sent.find((f) => f.payload.type === "get_messages")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: initMsg.payload.id,
      success: true,
      data: {
        messages: [
          { id: "u1", role: "user", timestamp: 1000, content: [{ type: "text", text: "One" }] },
          { id: "a1", role: "assistant", timestamp: 2000, content: [{ type: "text", text: "Reply" }] },
        ],
      },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-rb");
  await flushMicrotasks();

  const runCancelOrFail = async (mode: "cancel" | "fail", compOk: boolean) => {
    const p = client.editFromHere("u1");
    await flushMicrotasks();
    const eReq = ws.sent.filter((f) => f.payload.type === "get_entries").at(-1)!;
    ws.emitFrame({
      channel: "rpc",
      payload: {
        type: "response",
        command: "get_entries",
        id: eReq.payload.id,
        success: true,
        data: {
          leafId: "e-a1",
          entries: [
            { type: "message", id: "e-u1", parentId: null, message: { role: "user", content: "One" } },
            { type: "message", id: "e-a1", parentId: "e-u1", message: { role: "assistant", content: [{ type: "text", text: "Reply" }] } },
          ],
        },
      },
    });
    await flushMicrotasks();
    const brReq = ws.sent.filter((f) => f.channel === "ide" && f.payload.type === "branchInSession").at(-1)!;
    ws.emitFrame({
      channel: "ide",
      payload: {
        id: brReq.payload.id,
        ok: true,
        data: { path: "/s/rb.jsonl", sessionId: "sess-rb", branchEntryId: "br-x", parentId: null, previousLeafId: "e-a1", text: "One" },
      },
    });
    await flushMicrotasks();
    const swReq = ws.sent.filter((f) => f.channel === "rpc" && f.payload.type === "switch_session").at(-1)!;
    if (mode === "cancel") {
      ws.emitFrame({
        channel: "rpc",
        payload: { type: "response", command: "switch_session", id: swReq.payload.id, success: true, data: { cancelled: true } },
      });
    } else {
      ws.emitFrame({
        channel: "rpc",
        payload: { type: "response", command: "switch_session", id: swReq.payload.id, success: false, error: "boom" },
      });
    }
    await flushMicrotasks();
    const compReq = ws.sent.filter((f) => f.channel === "ide" && f.payload.type === "branchInSession").at(-1)!;
    assert.notEqual(compReq.payload.id, brReq.payload.id, "must send compensating branchInSession request");
    assert.equal(compReq.payload.entryId, "e-a1");
    assert.equal(compReq.payload.position, "at");
    ws.emitFrame({
      channel: "ide",
      payload: compOk
        ? { id: compReq.payload.id, ok: true, data: { path: "/s/rb.jsonl", branchEntryId: "br-comp", parentId: "e-a1" } }
        : { id: compReq.payload.id, ok: false, error: "disk full" },
    });
    return await p;
  };

  // 1. Cancelled + compensation succeeds.
  assert.deepEqual(await runCancelOrFail("cancel", true), { ok: false, reason: "cancelled" });
  assert.equal(client.getSnapshot().sessionId, "sess-rb");
  assert.equal(client.getSnapshot().chat.messages.length, 2);
  assert.equal(client.getSnapshot().composerUnlocked, true);

  // 2. Failed + compensation fails -> resyncNeeded: true.
  assert.deepEqual(await runCancelOrFail("fail", false), {
    ok: false,
    reason: "branch_failed",
    resyncNeeded: true,
  });
  assert.equal(client.getSnapshot().sessionId, "sess-rb");
  assert.equal(client.getSnapshot().composerUnlocked, true);

  client.dispose();
});

test("BridgeClient.newSessionFromMessage deletes orphan forked session file when switch_session cancels or fails", async () => {
  const sockets: FakeWebSocket[] = [];
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();
  const initState = ws.sent.find((f) => f.payload.type === "get_state")!;
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "response", command: "get_state", id: initState.payload.id, success: true, data: { sessionId: "sess-orig", sessionFile: "/s/orig.jsonl" } },
  });
  await flushMicrotasks();
  const initMsg = ws.sent.find((f) => f.payload.type === "get_messages")!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "get_messages",
      id: initMsg.payload.id,
      success: true,
      data: {
        messages: [
          { id: "u1", role: "user", timestamp: 1000, content: [{ type: "text", text: "Hi" }] },
          { id: "a1", role: "assistant", timestamp: 2000, content: [{ type: "text", text: "Hello" }] },
        ],
      },
    },
  });
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-orig");
  await flushMicrotasks();

  for (const mode of ["cancel", "fail"] as const) {
    const p = client.newSessionFromMessage("a1");
    await flushMicrotasks();
    const eReq = ws.sent.filter((f) => f.payload.type === "get_entries").at(-1)!;
    ws.emitFrame({
      channel: "rpc",
      payload: {
        type: "response",
        command: "get_entries",
        id: eReq.payload.id,
        success: true,
        data: {
          leafId: "e-a1",
          entries: [
            { type: "message", id: "e-u1", parentId: null, message: { role: "user", content: "Hi" } },
            { type: "message", id: "e-a1", parentId: "e-u1", message: { role: "assistant", content: [{ type: "text", text: "Hello" }] } },
          ],
        },
      },
    });
    await flushMicrotasks();
    const forkReq = ws.sent.filter((f) => f.channel === "ide" && f.payload.type === "forkSessionFromEntry").at(-1)!;
    const orphanPath = `/s/orphan-${mode}.jsonl`;
    ws.emitFrame({
      channel: "ide",
      payload: { id: forkReq.payload.id, ok: true, data: { path: orphanPath, sessionId: `sess-orphan-${mode}` } },
    });
    await flushMicrotasks();
    const swReq = ws.sent.filter((f) => f.channel === "rpc" && f.payload.type === "switch_session").at(-1)!;
    ws.emitFrame({
      channel: "rpc",
      payload:
        mode === "cancel"
          ? { type: "response", command: "switch_session", id: swReq.payload.id, success: true, data: { cancelled: true } }
          : { type: "response", command: "switch_session", id: swReq.payload.id, success: false, error: "switch failed" },
    });
    await flushMicrotasks();
    const delReq = ws.sent.filter((f) => f.channel === "ide" && f.payload.type === "deleteSession").at(-1)!;
    assert.ok(delReq, `expected orphan deleteSession on ${mode}`);
    assert.equal(delReq.payload.path, orphanPath);
    ws.emitFrame({
      channel: "ide",
      payload: { id: delReq.payload.id, ok: true },
    });
    const res = await p;
    assert.deepEqual(res, { ok: false, reason: mode === "cancel" ? "cancelled" : "branch_failed" });
    assert.equal(client.getSnapshot().sessionId, "sess-orig");
    assert.equal(client.getSnapshot().sessionPath, "/s/orig.jsonl");
    assert.equal(client.getSnapshot().composerUnlocked, true);
  }

  client.dispose();
});

test("BridgeClient.sendPromptDetailed drops optimistic message on failure, supports steer/followUp/clearQueue, and coalesces streaming deltas", async () => {
  const sockets: FakeWebSocket[] = [];
  const client = new BridgeClient({
    storage: new MemoryStorage(),
    ensureBridge: async () => ({
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=tok",
      port: 7362,
      started: false,
    }),
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  await client.connect();
  const ws = sockets[0]!;
  ws.emitOpen();
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-queue");
  await flushMicrotasks();
  replyStandardBootstrap(ws, "sess-queue");
  await flushMicrotasks();

  // 1. sendPromptDetailed removes optimistic user bubble when RPC fails.
  const failPromise = client.sendPromptDetailed("Hello", "Hello");
  assert.equal(
    client.getSnapshot().chat.messages.some((m) => m.role === "user" && m.text === "Hello"),
    true,
  );
  const promptReq = ws.sent.filter((f) => f.payload.type === "prompt").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "prompt",
      id: promptReq.payload.id,
      success: false,
      error: "Provider error",
    },
  });
  const failRes = await failPromise;
  assert.deepEqual(failRes, { ok: false, reason: "error", error: "Provider error" });
  assert.equal(
    client.getSnapshot().chat.messages.some((m) => m.role === "user" && m.text === "Hello"),
    false,
    "failed send must remove phantom optimistic user bubble",
  );
  assert.equal(
    client.getSnapshot().chat.messages.at(-1)?.role,
    "system",
  );

  // 2. Coalesced streaming deltas notify listeners once across multiple frames, and agent_end flushes immediately.
  let listenerCalls = 0;
  const unsub = client.subscribe(() => {
    listenerCalls += 1;
  });
  listenerCalls = 0; // reset after initial subscribe call

  ws.emitFrame({ channel: "rpc", payload: { type: "agent_start" } });
  ws.emitFrame({ channel: "rpc", payload: { type: "message_start", message: { role: "assistant" } } });
  const beforeDeltas = listenerCalls;
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "A" } },
  });
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "B" } },
  });
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "C" } },
  });
  assert.equal(listenerCalls, beforeDeltas, "message_update deltas should coalesce until next frame");
  assert.equal(client.getSnapshot().chat.messages.at(-1)?.text, "ABC");

  // 3. sendQueuedPrompt sends steer and follow_up RPC commands.
  const steerPromise = client.sendQueuedPrompt("Steer now", "steer");
  const steerReq = ws.sent.filter((f) => f.payload.type === "steer").at(-1)!;
  assert.equal(steerReq.payload.message, "Steer now");
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "response", command: "steer", id: steerReq.payload.id, success: true, data: { disposition: "queued" } },
  });
  assert.deepEqual(await steerPromise, { ok: true });

  const followPromise = client.sendQueuedPrompt("After done", "followUp");
  const followReq = ws.sent.filter((f) => f.payload.type === "follow_up").at(-1)!;
  assert.equal(followReq.payload.message, "After done");
  ws.emitFrame({
    channel: "rpc",
    payload: { type: "response", command: "follow_up", id: followReq.payload.id, success: true, data: { disposition: "queued" } },
  });
  assert.deepEqual(await followPromise, { ok: true });

  ws.emitFrame({
    channel: "rpc",
    payload: { type: "queue_update", steering: ["Steer now"], followUp: ["After done"] },
  });
  assert.deepEqual(client.getSnapshot().chat.queue, {
    steering: ["Steer now"],
    followUp: ["After done"],
  });

  // 4. clearQueue sends clear_queue and resets snapshot.chat.queue.
  const clearPromise = client.clearQueue();
  const clearReq = ws.sent.filter((f) => f.payload.type === "clear_queue").at(-1)!;
  ws.emitFrame({
    channel: "rpc",
    payload: {
      type: "response",
      command: "clear_queue",
      id: clearReq.payload.id,
      success: true,
      data: { steering: ["Steer now"], followUp: ["After done"] },
    },
  });
  assert.deepEqual(await clearPromise, {
    steering: ["Steer now"],
    followUp: ["After done"],
  });
  assert.equal(client.getSnapshot().chat.queue, null);

  ws.emitFrame({ channel: "rpc", payload: { type: "agent_end" } });
  assert.equal(client.getSnapshot().chat.isStreaming, false);

  unsub();
  client.dispose();
});
