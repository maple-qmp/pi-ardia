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
