#!/usr/bin/env node
// Builds the MV3 Side Panel frontend (Vite → dist/ext/), background/content
// scripts (esbuild → dist/ext/), and Native Messaging host + loopback bridge
// (esbuild → dist/native-host/).

import assert from "node:assert/strict";
import { build as esbuild } from "esbuild";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { build as viteBuild } from "vite";

const extOut = "dist/ext";
const hostOut = "dist/native-host";
const verify = process.argv.includes("--verify");

rmSync(extOut, { recursive: true, force: true });
rmSync(hostOut, { recursive: true, force: true });
mkdirSync(extOut, { recursive: true });
mkdirSync(hostOut, { recursive: true });

await viteBuild({
  configFile: resolve("vite.config.ts"),
  logLevel: "info",
});

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const manifest = JSON.parse(readFileSync("src/extension/manifest.json", "utf8"));
manifest.version = pkg.version;
writeFileSync(`${extOut}/manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

cpSync("src/extension/_locales", `${extOut}/_locales`, { recursive: true });
cpSync("src/extension/icons", `${extOut}/icons`, { recursive: true });

await Promise.all([
  esbuild({
    entryPoints: ["src/extension/service-worker.ts"],
    bundle: true,
    platform: "browser",
    format: "iife",
    outfile: `${extOut}/service-worker.js`,
    logLevel: "info",
  }),
  esbuild({
    entryPoints: ["src/extension/content-script.ts"],
    bundle: true,
    platform: "browser",
    format: "iife",
    outfile: `${extOut}/content-script.js`,
    logLevel: "info",
  }),
  esbuild({
    entryPoints: ["src/native-host/native-host.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: `${hostOut}/host.mjs`,
    logLevel: "info",
  }),
  esbuild({
    entryPoints: ["src/bridge/index.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["bufferutil", "utf-8-validate"],
    outfile: `${hostOut}/bridge.cjs`,
    logLevel: "info",
  }),
]);

function verifyArtifacts() {
  const requiredFiles = [
    `${extOut}/manifest.json`,
    `${extOut}/sidepanel.html`,
    `${extOut}/service-worker.js`,
    `${extOut}/content-script.js`,
    `${extOut}/_locales/en/messages.json`,
    `${extOut}/_locales/zh_CN/messages.json`,
    `${extOut}/icons/icon-16.png`,
    `${extOut}/icons/icon-32.png`,
    `${extOut}/icons/icon-48.png`,
    `${extOut}/icons/icon-128.png`,
    `${hostOut}/host.mjs`,
    `${hostOut}/bridge.cjs`,
  ];
  for (const file of requiredFiles) {
    assert.ok(existsSync(file), `Missing required build artifact: ${file}`);
  }

  const assetsDir = `${extOut}/assets`;
  assert.ok(existsSync(assetsDir), `Missing assets directory: ${assetsDir}`);
  const assets = readdirSync(assetsDir);
  const jsAssets = assets.filter((name) => name.endsWith(".js"));
  assert.ok(
    jsAssets.length >= 2,
    `Expected lazy code-split .js chunks under ${assetsDir} (found ${jsAssets.length})`,
  );
  assert.ok(
    assets.some((name) => name.endsWith(".css")),
    `Expected at least one .css bundle under ${assetsDir}`,
  );
  const cssFile = assets.find((name) => name.endsWith(".css"));
  const cssContent = readFileSync(`${assetsDir}/${cssFile}`, "utf8");
  assert.ok(
    cssContent.includes(".flex") && cssContent.includes(".rounded-2xl"),
    `Tailwind utilities missing from ${assetsDir}/${cssFile} — check @source scanning.`,
  );

  const builtManifest = JSON.parse(readFileSync(`${extOut}/manifest.json`, "utf8"));
  assert.equal(builtManifest.side_panel?.default_path, "sidepanel.html");
  assert.equal(builtManifest.background?.service_worker, "service-worker.js");
  assert.ok(
    builtManifest.content_security_policy?.extension_pages?.includes(
      "img-src 'self' data: https:",
    ),
    "Missing hardened img-src CSP directive in built manifest.json",
  );

  const html = readFileSync(`${extOut}/sidepanel.html`, "utf8");
  const scriptTagRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptTagRe)) {
    const body = (match[2] ?? "").trim();
    assert.equal(
      body.length,
      0,
      `MV3 CSP violation: inline <script> body detected in ${extOut}/sidepanel.html`,
    );
  }
  assert.equal(
    /mermaid/i.test(html),
    false,
    `Expected ${extOut}/sidepanel.html not to statically load or preload Mermaid chunks`,
  );
  for (const cdnHost of ["cdn.jsdelivr.net", "unpkg.com", "cdnjs.cloudflare.com"]) {
    assert.equal(
      html.includes(cdnHost),
      false,
      `Forbidden external CDN reference (${cdnHost}) in ${extOut}/sidepanel.html`,
    );
  }
}

verifyArtifacts();

console.log(
  `✓ Built${verify ? " & verified" : ""} pi-ardia extension → ${extOut}/ and native host → ${hostOut}/`,
);
