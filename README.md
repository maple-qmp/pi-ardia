# pi-ardia

Minimal standalone Ardia / Chromium side-panel extension for `pi --mode rpc`.

Built with **React 19 + TypeScript + Vite + Tailwind CSS + shadcn/ui** on top of a **Native Messaging thin launcher + loopback HTTP/WS data plane** (`127.0.0.1` only).

## Features

- **Header**: Session switcher dropdown (with quick New Session button, disabled when already in an empty session), theme switcher (`system` / `light` / `dark`), and bilingual switcher (`zh-CN` / `en`).
- **Chat**: Clean empty welcome view, streaming assistant messages with Markdown + syntax highlighting + one-click code copy, collapsible tool call summary cards, optional collapsible thinking traces, and user message bubbles with context tags stripped.
- **Unified floating composer**: Active page sharing bar (favicon + truncated title + one-click `×` disable and compact restore trigger), dashed selection quote preview row (visible only when sharing is enabled and text is selected), searchable model selector, thinking level selector (auto-clamped on model switch), and send/stop button.
- **Zero 1,500ms hard wait**: Composer unlocks at `0ms` once session state and history finish loading.
- **Resilient lifecycle**: Native Messaging auto-launch progress, copyable install command (`--browser ardia`) without infinite retries on failure, `PersistentSession` reconnect via `?client=browser`, and paused auto-reconnect with manual **Restart** on close code `4002`.

## Directory Layout

- `src/sidepanel/` — React + Tailwind + shadcn/ui Side Panel frontend (`lib/`, `hooks/`, `components/`, `styles/`).
- `src/extension/` — MV3 `manifest.json`, `sidepanel.html`, `service-worker.ts`, `content-script.ts`, `native-launcher.ts`.
- `src/bridge/` — Loopback HTTP/WS bridge, `pi --mode rpc` process manager, session store, and `PersistentSession` TTL/LRU management.
- `src/native-host/` — 4-byte LE Native Messaging framing (1 MiB cap) and thin launcher.
- `src/shared/` — Shared protocol contracts, `buildBrowserWsUrl`, and lightweight `BrowserContextEngine`.
- `tools/` — `build-ext.mjs`, `install-native-host.mjs`, and `smoke-native-host.mjs`.
- `tests/` — Unit and end-to-end tests covering bridge, native host, context engine, extension dedup, and side panel client/state.

## Build

```bash
pnpm install
pnpm build:ext      # builds dist/ext/ and dist/native-host/
pnpm package:ext    # builds and runs artifact/CSP verification
```

Build outputs:
- Unpacked MV3 extension: **`dist/ext/`**
- Native Messaging host & bridge bundles: **`dist/native-host/`**

## Load in Ardia

1. Run `pnpm package:ext`.
2. Open Ardia's extensions page (`chrome://extensions` or Ardia Extensions).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select **`dist/ext/`**.
5. Copy the generated **Extension ID** (32 characters in `[a-p]`).

## Install Native Messaging Host

Register `com.pi_ardia.launcher` for Ardia using the extension ID copied above:

```bash
pnpm native-host:install --extension-id <EXTENSION_ID> --browser ardia
```

On macOS this installs the manifest under:
`~/Library/Application Support/com.ardia.browser/Chromium/NativeMessagingHosts/com.pi_ardia.launcher.json`
and writes the wrapper/config under `~/.pi/pi-ardia/`.

## Uninstall Native Messaging Host

```bash
pnpm native-host:uninstall --browser ardia
```

Then remove the unpacked extension from Ardia's extensions page if desired.

## Default Workspace Directory

- Default and new browser sessions start in the neutral workspace **`~/.pi/pi-ardia/workspace`** (auto-created with `0700` permissions when the bridge starts or creates a new session) instead of `~`.
- Existing sessions with a recorded `cwd` keep their original working directory; sessions without a recorded `cwd` fall back to the default workspace.
- Override precedence: `PI_ARDIA_WORKSPACE_DIR` > `<PI_ARDIA_NATIVE_STATE_DIR>/workspace` > `~/.pi/pi-ardia/workspace`.

## Security & CSP Boundaries

- Extension pages enforce `script-src 'self'; object-src 'self'; img-src 'self' data: https:; connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*`.
- `img-src` allows `https:` and `data:` solely for active-tab favicons in `Composer` (validated with `new URL()`, rejecting `http:` and `data:image/svg+xml`, rendered with `referrerPolicy="no-referrer"`).
- `MarkdownRenderer` never auto-loads remote `<img>` elements from assistant output to prevent zero-click remote image exfiltration. `https:` images render as a safe placeholder card (alt text + domain) until the user clicks **Load image**, at which point a single `<img referrerpolicy="no-referrer" loading="lazy">` is rendered (with error fallback + external link). `http:` images are blocked from inline loading under the HTTPS-only CSP and expose an **Open in new tab** link with an explanation; all other schemes degrade to plain placeholder text.

## Verification Commands

```bash
pnpm typecheck
pnpm test
pnpm build:ext
pnpm package:ext
pnpm run smoke:native-host
```
