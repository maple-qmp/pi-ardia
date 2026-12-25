import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  branchSessionInPlace,
  clearSessionInfoCache,
  createBranchedSessionFile,
  getSessionInfo,
  readSessionSummary,
} from "../src/bridge/sessions.ts";

function parseJsonl(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function writeDemoSession(filePath: string, opts?: { noTrailingNewline?: boolean }): void {
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "sess-orig",
      cwd: "/tmp/ardia-branch-work",
      timestamp: "2026-12-25T00:00:00.000Z",
    }),
    JSON.stringify({
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-12-25T00:00:01.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: "First question\n\n<pi-ardia-browser-context>\nurl: https://example.com\n</pi-ardia-browser-context>",
          },
        ],
      },
    }),
    JSON.stringify({
      type: "label",
      id: "lbl-u1",
      parentId: "u1",
      timestamp: "2026-12-25T00:00:01.500Z",
      targetId: "u1",
      label: "start-point",
    }),
    JSON.stringify({
      type: "message",
      id: "a1",
      parentId: "lbl-u1",
      timestamp: "2026-12-25T00:00:02.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "First answer" }],
      },
    }),
    JSON.stringify({
      type: "compaction",
      id: "cmp1",
      parentId: "a1",
      timestamp: "2026-12-25T00:00:02.500Z",
      summary: "Summary",
      firstKeptEntryId: "lbl-u1",
      tokensBefore: 100,
    }),
    JSON.stringify({
      type: "message",
      id: "u2",
      parentId: "cmp1",
      timestamp: "2026-12-25T00:00:03.000Z",
      message: { role: "user", content: "Second question" },
    }),
    JSON.stringify({
      type: "message",
      id: "a2",
      parentId: "u2",
      timestamp: "2026-12-25T00:00:04.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Second answer" }],
      },
    }),
  ];
  const content = lines.join("\n") + (opts?.noTrailingNewline ? "" : "\n");
  writeFileSync(filePath, content, "utf8");
}

test("branchSessionInPlace appends custom pi-ardia:branch entry without mutating history and supports root parentId: null", (t) => {
  const base = mkdtempSync(join(tmpdir(), "pi-ardia-branch-inplace-"));
  const root = join(base, "sessions");
  const outside = join(base, "outside.jsonl");
  mkdirSync(root, { recursive: true });
  t.after(() => {
    clearSessionInfoCache();
    rmSync(base, { recursive: true, force: true });
  });

  const file = join(root, "chat.jsonl");
  writeDemoSession(file, { noTrailingNewline: true });
  writeDemoSession(outside);
  const beforeRaw = readFileSync(file, "utf8");

  // Warm cache so we can verify invalidation.
  assert.equal(getSessionInfo(file, root).id, "sess-orig");
  assert.equal(readSessionSummary(file, root).messageCount, 4);

  // Mid-conversation branch before u2.
  const mid = branchSessionInPlace(file, "u2", "before", root);
  assert.equal(mid.sessionId, "sess-orig");
  assert.equal(mid.parentId, "cmp1");
  assert.equal(mid.previousLeafId, "a2");
  assert.equal(mid.text, "Second question");
  assert.match(mid.branchEntryId, /^[0-9a-f]{8}$/);

  const afterMidRaw = readFileSync(file, "utf8");
  assert.ok(afterMidRaw.startsWith(beforeRaw + "\n"), "prior bytes must remain intact with newline separator");

  const midEntries = parseJsonl(file);
  const lastMid = midEntries.at(-1)!;
  assert.equal(lastMid.type, "custom");
  assert.equal(lastMid.id, mid.branchEntryId);
  assert.equal(lastMid.parentId, "cmp1");
  assert.equal(lastMid.customType, "pi-ardia:branch");
  assert.deepEqual(lastMid.data, { fromEntryId: "u2", position: "before" });

  // readSessionSummary follows the new active leaf (u1 -> a1 only).
  const midSummary = readSessionSummary(file, root);
  assert.equal(midSummary.messageCount, 2);
  assert.ok(midSummary.summary.includes("First question"));
  assert.ok(midSummary.summary.includes("First answer"));
  assert.equal(midSummary.summary.includes("Second question"), false);

  // Compensating rollback back to previousLeafId ("a2") restores full transcript.
  const rollback = branchSessionInPlace(file, mid.previousLeafId!, "at", root);
  assert.equal(rollback.parentId, "a2");
  assert.equal(readSessionSummary(file, root).messageCount, 4);

  // Root branch before u1 sets parentId: null and yields empty active summary.
  const rootBranch = branchSessionInPlace(file, "u1", "before", root);
  assert.equal(rootBranch.parentId, null);
  assert.equal(rootBranch.text, "First question");

  const afterRootEntries = parseJsonl(file);
  const lastRoot = afterRootEntries.at(-1)!;
  assert.equal(lastRoot.type, "custom");
  assert.equal(lastRoot.parentId, null);
  assert.equal(lastRoot.customType, "pi-ardia:branch");
  assert.deepEqual(lastRoot.data, { fromEntryId: "u1", position: "before" });

  const rootSummary = readSessionSummary(file, root);
  assert.equal(rootSummary.messageCount, 0);
  assert.equal(rootSummary.summary, "");

  // Security & error cases.
  const linkPath = join(root, "escape.jsonl");
  symlinkSync(outside, linkPath);
  const txtPath = join(root, "notes.txt");
  writeFileSync(txtPath, "nope\n", "utf8");
  const dirJsonl = join(root, "dir.jsonl");
  mkdirSync(dirJsonl, { recursive: true });
  const missingFile = join(root, "missing.jsonl");

  for (const badPath of [outside, linkPath, txtPath]) {
    assert.throws(() => branchSessionInPlace(badPath, "u1", "before", root));
  }
  assert.throws(
    () => branchSessionInPlace(dirJsonl, "u1", "before", root),
    (err: unknown) => err instanceof Error && err.message === "invalid session file",
  );
  assert.throws(
    () => branchSessionInPlace(missingFile, "u1", "before", root),
    (err: unknown) => err instanceof Error && err.message === "session not found",
  );
  assert.throws(
    () => branchSessionInPlace(file, "nonexistent", "before", root),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes("entry not found") &&
      !err.message.includes(root),
  );

  // Multimodal user message must NOT inject literal "[image]" into prefill text.
  const mmFile = join(root, "multimodal.jsonl");
  writeFileSync(
    mmFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "mm-1", cwd: "/tmp", timestamp: "2026-12-25T00:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        id: "u-mm",
        parentId: null,
        timestamp: "2026-12-25T00:00:01.000Z",
        message: {
          role: "user",
          content: [
            { type: "text", text: "Describe this" },
            { type: "image", data: "AA==", mimeType: "image/png" },
          ],
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  assert.equal(branchSessionInPlace(mmFile, "u-mm", "before", root).text, "Describe this");
  assert.equal(createBranchedSessionFile(mmFile, "u-mm", "before", root).text, "Describe this");
});

test("createBranchedSessionFile creates independent 0o600 JSONL, re-chains labels, leaves original untouched, and enforces boundaries", (t) => {
  const base = mkdtempSync(join(tmpdir(), "pi-ardia-branch-fork-"));
  const root = join(base, "sessions");
  const outside = join(base, "outside.jsonl");
  mkdirSync(root, { recursive: true });
  t.after(() => {
    clearSessionInfoCache();
    rmSync(base, { recursive: true, force: true });
  });

  const file = join(root, "origin.jsonl");
  writeDemoSession(file);
  const realFile = realpathSync(file);
  writeDemoSession(outside);
  const originalBytes = readFileSync(file);

  // Fork AT assistant message a1 (includes compaction? no, only up to a1).
  const forkedAt = createBranchedSessionFile(file, "a1", "at", root);
  assert.notEqual(forkedAt.sessionId, "sess-orig");
  assert.equal(dirname(forkedAt.path), dirname(realFile));
  assert.equal(existsSync(forkedAt.path), true);
  assert.equal(statSync(forkedAt.path).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(file), originalBytes, "original file must be byte-for-byte unchanged");

  const atEntries = parseJsonl(forkedAt.path);
  const atHeader = atEntries[0]!;
  assert.equal(atHeader.type, "session");
  assert.equal(atHeader.version, 3);
  assert.equal(atHeader.id, forkedAt.sessionId);
  assert.equal(atHeader.cwd, "/tmp/ardia-branch-work");
  assert.equal(atHeader.parentSession, realFile);

  // Label entry was removed from chain and re-appended at tail; a1 parentId re-chained to u1.
  const atU1 = atEntries.find((e) => e.id === "u1")!;
  const atA1 = atEntries.find((e) => e.id === "a1")!;
  const atLabel = atEntries.find((e) => e.type === "label")!;
  assert.equal(atU1.parentId, null);
  assert.equal(atA1.parentId, "u1");
  assert.equal(atLabel.targetId, "u1");
  assert.equal(atLabel.label, "start-point");
  assert.equal(atLabel.parentId, "a1");
  assert.equal(atEntries.some((e) => e.id === "u2" || e.id === "a2"), false);

  // Fork BEFORE u2 includes cmp1 whose firstKeptEntryId pointing at dropped lbl-u1 is re-mapped to a1.
  const forkedBeforeU2 = createBranchedSessionFile(file, "u2", "before", root);
  assert.equal(forkedBeforeU2.text, "Second question");
  const u2Entries = parseJsonl(forkedBeforeU2.path);
  const cmp = u2Entries.find((e) => e.id === "cmp1")!;
  assert.equal(cmp.firstKeptEntryId, "a1");
  assert.equal(u2Entries.some((e) => e.id === "u2"), false);

  // Fork BEFORE root user message u1 yields header-only file.
  const forkedBeforeU1 = createBranchedSessionFile(file, "u1", "before", root);
  assert.equal(forkedBeforeU1.text, "First question");
  const u1Entries = parseJsonl(forkedBeforeU1.path);
  assert.equal(u1Entries.length, 1);
  assert.equal(u1Entries[0]?.type, "session");
  assert.equal(u1Entries[0]?.parentSession, realFile);

  // Original file must still be byte-for-byte untouched.
  assert.deepEqual(readFileSync(file), originalBytes);

  // Security & error cases.
  const linkPath = join(root, "escape.jsonl");
  symlinkSync(outside, linkPath);
  const dirJsonl = join(root, "fork-dir.jsonl");
  mkdirSync(dirJsonl, { recursive: true });
  for (const badPath of [outside, linkPath]) {
    assert.throws(() => createBranchedSessionFile(badPath, "a1", "at", root));
  }
  assert.throws(
    () => createBranchedSessionFile(dirJsonl, "a1", "at", root),
    (err: unknown) => err instanceof Error && err.message === "invalid session file",
  );
  assert.throws(
    () => createBranchedSessionFile(join(root, "missing.jsonl"), "a1", "at", root),
    (err: unknown) => err instanceof Error && err.message === "session not found",
  );
  assert.throws(
    () => createBranchedSessionFile(file, "missing-entry", "at", root),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes("entry not found") &&
      !err.message.includes(root),
  );
});

test(
  "real pi --mode rpc reloads in-session pi-ardia:branch leaf and switches to forked assistant session",
  { timeout: 25_000 },
  async (t) => {
    const probe = spawnSync("which", ["pi"], { encoding: "utf8" });
    const piBin = probe.status === 0 ? probe.stdout.trim() : "";
    if (!piBin) {
      t.skip("pi CLI not installed in PATH");
      return;
    }

    const base = mkdtempSync(join(tmpdir(), "pi-ardia-real-pi-branch-"));
    const cwd = join(base, "work");
    const sessionDir = join(base, "sessions");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, "orig.jsonl");
    const lines = [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "real-orig-id",
        cwd,
        timestamp: "2026-12-25T00:00:00.000Z",
      }),
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-25T00:00:01.000Z",
        message: { role: "user", content: "First real question", timestamp: 1735084801000 },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-25T00:00:02.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "First real answer" }],
          api: "anthropic-messages",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: 1735084802000,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "u2",
        parentId: "a1",
        timestamp: "2026-12-25T00:00:03.000Z",
        message: { role: "user", content: "Second real question", timestamp: 1735084803000 },
      }),
      JSON.stringify({
        type: "message",
        id: "a2",
        parentId: "u2",
        timestamp: "2026-12-25T00:00:04.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Second real answer" }],
          api: "anthropic-messages",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: 1735084804000,
        },
      }),
    ];
    writeFileSync(sessionFile, lines.join("\n") + "\n", "utf8");
    const realOrigFile = realpathSync(sessionFile);

    const proc = spawn(
      piBin,
      ["--mode", "rpc", "--no-extensions", "--no-mcp", "--session-dir", sessionDir, "--session", realOrigFile],
      {
        cwd,
        env: { ...process.env, PI_WEBVIEW_AUTO_INSTALL: "0" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    t.after(() => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      rmSync(base, { recursive: true, force: true });
    });

    let buf = "";
    const pending = new Map<string, (resp: Record<string, unknown>) => void>();
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      buf += chunk;
      const parts = buf.split("\n");
      buf = parts.pop() ?? "";
      for (const line of parts) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (obj.type === "response" && typeof obj.id === "string") {
            const cb = pending.get(obj.id);
            if (cb) {
              pending.delete(obj.id);
              cb(obj);
            }
          }
        } catch {
          // Ignore non-JSON lines.
        }
      }
    });

    let seq = 0;
    const rpcCall = (cmd: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const id = `r-${++seq}`;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout for ${String(cmd.type)}`));
        }, 10_000);
        pending.set(id, (resp) => {
          clearTimeout(timer);
          resolve(resp);
        });
        proc.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
      });

    // 1. Confirm initial state has 4 messages.
    const state0 = await rpcCall({ type: "get_state" });
    assert.equal(state0.success, true);
    const data0 = state0.data as { sessionId: string; sessionFile: string; messageCount: number };
    assert.equal(data0.sessionId, "real-orig-id");
    assert.equal(data0.messageCount, 4);

    // 2. Direct SAME-FILE reload (no prior switch away): branch before u2 -> switch_session(orig).
    const leafBeforeMid = parseJsonl(realOrigFile).at(-1)?.id;
    const branchedMid = branchSessionInPlace(realOrigFile, "u2", "before", sessionDir);
    assert.equal(branchedMid.sessionId, "real-orig-id");
    assert.equal(branchedMid.parentId, "a1");
    assert.equal(branchedMid.previousLeafId, leafBeforeMid);
    assert.equal(branchedMid.text, "Second real question");

    const swMid = await rpcCall({ type: "switch_session", sessionPath: realOrigFile });
    assert.equal(swMid.success, true);
    assert.equal((swMid.data as { cancelled?: boolean }).cancelled, false);
    const stateMid = await rpcCall({ type: "get_state" });
    const dataMid = stateMid.data as { sessionId: string; sessionFile: string; messageCount: number };
    assert.equal(dataMid.sessionId, "real-orig-id", "same-file branch must keep the same sessionId");
    assert.equal(dataMid.messageCount, 2, "pi must reload only u1 + a1 on the new active leaf");

    const msgsMid = await rpcCall({ type: "get_messages" });
    const msgArr = (msgsMid.data as { messages: Array<{ role: string; content: unknown }> }).messages;
    assert.equal(msgArr.length, 2);
    assert.equal(msgArr[0]?.role, "user");
    assert.equal(msgArr[1]?.role, "assistant");

    // 3. Direct ROOT branch (parentId: null) on same file -> 0 active messages.
    const branchedRoot = branchSessionInPlace(realOrigFile, "u1", "before", sessionDir);
    assert.equal(branchedRoot.parentId, null);
    const swRoot = await rpcCall({ type: "switch_session", sessionPath: realOrigFile });
    assert.equal(swRoot.success, true);
    const stateRoot = await rpcCall({ type: "get_state" });
    const dataRoot = stateRoot.data as { sessionId: string; messageCount: number };
    assert.equal(dataRoot.sessionId, "real-orig-id");
    assert.equal(dataRoot.messageCount, 0);

    // 4. Compensation rollback back to previousLeafId restores all 4 messages.
    const rolledBack = branchSessionInPlace(realOrigFile, branchedMid.previousLeafId!, "at", sessionDir);
    assert.equal(rolledBack.parentId, branchedMid.previousLeafId);
    const swRollback = await rpcCall({ type: "switch_session", sessionPath: realOrigFile });
    assert.equal(swRollback.success, true);
    const stateRollback = await rpcCall({ type: "get_state" });
    const dataRollback = stateRollback.data as { sessionId: string; messageCount: number };
    assert.equal(dataRollback.sessionId, "real-orig-id");
    assert.equal(dataRollback.messageCount, 4);

    // 5. Fork independent session from assistant message a1; orig.jsonl stays byte-for-byte unchanged.
    const origBytesBeforeFork = readFileSync(realOrigFile);
    const forked = createBranchedSessionFile(realOrigFile, "a1", "at", sessionDir);
    assert.deepEqual(readFileSync(realOrigFile), origBytesBeforeFork, "orig.jsonl must remain untouched by fork");

    const swFork = await rpcCall({ type: "switch_session", sessionPath: forked.path });
    assert.equal(swFork.success, true);
    assert.equal((swFork.data as { cancelled?: boolean }).cancelled, false);
    const stateFork = await rpcCall({ type: "get_state" });
    const dataFork = stateFork.data as { sessionId: string; sessionFile: string; messageCount: number };
    assert.equal(dataFork.sessionId, forked.sessionId);
    assert.notEqual(dataFork.sessionId, "real-orig-id");
    assert.equal(dataFork.messageCount, 2);

    // Verify all original entries (u1, a1, u2, a2) remain preserved in the JSONL tree.
    const origEntries = parseJsonl(realOrigFile);
    for (const keptId of ["u1", "a1", "u2", "a2"]) {
      assert.ok(origEntries.some((e) => e.id === keptId), `expected ${keptId} preserved in JSONL`);
    }
  },
);
