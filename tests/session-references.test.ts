import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  BrowserPageContext,
  LocaleId,
  SessionInfo,
} from "../src/shared/protocol.ts";
import type { ConnectionPhase, ModelDescriptor } from "../src/sidepanel/lib/bridge-client.ts";
import { resolveComposerKeyAction } from "../src/sidepanel/lib/composer-keys.ts";
import {
  canSubmitWithSessionRefs,
  clampMenuIndex,
  extractHashQuery,
  filterReferenceSessions,
  isCurrentSummaryFetch,
  removeHashToken,
  resolveSessionDisplayTitle,
} from "../src/sidepanel/lib/session-references.ts";

async function bundleAndImport<T>(tempDir: string, entry: string, name: string): Promise<T> {
  const outfile = join(tempDir, `${name}.mjs`);
  await esbuild({
    entryPoints: [resolve(entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    packages: "external",
    outfile,
    logLevel: "silent",
  });
  return (await import(pathToFileURL(outfile).href)) as T;
}

test("extractHashQuery ignores markdown headings and bare numbers while supporting multi-word search", () => {
  assert.deepEqual(extractHashQuery("#"), { start: 0, query: "" });
  assert.deepEqual(extractHashQuery("check #auth"), { start: 6, query: "auth" });
  assert.deepEqual(extractHashQuery("check #auth refactor"), { start: 6, query: "auth refactor" });
  assert.deepEqual(extractHashQuery("see #12 and #auth"), { start: 12, query: "auth" });
  assert.deepEqual(extractHashQuery("#2026-12"), { start: 0, query: "2026-12" });

  // Headings & bare numbers & mid-word # must NOT trigger.
  assert.equal(extractHashQuery("# "), null);
  assert.equal(extractHashQuery("## Heading"), null);
  assert.equal(extractHashQuery("fix issue #12"), null);
  assert.equal(extractHashQuery("foo#bar"), null);
  assert.equal(extractHashQuery("#first\nsecond"), null);
});

test("filterReferenceSessions excludes current/selected sessions and ranks matches", () => {
  const sessions: SessionInfo[] = [
    { path: "/s/cur.jsonl", id: "cur", name: "Current Auth", mtime: 500 },
    { path: "/s/picked.jsonl", id: "picked", name: "Picked Auth", mtime: 400 },
    {
      path: "/s/1.jsonl",
      id: "1",
      name: "Auth Refactor",
      cwd: "/repo/app",
      firstMessage: "Fix login",
      mtime: 300,
    },
    {
      path: "/s/2.jsonl",
      id: "2",
      firstMessage: "Debug css\n\n<pi-ardia-browser-context>\nurl: https://x.dev\n</pi-ardia-browser-context>",
      cwd: "/repo/ui",
      mtime: 350,
    },
  ];

  assert.equal(resolveSessionDisplayTitle(sessions[3]!, "Untitled"), "Debug css");

  const recent = filterReferenceSessions(sessions, "", {
    currentSessionPath: "/s/cur.jsonl",
    excludePaths: ["/s/picked.jsonl"],
  });
  assert.deepEqual(recent.map((s) => s.id), ["2", "1"]);

  const matched = filterReferenceSessions(sessions, "auth", {
    currentSessionPath: "/s/cur.jsonl",
    excludePaths: ["/s/picked.jsonl"],
  });
  assert.deepEqual(matched.map((s) => s.id), ["1"]);

  assert.equal(removeHashToken("compare #auth please", { start: 8, query: "auth" }), "compare please");
  assert.equal(removeHashToken("#auth", { start: 0, query: "auth" }), "");
});

test("resolveComposerKeyAction handles # session menu navigation, selection, and Esc", () => {
  const state = {
    now: 5000,
    lastCompositionEndAt: 0,
    isStreaming: false,
    slash: { open: false, index: 0, items: [] },
    hash: { open: true, index: 0, items: [{ path: "/s/1.jsonl" }, { path: "/s/2.jsonl" }] },
    value: "compare #",
  };
  const baseEvt = { shiftKey: false, isComposing: false, keyCode: 0 };
  assert.deepEqual(resolveComposerKeyAction({ ...baseEvt, key: "ArrowDown" }, state), {
    type: "selectHash",
    index: 1,
  });
  assert.deepEqual(resolveComposerKeyAction({ ...baseEvt, key: "Enter" }, state), {
    type: "applyHash",
    index: 0,
  });
  assert.deepEqual(resolveComposerKeyAction({ ...baseEvt, key: "Tab" }, state), {
    type: "applyHash",
    index: 0,
  });
  assert.deepEqual(resolveComposerKeyAction({ ...baseEvt, key: "Escape" }, state), {
    type: "closeHash",
  });
});

test("Composer renders # session reference menu and removable chip in block-start addon", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-hash-ui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { Composer } = await bundleAndImport<{
    Composer: ComponentType<{
      locale: LocaleId;
      phase: ConnectionPhase;
      composerUnlocked: boolean;
      isStreaming: boolean;
      pageContext: BrowserPageContext | null;
      sharePage: boolean;
      currentModel: ModelDescriptor | null;
      availableModels: ModelDescriptor[];
      thinkingLevel: string;
      availableThinkingLevels: string[];
      sessions?: SessionInfo[];
      currentSessionPath?: string | null;
      initialDraft?: string;
      onToggleSharePage: (enabled: boolean) => void;
      onSend: (text: string) => void;
      onAbort: () => void;
      onSelectModel: (model: ModelDescriptor) => void;
      onSelectThinkingLevel: (level: string) => void;
    }>;
  }>(dir, "src/sidepanel/components/Composer.tsx", "composer-hash");

  const { TooltipProvider } = await bundleAndImport<{
    TooltipProvider: ComponentType<{ children?: ReactNode }>;
  }>(dir, "src/sidepanel/components/ui/tooltip.tsx", "tooltip-hash");

  const html = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(Composer, {
        locale: "zh-CN",
        phase: "connected",
        composerUnlocked: true,
        isStreaming: false,
        pageContext: null,
        sharePage: false,
        currentModel: null,
        availableModels: [],
        thinkingLevel: "off",
        availableThinkingLevels: [],
        sessions: [
          { path: "/s/cur.jsonl", id: "cur", name: "Current Session", mtime: 500 },
          { path: "/s/prev.jsonl", id: "prev", name: "Previous Auth Discussion", mtime: 400 },
        ],
        currentSessionPath: "/s/cur.jsonl",
        initialDraft: "结合 #",
        onToggleSharePage: () => {},
        onSend: () => {},
        onAbort: () => {},
        onSelectModel: () => {},
        onSelectThinkingLevel: () => {},
      }),
    ),
  );

  assert.ok(html.includes('data-slot="session-reference-menu"'));
  assert.ok(html.includes('role="listbox"'));
  assert.ok(html.includes("Previous Auth Discussion"));
  assert.equal(html.includes("Current Session"), false, "current session must be excluded");
});

test("summary fetch guards, error-ref send gating, and menu index clamping work accurately", () => {
  const p1 = Promise.resolve(null);
  const p2 = Promise.resolve(null);
  assert.equal(
    isCurrentSummaryFetch({
      activePromise: p2,
      expectedPromise: p1,
      activeSessionKey: "sess-b",
      fetchSessionKey: "sess-a",
    }),
    false,
  );
  assert.equal(
    isCurrentSummaryFetch({
      activePromise: p2,
      expectedPromise: p1,
      activeSessionKey: "sess-a",
      fetchSessionKey: "sess-a",
    }),
    false,
  );
  assert.equal(
    isCurrentSummaryFetch({
      activePromise: p1,
      expectedPromise: p1,
      activeSessionKey: "sess-b",
      fetchSessionKey: "sess-a",
    }),
    false,
  );
  assert.equal(
    isCurrentSummaryFetch({
      activePromise: p1,
      expectedPromise: p1,
      activeSessionKey: "sess-a",
      fetchSessionKey: "sess-a",
    }),
    true,
  );

  // Error-only session ref blocks bare send; ready/loading refs allow send.
  assert.equal(
    canSubmitWithSessionRefs({
      composerUnlocked: true,
      isStreaming: false,
      draft: "",
      refs: [{ status: "error" }],
    }),
    false,
  );
  assert.equal(
    canSubmitWithSessionRefs({
      composerUnlocked: true,
      isStreaming: false,
      draft: "hello",
      refs: [{ status: "error" }],
    }),
    false,
  );
  assert.equal(
    canSubmitWithSessionRefs({
      composerUnlocked: true,
      isStreaming: false,
      draft: "",
      refs: [{ status: "ready" }],
    }),
    true,
  );
  assert.equal(
    canSubmitWithSessionRefs({
      composerUnlocked: true,
      isStreaming: false,
      draft: "",
      refs: [{ status: "loading" }],
    }),
    true,
  );

  assert.equal(clampMenuIndex(5, 0), 0);
  assert.equal(clampMenuIndex(-2, 4), 0);
  assert.equal(clampMenuIndex(5, 3), 2);
  assert.equal(clampMenuIndex(1, 3), 1);

  assert.equal(
    canSubmitWithSessionRefs({
      composerUnlocked: true,
      isStreaming: true,
      allowStreaming: true,
      draft: "steer this",
      refs: [],
    }),
    true,
  );
  assert.equal(
    canSubmitWithSessionRefs({
      composerUnlocked: true,
      isStreaming: true,
      allowStreaming: true,
      draft: "steer this",
      refs: [{ status: "error" }],
    }),
    false,
  );
});
