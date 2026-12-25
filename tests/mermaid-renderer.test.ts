import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LocaleId } from "../src/shared/protocol.ts";
import {
  MERMAID_ZOOM_MAX,
  MERMAID_ZOOM_MIN,
  createInitialMermaidState,
  createMermaidLifecycleRunner,
  isFencedCodeBlockClosed,
  isMermaidLanguage,
  mermaidBlockReducer,
  type MermaidBlockAction,
  type MermaidBlockState,
} from "../src/sidepanel/lib/mermaid-fence.ts";
import {
  parseSvgDimensions,
  type ResolvedTheme,
} from "../src/sidepanel/lib/mermaid-runtime.ts";

type ComponentsBundle = {
  MarkdownRenderer: ComponentType<{
    content: string;
    locale: LocaleId;
    streaming?: boolean;
  }>;
  MermaidBlockView: ComponentType<{
    code: string;
    locale: LocaleId;
    state: MermaidBlockState;
    copied: boolean;
  }>;
};

async function loadComponents(tempDir: string): Promise<ComponentsBundle> {
  const entry = join(tempDir, "entry.ts");
  const outfile = join(tempDir, "bundle.mjs");
  await esbuild({
    stdin: {
      contents: `
        export { MarkdownRenderer } from ${JSON.stringify(resolve("src/sidepanel/components/MarkdownRenderer.tsx"))};
        export { MermaidBlockView } from ${JSON.stringify(resolve("src/sidepanel/components/MermaidBlock.tsx"))};
      `,
      resolveDir: resolve("."),
      sourcefile: entry,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    packages: "external",
    outfile,
    logLevel: "silent",
  });
  return (await import(pathToFileURL(outfile).href)) as ComponentsBundle;
}

function createHarness(
  initialClosed: boolean,
  renderFn: (code: string, theme: ResolvedTheme) => Promise<string>,
) {
  let state = createInitialMermaidState(initialClosed);
  const actions: MermaidBlockAction[] = [];
  const runner = createMermaidLifecycleRunner(renderFn, (action) => {
    actions.push(action);
    state = mermaidBlockReducer(state, action);
  });
  return {
    getState: () => state,
    actions,
    runner,
    dispatch: (action: MermaidBlockAction) => {
      actions.push(action);
      state = mermaidBlockReducer(state, action);
    },
  };
}

test("isMermaidLanguage and isFencedCodeBlockClosed detect streaming vs closed fences accurately", () => {
  assert.equal(isMermaidLanguage("mermaid"), true);
  assert.equal(isMermaidLanguage("MERMAID"), true);
  assert.equal(isMermaidLanguage("  Mermaid "), true);
  assert.equal(isMermaidLanguage("ts"), false);
  assert.equal(isMermaidLanguage("mermaid-js"), false);

  const unclosedCases = [
    "```mermaid",
    "```mermaid\n",
    "```mermaid\nflowchart TD\n  A --> B",
    "```mermaid\nflowchart TD\n  A --> B\n",
    "```mermaid\nflowchart TD\n  A --> B\n``",
    "````mermaid\nflowchart TD\n  A --> B\n```",
    "```mermaid\nflowchart TD\n  A --> B\n``` trailing",
    "~~~mermaid\nflowchart TD\n  A --> B\n```",
    "> ```mermaid\n> flowchart TD\n>   A --> B",
    "```mermaid\r\nflowchart TD\r\n  A --> B",
  ];
  for (const md of unclosedCases) {
    assert.equal(
      isFencedCodeBlockClosed(md, {
        start: { line: 1, column: 1, offset: 0 },
        end: { line: md.split("\n").length, column: 1, offset: md.length },
      }),
      false,
      `Expected unclosed for: ${JSON.stringify(md)}`,
    );
  }

  const closedCases = [
    "```mermaid\nflowchart TD\n  A --> B\n```",
    "```mermaid\nflowchart TD\n  A --> B\n```   ",
    "```mermaid\nflowchart TD\n  A --> B\n```\n",
    "````mermaid\nflowchart TD\n  A --> B\n````",
    "````mermaid\nflowchart TD\n  A --> B\n`````",
    "~~~mermaid\nflowchart TD\n  A --> B\n~~~",
    "> ```mermaid\n> flowchart TD\n>   A --> B\n> ```",
    "```mermaid\r\nflowchart TD\r\n  A --> B\r\n```",
  ];
  for (const md of closedCases) {
    assert.equal(
      isFencedCodeBlockClosed(md, {
        start: { line: 1, column: 1, offset: 0 },
        end: { line: md.split("\n").length, column: 1, offset: md.length },
      }),
      true,
      `Expected closed for: ${JSON.stringify(md)}`,
    );
  }

  // Multi-block markdown: first block closed, second block unclosed.
  const firstBlock = "```mermaid\nflowchart TD\n  A --> B\n```";
  const secondBlock = "```mermaid\nflowchart TD\n  C --> D";
  const mixed = `${firstBlock}\n\n${secondBlock}`;
  assert.equal(
    isFencedCodeBlockClosed(mixed, {
      start: { offset: 0 },
      end: { offset: firstBlock.length },
    }),
    true,
  );
  assert.equal(
    isFencedCodeBlockClosed(mixed, {
      start: { offset: firstBlock.length + 2 },
      end: { offset: mixed.length },
    }),
    false,
  );
});

test("Streaming unclosed mermaid stays on source placeholder, then closing fence triggers single render", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-mermaid-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { MarkdownRenderer, MermaidBlockView } = await loadComponents(dir);

  const partialMd = "Here is a diagram:\n\n```mermaid\nflowchart TD\n  A --> B";
  const streamingHtml = renderToStaticMarkup(
    createElement(MarkdownRenderer, { content: partialMd, locale: "en", streaming: true }),
  );
  assert.match(streamingHtml, /data-slot="mermaid-block"/);
  assert.match(streamingHtml, /data-mermaid-phase="streaming"/);
  assert.match(streamingHtml, /Generating…/);
  assert.match(streamingHtml, /flowchart TD/);
  assert.equal(streamingHtml.includes('data-slot="mermaid-scroll-container"'), false);
  assert.equal(streamingHtml.includes("pi-mermaid-svg"), false);
  assert.equal(/Syntax error/.test(streamingHtml), false);

  // Lifecycle runner must NOT invoke renderFn while fence is unclosed.
  const calls: Array<{ code: string; theme: ResolvedTheme }> = [];
  const fakeSvg =
    '<svg viewBox="0 0 240 120" width="240" height="120"><g><text>A → B</text></g></svg>';
  const harness = createHarness(false, async (code, theme) => {
    calls.push({ code, theme });
    return fakeSvg;
  });

  await harness.runner.sync({
    code: "flowchart TD\n  A --> B\n",
    isClosed: false,
    streaming: true,
    theme: "light",
  });
  assert.equal(calls.length, 0, "Unclosed fence must not invoke Mermaid render");
  assert.equal(harness.getState().phase, "streaming");

  // Once the closing fence arrives, MarkdownRenderer switches out of streaming phase...
  const closedMd = `${partialMd}\n\`\`\``;
  const closedInitialHtml = renderToStaticMarkup(
    createElement(MarkdownRenderer, { content: closedMd, locale: "en", streaming: true }),
  );
  assert.match(closedInitialHtml, /data-mermaid-phase="rendering"/);

  // ...and lifecycle runner triggers exactly one render with trimmed code and resolved theme.
  await harness.runner.sync({
    code: "flowchart TD\n  A --> B\n",
    isClosed: true,
    theme: "light",
  });
  assert.deepEqual(calls, [{ code: "flowchart TD\n  A --> B", theme: "light" }]);
  assert.equal(harness.getState().phase, "rendered");
  assert.equal(harness.getState().svg, fakeSvg);

  // Re-syncing identical closed code + theme is a no-op.
  await harness.runner.sync({
    code: "flowchart TD\n  A --> B\n",
    isClosed: true,
    theme: "light",
  });
  assert.equal(calls.length, 1);

  const renderedHtml = renderToStaticMarkup(
    createElement(MermaidBlockView, {
      code: "flowchart TD\n  A --> B\n",
      locale: "en",
      state: harness.getState(),
      copied: false,
    }),
  );
  assert.match(renderedHtml, /data-mermaid-phase="rendered"/);
  assert.match(renderedHtml, /data-slot="mermaid-scroll-container"/);
  assert.match(renderedHtml, /<svg viewBox="0 0 240 120"/);
  assert.match(renderedHtml, /aria-label="Source"/);
  assert.match(renderedHtml, /aria-label="Expand diagram"/);
  assert.match(renderedHtml, /aria-label="Copy source"/);
});

test("Syntax error falls back cleanly to raw source without crashing or leaving zoom open", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-mermaid-err-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { MermaidBlockView } = await loadComponents(dir);

  const brokenCode = "flowchart TD\n  A -->";
  const harness = createHarness(true, async () => {
    throw new Error("Syntax error in text\nmermaid version 11.17.2");
  });

  await harness.runner.sync({ code: brokenCode, isClosed: true, theme: "dark" });

  const state = harness.getState();
  assert.equal(state.phase, "error");
  assert.equal(state.svg, null);
  assert.equal(state.viewMode, "source");
  assert.equal(state.zoomOpen, false);
  assert.match(state.errorMessage ?? "", /Syntax error in text/);

  const zhHtml = renderToStaticMarkup(
    createElement(MermaidBlockView, {
      code: brokenCode,
      locale: "zh-CN",
      state,
      copied: false,
    }),
  );
  assert.match(zhHtml, /data-mermaid-phase="error"/);
  assert.match(zhHtml, /语法错误 · 已回退源码/);
  assert.match(zhHtml, /Syntax error in text/);
  assert.match(zhHtml, /flowchart TD/);
  assert.equal(zhHtml.includes('data-slot="mermaid-scroll-container"'), false);
  assert.equal(zhHtml.includes("pi-mermaid-svg"), false);
  assert.equal(zhHtml.includes('aria-label="放大查看"'), false);
  assert.match(zhHtml, /aria-label="复制源码"/);
});

test("Theme switch preserves prior SVG during render, stale results are discarded, zoom clamps, and non-mermaid stays CodeBlock", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-mermaid-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { MarkdownRenderer, MermaidBlockView } = await loadComponents(dir);

  // Stale async render race guard + theme switch SVG preservation.
  const resolvers: Array<{ theme: ResolvedTheme; resolve: (svg: string) => void }> = [];
  const harness = createHarness(true, (_code, theme) => {
    return new Promise<string>((resolveSvg) => {
      resolvers.push({ theme, resolve: resolveSvg });
    });
  });

  const p1 = harness.runner.sync({ code: "graph LR; A-->B", isClosed: true, theme: "light" });
  const p2 = harness.runner.sync({ code: "graph LR; A-->B", isClosed: true, theme: "dark" });

  // Resolve older light call AFTER newer dark call was started -> must be ignored.
  resolvers[0]!.resolve('<svg id="stale-light"></svg>');
  await p1;
  assert.equal(harness.getState().svg, null);
  assert.equal(harness.getState().phase, "rendering");

  resolvers[1]!.resolve('<svg id="fresh-dark" viewBox="0 0 100 50"></svg>');
  await p2;
  assert.equal(harness.getState().phase, "rendered");
  assert.equal(harness.getState().svg, '<svg id="fresh-dark" viewBox="0 0 100 50"></svg>');

  // Start another theme switch -> previous SVG stays visible while rendering (no flash).
  const p3 = harness.runner.sync({ code: "graph LR; A-->B", isClosed: true, theme: "light" });
  assert.equal(harness.getState().phase, "rendering");
  assert.equal(harness.getState().svg, '<svg id="fresh-dark" viewBox="0 0 100 50"></svg>');
  resolvers[2]!.resolve('<svg id="fresh-light" viewBox="0 0 100 50"></svg>');
  await p3;

  // View mode toggle diagram <-> source.
  harness.dispatch({ type: "set_view_mode", viewMode: "source" });
  const sourceHtml = renderToStaticMarkup(
    createElement(MermaidBlockView, {
      code: "graph LR; A-->B",
      locale: "en",
      state: harness.getState(),
      copied: false,
    }),
  );
  assert.equal(sourceHtml.includes('data-slot="mermaid-scroll-container"'), false);
  assert.equal(sourceHtml.includes("pi-mermaid-svg"), false);
  assert.match(sourceHtml, /graph LR; A--&gt;B/);
  assert.match(sourceHtml, /aria-label="Diagram"/);
  harness.dispatch({ type: "set_view_mode", viewMode: "diagram" });
  assert.equal(harness.getState().viewMode, "diagram");

  // Zoom controls clamp to [MERMAID_ZOOM_MIN, MERMAID_ZOOM_MAX].
  harness.dispatch({ type: "open_zoom" });
  assert.equal(harness.getState().zoomOpen, true);
  assert.equal(harness.getState().zoomMode, "fit");
  for (let i = 0; i < 20; i++) harness.dispatch({ type: "zoom_in" });
  assert.equal(harness.getState().zoomMode, "manual");
  assert.equal(harness.getState().zoomScale, MERMAID_ZOOM_MAX);
  for (let i = 0; i < 20; i++) harness.dispatch({ type: "zoom_out" });
  assert.equal(harness.getState().zoomScale, MERMAID_ZOOM_MIN);
  harness.dispatch({ type: "zoom_reset" });
  assert.equal(harness.getState().zoomMode, "manual");
  assert.equal(harness.getState().zoomScale, 1);
  harness.dispatch({ type: "zoom_fit" });
  assert.equal(harness.getState().zoomMode, "fit");
  harness.dispatch({ type: "close_zoom" });
  assert.equal(harness.getState().zoomOpen, false);

  // parseSvgDimensions supports viewBox and explicit width/height.
  assert.deepEqual(parseSvgDimensions('<svg viewBox="0 0 640 320"></svg>'), {
    width: 640,
    height: 320,
  });
  assert.deepEqual(parseSvgDimensions('<svg width="480px" height="200px"></svg>'), {
    width: 480,
    height: 200,
  });
  assert.equal(parseSvgDimensions("<svg></svg>"), null);

  // Non-mermaid fenced blocks keep normal CodeBlock output.
  const tsHtml = renderToStaticMarkup(
    createElement(MarkdownRenderer, { content: "```ts\nconst x = 1;\n```", locale: "en" }),
  );
  assert.equal(tsHtml.includes('data-slot="mermaid-block"'), false);
  assert.match(tsHtml, /language-ts/);
});

test("StrictMode mount-dispose-remount cycle renders cleanly, unclosed non-streaming omits Generating badge, and fit-to-manual zoom respects baseScale", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-mermaid-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { MarkdownRenderer } = await loadComponents(dir);

  // 1. StrictMode simulation: runner #1 starts render and is disposed on unmount;
  //    runner #2 is created on remount and must reach "rendered" cleanly.
  let state = createInitialMermaidState(true, false);
  const dispatch = (action: MermaidBlockAction) => {
    state = mermaidBlockReducer(state, action);
  };
  let resolveFirst!: (svg: string) => void;
  let calls = 0;
  const renderFn = (_code: string, _theme: ResolvedTheme) => {
    calls += 1;
    if (calls === 1) {
      return new Promise<string>((resolveSvg) => {
        resolveFirst = resolveSvg;
      });
    }
    return Promise.resolve('<svg id="remount-ok" viewBox="0 0 200 100"></svg>');
  };

  const runner1 = createMermaidLifecycleRunner(renderFn, dispatch);
  const p1 = runner1.sync({ code: "flowchart TD\n  A-->B", isClosed: true, theme: "light" });
  runner1.dispose();

  const runner2 = createMermaidLifecycleRunner(renderFn, dispatch);
  await runner2.sync({ code: "flowchart TD\n  A-->B", isClosed: true, theme: "light" });
  resolveFirst('<svg id="disposed-first"></svg>');
  await p1;

  assert.equal(calls, 2);
  assert.equal(state.phase, "rendered");
  assert.equal(state.svg, '<svg id="remount-ok" viewBox="0 0 200 100"></svg>');

  // 2. Non-streaming unclosed block renders static source without "Generating…".
  const unclosedMd = "```mermaid\nflowchart TD\n  A-->B";
  const staticUnclosedHtml = renderToStaticMarkup(
    createElement(MarkdownRenderer, { content: unclosedMd, locale: "en", streaming: false }),
  );
  assert.match(staticUnclosedHtml, /data-mermaid-phase="unclosed"/);
  assert.equal(/Generating…/.test(staticUnclosedHtml), false);
  assert.match(staticUnclosedHtml, /flowchart TD/);

  // Streaming → aborted/non-streaming transitions "streaming" → "unclosed" with 0 renders.
  let abortCalls = 0;
  const abortHarness = createHarness(false, async () => {
    abortCalls += 1;
    return "<svg></svg>";
  });
  await abortHarness.runner.sync({
    code: "flowchart TD\n  A-->B",
    isClosed: false,
    streaming: true,
    theme: "light",
  });
  assert.equal(abortHarness.getState().phase, "streaming");
  await abortHarness.runner.sync({
    code: "flowchart TD\n  A-->B",
    isClosed: false,
    streaming: false,
    theme: "light",
  });
  assert.equal(abortHarness.getState().phase, "unclosed");
  assert.equal(abortCalls, 0);

  // 3. Fit-to-manual zoom uses rendered fit baseScale so "-" never enlarges a wide diagram.
  assert.equal(MERMAID_ZOOM_MIN, 0.25);
  let zoomState: MermaidBlockState = {
    phase: "rendered",
    viewMode: "diagram",
    svg: '<svg viewBox="0 0 1000 300"></svg>',
    errorMessage: null,
    zoomOpen: true,
    zoomMode: "fit",
    zoomScale: 1,
  };
  const zoomOutFromFit = mermaidBlockReducer(zoomState, {
    type: "zoom_out",
    baseScale: 0.36,
  });
  assert.equal(zoomOutFromFit.zoomMode, "manual");
  assert.equal(zoomOutFromFit.zoomScale, 0.25);

  const zoomInFromFit = mermaidBlockReducer(zoomState, {
    type: "zoom_in",
    baseScale: 0.36,
  });
  assert.equal(zoomInFromFit.zoomMode, "manual");
  assert.equal(zoomInFromFit.zoomScale, 0.5);

  zoomState = mermaidBlockReducer(zoomInFromFit, { type: "zoom_out" });
  assert.equal(zoomState.zoomScale, 0.25);
  zoomState = mermaidBlockReducer(zoomState, { type: "zoom_out" });
  assert.equal(zoomState.zoomScale, MERMAID_ZOOM_MIN);
});
