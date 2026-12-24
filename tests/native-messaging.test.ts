import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { lockPath, writeLock } from "../src/bridge/lock.ts";
import {
  NativeLaunchError,
  type NativePortLike,
  ensureLocalBridgeViaNativeHost,
} from "../src/extension/native-launcher.ts";
import {
  type NativeHostDeps,
  type SpawnedBridgeHandle,
  createDefaultNativeHostDeps,
  handleNativeLauncherRequest,
  probeBridgeEndpoint,
} from "../src/native-host/native-host.ts";
import {
  NATIVE_MESSAGE_MAX_BYTES,
  createNativeMessageDecoder,
  encodeNativeMessage,
  sanitizeNativeDetail,
} from "../src/native-host/native-messaging.ts";
import { buildBrowserWsUrl } from "../src/shared/protocol.ts";
import {
  installNativeHost,
  parseInstallArgs,
  resolveManifestDirs,
  uninstallNativeHost,
} from "../tools/install-native-host.mjs";

test("native-messaging 4-byte LE framing handles split chunks, multi-frame, invalid length, and bad JSON", () => {
  const received: unknown[] = [];
  const errors: Error[] = [];
  const decoder = createNativeMessageDecoder((m) => received.push(m), {
    onError: (e) => errors.push(e),
  });

  const f1 = encodeNativeMessage({ action: "ping" });
  const f2 = encodeNativeMessage({ action: "status", port: 7362 });
  const combined = Buffer.concat([f1, f2]);

  // Split across arbitrary chunk boundaries.
  decoder.push(combined.subarray(0, 2));
  decoder.push(combined.subarray(2, 6));
  decoder.push(combined.subarray(6));
  assert.deepEqual(received, [{ action: "ping" }, { action: "status", port: 7362 }]);
  assert.equal(errors.length, 0);

  // Zero-length frame rejected.
  const zero = Buffer.alloc(4);
  zero.writeUInt32LE(0, 0);
  decoder.push(zero);
  assert.equal(errors.length, 1);

  // Over 1 MiB frame rejected.
  const huge = Buffer.alloc(4);
  huge.writeUInt32LE(NATIVE_MESSAGE_MAX_BYTES + 1, 0);
  decoder.push(huge);
  assert.equal(errors.length, 2);

  // Invalid JSON rejected without throwing.
  const badBody = Buffer.from("{bad", "utf8");
  const badFrame = Buffer.alloc(4 + badBody.byteLength);
  badFrame.writeUInt32LE(badBody.byteLength, 0);
  badBody.copy(badFrame, 4);
  decoder.push(badFrame);
  assert.equal(errors.length, 3);

  assert.equal(sanitizeNativeDetail("\u001b[31mError\u001b[0m  boom\n"), "Error boom");
});

function createFakeHandle(pid = 4242): SpawnedBridgeHandle {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    pid,
    unref: () => {},
  });
}

function makeDeps(
  stateDir: string,
  overrides: Partial<NativeHostDeps>,
): NativeHostDeps {
  return createDefaultNativeHostDeps({
    stateDir,
    configPath: join(stateDir, "native-host.json"),
    homeDir: stateDir,
    agentDir: join(stateDir, "agent"),
    env: { PATH: "/usr/bin:/bin" },
    loadConfig: () => ({ defaultPort: 7362 }),
    isExecutable: () => true,
    exists: () => true,
    resolvePiExecutable: async () => ({ found: true, path: "/opt/homebrew/bin/pi" }),
    resolveBridgeSpec: () => ({
      entry: "/fake/bridge.cjs",
      cwd: stateDir,
    }),
    readLock: () => null,
    writeLock: () => {},
    pidAlive: () => true,
    healthCheck: async () => {
      throw new Error("healthCheck should not be called on single-probe cold start");
    },
    sleep: async () => {},
    ...overrides,
  });
}

test("cold start with zero lock contention skips redundant recheck, uses single probe, returns wsUrl, and injects PI_WEBVIEW_AUTO_INSTALL=0", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "pi-ardia-nm-cold-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  let probeCount = 0;
  let spawnedEnv: NodeJS.ProcessEnv | undefined;
  let spawnedToken = "";
  let healthCalls = 0;

  const deps = makeDeps(stateDir, {
    healthCheck: async () => {
      healthCalls += 1;
      return true;
    },
    spawnBridge: (opts) => {
      spawnedEnv = opts.env;
      assert.equal(
        opts.args.includes("--token"),
        false,
        "bridge token must be passed via env instead of CLI argv",
      );
      spawnedToken = opts.env.PI_ARDIA_BRIDGE_TOKEN ?? "";
      assert.ok(spawnedToken.length > 0, "PI_ARDIA_BRIDGE_TOKEN must be set");
      return { handle: createFakeHandle(9991), logStartOffset: 0 };
    },
    fetchImpl: (async (input: string | URL) => {
      probeCount += 1;
      const url = new URL(String(input));
      if (probeCount === 1) {
        // First check before lock: not running yet.
        throw new Error("ECONNREFUSED");
      }
      // Second probe is the readiness poll directly after spawn (no recheck inside lock!).
      assert.equal(url.searchParams.get("token"), spawnedToken);
      return new Response(
        JSON.stringify({
          product: "pi-ardia",
          protocolVersion: 1,
          wsUrl: `ws://127.0.0.1:7362?token=${spawnedToken}`,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch,
  });

  const resp = await handleNativeLauncherRequest(
    { action: "ensure_running", port: 7362 },
    deps,
  );
  assert.equal(resp.ok, true);
  if (resp.ok && "started" in resp) {
    assert.equal(resp.started, true);
    assert.equal(resp.pid, 9991);
    assert.equal(resp.wsUrl, `ws://127.0.0.1:7362?token=${spawnedToken}`);
  } else {
    assert.fail(`unexpected response: ${JSON.stringify(resp)}`);
  }
  assert.equal(probeCount, 2, "must do 1 initial probe + 1 readiness probe (skip redundant recheck)");
  assert.equal(healthCalls, 0, "must not issue separate /health call");
  assert.equal(spawnedEnv?.PI_WEBVIEW_AUTO_INSTALL, "0");
});

test("warm reuse returns existing wsUrl with started=false and rejects mismatched or missing token", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "pi-ardia-nm-warm-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const seenUrls: string[] = [];
  const deps = makeDeps(stateDir, {
    readLock: () => ({
      pid: 5555,
      port: 7362,
      token: "tok-ok",
      startedAt: new Date().toISOString(),
    }),
    fetchImpl: (async (input: string | URL) => {
      seenUrls.push(String(input));
      return new Response(
        JSON.stringify({
          product: "pi-ardia",
          protocolVersion: 1,
          wsUrl: "ws://127.0.0.1:7362?token=tok-ok",
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });

  const resp = await handleNativeLauncherRequest(
    { action: "ensure_running", port: 7362 },
    deps,
  );
  assert.equal(resp.ok, true);
  if (resp.ok && "started" in resp) {
    assert.equal(resp.started, false);
    assert.equal(resp.pid, 5555);
    assert.equal(resp.wsUrl, "ws://127.0.0.1:7362?token=tok-ok");
  }
  assert.equal(
    new URL(seenUrls[0]!).searchParams.get("token"),
    "tok-ok",
    "warm reuse must probe using the lock token",
  );

  // Mismatched token inside returned wsUrl must be rejected.
  const mismatchFetch = (async () =>
    new Response(
      JSON.stringify({
        product: "pi-ardia",
        protocolVersion: 1,
        wsUrl: "ws://127.0.0.1:7362?token=tok-wrong",
      }),
      { status: 200 },
    )) as typeof fetch;
  assert.deepEqual(
    await probeBridgeEndpoint(7362, mismatchFetch, "tok-ok"),
    { status: "unauthorized" },
  );
  const mismatchResp = await handleNativeLauncherRequest(
    { action: "ensure_running", port: 7362 },
    makeDeps(stateDir, {
      readLock: () => ({
        pid: 5555,
        port: 7362,
        token: "tok-ok",
        startedAt: new Date().toISOString(),
      }),
      fetchImpl: mismatchFetch,
    }),
  );
  assert.equal(mismatchResp.ok, false);
  if (!mismatchResp.ok) assert.equal(mismatchResp.errorCode, "auth_missing");

  // Missing token inside returned wsUrl must be rejected.
  const missingTokenFetch = (async () =>
    new Response(
      JSON.stringify({
        product: "pi-ardia",
        protocolVersion: 1,
        wsUrl: "ws://127.0.0.1:7362",
      }),
      { status: 200 },
    )) as typeof fetch;
  assert.deepEqual(
    await probeBridgeEndpoint(7362, missingTokenFetch, "tok-ok"),
    { status: "unauthorized" },
  );
  const missingTokenResp = await handleNativeLauncherRequest(
    { action: "ensure_running", port: 7362 },
    makeDeps(stateDir, {
      readLock: () => ({
        pid: 5555,
        port: 7362,
        token: "tok-ok",
        startedAt: new Date().toISOString(),
      }),
      fetchImpl: missingTokenFetch,
    }),
  );
  assert.equal(missingTokenResp.ok, false);
  if (!missingTokenResp.ok) assert.equal(missingTokenResp.errorCode, "auth_missing");

  // HTTP 401 must also return unauthorized / auth_missing (with or without a lock file).
  const unauthFetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
  assert.deepEqual(
    await probeBridgeEndpoint(7362, unauthFetch, "tok-ok"),
    { status: "unauthorized" },
  );
  const unauthResp = await handleNativeLauncherRequest(
    { action: "ensure_running", port: 7362 },
    makeDeps(stateDir, {
      readLock: () => ({
        pid: 5555,
        port: 7362,
        token: "tok-ok",
        startedAt: new Date().toISOString(),
      }),
      fetchImpl: unauthFetch,
    }),
  );
  assert.equal(unauthResp.ok, false);
  if (!unauthResp.ok) assert.equal(unauthResp.errorCode, "auth_missing");

  const unauthNoLockResp = await handleNativeLauncherRequest(
    { action: "ensure_running", port: 7362 },
    makeDeps(stateDir, {
      readLock: () => null,
      fetchImpl: unauthFetch,
    }),
  );
  assert.equal(unauthNoLockResp.ok, false);
  if (!unauthNoLockResp.ok) assert.equal(unauthNoLockResp.errorCode, "auth_missing");

  // Non-loopback wsUrl inside probe response must be rejected.
  const evilHostFetch = (async () =>
    new Response(
      JSON.stringify({
        product: "pi-ardia",
        protocolVersion: 1,
        wsUrl: "ws://evil.example:7362?token=tok-ok",
      }),
      { status: 200 },
    )) as typeof fetch;
  assert.deepEqual(
    await probeBridgeEndpoint(7362, evilHostFetch, "tok-ok"),
    { status: "non-piw" },
  );
});

test("PI_ARDIA_NATIVE_STATE_DIR unifies lockPath and writeLock enforces 0o600", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-ardia-lock-mode-"));
  const prevLockPath = process.env.PI_ARDIA_LOCK_PATH;
  const prevStateDir = process.env.PI_ARDIA_NATIVE_STATE_DIR;
  t.after(() => {
    if (prevLockPath === undefined) delete process.env.PI_ARDIA_LOCK_PATH;
    else process.env.PI_ARDIA_LOCK_PATH = prevLockPath;
    if (prevStateDir === undefined) delete process.env.PI_ARDIA_NATIVE_STATE_DIR;
    else process.env.PI_ARDIA_NATIVE_STATE_DIR = prevStateDir;
    rmSync(root, { recursive: true, force: true });
  });

  delete process.env.PI_ARDIA_LOCK_PATH;
  process.env.PI_ARDIA_NATIVE_STATE_DIR = root;
  const expected = join(root, "bridge.json");
  assert.equal(lockPath(), expected);

  writeLock({
    pid: process.pid,
    port: 7362,
    token: "secret",
    startedAt: new Date().toISOString(),
  });
  assert.equal(existsSync(expected), true);
  if (process.platform !== "win32") {
    assert.equal(statSync(expected).mode & 0o777, 0o600);
  }
});

test("ensureLocalBridgeViaNativeHost forwards options and types NativeLaunchError.code", async () => {
  const sent: Array<Record<string, unknown>> = [];
  let messageListener!: (msg: unknown) => void;
  let disconnectListener!: () => void;

  const makeMockApi = (response: Record<string, unknown>) => ({
    runtime: {
      connectNative: () => {
        const port: NativePortLike = {
          postMessage: (msg) => {
            sent.push(msg as Record<string, unknown>);
            queueMicrotask(() => messageListener(response));
          },
          disconnect: () => {},
          onMessage: { addListener: (fn) => (messageListener = fn) },
          onDisconnect: { addListener: (fn) => (disconnectListener = fn) },
        };
        void disconnectListener;
        return port;
      },
    },
  });

  const okResult = await ensureLocalBridgeViaNativeHost("http://127.0.0.1:7362", {
    api: makeMockApi({
      ok: true,
      url: "http://127.0.0.1:7362",
      wsUrl: "ws://127.0.0.1:7362?token=abc",
      port: 7362,
      started: true,
    }),
    port: 7362,
    timeoutMs: 5000,
    idleTimeoutSec: 120,
    requirePiAuth: true,
  });
  const parsedOkWsUrl = new URL(okResult.wsUrl);
  assert.equal(parsedOkWsUrl.searchParams.get("token"), "abc");
  assert.equal(parsedOkWsUrl.searchParams.get("client"), "browser");
  const sessionWsUrl = new URL(buildBrowserWsUrl(okResult.wsUrl, { sessionId: "s-1" }));
  assert.equal(sessionWsUrl.searchParams.get("client"), "browser");
  assert.equal(sessionWsUrl.searchParams.get("sessionId"), "s-1");
  assert.equal(sessionWsUrl.searchParams.has("new"), false);
  const newWsUrl = new URL(buildBrowserWsUrl(okResult.wsUrl, { isNew: true }));
  assert.equal(newWsUrl.searchParams.get("client"), "browser");
  assert.equal(newWsUrl.searchParams.get("new"), "1");
  assert.equal(newWsUrl.searchParams.has("sessionId"), false);
  assert.deepEqual(sent[0], {
    action: "ensure_running",
    serverUrl: "http://127.0.0.1:7362",
    port: 7362,
    timeoutMs: 5000,
    idleTimeoutSec: 120,
    requirePiAuth: true,
  });

  await assert.rejects(
    () =>
      ensureLocalBridgeViaNativeHost("http://127.0.0.1:7362", {
        api: makeMockApi({
          ok: true,
          url: "http://127.0.0.1:7362",
          wsUrl: "not-a-valid-url",
          port: 7362,
          started: true,
        }),
      }),
    (err: unknown) =>
      err instanceof NativeLaunchError && err.code === "native-host-start-failed",
  );

  await assert.rejects(
    () =>
      ensureLocalBridgeViaNativeHost("http://127.0.0.1:7362", {
        api: makeMockApi({
          ok: true,
          url: "http://127.0.0.1:7362",
          wsUrl: "ws://evil.example:7362?token=abc",
          port: 7362,
          started: true,
        }),
      }),
    (err: unknown) =>
      err instanceof NativeLaunchError && err.code === "native-host-start-failed",
  );

  await assert.rejects(
    () =>
      ensureLocalBridgeViaNativeHost("http://127.0.0.1:7362", {
        api: makeMockApi({
          ok: true,
          url: "http://127.0.0.1:7362",
          wsUrl: "http://127.0.0.1:7362?token=abc",
          port: 7362,
          started: true,
        }),
      }),
    (err: unknown) =>
      err instanceof NativeLaunchError && err.code === "native-host-start-failed",
  );

  assert.doesNotThrow(() => buildBrowserWsUrl("ws://127.0.0.1:7362?token=a"));
  assert.doesNotThrow(() => buildBrowserWsUrl("wss://127.0.0.1:7362?token=a"));
  assert.doesNotThrow(() => buildBrowserWsUrl("ws://localhost:7362?token=a"));
  assert.doesNotThrow(() => buildBrowserWsUrl("ws://[::1]:7362?token=a"));
  for (const bad of [
    "http://127.0.0.1:7362?token=a",
    "https://127.0.0.1:7362?token=a",
    "javascript:alert(1)",
    "ws://evil.example:7362?token=a",
    "wss://127.0.0.1.evil.example:7362?token=a",
    "ws://user:pass@127.0.0.1:7362?token=a",
  ]) {
    assert.throws(() => buildBrowserWsUrl(bad), `expected buildBrowserWsUrl to reject ${bad}`);
  }

  await assert.rejects(
    () =>
      ensureLocalBridgeViaNativeHost("http://127.0.0.1:7362", {
        api: makeMockApi({
          ok: false,
          errorCode: "unknown_weird_code",
          error: "boom",
        }),
      }),
    (err: unknown) =>
      err instanceof NativeLaunchError && err.code === "native-host-start-failed",
  );

  await assert.rejects(
    () =>
      ensureLocalBridgeViaNativeHost("http://127.0.0.1:7362", {
        api: makeMockApi({
          ok: false,
          errorCode: "pi_not_found",
          error: "missing pi",
        }),
      }),
    (err: unknown) => err instanceof NativeLaunchError && err.code === "pi_not_found",
  );
});

test("install-native-host supports --browser ardia|chrome and clean uninstall", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-ardia-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ardiaDirs = resolveManifestDirs({
    browser: "ardia",
    platform: "darwin",
    homeDir: root,
  });
  assert.match(ardiaDirs[0] ?? "", /com\.ardia\.browser\/Chromium\/NativeMessagingHosts$/);

  const chromeDirs = resolveManifestDirs({
    browser: "chrome",
    platform: "darwin",
    homeDir: root,
  });
  assert.match(chromeDirs[0] ?? "", /Google\/Chrome\/NativeMessagingHosts$/);

  const stateDir = join(root, "state");
  const installed = installNativeHost({
    extensionIds: ["abcdefghijklmnopabcdefghijklmnop"],
    browser: "ardia",
    platform: "darwin",
    homeDir: root,
    stateDir,
    hostEntry: process.execPath,
    bridgeEntry: process.execPath,
  });
  assert.equal(existsSync(installed.wrapperPath), true);
  assert.equal(existsSync(installed.configPath), true);
  assert.equal(existsSync(installed.manifestPaths[0]!), true);

  const removed = uninstallNativeHost({
    browser: "ardia",
    platform: "darwin",
    homeDir: root,
    stateDir,
  });
  assert.equal(removed.removed.length, 3);
  assert.equal(existsSync(installed.manifestPaths[0]!), false);
});

test("parseInstallArgs ignores leading standalone -- forwarded by pnpm", () => {
  const withDash = parseInstallArgs([
    "--",
    "--extension-id",
    "abcdefghijklmnopabcdefghijklmnop",
    "--browser",
    "ardia",
  ]);
  const withoutDash = parseInstallArgs([
    "--extension-id",
    "abcdefghijklmnopabcdefghijklmnop",
    "--browser",
    "ardia",
  ]);
  assert.deepEqual(withDash, withoutDash);
  assert.deepEqual(withDash.extensionIds, ["abcdefghijklmnopabcdefghijklmnop"]);
  assert.equal(withDash.browser, "ardia");

  // Still rejects stray unknown flags after options begin.
  assert.throws(() => parseInstallArgs(["--extension-id", "abcdefghijklmnopabcdefghijklmnop", "--"]));
});
