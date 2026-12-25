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
  SlashCommandDescriptor,
} from "../src/shared/protocol.ts";
import type { ConnectionPhase, ModelDescriptor } from "../src/sidepanel/lib/bridge-client.ts";
import {
  COMPOSITION_END_ENTER_GRACE_MS,
  cycleMenuIndex,
  resolveComposerKeyAction,
  showCompletionMenu,
} from "../src/sidepanel/lib/composer-keys.ts";
import {
  applySlashCompletion,
  extractSlashQuery,
  filterSlashCommands,
  matchFrontendQuickCommand,
  mergeSlashCommands,
} from "../src/sidepanel/lib/slash-commands.ts";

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

test("extractSlashQuery matches leading single-token slash queries and closes on whitespace", () => {
  assert.deepEqual(extractSlashQuery("/", 1), { start: 0, end: 1, query: "" });
  assert.deepEqual(extractSlashQuery("/com", 4), { start: 0, end: 4, query: "com" });
  assert.deepEqual(extractSlashQuery("/skill:td", 9), { start: 0, end: 9, query: "skill:td" });
  assert.equal(extractSlashQuery("hello /com", 10), null);
  assert.equal(extractSlashQuery("/compact now", 12), null);
  assert.equal(extractSlashQuery("/new\nline", 9), null);
  assert.equal(extractSlashQuery("", 0), null);
  assert.deepEqual(extractSlashQuery("/compact now", 4), { start: 0, end: 4, query: "com" });
});

test("mergeSlashCommands prioritizes RPC commands and fills missing frontend quick commands", () => {
  const rpcCommands: SlashCommandDescriptor[] = [
    { name: "compact", description: "CLI compact override", source: "extension" },
    { name: "review", description: "Review changes", source: "extension" },
    { name: "skill:tdd", description: "Test-driven flow", source: "skill" },
  ];
  const merged = mergeSlashCommands(rpcCommands, "zh-CN");
  const names = merged.map((c) => c.name);
  // RPC compact stays once with CLI description; frontend adds missing /new and /reload.
  assert.deepEqual(names, ["compact", "review", "skill:tdd", "new", "reload"]);
  assert.equal(merged[0]?.description, "CLI compact override");
  assert.equal(merged[0]?.source, "extension");
  assert.equal(merged[3]?.source, "builtin");
  assert.equal(merged[4]?.source, "builtin");
});

test("filterSlashCommands ranks exact/prefix/bare-skill matches before description fallback", () => {
  const commands = mergeSlashCommands(
    [
      { name: "review", description: "Inspect code", source: "extension" },
      { name: "doc", description: "Write compact notes", source: "prompt" },
      { name: "skill:copy-text", description: "Copy helper", source: "skill" },
      { name: "copy", description: "Copy reply", source: "extension" },
    ],
    "en",
  );

  // Name match excludes description-only matches.
  const copyMatches = filterSlashCommands(commands, "copy");
  assert.deepEqual(
    copyMatches.map((c) => c.name),
    ["copy", "skill:copy-text"],
  );

  // Bare skill name prefix matches.
  assert.deepEqual(
    filterSlashCommands(commands, "copy-").map((c) => c.name),
    ["skill:copy-text"],
  );

  // Description fallback works when no name matches.
  assert.deepEqual(
    filterSlashCommands(commands, "inspect").map((c) => c.name),
    ["review"],
  );

  // Empty query sorts by source order then alphabetically.
  const all = filterSlashCommands(commands, "");
  assert.equal(all[0]?.source, "extension");
  assert.equal(all.at(-1)?.source, "builtin");
});

test("applySlashCompletion and matchFrontendQuickCommand behave accurately", () => {
  const match = extractSlashQuery("/rev", 4)!;
  assert.deepEqual(
    applySlashCompletion("/rev", match, { name: "review", source: "extension" }),
    { nextDraft: "/review ", nextCaret: 8 },
  );

  assert.equal(matchFrontendQuickCommand("/new", []), "new");
  assert.equal(matchFrontendQuickCommand("/compact  ", []), "compact");
  assert.equal(matchFrontendQuickCommand("/reload", []), "reload");
  assert.equal(matchFrontendQuickCommand("/new extra", []), null);
  assert.equal(
    matchFrontendQuickCommand("/compact", [{ name: "compact", source: "extension" }]),
    null,
    "CLI command must not be hijacked by frontend fallback",
  );
});

test("resolveComposerKeyAction handles slash navigation, Enter/Tab completion, Esc, and IME guards", () => {
  assert.equal(cycleMenuIndex(0, 3, -1), 2);
  assert.equal(cycleMenuIndex(2, 3, 1), 0);
  assert.equal(showCompletionMenu("", 0, false), true);
  assert.equal(showCompletionMenu("zzz", 0, false), false);
  assert.equal(showCompletionMenu("zzz", 0, true), true);

  const baseState = {
    now: 10_000,
    lastCompositionEndAt: 0,
    isStreaming: false,
    slash: {
      open: true,
      index: 1,
      items: [
        { name: "review", source: "extension" as const },
        { name: "new", source: "builtin" as const },
        { name: "compact", source: "builtin" as const },
      ],
    },
    hash: { open: false, index: 0, items: [] },
    value: "/n",
  };

  const baseEvt = { shiftKey: false, isComposing: false, keyCode: 0 };

  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "ArrowDown" }, baseState),
    { type: "selectSlash", index: 2 },
  );
  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "ArrowUp" }, baseState),
    { type: "selectSlash", index: 0 },
  );
  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "Escape" }, baseState),
    { type: "closeSlash" },
  );
  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "Enter" }, baseState),
    { type: "applySlash", index: 1 },
  );
  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "Tab" }, baseState),
    { type: "applySlash", index: 1 },
  );
  // Exact builtin command submits directly on Enter when no session refs are attached.
  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "Enter" }, { ...baseState, value: "/new" }),
    { type: "sendSlash", index: 1 },
  );
  // With session refs attached, Enter completes instead of bypassing the quick command handler.
  assert.deepEqual(
    resolveComposerKeyAction(
      { ...baseEvt, key: "Enter" },
      { ...baseState, value: "/new", hasSessionRefs: true },
    ),
    { type: "applySlash", index: 1 },
  );
  // IME composition suppresses menu keys.
  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "Enter", isComposing: true }, baseState),
    { type: "native" },
  );
  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "Enter", keyCode: 229 }, baseState),
    { type: "native" },
  );
  assert.deepEqual(
    resolveComposerKeyAction(
      { ...baseEvt, key: "Enter" },
      { ...baseState, now: 1000, lastCompositionEndAt: 1000 - COMPOSITION_END_ENTER_GRACE_MS + 10 },
    ),
    { type: "prevent" },
  );
});

test("Composer renders upward slash command listbox when initialDraft starts with /", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-slash-ui-"));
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
      availableCommands?: SlashCommandDescriptor[];
      commandsLoaded?: boolean;
      initialDraft?: string;
      onToggleSharePage: (enabled: boolean) => void;
      onSend: (text: string) => void;
      onAbort: () => void;
      onSelectModel: (model: ModelDescriptor) => void;
      onSelectThinkingLevel: (level: string) => void;
    }>;
  }>(dir, "src/sidepanel/components/Composer.tsx", "composer-slash");

  const { TooltipProvider } = await bundleAndImport<{
    TooltipProvider: ComponentType<{ children?: ReactNode }>;
  }>(dir, "src/sidepanel/components/ui/tooltip.tsx", "tooltip-slash");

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
        availableCommands: [
          { name: "review", description: "Review diff", source: "extension" },
        ],
        commandsLoaded: true,
        initialDraft: "/",
        onToggleSharePage: () => {},
        onSend: () => {},
        onAbort: () => {},
        onSelectModel: () => {},
        onSelectThinkingLevel: () => {},
      }),
    ),
  );

  assert.ok(html.includes('data-slot="slash-command-menu"'));
  assert.ok(html.includes('role="listbox"'));
  assert.ok(html.includes("/review"));
  assert.ok(html.includes("Review diff"));
  assert.ok(html.includes("/new"));
  assert.ok(html.includes("/compact"));
  assert.ok(html.includes("/reload"));
});

test("resolveComposerKeyAction supports steer, followUp, and Escape abort while streaming", () => {
  const streamingState = {
    now: 10_000,
    lastCompositionEndAt: 0,
    isStreaming: true,
    slash: { open: false, index: 0, items: [] },
    hash: { open: false, index: 0, items: [] },
    value: "adjust course",
  };
  const baseEvt = { shiftKey: false, isComposing: false, keyCode: 0 };

  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "Enter" }, streamingState),
    { type: "sendSteer" },
  );
  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "Enter", altKey: true }, streamingState),
    { type: "sendFollowUp" },
  );
  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "Enter", metaKey: true }, streamingState),
    { type: "sendFollowUp" },
  );
  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "Enter", shiftKey: true }, streamingState),
    { type: "native" },
  );
  assert.deepEqual(
    resolveComposerKeyAction({ ...baseEvt, key: "Escape" }, streamingState),
    { type: "abort" },
  );
});

test("Composer SSR renders queue bar and steer/follow-up controls while streaming", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-queue-ui-"));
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
      initialDraft?: string;
      queue?: { steering: string[]; followUp: string[] } | null;
      onToggleSharePage: (enabled: boolean) => void;
      onSend: (text: string) => void;
      onAbort: () => void;
      onClearQueue?: () => void;
      onSelectModel: (model: ModelDescriptor) => void;
      onSelectThinkingLevel: (level: string) => void;
    }>;
  }>(dir, "src/sidepanel/components/Composer.tsx", "composer-queue");

  const { TooltipProvider } = await bundleAndImport<{
    TooltipProvider: ComponentType<{ children?: ReactNode }>;
  }>(dir, "src/sidepanel/components/ui/tooltip.tsx", "tooltip-queue");

  const html = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(Composer, {
        locale: "zh-CN",
        phase: "connected",
        composerUnlocked: true,
        isStreaming: true,
        pageContext: null,
        sharePage: false,
        currentModel: null,
        availableModels: [],
        thinkingLevel: "off",
        availableThinkingLevels: [],
        initialDraft: "先改测试",
        queue: { steering: ["聚焦核心模块"], followUp: ["完成后总结"] },
        onToggleSharePage: () => {},
        onSend: () => {},
        onAbort: () => {},
        onClearQueue: () => {},
        onSelectModel: () => {},
        onSelectThinkingLevel: () => {},
      }),
    ),
  );

  assert.ok(html.includes('data-slot="composer-queue-bar"'));
  assert.ok(html.includes("聚焦核心模块"));
  assert.ok(html.includes("完成后总结"));
  assert.ok(html.includes('aria-label="插话发送 (Enter)"'));
  assert.ok(html.includes('aria-label="排队发送 (⌥/⌘+Enter)"'));
  assert.ok(html.includes('aria-label="停止生成"'));
  assert.ok(html.includes('aria-label="清空队列"'));
});
