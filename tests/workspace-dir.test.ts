import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import {
  buildArdiaEnvironmentPrompt,
  ensureWorkspaceDir,
  resolveDefaultWorkspaceDir,
} from "../src/bridge/config.ts";
import { parseBridgeArgs, startBridge } from "../src/bridge/server.ts";
import { buildBrowserWsUrl } from "../src/shared/protocol.ts";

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

function writeSessionJsonl(
  path: string,
  header: { id: string; cwd?: string },
): void {
  writeFileSync(
    path,
    `${JSON.stringify({
      type: "session",
      id: header.id,
      ...(header.cwd !== undefined ? { cwd: header.cwd } : {}),
      timestamp: "2026-12-25T00:00:00.000Z",
    })}\n`,
    "utf8",
  );
}

async function openClient(url: string) {
  const ws = new WebSocket(url);
  const frames: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  ws.on("message", (bytes) => {
    frames.push(JSON.parse(bytes.toString()) as {
      channel: string;
      payload: Record<string, unknown>;
    });
  });
  await once(ws, "open");

  const waitFor = async (
    predicate: (f: { channel: string; payload: Record<string, unknown> }) => boolean,
  ) => {
    for (;;) {
      const hit = frames.find(predicate);
      if (hit) return hit;
      await once(ws, "message");
    }
  };

  let seq = 0;
  const rpc = async (type: string) => {
    const id = `${type}-${++seq}`;
    ws.send(JSON.stringify({ channel: "rpc", payload: { type, id } }));
    return (await waitFor((f) => f.channel === "rpc" && f.payload.id === id)).payload;
  };
  const ide = async (type: string) => {
    const id = `${type}-${++seq}`;
    ws.send(JSON.stringify({ channel: "ide", payload: { type, id } }));
    return (await waitFor((f) => f.channel === "ide" && f.payload.id === id)).payload;
  };

  return { ws, frames, waitFor, rpc, ide };
}

test("resolveDefaultWorkspaceDir applies env precedence and ~ expansion", () => {
  const fakeHome = "/tmp/fake-home";

  assert.equal(
    resolveDefaultWorkspaceDir({}, fakeHome),
    join(fakeHome, ".pi", "pi-ardia", "workspace"),
  );
  assert.equal(
    resolveDefaultWorkspaceDir(
      { PI_ARDIA_WORKSPACE_DIR: "   ", PI_ARDIA_NATIVE_STATE_DIR: "  " },
      fakeHome,
    ),
    join(fakeHome, ".pi", "pi-ardia", "workspace"),
  );
  assert.equal(
    resolveDefaultWorkspaceDir(
      { PI_ARDIA_NATIVE_STATE_DIR: "/tmp/custom-state" },
      fakeHome,
    ),
    join(resolve("/tmp/custom-state"), "workspace"),
  );
  assert.equal(
    resolveDefaultWorkspaceDir(
      {
        PI_ARDIA_WORKSPACE_DIR: "/tmp/custom-ws",
        PI_ARDIA_NATIVE_STATE_DIR: "/tmp/custom-state",
      },
      fakeHome,
    ),
    resolve("/tmp/custom-ws"),
  );
  assert.equal(
    resolveDefaultWorkspaceDir(
      {
        PI_ARDIA_WORKSPACE_DIR: "~/my-ardia-ws",
        PI_ARDIA_NATIVE_STATE_DIR: "/tmp/custom-state",
      },
      fakeHome,
    ),
    resolve(join(fakeHome, "my-ardia-ws")),
  );
});

test("ensureWorkspaceDir creates nested directories with mode 0o700 and is idempotent", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-ardia-ws-ensure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const target = join(root, "nested", "workspace");
  assert.equal(existsSync(target), false);
  assert.equal(ensureWorkspaceDir(target), target);
  assert.equal(existsSync(target), true);
  if (process.platform !== "win32") {
    assert.equal(statSync(target).mode & 0o777, 0o700);
  }

  // Calling again succeeds idempotently.
  assert.equal(ensureWorkspaceDir(target), target);
  assert.equal(existsSync(target), true);
});

test("buildArdiaEnvironmentPrompt identifies pi-ardia, side-panel context blocks, and workspace role cleanly", () => {
  const defaultPrompt = buildArdiaEnvironmentPrompt({
    cwd: "/Users/test/.pi/pi-ardia/workspace",
    isDefaultWorkspace: true,
  });
  assert.match(defaultPrompt, /pi-ardia/);
  assert.match(defaultPrompt, /Ardia browser side-panel/);
  assert.match(defaultPrompt, /pi-ardia-browser-context/);
  assert.match(defaultPrompt, /pi-ardia-session-context/);
  assert.match(defaultPrompt, /neutral pi-ardia scratch workspace/);
  assert.equal(/[\r\n<>]/.test(defaultPrompt), false, "prompt must be single-line and shell-safe");

  const repoPrompt = buildArdiaEnvironmentPrompt({
    cwd: "/Users/test/repo",
    isDefaultWorkspace: false,
  });
  assert.match(repoPrompt, /\/Users\/test\/repo/);
  assert.equal(repoPrompt.includes("scratch workspace"), false);
});

test(
  "startBridge auto-creates neutral workspace, uses it for default/new sessions, and preserves or falls back on restored sessions",
  { timeout: 15_000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pi-ardia-ws-bridge-"));
    const sessionDir = join(root, "sessions");
    const projDir = join(sessionDir, "proj");
    const recordedCwd = join(root, "existing-repo");
    const customWorkspace = join(root, "custom-workspace");
    mkdirSync(projDir, { recursive: true });
    mkdirSync(recordedCwd, { recursive: true });

    const prevWorkspaceEnv = process.env.PI_ARDIA_WORKSPACE_DIR;
    const prevStateEnv = process.env.PI_ARDIA_NATIVE_STATE_DIR;
    process.env.PI_ARDIA_WORKSPACE_DIR = customWorkspace;
    delete process.env.PI_ARDIA_NATIVE_STATE_DIR;

    const piShim = createFakePiShim(root);
    const bridge = await startBridge({
      ...parseBridgeArgs(["--pi", piShim, "--no-idle", "--heartbeat-ms", "0"]),
      sessionDir,
    });

    const sockets: WebSocket[] = [];
    t.after(async () => {
      for (const ws of sockets) ws.terminate();
      await bridge.shutdown(0);
      if (prevWorkspaceEnv === undefined) delete process.env.PI_ARDIA_WORKSPACE_DIR;
      else process.env.PI_ARDIA_WORKSPACE_DIR = prevWorkspaceEnv;
      if (prevStateEnv === undefined) delete process.env.PI_ARDIA_NATIVE_STATE_DIR;
      else process.env.PI_ARDIA_NATIVE_STATE_DIR = prevStateEnv;
      rmSync(root, { recursive: true, force: true });
    });

    // 1. Bridge startup auto-created the workspace directory before any client connected.
    assert.equal(existsSync(customWorkspace), true);
    if (process.platform !== "win32") {
      assert.equal(statSync(customWorkspace).mode & 0o777, 0o700);
    }

    // 2. ?client=browser&new=1 uses the neutral workspace.
    const newClient = await openClient(buildBrowserWsUrl(bridge.wsUrl, { isNew: true }));
    sockets.push(newClient.ws);
    const newWsResp = await newClient.ide("getWorkspace");
    assert.equal((newWsResp.data as { workspace: string }).workspace, customWorkspace);
    const newState = (await newClient.rpc("get_state")).data as { cwd: string };
    assert.equal(realpathSync(newState.cwd), realpathSync(customWorkspace));
    newClient.ws.close();

    // 3. Default ?client=browser (no new, no sessionId) also uses the neutral workspace.
    const defaultClient = await openClient(buildBrowserWsUrl(bridge.wsUrl));
    sockets.push(defaultClient.ws);
    const defaultWsResp = await defaultClient.ide("getWorkspace");
    assert.equal((defaultWsResp.data as { workspace: string }).workspace, customWorkspace);
    const defaultState = (await defaultClient.rpc("get_state")).data as { cwd: string };
    assert.equal(realpathSync(defaultState.cwd), realpathSync(customWorkspace));
    defaultClient.ws.close();

    // 4. Restored session with recorded cwd keeps it; new_session switches to neutral workspace.
    writeSessionJsonl(join(projDir, "hist-with-cwd.jsonl"), {
      id: "hist-cwd-1",
      cwd: recordedCwd,
    });
    const restoredClient = await openClient(
      buildBrowserWsUrl(bridge.wsUrl, { sessionId: "hist-cwd-1" }),
    );
    sockets.push(restoredClient.ws);
    const restoredWs = await restoredClient.ide("getWorkspace");
    assert.equal((restoredWs.data as { workspace: string }).workspace, recordedCwd);
    const restoredState = (await restoredClient.rpc("get_state")).data as {
      cwd: string;
      pid: number;
    };
    assert.equal(realpathSync(restoredState.cwd), realpathSync(recordedCwd));

    await restoredClient.rpc("new_session");
    await restoredClient.waitFor(
      (f) => f.channel === "rpc" && f.payload.type === "pi_restarted",
    );
    const afterNewWs = await restoredClient.ide("getWorkspace");
    assert.equal((afterNewWs.data as { workspace: string }).workspace, customWorkspace);
    const afterNewState = (await restoredClient.rpc("get_state")).data as {
      cwd: string;
      pid: number;
    };
    assert.notEqual(afterNewState.pid, restoredState.pid);
    assert.equal(realpathSync(afterNewState.cwd), realpathSync(customWorkspace));
    restoredClient.ws.close();

    // 5. Restored session missing cwd falls back to the neutral workspace.
    writeSessionJsonl(join(projDir, "hist-no-cwd.jsonl"), {
      id: "hist-no-cwd-1",
    });
    const fallbackClient = await openClient(
      buildBrowserWsUrl(bridge.wsUrl, { sessionId: "hist-no-cwd-1" }),
    );
    sockets.push(fallbackClient.ws);
    const fallbackWs = await fallbackClient.ide("getWorkspace");
    assert.equal((fallbackWs.data as { workspace: string }).workspace, customWorkspace);
    const fallbackState = (await fallbackClient.rpc("get_state")).data as { cwd: string };
    assert.equal(realpathSync(fallbackState.cwd), realpathSync(customWorkspace));
    fallbackClient.ws.close();
  },
);
