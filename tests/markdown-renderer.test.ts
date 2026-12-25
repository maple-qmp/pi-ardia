import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildInstallCommand, isValidExtensionId } from "../src/sidepanel/lib/chrome.ts";
import {
  classifyMarkdownImageUrl,
  isSafeFaviconUrl,
} from "../src/sidepanel/lib/url-safety.ts";
import type { LocaleId } from "../src/shared/protocol.ts";

type ImageCardStatus = "idle" | "loaded" | "error";
type MarkdownRendererModule = {
  MarkdownRenderer: ComponentType<{ content: string; locale: LocaleId; streaming?: boolean }>;
  highlightCodeBlock: (code: string, language: string, streaming?: boolean) => string | null;
  RemoteImageCardView: ComponentType<{
    src?: string;
    alt?: string;
    locale: LocaleId;
    status: ImageCardStatus;
  }>;
  imageCardReducer: (
    state: ImageCardStatus,
    action: "load" | "error" | "reset",
  ) => ImageCardStatus;
};

async function loadMarkdownRenderer(tempDir: string): Promise<MarkdownRendererModule> {
  const outfile = join(tempDir, "markdown-renderer.mjs");
  await esbuild({
    entryPoints: [resolve("src/sidepanel/components/MarkdownRenderer.tsx")],
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    packages: "external",
    outfile,
    logLevel: "silent",
  });
  return (await import(pathToFileURL(outfile).href)) as MarkdownRendererModule;
}

test("MarkdownRenderer renders safe click-to-load placeholders for HTTPS, blocks HTTP inline, filters links, and escapes code HTML", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-md-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { MarkdownRenderer, highlightCodeBlock, RemoteImageCardView, imageCardReducer } =
    await loadMarkdownRenderer(dir);

  // Explicit language highlights during streaming; untagged blocks defer auto-detection until streaming ends.
  assert.equal(highlightCodeBlock("const x = 1;\n", "", true), null);
  assert.ok(highlightCodeBlock("const x = 1;\n", "", false)?.includes("hljs-"));
  assert.ok(highlightCodeBlock("const x = 1;\n", "ts", true)?.includes("hljs-"));

  const render = (content: string, locale: LocaleId = "en") =>
    renderToStaticMarkup(createElement(MarkdownRenderer, { content, locale }));

  // 1. HTTPS remote image defaults to zero-click safe placeholder (NO <img>, NO preload).
  const httpsUrl = "https://attacker.example/pixel?s=1";
  const remoteImgHtml = render(`![leak](${httpsUrl})`);
  assert.equal(remoteImgHtml.includes("<img"), false, "HTTPS image must not auto-render <img>");
  assert.equal(/preload/i.test(remoteImgHtml), false, "HTTPS image must not emit preload");
  assert.match(remoteImgHtml, /leak/);
  assert.match(remoteImgHtml, /attacker\.example/);
  assert.match(remoteImgHtml, /<button[^>]*>[\s\S]*Load image[\s\S]*<\/button>/);
  assert.match(remoteImgHtml, /<a[^>]*href="https:\/\/attacker\.example\/pixel\?s=1"/);
  assert.match(remoteImgHtml, /rel="noopener noreferrer"/);
  assert.match(remoteImgHtml, /target="_blank"/);

  // Clicking Load transitions idle → loaded and renders <img referrerPolicy="no-referrer" loading="lazy">.
  assert.equal(imageCardReducer("idle", "load"), "loaded");
  const loadedHtml = renderToStaticMarkup(
    createElement(RemoteImageCardView, {
      src: httpsUrl,
      alt: "leak",
      locale: "en",
      status: imageCardReducer("idle", "load"),
    }),
  );
  assert.match(loadedHtml, /<img[^>]*src="https:\/\/attacker\.example\/pixel\?s=1"/);
  assert.match(loadedHtml, /referrerPolicy="no-referrer"/i);
  assert.match(loadedHtml, /loading="lazy"/);

  // Error state shows failure notice, retry button, and external open link.
  assert.equal(imageCardReducer("loaded", "error"), "error");
  const errorHtml = renderToStaticMarkup(
    createElement(RemoteImageCardView, {
      src: httpsUrl,
      alt: "leak",
      locale: "en",
      status: imageCardReducer("loaded", "error"),
    }),
  );
  assert.equal(errorHtml.includes("<img"), false);
  assert.match(errorHtml, /Failed to load image/);
  assert.match(errorHtml, /Open in new tab/);
  assert.equal(imageCardReducer("error", "reset"), "idle");

  // 2. HTTP remote image cannot load inline under HTTPS-only CSP: link only, no <img>, no Load button.
  const httpImgHtml = render("![legacy](http://plain.example/pic.png)");
  assert.equal(httpImgHtml.includes("<img"), false);
  assert.equal(httpImgHtml.includes("<button"), false);
  assert.match(httpImgHtml, /plain\.example/);
  assert.match(httpImgHtml, /CSP/);
  assert.match(httpImgHtml, /<a[^>]*href="http:\/\/plain\.example\/pic\.png"/);
  assert.match(httpImgHtml, /Open in new tab/);

  // 3. Unsafe image schemes must render neither <img> nor <a>.
  const unsafeImgHtml = render(
    "![js](javascript:alert(1)) ![data](data:image/png;base64,AAAA) ![file](file:///etc/passwd)",
  );
  assert.equal(unsafeImgHtml.includes("<img"), false);
  assert.equal(unsafeImgHtml.includes("<a "), false);
  assert.match(unsafeImgHtml, /\[js\]/);
  assert.match(unsafeImgHtml, /\[data\]/);
  assert.match(unsafeImgHtml, /\[file\]/);

  // 4. Link protocol filtering: allow http(s), downgrade javascript:/data:.
  const linksHtml = render(
    "[ok-https](https://example.com/a) [ok-http](http://example.com/b) [bad-js](javascript:alert(1)) [bad-data](data:text/html,<script>alert(1)</script>)",
  );
  assert.match(linksHtml, /<a[^>]*href="https:\/\/example\.com\/a"/);
  assert.match(linksHtml, /<a[^>]*href="http:\/\/example\.com\/b"/);
  assert.equal(linksHtml.includes("javascript:"), false);
  assert.equal(linksHtml.includes("data:text/html"), false);
  assert.match(linksHtml, /<span[^>]*>bad-js<\/span>/);
  assert.match(linksHtml, /<span[^>]*>bad-data<\/span>/);

  // 5. Code highlighting escapes HTML tags for explicit languages and auto-detect.
  const payload = "<script>alert(1)</script><img src=x onerror=alert(1)>";
  const explicitHtml = render(`\`\`\`html\n${payload}\n\`\`\``);
  assert.equal(explicitHtml.includes("<script>"), false);
  assert.equal(explicitHtml.includes("<img"), false);
  assert.match(explicitHtml, /&lt;.*script.*&gt;/);

  const autoHtml = render(`\`\`\`\n${payload}\n\`\`\``);
  assert.equal(autoHtml.includes("<script>"), false);
  assert.equal(autoHtml.includes("<img"), false);
  assert.match(autoHtml, /&lt;.*script.*&gt;/);
});

test("url-safety helpers, buildInstallCommand, and manifest img-src CSP enforce safety boundaries", () => {
  assert.deepEqual(classifyMarkdownImageUrl("https://cdn.example/a.png"), {
    kind: "https",
    href: "https://cdn.example/a.png",
    host: "cdn.example",
  });
  assert.deepEqual(classifyMarkdownImageUrl("http://cdn.example/a.png"), {
    kind: "http",
    href: "http://cdn.example/a.png",
    host: "cdn.example",
  });
  assert.deepEqual(classifyMarkdownImageUrl("javascript:alert(1)"), { kind: "blocked" });
  assert.deepEqual(classifyMarkdownImageUrl("data:image/png;base64,AAAA"), {
    kind: "blocked",
  });

  assert.equal(isSafeFaviconUrl("https://example.com/favicon.ico"), true);
  assert.equal(isSafeFaviconUrl("data:image/png;base64,iVBORw0KGgo="), true);
  assert.equal(isSafeFaviconUrl("data:image/x-icon;base64,AAAA"), true);

  assert.equal(isSafeFaviconUrl("http://example.com/favicon.ico"), false);
  assert.equal(isSafeFaviconUrl("data:image/svg+xml;base64,PHN2Zz4="), false);
  assert.equal(isSafeFaviconUrl("data:image/svg+xml,<svg onload=alert(1)>"), false);
  assert.equal(isSafeFaviconUrl("javascript:alert(1)"), false);
  assert.equal(isSafeFaviconUrl("not a url"), false);

  const validId = "abcdefghijklmnopabcdefghijklmnop";
  assert.equal(isValidExtensionId(validId), true);
  assert.equal(
    buildInstallCommand(validId),
    `pnpm native-host:install --extension-id ${validId} --browser ardia`,
  );
  assert.equal(isValidExtensionId("ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP"), false);
  assert.equal(isValidExtensionId("short"), false);
  assert.equal(
    buildInstallCommand("abc; rm -rf /"),
    "pnpm native-host:install --extension-id <EXTENSION_ID> --browser ardia",
  );

  const manifest = JSON.parse(readFileSync(resolve("src/extension/manifest.json"), "utf8")) as {
    content_security_policy?: { extension_pages?: string };
  };
  assert.match(
    manifest.content_security_policy?.extension_pages ?? "",
    /\bimg-src 'self' data: https:;/,
  );
});
