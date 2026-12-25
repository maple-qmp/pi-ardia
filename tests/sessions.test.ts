import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_SESSION_INFO_CACHE_LIMIT,
  DEFAULT_SESSION_LIST_LIMIT,
  assertSessionPathWithinRoot,
  clearSessionInfoCache,
  deleteSessionFile,
  encodeProjectFolder,
  getSessionInfo,
  listSessions,
  readSessionSummary,
  renameSessionFile,
  sessionInfoCacheKeys,
  sessionInfoCacheSize,
  sessionPathForId,
  setSessionInfoCacheLimit,
} from "../src/bridge/sessions.ts";

function writeSessionJsonl(path: string, id: string, cwd: string, prompt: string): void {
  const lines = [
    JSON.stringify({ type: "session", id, cwd, timestamp: "2026-12-25T00:00:00.000Z" }),
    JSON.stringify({
      type: "model_change",
      id: "m1",
      provider: "openai",
      modelId: "gpt-5",
      timestamp: "2026-12-25T00:00:01.000Z",
    }),
    JSON.stringify({
      type: "message",
      id: "u1",
      parentId: "m1",
      timestamp: "2026-12-25T00:00:02.000Z",
      message: { role: "user", content: prompt },
    }),
  ];
  writeFileSync(path, lines.join("\n") + "\n", "utf8");
}

test("session info cache enforces LRU cap (default 200) and promotes hits", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-ardia-sessions-"));
  t.after(() => {
    setSessionInfoCacheLimit(DEFAULT_SESSION_INFO_CACHE_LIMIT);
    clearSessionInfoCache();
    rmSync(root, { recursive: true, force: true });
  });

  assert.equal(DEFAULT_SESSION_INFO_CACHE_LIMIT, 200);
  clearSessionInfoCache();
  setSessionInfoCacheLimit(3);

  const files = ["s1", "s2", "s3", "s4"].map((name) => {
    const file = join(root, `${name}.jsonl`);
    writeSessionJsonl(file, name, "/work", `hello ${name}`);
    return realpathSync(file);
  });

  getSessionInfo(files[0]!, root);
  getSessionInfo(files[1]!, root);
  getSessionInfo(files[2]!, root);
  assert.equal(sessionInfoCacheSize(), 3);

  // Touch s1 so s2 becomes the least-recently-used entry.
  getSessionInfo(files[0]!, root);
  getSessionInfo(files[3]!, root);

  assert.equal(sessionInfoCacheSize(), 3);
  const keys = sessionInfoCacheKeys();
  assert.equal(keys.includes(files[1]!), false, "s2 should be evicted as LRU");
  assert.equal(keys.includes(files[0]!), true);
  assert.equal(keys.includes(files[2]!), true);
  assert.equal(keys.includes(files[3]!), true);
});

test("listSessions, renameSessionFile, and deleteSessionFile manage JSONL sessions cleanly", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-ardia-sessions-crud-"));
  t.after(() => {
    clearSessionInfoCache();
    rmSync(root, { recursive: true, force: true });
  });

  const workspace = "/tmp/my-ardia-workspace";
  const projDir = join(root, encodeProjectFolder(workspace));
  mkdirSync(projDir, { recursive: true });
  const file = join(projDir, "demo.jsonl");
  writeSessionJsonl(file, "demo-1", workspace, "Summarize page");

  const list = listSessions(root, workspace);
  assert.equal(list.length, 1);
  assert.equal(list[0]?.id, "demo-1");
  assert.deepEqual(list[0]?.model, { provider: "openai", id: "gpt-5" });
  assert.equal(list[0]?.firstMessage, "Summarize page");

  renameSessionFile(file, "Renamed Session", root);
  assert.equal(getSessionInfo(file, root).name, "Renamed Session");

  deleteSessionFile(file, root);
  assert.equal(listSessions(root, workspace).length, 0);
});

test("session file helpers reject paths outside allowed root, prefix tricks, symlinks, and non-jsonl files", (t) => {
  const base = mkdtempSync(join(tmpdir(), "pi-ardia-sessions-boundary-"));
  const root = join(base, "sessions");
  const siblingPrefix = join(base, "sessions-evil");
  const outside = join(base, "outside");
  mkdirSync(root, { recursive: true });
  mkdirSync(siblingPrefix, { recursive: true });
  mkdirSync(outside, { recursive: true });
  t.after(() => {
    clearSessionInfoCache();
    rmSync(base, { recursive: true, force: true });
  });

  const outsideFile = join(outside, "leak.jsonl");
  writeSessionJsonl(outsideFile, "leak-1", "/work", "secret");
  const siblingFile = join(siblingPrefix, "evil.jsonl");
  writeSessionJsonl(siblingFile, "evil-1", "/work", "secret");
  const txtFile = join(root, "notes.txt");
  writeFileSync(txtFile, "not jsonl\n", "utf8");
  const traversalPath = join(root, "..", "outside", "leak.jsonl");
  const linkPath = join(root, "escape.jsonl");
  symlinkSync(outsideFile, linkPath);

  for (const badPath of [outsideFile, siblingFile, traversalPath, txtFile, linkPath]) {
    assert.throws(() => assertSessionPathWithinRoot(badPath, root));
    assert.throws(() => getSessionInfo(badPath, root));
    assert.throws(() => renameSessionFile(badPath, "x", root));
    assert.throws(() => deleteSessionFile(badPath, root));
  }

  assert.equal(existsSync(outsideFile), true, "outside file must never be deleted");
  assert.equal(existsSync(siblingFile), true, "sibling prefix file must never be deleted");
});

test("listSessions pre-sorts by mtime, parses at most limit (default 30) files, and sessionPathForId searches all", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-ardia-sessions-limit-"));
  t.after(() => {
    clearSessionInfoCache();
    rmSync(root, { recursive: true, force: true });
  });

  assert.equal(DEFAULT_SESSION_LIST_LIMIT, 30);
  const workspace = "/tmp/limit-workspace";
  const projDir = join(root, encodeProjectFolder(workspace));
  mkdirSync(projDir, { recursive: true });

  const baseSec = 1_700_000_000;
  const realPaths: string[] = [];
  for (let i = 0; i < 35; i += 1) {
    const file = join(projDir, `session-${String(i).padStart(2, "0")}.jsonl`);
    // Identical internal JSONL timestamps ensure sorting strictly follows file mtime.
    writeSessionJsonl(file, `s-${i}`, workspace, `Prompt ${i}`);
    const ts = baseSec + i * 10;
    utimesSync(file, ts, ts);
    realPaths.push(realpathSync(file));
  }

  clearSessionInfoCache();
  const list = listSessions(root);
  assert.equal(list.length, 30);
  assert.equal(list[0]?.id, "s-34");
  assert.equal(list[29]?.id, "s-5");
  for (let i = 1; i < list.length; i += 1) {
    assert.ok(
      (list[i - 1]?.mtime ?? 0) >= (list[i]?.mtime ?? 0),
      "sessions must be strictly ordered by descending mtime",
    );
  }

  assert.equal(sessionInfoCacheSize(), 30);
  const cachedKeys = sessionInfoCacheKeys();
  for (let i = 0; i < 5; i += 1) {
    assert.equal(
      cachedKeys.includes(realPaths[i]!),
      false,
      `oldest session s-${i} must not be parsed when beyond default limit`,
    );
  }

  const top5 = listSessions(root, undefined, 5);
  assert.deepEqual(
    top5.map((s) => s.id),
    ["s-34", "s-33", "s-32", "s-31", "s-30"],
  );

  // Internal ID lookup must scan past the 30-session display limit.
  assert.equal(sessionPathForId("s-0", root), realPaths[0]);
});

test("readSessionSummary builds bounded active-branch transcript, skips tool noise, strips context tags, and guards path boundaries", (t) => {
  const base = mkdtempSync(join(tmpdir(), "pi-ardia-summary-"));
  const root = join(base, "sessions");
  const outside = join(base, "outside.jsonl");
  mkdirSync(root, { recursive: true });
  t.after(() => {
    clearSessionInfoCache();
    rmSync(base, { recursive: true, force: true });
  });

  writeSessionJsonl(outside, "ext", "/work", "secret");
  assert.throws(() => readSessionSummary(outside, root));

  const file = join(root, "branch.jsonl");
  const lines = [
    JSON.stringify({ type: "session", id: "sum-1", cwd: "/repo/app", timestamp: "2026-12-25T00:00:00.000Z" }),
    JSON.stringify({ type: "session_info", id: "si1", name: "Auth Refactor", timestamp: "2026-12-25T00:00:01.000Z" }),
    JSON.stringify({
      type: "message",
      id: "u1",
      parentId: "si1",
      timestamp: "2026-12-25T00:00:02.000Z",
      message: {
        role: "user",
        content: "Fix login\n\n<pi-ardia-browser-context>\nurl: https://example.com\n</pi-ardia-browser-context>",
      },
    }),
    // Abandoned branch off u1 — must NOT appear in active leaf summary.
    JSON.stringify({
      type: "message",
      id: "a-dead",
      parentId: "u1",
      timestamp: "2026-12-25T00:00:03.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "ABANDONED_BRANCH" }] },
    }),
    // Intermediate tool-use assistant message + thinking + toolResult — must be skipped.
    JSON.stringify({
      type: "message",
      id: "a-tool",
      parentId: "u1",
      timestamp: "2026-12-25T00:00:04.000Z",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "thinking", thinking: "PRIVATE_THOUGHT" },
          { type: "text", text: "Let me inspect" },
          { type: "toolCall", id: "tc1", name: "read", arguments: { path: "auth.ts" } },
        ],
      },
    }),
    JSON.stringify({
      type: "message",
      id: "tr1",
      parentId: "a-tool",
      timestamp: "2026-12-25T00:00:05.000Z",
      message: { role: "toolResult", toolCallId: "tc1", content: [{ type: "text", text: "SECRET_TOOL_OUTPUT" }] },
    }),
    // Final reply on active branch.
    JSON.stringify({
      type: "message",
      id: "a-final",
      parentId: "tr1",
      timestamp: "2026-12-25T00:00:06.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "MORE_PRIVATE_THOUGHT" },
          { type: "text", text: "Updated token validation." },
        ],
      },
    }),
  ];
  writeFileSync(file, lines.join("\n") + "\n", "utf8");

  const summary = readSessionSummary(file, root);
  assert.equal(summary.id, "sum-1");
  assert.equal(summary.title, "Auth Refactor");
  assert.equal(summary.cwd, "/repo/app");
  assert.equal(summary.messageCount, 2);
  assert.equal(summary.omittedMessages, 0);
  assert.equal(summary.truncated, false);
  assert.equal(summary.summary.includes("User: Fix login"), true);
  assert.equal(summary.summary.includes("Assistant: Updated token validation."), true);
  for (const forbidden of [
    "ABANDONED_BRANCH",
    "PRIVATE_THOUGHT",
    "MORE_PRIVATE_THOUGHT",
    "SECRET_TOOL_OUTPUT",
    "pi-ardia-browser-context",
    "Let me inspect",
  ]) {
    assert.equal(summary.summary.includes(forbidden), false, `unexpected ${forbidden} in summary`);
  }

  // Long session triggers head+tail turn-preserving truncation.
  const longFile = join(root, "long.jsonl");
  const longLines = [
    JSON.stringify({ type: "session", id: "sum-long", cwd: "/repo", timestamp: "2026-12-25T00:00:00.000Z" }),
  ];
  let prev = "";
  for (let i = 0; i < 30; i += 1) {
    const uid = `u${i}`;
    const aid = `a${i}`;
    longLines.push(
      JSON.stringify({
        type: "message",
        id: uid,
        ...(prev ? { parentId: prev } : {}),
        timestamp: `2026-12-25T00:${String(i).padStart(2, "0")}:00.000Z`,
        message: { role: "user", content: `Question ${i}: ${"x".repeat(40)}` },
      }),
    );
    longLines.push(
      JSON.stringify({
        type: "message",
        id: aid,
        parentId: uid,
        timestamp: `2026-12-25T00:${String(i).padStart(2, "0")}:30.000Z`,
        message: { role: "assistant", content: [{ type: "text", text: `Answer ${i}: ${"y".repeat(40)}` }] },
      }),
    );
    prev = aid;
  }
  writeFileSync(longFile, longLines.join("\n") + "\n", "utf8");

  const bounded = readSessionSummary(longFile, root, { maxChars: 700, maxMessages: 12 });
  assert.equal(bounded.messageCount, 60);
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.omittedMessages > 0);
  assert.ok(bounded.summary.length <= 700, `expected bounded summary <= 700 chars, got ${bounded.summary.length}`);
  assert.match(bounded.summary, /omitted/);
  assert.ok(bounded.summary.includes("Answer 29:"), "recent end must be preserved");

  // Orphan trailing session_info with id and no parentId must NOT wipe the transcript.
  const renamedFile = join(root, "renamed-orphan.jsonl");
  writeFileSync(
    renamedFile,
    [
      JSON.stringify({ type: "session", id: "s-orphan", cwd: "/repo", timestamp: "2026-12-25T00:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        id: "u1",
        timestamp: "2026-12-25T00:00:01.000Z",
        message: { role: "user", content: "Keep this question" },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-25T00:00:02.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Keep this answer" }] },
      }),
      JSON.stringify({
        type: "session_info",
        id: "si-orphan",
        name: "Renamed Orphan",
        timestamp: "2026-12-25T00:00:03.000Z",
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  const orphanSummary = readSessionSummary(renamedFile, root);
  assert.equal(orphanSummary.title, "Renamed Orphan");
  assert.equal(orphanSummary.messageCount, 2);
  assert.ok(orphanSummary.summary.includes("Keep this question"));
  assert.ok(orphanSummary.summary.includes("Keep this answer"));

  // Legacy file whose messages lack id, followed by session_info with id.
  const legacyFile = join(root, "legacy-no-id.jsonl");
  writeFileSync(
    legacyFile,
    [
      JSON.stringify({ type: "session", id: "s-legacy", cwd: "/repo", timestamp: "2026-12-25T00:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-25T00:00:01.000Z",
        message: { role: "user", content: "Legacy prompt" },
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-25T00:00:02.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Legacy reply" }] },
      }),
      JSON.stringify({
        type: "session_info",
        id: "si-legacy",
        name: "Legacy Renamed",
        timestamp: "2026-12-25T00:00:03.000Z",
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  const legacySummary = readSessionSummary(legacyFile, root);
  assert.equal(legacySummary.title, "Legacy Renamed");
  assert.equal(legacySummary.messageCount, 2);
  assert.ok(legacySummary.summary.includes("Legacy prompt"));
  assert.ok(legacySummary.summary.includes("Legacy reply"));

  // Missing in-root file throws sanitized "session not found" without absolute path.
  const missingFile = join(root, "missing.jsonl");
  assert.throws(
    () => readSessionSummary(missingFile, root),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, "session not found");
      assert.equal(err.message.includes(root), false);
      return true;
    },
  );
});
