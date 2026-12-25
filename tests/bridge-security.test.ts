import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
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

function rawHttpGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((res, rej) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers,
      },
      (resp) => {
        let body = "";
        resp.setEncoding("utf8");
        resp.on("data", (chunk) => {
          body += chunk;
        });
        resp.on("end", () => res({ status: resp.statusCode ?? 0, body }));
      },
    );
    req.once("error", rej);
    req.end();
  });
}

function rawUpgrade(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<number> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    ws.once("open", () => {
      ws.close();
      res(101);
    });
    ws.once("unexpected-response", (_req, resp) => {
      resp.resume();
      res(resp.statusCode ?? 0);
    });
    ws.once("error", rej);
  });
}

function writeSessionJsonl(path: string, id: string): void {
  writeFileSync(
    path,
    `${JSON.stringify({ type: "session", id, cwd: "/work", timestamp: "2026-12-25T00:00:00.000Z" })}\n`,
    "utf8",
  );
}

test(
  "bridge enforces token & Host on /bridge-config.json and Origin on WS upgrade",
  { timeout: 10_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ardia-sec-auth-"));
    const piShim = createFakePiShim(dir);
    const bridge = await startBridge({
      ...parseBridgeArgs(["--pi", piShim, "--no-idle", "--heartbeat-ms", "0"]),
      token: "AUDIT_SECRET_TOK",
    });
    t.after(async () => {
      await bridge.shutdown(0);
      rmSync(dir, { recursive: true, force: true });
    });

    const missing = await rawHttpGet(bridge.port, "/bridge-config.json");
    assert.equal(missing.status, 401);

    const wrong = await rawHttpGet(bridge.port, "/bridge-config.json?token=WRONG");
    assert.equal(wrong.status, 401);

    const spoofHost = await rawHttpGet(
      bridge.port,
      "/bridge-config.json?token=AUDIT_SECRET_TOK",
      { Host: `evil.rebind:${bridge.port}` },
    );
    assert.equal(spoofHost.status, 403);

    const ok = await rawHttpGet(bridge.port, "/bridge-config.json?token=AUDIT_SECRET_TOK");
    assert.equal(ok.status, 200);
    const cfg = JSON.parse(ok.body) as { product: string; wsUrl: string };
    assert.equal(cfg.product, "pi-ardia");
    assert.equal(cfg.wsUrl, `ws://127.0.0.1:${bridge.port}?token=AUDIT_SECRET_TOK`);

    // WS upgrade checks Origin and Host.
    assert.equal(
      await rawUpgrade(bridge.port, "/?token=AUDIT_SECRET_TOK", {
        Origin: "https://evil.example",
      }),
      403,
    );
    assert.equal(
      await rawUpgrade(bridge.port, "/?token=AUDIT_SECRET_TOK", {
        Host: `evil.rebind:${bridge.port}`,
      }),
      403,
    );
    assert.equal(
      await rawUpgrade(bridge.port, "/?token=AUDIT_SECRET_TOK"),
      101,
    );
    assert.equal(
      await rawUpgrade(bridge.port, "/?token=AUDIT_SECRET_TOK", {
        Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
      }),
      101,
    );
  },
);

test(
  "serveStatic blocks encoded traversal and returns 400 on malformed URI without crashing",
  { timeout: 10_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ardia-sec-static-"));
    const webRoot = join(dir, "web");
    const webSecret = join(dir, "web-secret");
    mkdirSync(webRoot, { recursive: true });
    mkdirSync(webSecret, { recursive: true });
    writeFileSync(join(webRoot, "index.html"), "<h1>ok</h1>", "utf8");
    writeFileSync(join(webSecret, "leak.txt"), "TOP_SECRET", "utf8");

    const piShim = createFakePiShim(dir);
    const bridge = await startBridge(
      parseBridgeArgs(["--pi", piShim, "--serve", webRoot, "--no-idle", "--heartbeat-ms", "0"]),
    );
    t.after(async () => {
      await bridge.shutdown(0);
      rmSync(dir, { recursive: true, force: true });
    });

    const ok = await rawHttpGet(bridge.port, "/");
    assert.equal(ok.status, 200);
    assert.equal(ok.body, "<h1>ok</h1>");

    const enc1 = await rawHttpGet(bridge.port, "/%2e%2e%2fweb-secret/leak.txt");
    assert.equal(enc1.status === 403 || enc1.status === 404, true);
    assert.equal(enc1.body.includes("TOP_SECRET"), false);

    const enc2 = await rawHttpGet(bridge.port, "/a/..%2f..%2fweb-secret/leak.txt");
    assert.equal(enc2.status === 403 || enc2.status === 404, true);
    assert.equal(enc2.body.includes("TOP_SECRET"), false);

    const badUri = await rawHttpGet(bridge.port, "/%E0%A4%A");
    assert.equal(badUri.status, 400);

    // Bridge must still be alive and serving after malformed URI.
    const stillAlive = await rawHttpGet(bridge.port, `/health?token=${bridge.token}`);
    assert.equal(stillAlive.status, 200);
  },
);

test(
  "bridge blocks out-of-root session operations via IDE IPC, switch_session RPC, and ?session=",
  { timeout: 10_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ardia-sec-sess-"));
    const sessionDir = join(dir, "sessions");
    const outsideDir = join(dir, "outside");
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, "outside.jsonl");
    writeSessionJsonl(outsideFile, "out-1");

    const piShim = createFakePiShim(dir);
    const bridge = await startBridge({
      ...parseBridgeArgs(["--pi", piShim, "--no-idle", "--heartbeat-ms", "0"]),
      sessionDir,
    });
    t.after(async () => {
      await bridge.shutdown(0);
      rmSync(dir, { recursive: true, force: true });
    });

    // ?session= outside sessionDir must emit connection_closed with reason=invalid_session.
    const legacyUrl = new URL(buildBrowserWsUrl(bridge.wsUrl));
    legacyUrl.searchParams.set("session", outsideFile);
    const legacyWs = new WebSocket(legacyUrl);
    const legacyMsg = await new Promise<{ payload: { type: string; reason?: string } }>((res, rej) => {
      legacyWs.once("message", (bytes) => res(JSON.parse(bytes.toString())));
      legacyWs.once("error", rej);
    });
    assert.equal(legacyMsg.payload.type, "connection_closed");
    assert.equal(legacyMsg.payload.reason, "invalid_session");

    const ws = new WebSocket(buildBrowserWsUrl(bridge.wsUrl, { isNew: true }));
    await once(ws, "open");
    const frames: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    ws.on("message", (bytes) => {
      frames.push(JSON.parse(bytes.toString()));
    });

    const waitFor = async (
      predicate: (f: { channel: string; payload: Record<string, unknown> }) => boolean,
    ) => {
      for (;;) {
        const hit = frames.find(predicate);
        if (hit) return hit;
        await once(ws, "message");
      }
    };

    for (const req of [
      { id: "r1", type: "getSessionInfo", path: outsideFile },
      { id: "r2", type: "renameSession", path: outsideFile, name: "hacked" },
      { id: "r3", type: "deleteSession", path: outsideFile },
      { id: "r4", type: "storeSession", path: outsideFile },
      { id: "r5", type: "getSessionSummary", path: outsideFile },
      { id: "r6", type: "branchInSession", path: outsideFile, entryId: "u1", position: "before" },
      { id: "r7", type: "forkSessionFromEntry", path: outsideFile, entryId: "a1", position: "at" },
    ]) {
      ws.send(JSON.stringify({ channel: "ide", payload: req }));
      const resp = await waitFor(
        (f) => f.channel === "ide" && f.payload.id === req.id,
      );
      assert.equal(resp.payload.ok, false, `expected ${req.type} to reject outside path`);
      assert.equal(
        String(resp.payload.error ?? "").includes(dir),
        false,
        `expected ${req.type} error to stay sanitized`,
      );
    }

    // In-root session summary succeeds over IDE channel.
    const inRootFile = join(sessionDir, "valid.jsonl");
    writeFileSync(
      inRootFile,
      [
        JSON.stringify({ type: "session", id: "valid-sum", cwd: "/repo", timestamp: "2026-12-25T00:00:00.000Z" }),
        JSON.stringify({
          type: "message",
          id: "u1",
          timestamp: "2026-12-25T00:00:01.000Z",
          message: { role: "user", content: "Summarize me" },
        }),
        JSON.stringify({
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-12-25T00:00:02.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "Here is the summary." }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    ws.send(JSON.stringify({ channel: "ide", payload: { id: "r-ok", type: "getSessionSummary", path: inRootFile } }));
    const okResp = await waitFor((f) => f.channel === "ide" && f.payload.id === "r-ok");
    assert.equal(okResp.payload.ok, true);
    const data = okResp.payload.data as { id?: string; summary?: string; messageCount?: number };
    assert.equal(data.id, "valid-sum");
    assert.equal(data.messageCount, 2);
    assert.ok(data.summary?.includes("Here is the summary."));

    // Missing in-root file returns sanitized error without leaking absolute path.
    const missingInRoot = join(sessionDir, "does-not-exist.jsonl");
    ws.send(JSON.stringify({ channel: "ide", payload: { id: "r-miss", type: "getSessionSummary", path: missingInRoot } }));
    const missResp = await waitFor((f) => f.channel === "ide" && f.payload.id === "r-miss");
    assert.equal(missResp.payload.ok, false);
    const missErr = String(missResp.payload.error ?? "");
    assert.ok(missErr.includes("session not found"));
    assert.equal(missErr.includes(sessionDir), false, "error must not leak host path");

    // Directory disguised as .jsonl must be rejected with sanitized error (no EISDIR / host path).
    const fakeDirJsonl = join(sessionDir, "dir.jsonl");
    mkdirSync(fakeDirJsonl, { recursive: true });
    for (const req of [
      { id: "r-dir-branch", type: "branchInSession", path: fakeDirJsonl, entryId: "u1", position: "before" },
      { id: "r-dir-fork", type: "forkSessionFromEntry", path: fakeDirJsonl, entryId: "a1", position: "at" },
      { id: "r-dir-sum", type: "getSessionSummary", path: fakeDirJsonl },
    ]) {
      ws.send(JSON.stringify({ channel: "ide", payload: req }));
      const resp = await waitFor((f) => f.channel === "ide" && f.payload.id === req.id);
      assert.equal(resp.payload.ok, false);
      const errText = String(resp.payload.error ?? "");
      assert.ok(errText.includes("invalid session file"), `expected sanitized error for ${req.type}, got: ${errText}`);
      assert.equal(errText.includes("EISDIR"), false);
      assert.equal(errText.includes(dir), false);
    }

    ws.send(
      JSON.stringify({
        channel: "rpc",
        payload: { type: "switch_session", id: "sw1", sessionPath: outsideFile },
      }),
    );
    const swResp = await waitFor(
      (f) => f.channel === "rpc" && f.payload.id === "sw1",
    );
    assert.equal(swResp.payload.success, false);
    assert.equal(existsSync(outsideFile), true);
    ws.close();
  },
);

test("parseBridgeArgs rejects invalid numeric arguments and bridge strips PI_ARDIA_BRIDGE_TOKEN from child pi env", async (t) => {
  for (const args of [
    ["--port", "abc"],
    ["--port", "99999"],
    ["--idle-timeout", "-1"],
    ["--persistent-ttl", "NaN"],
    ["--max-detached", "1.5"],
    ["--heartbeat-ms", "-10"],
  ]) {
    assert.throws(() => parseBridgeArgs(args), `expected parseBridgeArgs(${args.join(" ")}) to throw`);
  }

  const dir = mkdtempSync(join(tmpdir(), "pi-ardia-sec-env-"));
  const prevEnvToken = process.env.PI_ARDIA_BRIDGE_TOKEN;
  const envPi = join(dir, "env-pi");
  writeFileSync(
    envPi,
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
          hasBridgeToken: Object.prototype.hasOwnProperty.call(process.env, "PI_ARDIA_BRIDGE_TOKEN"),
        },
      }) + "\\n");
    }
  }
});
`,
    "utf8",
  );
  chmodSync(envPi, 0o755);

  process.env.PI_ARDIA_BRIDGE_TOKEN = "ENV_SECRET_TOKEN";
  const opts = parseBridgeArgs(["--pi", envPi, "--no-idle", "--heartbeat-ms", "0"]);
  assert.equal(opts.token, "ENV_SECRET_TOKEN");
  const bridge = await startBridge(opts);

  t.after(async () => {
    if (prevEnvToken === undefined) delete process.env.PI_ARDIA_BRIDGE_TOKEN;
    else process.env.PI_ARDIA_BRIDGE_TOKEN = prevEnvToken;
    await bridge.shutdown(0);
    rmSync(dir, { recursive: true, force: true });
  });

  const ws = new WebSocket(buildBrowserWsUrl(bridge.wsUrl, { isNew: true }));
  await once(ws, "open");
  const stateResp = await new Promise<{ data: { hasBridgeToken: boolean } }>((res, rej) => {
    ws.on("message", (bytes) => {
      const f = JSON.parse(bytes.toString()) as {
        channel: string;
        payload: { type: string; id?: string; data: { hasBridgeToken: boolean } };
      };
      if (f.channel === "rpc" && f.payload.type === "response" && f.payload.id === "e1") {
        res(f.payload);
      }
    });
    ws.once("error", rej);
    ws.send(JSON.stringify({ channel: "rpc", payload: { type: "get_state", id: "e1" } }));
  });
  assert.equal(stateResp.data.hasBridgeToken, false);
  ws.close();
});
