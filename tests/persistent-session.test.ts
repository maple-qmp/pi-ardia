import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { PersistentSession } from "../src/bridge/persistent-session.ts";
import { PiProcess } from "../src/bridge/pi-process.ts";
import { parseBridgeArgs, startBridge } from "../src/bridge/server.ts";
import { startupInfoFile } from "../src/bridge/startup-info.ts";
import {
  BRIDGE_CLOSE_CODE_STOPPED,
  BRIDGE_CLOSE_CODE_TAKEN_OVER,
  BRIDGE_CLOSE_REASON_STOPPED,
  type RpcEvent,
} from "../src/shared/protocol.ts";

function createFakePiShim(dir: string): string {
  const fixture = resolve("tests/fixtures/fake-pi.mjs");
  const shim = join(dir, "fake-pi");
  writeFileSync(
    shim,
    `#!${process.execPath}\nimport ${JSON.stringify(fixture)};\n`,
    "utf8",
  );
  chmodSync(shim, 0o755);
  return shim;
}

async function connectClient(
  baseWsUrl: string,
  opts: { client?: string; sessionId?: string; isNew?: boolean } = {},
) {
  const url = new URL(baseWsUrl);
  if (opts.client) url.searchParams.set("client", opts.client);
  if (opts.sessionId) url.searchParams.set("sessionId", opts.sessionId);
  else if (opts.isNew !== false) url.searchParams.set("new", "1");

  const ws = new WebSocket(url);
  const events: RpcEvent[] = [];
  const ideEvents: Array<Record<string, unknown>> = [];
  ws.on("message", (bytes) => {
    const frame = JSON.parse(bytes.toString()) as {
      channel: string;
      payload: Record<string, unknown>;
    };
    if (frame.channel === "rpc") events.push(frame.payload as RpcEvent);
    else if (frame.channel === "ide") ideEvents.push(frame.payload);
  });
  await once(ws, "open");

  const rpc = async (type: string) => {
    const id = `${type}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    ws.send(JSON.stringify({ channel: "rpc", payload: { type, id } }));
    for (;;) {
      const response = events.find((e) => e.type === "response" && e.id === id);
      if (response) return response;
      await once(ws, "message");
    }
  };

  const state = (await rpc("get_state")).data as {
    sessionId: string;
    pid: number;
    isStreaming: boolean;
    autoInstall?: string;
  };
  return { ws, rpc, events, ideEvents, state };
}

test(
  "local client=browser reconnect preserves pi.pid, offline messages, and live stream; takeover sends 4001",
  { timeout: 15_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ardia-persist-"));
    const piShim = createFakePiShim(dir);
    const bridge = await startBridge(
      parseBridgeArgs([
        "--pi",
        piShim,
        "--idle-timeout",
        "1",
        "--persistent-ttl",
        "10000",
        "--heartbeat-ms",
        "0",
      ]),
    );
    const sockets: WebSocket[] = [];
    t.after(async () => {
      for (const ws of sockets) ws.terminate();
      await bridge.shutdown(0);
      rmSync(dir, { recursive: true, force: true });
    });

    const first = await connectClient(bridge.wsUrl, { client: "browser" });
    sockets.push(first.ws);
    assert.equal(first.ideEvents[0]?.type, "persistent_session");
    assert.equal(first.ideEvents[0]?.resumed, false);
    assert.equal(first.state.autoInstall, "0");

    await first.rpc("prompt");
    first.ws.close();
    await once(first.ws, "close");

    // Wait past the bridge idle timeout (1s) and offline generation (150ms).
    await delay(1_200);

    const second = await connectClient(bridge.wsUrl, {
      client: "browser",
      sessionId: first.state.sessionId,
      isNew: false,
    });
    sockets.push(second.ws);
    assert.equal(second.ideEvents[0]?.resumed, true);
    assert.equal(second.state.pid, first.state.pid, "pi.pid must remain identical on reconnect");
    assert.equal(second.state.isStreaming, true);

    const history = await second.rpc("get_messages");
    assert.match(JSON.stringify(history.data), /completed offline/);
    assert.match(JSON.stringify(history.live), /still working/);

    // Simultaneous reconnect takes over the session and closes previous socket with 4001.
    const replaced = once(second.ws, "close");
    const third = await connectClient(bridge.wsUrl, {
      client: "browser",
      sessionId: first.state.sessionId,
      isNew: false,
    });
    sockets.push(third.ws);
    assert.equal((await replaced)[0], BRIDGE_CLOSE_CODE_TAKEN_OVER);
    assert.equal(third.state.pid, first.state.pid);

    await third.rpc("finish");
    third.ws.close();
    await once(third.ws, "close");
  },
);

test(
  "local PersistentSession TTL expires idle detached pi but retains busy detached pi until settled",
  { timeout: 15_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ardia-ttl-"));
    const piShim = createFakePiShim(dir);
    const bridge = await startBridge(
      parseBridgeArgs([
        "--pi",
        piShim,
        "--no-idle",
        "--persistent-ttl",
        "200",
        "--heartbeat-ms",
        "0",
      ]),
    );
    const sockets: WebSocket[] = [];
    t.after(async () => {
      for (const ws of sockets) ws.terminate();
      await bridge.shutdown(0);
      rmSync(dir, { recursive: true, force: true });
    });

    // Case 1: idle detached session expires after TTL → new pi.pid.
    const idleClient = await connectClient(bridge.wsUrl, { client: "browser" });
    sockets.push(idleClient.ws);
    idleClient.ws.close();
    await once(idleClient.ws, "close");
    await delay(350);

    let expiredAlive = true;
    try {
      process.kill(idleClient.state.pid, 0);
    } catch {
      expiredAlive = false;
    }
    assert.equal(expiredAlive, false, "idle detached pi process should be killed after TTL");

    // Case 2: busy detached session survives past TTL.
    const busyClient = await connectClient(bridge.wsUrl, { client: "browser" });
    sockets.push(busyClient.ws);
    await busyClient.rpc("prompt");
    busyClient.ws.close();
    await once(busyClient.ws, "close");
    await delay(350);

    const resumed = await connectClient(bridge.wsUrl, {
      client: "browser",
      sessionId: busyClient.state.sessionId,
      isNew: false,
    });
    sockets.push(resumed.ws);
    assert.equal(resumed.state.pid, busyClient.state.pid);
    await resumed.rpc("finish");
    resumed.ws.close();
    await once(resumed.ws, "close");
  },
);

test(
  "max-detached LRU cap evicts the oldest idle detached pi process",
  { timeout: 15_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ardia-lru-"));
    const piShim = createFakePiShim(dir);
    const bridge = await startBridge(
      parseBridgeArgs([
        "--pi",
        piShim,
        "--no-idle",
        "--persistent-ttl",
        "10000",
        "--max-detached",
        "2",
        "--heartbeat-ms",
        "0",
      ]),
    );
    const sockets: WebSocket[] = [];
    t.after(async () => {
      for (const ws of sockets) ws.terminate();
      await bridge.shutdown(0);
      rmSync(dir, { recursive: true, force: true });
    });

    const c1 = await connectClient(bridge.wsUrl, { client: "browser" });
    const c2 = await connectClient(bridge.wsUrl, { client: "browser" });
    const c3 = await connectClient(bridge.wsUrl, { client: "browser" });
    sockets.push(c1.ws, c2.ws, c3.ws);

    c1.ws.close();
    await once(c1.ws, "close");
    await delay(20);
    c2.ws.close();
    await once(c2.ws, "close");
    await delay(20);
    c3.ws.close();
    await once(c3.ws, "close");
    await delay(100);

    let c1Alive = true;
    try {
      process.kill(c1.state.pid, 0);
    } catch {
      c1Alive = false;
    }
    assert.equal(c1Alive, false, "oldest detached pi should be evicted by maxDetached=2");

    const r2 = await connectClient(bridge.wsUrl, {
      client: "browser",
      sessionId: c2.state.sessionId,
      isNew: false,
    });
    const r3 = await connectClient(bridge.wsUrl, {
      client: "browser",
      sessionId: c3.state.sessionId,
      isNew: false,
    });
    sockets.push(r2.ws, r3.ws);
    assert.equal(r2.state.pid, c2.state.pid, "second detached session must be kept");
    assert.equal(r3.state.pid, c3.state.pid, "newest detached session must be kept");
  },
);

test(
  "graceful bridge shutdown sends close code 4002 (bridge_stopped) to active WS clients",
  { timeout: 10_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ardia-4002-"));
    const piShim = createFakePiShim(dir);
    const bridge = await startBridge(
      parseBridgeArgs(["--pi", piShim, "--no-idle", "--heartbeat-ms", "0"]),
    );
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const client = await connectClient(bridge.wsUrl, { client: "browser" });
    const closeEvent = once(client.ws, "close");
    await bridge.shutdown(0);
    const [code, reason] = await closeEvent;
    assert.equal(code, BRIDGE_CLOSE_CODE_STOPPED);
    assert.equal(reason.toString(), BRIDGE_CLOSE_REASON_STOPPED);
  },
);

test(
  "PiProcess.dispose() deletes startup-info-<pid>.json",
  { timeout: 10_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ardia-startup-info-"));
    const infoDir = join(dir, "info");
    const piShim = createFakePiShim(dir);
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    let bootResolve!: () => void;
    const booted = new Promise<void>((resolve) => {
      bootResolve = resolve;
    });

    const proc = new PiProcess(
      piShim,
      {
        onEvent: (event) => {
          if (event.type === "response" && event.id === "boot-check") bootResolve();
        },
      },
      {
        env: {
          ...process.env,
          PI_ARDIA_TEST_WRITE_STARTUP_INFO_DIR: infoDir,
        },
        startupInfoDir: infoDir,
      },
    );
    proc.start();
    const pid = proc.pid;
    assert.equal(typeof pid, "number");
    proc.send({ type: "get_state", id: "boot-check" });
    await booted;

    const file = startupInfoFile(pid, infoDir);
    assert.equal(existsSync(file), true, "expected fake pi to create startup-info file");

    proc.dispose();
    assert.equal(existsSync(file), false, "expected dispose() to delete startup-info file");
  },
);

test("PersistentSession.snapshot emits message stream before tool_execution_start", () => {
  const session = new PersistentSession(() => {}, { idleMs: 0 });
  session.record({ type: "agent_start" });
  session.record({ type: "message_start", message: { role: "assistant" } });
  session.record({
    type: "message_update",
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex: 0,
      id: "call-42",
      toolName: "read",
    },
  });
  session.record({ type: "tool_execution_start", toolCallId: "call-42" });

  const types = session.snapshot().map((e) => e.type);
  assert.deepEqual(types, [
    "agent_start",
    "message_start",
    "message_update",
    "tool_execution_start",
  ]);
  session.dispose();
});
