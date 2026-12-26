# pi-ardia

Minimal standalone **Ardia / Chromium** side-panel extension for [`pi --mode rpc`](https://github.com/badlogic/pi-mono).

Built with **React 19 + TypeScript + Vite + Tailwind CSS + shadcn/ui** on top of a **Native Messaging thin launcher + loopback HTTP/WS data plane** (`127.0.0.1` only).

---

## Overview & Use Cases

`pi-ardia` brings the `pi` coding agent directly into your browser's side panel without embedding heavy runtimes or exposing network ports externally.

**Ideal for:**
- **In-browser research & Q&A**: Share the active tab's URL, title, and selected text with `pi` while browsing docs, issues, or code.
- **Multi-turn coding & tool workflows**: Run `pi` tool calls, inspect collapsible execution steps, render Mermaid diagrams, and branch or retry conversations from any message.
- **Local-first privacy**: All bridge traffic stays on `127.0.0.1` with per-launch bearer tokens, strict CSP rules, and zero-click remote image protection.

---

## Architecture

```text
Side Panel UI (React 19 / Vite)
   │  chrome.runtime Port (page context) + WebSocket (127.0.0.1)
   ▼
Extension Service Worker (MV3)
   │  chrome.runtime.connectNative("com.pi_ardia.launcher")
   ▼
Native Messaging Host (src/native-host/host.mjs)
   │  4-byte LE stdio framing → ensures bridge is running & returns wsUrl
   ▼
Loopback Bridge (src/bridge/bridge.cjs)
   │  127.0.0.1 HTTP/WS + PersistentSession TTL/LRU + pi --mode rpc
   ▼
pi CLI (--mode rpc)
```

---

## Features

- **Per-Tab Side Panel & Quick Toggle**: Clicking the extension action icon toggles the side panel on the current tab; newly opened tabs keep the panel disabled by default.
- **Header & Session Controls**:
  - Searchable session switcher dropdown with quick **New Session** button and `Ctrl+N` keyboard shortcut (disabled when already in an empty session).
  - Two-step delete confirmation for sessions.
  - Theme switcher (`system` / `light` / `dark`) and bilingual UI (`zh-CN` / `en`).
- **Rich Chat & Execution Traces**:
  - Streaming assistant responses with Markdown, GFM, syntax highlighting (`highlight.js`), and one-click code copy.
  - Lazy MV3-safe **Mermaid** diagram rendering with an interactive zoom modal (`MermaidBlock`).
  - Collapsible **Turn Execution Groups** (`TurnExecutionGroup`) that aggregate multi-step tool calls and thinking traces, collapsing automatically once settled.
  - Collapsible thinking traces (`ThinkingBlock`), tool call summary cards (`ToolCallCard`), and interactive extension UI cards (`ExtensionInteractionCard`).
  - **Scroll Anchor Rail** (`ScrollAnchorRail`) for jumping across turns in long conversations.
- **Unified Floating Composer**:
  - Active page sharing bar (favicon + truncated title + one-click `×` disable and compact restore pill) with dashed selection quote preview when text is selected.
  - Slash command menu (`/new`, `/compact`, `/reload`, plus RPC extension, prompt, and `/skill:*` commands); expanded `/skill:*` blocks collapse cleanly in user message bubbles.
  - `#` session referencing to quote context from other sessions.
  - Searchable model selector, thinking level selector (auto-clamped on model switch), and streaming controls (`steer`, `followUp`, and `Escape` abort).
  - **Zero 1,500ms hard wait**: Composer unlocks at `0ms` once session state and history finish loading.
- **Session Branching & Message Actions**:
  - Copy, edit-from-here (branching), retry, and fork-to-new-session actions directly from messages.
- **Resilient Lifecycle**:
  - Native Messaging auto-launch progress with copyable install command on failure (no infinite retry loops).
  - `PersistentSession` reconnect via `?client=browser`, takeover notification on close code `4001`, and paused auto-reconnect with manual **Restart** on close code `4002`.

---

## Requirements

- **Node.js**: `>= 22.6.0`
- **pnpm**: Package manager for installing dependencies and running scripts
- **`pi` CLI**: Installed and accessible on `PATH` (or in standard user bin directories such as `~/.local/bin`, `~/.npm-global/bin`, `/opt/homebrew/bin`, `/usr/local/bin`) with your model provider configured
- **Browser**: Ardia or any Chromium-based browser (`minimum_chrome_version: 116`) supporting MV3 `sidePanel` and `nativeMessaging`

---

## Installation & Setup

### 1. Clone, Install & Build

```bash
git clone <YOUR_REPO_URL>
cd pi-ardia
pnpm install
pnpm package:ext
```

Build outputs:
- Unpacked MV3 extension: **`dist/ext/`**
- Native Messaging host & bridge bundles: **`dist/native-host/`**

### 2. Load the Unpacked Extension

1. Open your browser's extensions page (e.g., `chrome://extensions` or Ardia Extensions).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select **`dist/ext/`**.
4. Copy the generated **Extension ID** (32 characters in `[a-p]`).

### 3. Install the Native Messaging Host

Register `com.pi_ardia.launcher` using the Extension ID copied above:

```bash
pnpm native-host:install -- --extension-id <EXTENSION_ID> --browser ardia
```

#### Supported `--browser` Targets

`ardia` (default), `chrome`, `chromium`, `brave`, `edge`, `arc`, or `all`.

Example for Google Chrome:

```bash
pnpm native-host:install -- --extension-id <EXTENSION_ID> --browser chrome
```

#### Manifest & State Locations

- **State & wrapper directory** (default): `~/.pi/pi-ardia/` (`native-host/pi-ardia-native-host.mjs` or `.cmd`, and `native-host.json`)
- **macOS manifest**: `~/Library/Application Support/com.ardia.browser/Chromium/NativeMessagingHosts/com.pi_ardia.launcher.json` (or the corresponding browser's `NativeMessagingHosts/` directory)
- **Linux manifest**: `${XDG_CONFIG_HOME:-~/.config}/ardia/NativeMessagingHosts/com.pi_ardia.launcher.json` (or the corresponding browser's config directory)
- **Windows manifest**: `%LOCALAPPDATA%\pi-ardia\NativeMessagingHosts\<browser>\com.pi_ardia.launcher.json`

#### Useful Installer Flags

- `--pi <path>`: Explicitly specify the `pi` executable path if it is not in standard locations.
- `--node <path>`: Explicitly specify the Node.js executable path.
- `--port <number>`: Override the default bridge port (`7362`).
- `--idle-timeout <seconds>`: Set bridge idle shutdown timeout (`0` disables idle shutdown).
- `--dry-run`: Preview generated paths and configuration without writing files.

### 4. Verify the Native Host

```bash
pnpm run smoke:native-host
```

### Uninstall Native Messaging Host

```bash
pnpm native-host:uninstall -- --browser ardia
```

Then remove the unpacked extension from your browser's extensions page if desired.

---

## Usage

1. Click the **`pi-ardia`** icon in the browser toolbar to open the side panel for the active tab (clicking again closes it on that tab).
2. **Share page context**: By default, the composer shares the active tab's URL, title, and any selected text (sent only when changed and deduplicated across turns). Click `×` on the page bar to disable sharing, or click the restore pill to re-enable it.
3. **Send prompts & slash commands**: Type `/` to browse slash commands (`/new`, `/compact`, `/reload`, and `pi` skills/extension commands). Use `#` to reference previous sessions.
4. **Steer or interrupt**: While `pi` is streaming, queue follow-up messages (`steer` / `followUp`) or press `Escape` to abort.
5. **New session**: Click the `+` button in the header or press `Ctrl+N`.

### Default Workspace Directory

- Default and new browser sessions start in the neutral workspace **`~/.pi/pi-ardia/workspace`** (auto-created with `0700` permissions when the bridge starts or creates a new session) instead of `~`.
- Existing sessions with a recorded `cwd` keep their original working directory; sessions without a recorded `cwd` fall back to the default workspace.
- Override precedence: `PI_ARDIA_WORKSPACE_DIR` > `<PI_ARDIA_NATIVE_STATE_DIR>/workspace` > `~/.pi/pi-ardia/workspace`.

---

## Development, Build & Project Structure

### Commands

| Command | Description |
| --- | --- |
| `pnpm dev:sidepanel` | Start Vite dev server for the Side Panel UI |
| `pnpm typecheck` | Run TypeScript typechecking (`tsconfig.json` & `tsconfig.sidepanel.json`) |
| `pnpm test` | Run unit and integration tests (`node --test "tests/**/*.test.ts"`) |
| `pnpm build` / `pnpm build:ext` | Build `dist/ext/` and `dist/native-host/` |
| `pnpm package:ext` | Build and run artifact/CSP verification (`tools/build-ext.mjs --verify`) |
| `pnpm run smoke:native-host` | Run end-to-end stdio smoke test for the Native Messaging host |
| `pnpm native-host:install` | Install Native Messaging host manifest & wrapper |
| `pnpm native-host:uninstall` | Uninstall Native Messaging host manifest & wrapper |

### Directory Layout

- `src/sidepanel/` — React 19 + Tailwind CSS + shadcn/ui Side Panel frontend (`components/`, `hooks/`, `lib/`, `styles/`).
- `src/extension/` — MV3 `manifest.json`, `sidepanel.html`, `service-worker.ts`, `content-script.ts`, `native-launcher.ts`, `_locales/`, `icons/`.
- `src/bridge/` — Loopback HTTP/WS bridge (`127.0.0.1`), `pi --mode rpc` process manager, session store, and `PersistentSession` TTL/LRU management.
- `src/native-host/` — 4-byte LE Native Messaging framing (1 MiB cap) and thin launcher.
- `src/shared/` — Shared protocol contracts, `BrowserContextEngine`, URL safety, skill block parser, and path helpers.
- `tools/` — `build-ext.mjs`, `install-native-host.mjs`, and `smoke-native-host.mjs`.
- `tests/` — Unit and end-to-end tests covering bridge security, native host, context engine, Mermaid/Markdown rendering, session branching, and side panel state/UI.

### Environment Variables

| Variable | Purpose |
| --- | --- |
| `PI_ARDIA_WORKSPACE_DIR` | Override default workspace directory for browser sessions |
| `PI_ARDIA_NATIVE_STATE_DIR` | Override `~/.pi/pi-ardia` state directory |
| `PI_ARDIA_SESSION_DIR` | Override session storage directory |
| `PI_ARDIA_PI_PATH` | Override `pi` binary path used by the native launcher |
| `PI_ARDIA_NODE_PATH` | Override `node` binary path used by the native launcher |
| `PI_ARDIA_DEFAULT_PORT` | Override default bridge port (`7362`) |
| `PI_ARDIA_IDLE_TIMEOUT` | Override bridge idle timeout in seconds |

---

## Security & CSP Boundaries

- Extension pages enforce `script-src 'self'; object-src 'self'; img-src 'self' data: https:; connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*`.
- `img-src` allows `https:` and `data:` solely for active-tab favicons in `Composer` (validated with `new URL()`, rejecting `http:` and `data:image/svg+xml`, rendered with `referrerPolicy="no-referrer"`).
- `MarkdownRenderer` never auto-loads remote `<img>` elements from assistant output to prevent zero-click remote image exfiltration. `https:` images render as a safe placeholder card (alt text + domain) until the user clicks **Load image**, at which point a single `<img referrerpolicy="no-referrer" loading="lazy">` is rendered (with error fallback + external link). `http:` images are blocked from inline loading under the HTTPS-only CSP and expose an **Open in new tab** link with an explanation; all other schemes degrade to plain placeholder text.
- Browser context (`pi-ardia-browser-context`) and quoted session blocks (`pi-ardia-session-context`) sanitize URLs (stripping basic auth and sensitive query/hash parameters) and escape delimiter tags.
- `PI_ARDIA_BRIDGE_TOKEN` is stripped from child `pi` process environments, and WebSocket upgrades validate loopback `Origin` and bearer tokens.

---

## Troubleshooting

- **Native Messaging host not found / connection failed**:
  - Verify you ran `pnpm native-host:install -- --extension-id <EXTENSION_ID> --browser <target>` with the exact 32-character Extension ID shown on your browser's extensions page.
  - Re-run `pnpm run smoke:native-host` to confirm the wrapper and Node.js entrypoint work in a minimal `PATH`.
- **`pi` CLI not found**:
  - Browsers launch Native Messaging hosts with a minimal `PATH`. Re-run the installer with `--pi "$(which pi)"` or set `PI_ARDIA_PI_PATH`.
- **Disconnected with close code `4001` or `4002`**:
  - `4001`: Another client/tab took over the active connection.
  - `4002`: Auto-reconnect paused due to bridge/process termination; click **Restart** in the side panel to relaunch.
- **Page context is missing**:
  - Restricted browser pages (e.g., `chrome://`, extension pages, or browser settings) do not allow content-script injection.

---

## Contributing

Contributions are welcome!

1. Fork the repository and create a feature branch (`git checkout -b feat/your-feature`).
2. Make your changes and ensure checks pass:
   ```bash
   pnpm typecheck
   pnpm test
   pnpm package:ext
   ```
3. Open a pull request with a clear description of the change and test coverage.

---

## License

Licensed under the [MIT License](./LICENSE).
