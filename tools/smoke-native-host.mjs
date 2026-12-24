#!/usr/bin/env node
// End-to-end stdio smoke test simulating Ardia/Chrome launching the Native
// Messaging host with a minimal PATH (/usr/bin:/bin) and 4-byte LE frames.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { installNativeHost } from "./install-native-host.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

function encodeFrame(payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const frame = Buffer.allocUnsafe(4 + body.byteLength);
  frame.writeUInt32LE(body.byteLength, 0);
  body.copy(frame, 4);
  return frame;
}

function getFreePort() {
  return new Promise((res, rej) => {
    const server = createNetServer();
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => res(port));
    });
  });
}

function sendStdioMessage(wrapperPath, message, env) {
  return new Promise((res, rej) => {
    const child = spawn(wrapperPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    let stdout = Buffer.alloc(0);
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rej(new Error(`Timed out waiting for native host response. stderr=${stderr}`));
    }, 20_000);

    child.stdout.on("data", (chunk) => {
      stdout = Buffer.concat([stdout, chunk]);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      rej(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (stdout.byteLength < 4) {
        rej(new Error(`Native host exited (code=${code}) without framed stdout. stderr=${stderr}`));
        return;
      }
      const len = stdout.readUInt32LE(0);
      assert.ok(len > 0 && len <= 1024 * 1024, `invalid frame length: ${len}`);
      assert.equal(stdout.byteLength, 4 + len, "unexpected trailing bytes on stdout");
      res(JSON.parse(stdout.subarray(4, 4 + len).toString("utf8")));
    });

    child.stdin.write(encodeFrame(message));
    child.stdin.end();
  });
}

async function waitForExit(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 80));
    } catch {
      return;
    }
  }
  throw new Error(`Process ${pid} did not exit within ${timeoutMs}ms`);
}

async function main() {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-ardia-nm-smoke-"));
  const stateDir = join(tempRoot, "state");
  const manifestDir = join(tempRoot, "manifests");
  const lockPath = join(tempRoot, "bridge.json");
  let spawnedBridgePid = null;
  let envCheckBridgePid = null;
  let dummyAuthServer = null;

  try {
    const port = await getFreePort();
    const installed = installNativeHost({
      repoRoot,
      extensionIds: ["abcdefghijklmnopabcdefghijklmnop"],
      stateDir,
      manifestDir,
      browser: "ardia",
      port,
      idleTimeoutSec: 0,
    });

    const wrapperContent = readFileSync(installed.wrapperPath, "utf8");
    assert.equal(wrapperContent.split("\n")[0], `#!${process.execPath}`);

    const minimalEnv = {
      PATH: "/usr/bin:/bin",
      HOME: tempRoot,
      PI_ARDIA_NATIVE_STATE_DIR: stateDir,
      PI_ARDIA_NATIVE_CONFIG_PATH: installed.configPath,
      PI_ARDIA_LOCK_PATH: lockPath,
    };

    // 1. Cold start: returns wsUrl directly with started=true
    const cold = await sendStdioMessage(
      installed.wrapperPath,
      { action: "ensure_running", serverUrl: `http://127.0.0.1:${port}/` },
      minimalEnv,
    );
    assert.equal(cold.ok, true, `cold start failed: ${JSON.stringify(cold)}`);
    assert.equal(cold.started, true);
    assert.equal(cold.port, port);
    assert.equal(cold.url, `http://127.0.0.1:${port}`);
    assert.equal(typeof cold.wsUrl, "string");
    const parsedWs = new URL(cold.wsUrl);
    assert.equal(parsedWs.protocol, "ws:");
    assert.equal(parsedWs.host, `127.0.0.1:${port}`);
    assert.ok(parsedWs.searchParams.get("token"), "wsUrl must include token");
    assert.equal(typeof cold.pid, "number");
    spawnedBridgePid = cold.pid;

    const cfgUnauth = await fetch(`http://127.0.0.1:${port}/bridge-config.json`);
    assert.equal(cfgUnauth.status, 401, "unauthenticated /bridge-config.json must return 401");
    const coldToken = parsedWs.searchParams.get("token");
    const cfgRes = await fetch(
      `http://127.0.0.1:${port}/bridge-config.json?token=${encodeURIComponent(coldToken)}`,
    );
    assert.equal(cfgRes.ok, true);
    const cfgJson = await cfgRes.json();
    assert.equal(cfgJson.product, "pi-ardia");
    assert.equal(new URL(cfgJson.wsUrl).host, `127.0.0.1:${port}`);
    if (process.platform !== "win32") {
      assert.equal(
        statSync(lockPath).mode & 0o777,
        0o600,
        "bridge.json lock file must be created with 0o600 permissions",
      );
    }
    console.log(
      `✓ 1. Cold start spawned bridge (pid=${cold.pid}, port=${cold.port}, started=true, wsUrl present, auth enforced, lock 0o600)`,
    );

    // 2. Warm reuse: returns started=false with identical pid/port/wsUrl
    const warm = await sendStdioMessage(
      installed.wrapperPath,
      { action: "ensure_running", serverUrl: `http://127.0.0.1:${port}/` },
      minimalEnv,
    );
    assert.equal(warm.ok, true, `warm reuse failed: ${JSON.stringify(warm)}`);
    assert.equal(warm.started, false);
    assert.equal(warm.port, port);
    assert.equal(warm.pid, cold.pid);
    assert.equal(warm.wsUrl, cold.wsUrl);
    console.log(
      `✓ 2. Warm reuse kept existing bridge (pid=${warm.pid}, port=${warm.port}, started=false)`,
    );

    // 3. Verify PI_WEBVIEW_AUTO_INSTALL=0 is propagated into spawned pi child
    const fakePiPath = join(tempRoot, "env-pi");
    writeFileSync(
      fakePiPath,
      `#!${process.execPath}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  const lines = buf.split("\\n");
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const req = JSON.parse(line);
    if (req.type === "get_state") {
      process.stdout.write(JSON.stringify({
        type: "response",
        command: "get_state",
        id: req.id,
        success: true,
        data: {
          sessionId: "env-check",
          pid: process.pid,
          cwd: process.cwd(),
          autoInstall: process.env.PI_WEBVIEW_AUTO_INSTALL,
        },
      }) + "\\n");
    }
  }
});
`,
      "utf8",
    );
    chmodSync(fakePiPath, 0o755);

    const envPort = await getFreePort();
    const envLockPath = join(tempRoot, "env-bridge.json");
    const envCold = await sendStdioMessage(
      installed.wrapperPath,
      { action: "ensure_running", port: envPort },
      {
        ...minimalEnv,
        PI_ARDIA_LOCK_PATH: envLockPath,
        PI_ARDIA_PI_PATH: fakePiPath,
      },
    );
    assert.equal(envCold.ok, true, `env check bridge failed: ${JSON.stringify(envCold)}`);
    assert.equal(envCold.started, true);
    assert.equal(typeof envCold.wsUrl, "string");
    envCheckBridgePid = envCold.pid;

    const wsUrl = new URL(envCold.wsUrl);
    wsUrl.searchParams.set("client", "browser");
    wsUrl.searchParams.set("new", "1");
    const ws = new WebSocket(wsUrl);
    await once(ws, "open");
    const stateResp = await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error("get_state timeout")), 5_000);
      ws.on("message", (bytes) => {
        const frame = JSON.parse(bytes.toString());
        if (frame.channel === "rpc" && frame.payload?.type === "response" && frame.payload?.id === "s1") {
          clearTimeout(timer);
          res(frame.payload);
        }
      });
      ws.send(JSON.stringify({ channel: "rpc", payload: { type: "get_state", id: "s1" } }));
    });
    assert.equal(stateResp.data.autoInstall, "0", "expected PI_WEBVIEW_AUTO_INSTALL=0");
    const expectedWorkspace = join(stateDir, "workspace");
    assert.equal(existsSync(expectedWorkspace), true, "expected neutral workspace dir to exist");
    assert.equal(
      realpathSync(stateResp.data.cwd),
      realpathSync(expectedWorkspace),
      "expected new session pi cwd to match neutral workspace dir",
    );
    const closePromise = once(ws, "close");
    process.kill(envCheckBridgePid, "SIGTERM");
    const [closeCode, closeReason] = await closePromise;
    assert.equal(closeCode, 4002, `expected close code 4002, got ${closeCode}`);
    assert.equal(closeReason.toString(), "bridge_stopped");
    await waitForExit(envCheckBridgePid);
    envCheckBridgePid = null;
    console.log(
      "✓ 3. PI_WEBVIEW_AUTO_INSTALL=0 propagated, neutral workspace cwd verified, and SIGTERM sent WS close code 4002",
    );

    // 4. Structured errors
    const remoteErr = await sendStdioMessage(
      installed.wrapperPath,
      { action: "ensure_running", serverUrl: "https://example.com:7362/" },
      minimalEnv,
    );
    assert.equal(remoteErr.ok, false);
    assert.equal(remoteErr.errorCode, "invalid_request");

    const errorPort = await getFreePort();
    const piErr = await sendStdioMessage(
      installed.wrapperPath,
      { action: "ensure_running", port: errorPort },
      {
        ...minimalEnv,
        PI_ARDIA_LOCK_PATH: join(tempRoot, "unused-lock-1.json"),
        PI_ARDIA_PI_PATH: join(tempRoot, "no-such-pi"),
      },
    );
    assert.equal(piErr.ok, false);
    assert.equal(piErr.errorCode, "pi_not_found");

    const nodeErr = await sendStdioMessage(
      installed.wrapperPath,
      { action: "ensure_running", port: errorPort },
      {
        ...minimalEnv,
        PI_ARDIA_LOCK_PATH: join(tempRoot, "unused-lock-2.json"),
        PI_ARDIA_NODE_PATH: join(tempRoot, "no-such-node"),
      },
    );
    assert.equal(nodeErr.ok, false);
    assert.equal(nodeErr.errorCode, "node_not_found");

    dummyAuthServer = createServer((_req, res) => {
      res.writeHead(401).end("unauthorized");
    });
    const authPort = await new Promise((res) => {
      dummyAuthServer.listen(0, "127.0.0.1", () => {
        const addr = dummyAuthServer.address();
        res(typeof addr === "object" && addr ? addr.port : 0);
      });
    });
    const authErr = await sendStdioMessage(
      installed.wrapperPath,
      { action: "ensure_running", port: authPort },
      {
        ...minimalEnv,
        PI_ARDIA_LOCK_PATH: join(tempRoot, "unused-lock-3.json"),
      },
    );
    assert.equal(authErr.ok, false);
    assert.equal(authErr.errorCode, "auth_missing");
    console.log(
      "✓ 4. Structured errors verified (invalid_request, pi_not_found, node_not_found, auth_missing)",
    );

    // 5. Clean shutdown
    process.kill(spawnedBridgePid, "SIGTERM");
    await waitForExit(spawnedBridgePid);
    spawnedBridgePid = null;
    assert.equal(existsSync(lockPath), false, "expected temp lock file to be cleaned up");
    console.log("✓ 5. Spawned bridge shut down cleanly and removed temp lock file");
  } finally {
    if (dummyAuthServer) {
      await new Promise((r) => dummyAuthServer.close(r));
    }
    for (const pid of [envCheckBridgePid, spawnedBridgePid]) {
      if (pid !== null) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Already stopped.
        }
      }
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
