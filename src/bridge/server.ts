// Minimal loopback-only HTTP/WS bridge for pi-ardia.
// Features POLA-118 optimizations:
// - Short-TTL PersistentSession + max-detached LRU eviction + WS ping/pong heartbeat
//   for local `?client=browser` connections.
// - Graceful shutdown sending WS close code 4002 (`bridge_stopped`).
// - Default PI_WEBVIEW_AUTO_INSTALL=0 for spawned `pi` processes.
// - `startup-info-<pid>.json` cleanup via PiProcess.dispose().

import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  BRIDGE_CLOSE_CODE_STOPPED,
  BRIDGE_CLOSE_CODE_TAKEN_OVER,
  BRIDGE_CLOSE_REASON_STOPPED,
  BRIDGE_PRODUCT,
  BRIDGE_PROTOCOL_VERSION,
  type Frame,
  type IdeRequest,
  type IdeResponse,
  type RpcEvent,
} from "../shared/protocol.ts";
import { compactHistoryResponse } from "../shared/agent-stop.ts";
import { samePath } from "../shared/paths.ts";
import { LOOPBACK_IP, isLoopbackAddress } from "./bind.ts";
import {
  ConfigStore,
  buildArdiaEnvironmentPrompt,
  ensureWorkspaceDir,
  readThinkingSettings,
  resolveDefaultWorkspaceDir,
} from "./config.ts";
import { clearLock } from "./lock.ts";
import {
  DEFAULT_LOCAL_PERSISTENT_IDLE_MS,
  DEFAULT_MAX_DETACHED_SESSIONS,
  DEFAULT_WS_HEARTBEAT_MS,
  PersistentSession,
  evictOverflowDetachedChannels,
} from "./persistent-session.ts";
import { ModelConfigFallback } from "./pi-config-errors.ts";
import { PiProcess } from "./pi-process.ts";
import { shouldRestartPiForNewSession } from "./rpc-recovery.ts";
import {
  DEFAULT_SESSION_INFO_CACHE_LIMIT,
  assertSessionPathWithinRoot,
  branchSessionInPlace,
  createBranchedSessionFile,
  defaultSessionDir,
  deleteSessionFile,
  getSessionInfo,
  listSessions,
  readSessionModel,
  readSessionSummary,
  renameSessionFile,
  sessionModelArgs,
  sessionPathForId,
} from "./sessions.ts";
import { resolvePi } from "./spawn.ts";
import { readStartupInfo } from "./startup-info.ts";

class ExtensionUiState {
  private readonly state = new Map<string, RpcEvent>();

  record(event: RpcEvent): void {
    if (event.type !== "extension_ui_request") return;
    const key =
      event.method === "setStatus" && typeof event.statusKey === "string"
        ? `status:${event.statusKey}`
        : event.method === "setWidget" && typeof event.widgetKey === "string"
          ? `widget:${event.widgetKey}`
          : event.method === "setTitle" || event.method === "set_editor_text"
            ? event.method
            : null;
    if (key) this.state.set(key, { ...event });
  }

  clear(): void {
    this.state.clear();
  }

  events(): RpcEvent[] {
    return Array.from(this.state.values(), (event) => ({ ...event }));
  }

  statuses(): Array<{ statusKey: string; statusText: string }> {
    return this.events()
      .filter((event) => event.method === "setStatus")
      .map((event) => ({
        statusKey: event.statusKey as string,
        statusText: typeof event.statusText === "string" ? event.statusText : "",
      }));
  }
}

export interface BridgeOptions {
  debug: boolean;
  serve: string | null;
  port: number | null;
  token: string | null;
  piCommand: string;
  piArgs: string[];
  idleTimeoutMs: number;
  persistentTtlMs: number;
  maxDetached: number;
  heartbeatMs: number;
  startupInfoDir?: string;
  sessionDir?: string;
  workspaceDir?: string;
}

export interface BridgeHandle {
  readonly port: number;
  readonly token: string;
  readonly wsUrl: string;
  shutdown: (code?: number) => Promise<void>;
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function parseRequiredNumber(
  flag: string,
  raw: string | undefined,
  opts: { integer?: boolean; min?: number; max?: number } = {},
): number {
  if (raw === undefined || raw.trim() === "") {
    throw new Error(`Missing numeric value for ${flag}`);
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid numeric value for ${flag}: ${raw}`);
  }
  if (opts.integer && !Number.isInteger(parsed)) {
    throw new Error(`Expected integer value for ${flag}: ${raw}`);
  }
  if (opts.min !== undefined && parsed < opts.min) {
    throw new Error(`Value for ${flag} must be >= ${opts.min}: ${raw}`);
  }
  if (opts.max !== undefined && parsed > opts.max) {
    throw new Error(`Value for ${flag} must be <= ${opts.max}: ${raw}`);
  }
  return parsed;
}

function tokensEqual(provided: string | null, expected: string): boolean {
  if (typeof provided !== "string" || provided.length === 0) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

const LOOPBACK_HOST_HEADER_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) return true;
  return LOOPBACK_HOST_HEADER_RE.test(hostHeader.trim());
}

function isAllowedWsOrigin(
  origin: string | undefined,
  servePort: number | null,
): boolean {
  if (!origin) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol === "chrome-extension:" && parsed.hostname.length > 0) {
    return true;
  }
  if (
    servePort !== null &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
    parsed.port === String(servePort)
  ) {
    return true;
  }
  return false;
}

const ALLOWED_SESSION_ERROR_MESSAGES = new Set([
  "invalid session path",
  "session path outside allowed directory",
  "session not found",
  "invalid session file",
  "invalid entry id",
  "entry not found",
  "SESSION_TAIL_CHANGED",
  "empty session name",
]);

function sanitizeSessionError(err: unknown, prefix: string): string {
  const raw = err instanceof Error ? err.message : "";
  if (ALLOWED_SESSION_ERROR_MESSAGES.has(raw)) {
    return `${prefix}: ${raw}`;
  }
  return prefix;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function parseBridgeArgs(argv: string[]): BridgeOptions {
  const opts: BridgeOptions = {
    debug: false,
    serve: null,
    port: null,
    token: process.env.PI_ARDIA_BRIDGE_TOKEN?.trim() || null,
    piCommand: "pi",
    piArgs: [],
    idleTimeoutMs: 60_000,
    persistentTtlMs: parsePositiveIntEnv(
      process.env.PI_ARDIA_PERSISTENT_TTL_MS,
      DEFAULT_LOCAL_PERSISTENT_IDLE_MS,
    ),
    maxDetached: parsePositiveIntEnv(
      process.env.PI_ARDIA_MAX_DETACHED,
      DEFAULT_MAX_DETACHED_SESSIONS,
    ),
    heartbeatMs: parsePositiveIntEnv(
      process.env.PI_ARDIA_HEARTBEAT_MS,
      DEFAULT_WS_HEARTBEAT_MS,
    ),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--debug":
        opts.debug = true;
        break;
      case "--serve":
        opts.serve = argv[++i] ?? null;
        break;
      case "--port":
        opts.port = parseRequiredNumber("--port", argv[++i], {
          integer: true,
          min: 0,
          max: 65535,
        });
        break;
      case "--token":
        opts.token = argv[++i] ?? null;
        break;
      case "--pi":
        opts.piCommand = argv[++i] ?? "pi";
        break;
      case "--no-extensions":
      case "--no-mcp":
        opts.piArgs.push(arg);
        break;
      case "--no-idle":
        opts.idleTimeoutMs = 0;
        break;
      case "--idle-timeout":
        opts.idleTimeoutMs = parseRequiredNumber("--idle-timeout", argv[++i], { min: 0 }) * 1000;
        break;
      case "--persistent-ttl":
        opts.persistentTtlMs = parseRequiredNumber("--persistent-ttl", argv[++i], { min: 0 });
        break;
      case "--max-detached":
        opts.maxDetached = parseRequiredNumber("--max-detached", argv[++i], {
          integer: true,
          min: 0,
        });
        break;
      case "--heartbeat-ms":
        opts.heartbeatMs = parseRequiredNumber("--heartbeat-ms", argv[++i], {
          integer: true,
          min: 0,
        });
        break;
      case "--startup-info-dir":
        opts.startupInfoDir = argv[++i] ?? undefined;
        break;
      default:
        throw new Error(`Unknown bridge argument: ${arg}`);
    }
  }
  return opts;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveStatic(root: string, req: IncomingMessage, res: ServerResponse): void {
  let pathname: string;
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end("bad request");
    return;
  }
  if (pathname === "/") pathname = "/index.html";
  if (pathname.includes("\0")) {
    res.writeHead(400).end("bad request");
    return;
  }
  const resolvedRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const filePath = resolve(resolvedRoot, "." + pathname);
  if (!isWithinRoot(resolvedRoot, filePath)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404).end("not found");
    return;
  }
  let realFile: string;
  try {
    realFile = realpathSync(filePath);
  } catch {
    res.writeHead(404).end("not found");
    return;
  }
  if (!isWithinRoot(resolvedRoot, realFile)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  res.writeHead(200, {
    "Content-Type": MIME[extname(realFile)] ?? "application/octet-stream",
  });
  createReadStream(realFile).pipe(res);
}

function packageVersion(): string | null {
  let dir = dirname(process.argv[1] ?? process.cwd());
  for (let i = 0; i < 4; i++) {
    try {
      const json = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")) as {
        version?: unknown;
      };
      if (typeof json.version === "string") return json.version;
    } catch {
      // Keep climbing.
    }
    dir = dirname(dir);
  }
  return null;
}

type Intent =
  | { kind: "default"; workspaceDir: string }
  | { kind: "new"; workspaceDir: string }
  | { kind: "session"; sessionPath: string; sessionId?: string }
  | { kind: "invalid-session"; sessionId: string };

function parseIntent(url: URL, sessionDir: string, defaultWorkspaceDir: string): Intent {
  const sessionId = url.searchParams.get("sessionId");
  if (sessionId) {
    const sessionPath = sessionPathForId(sessionId, sessionDir);
    return sessionPath
      ? { kind: "session", sessionPath, sessionId }
      : { kind: "invalid-session", sessionId };
  }
  const legacySessionPath = url.searchParams.get("session");
  if (legacySessionPath) {
    try {
      const safePath = assertSessionPathWithinRoot(legacySessionPath, sessionDir);
      return { kind: "session", sessionPath: safePath };
    } catch {
      return { kind: "invalid-session", sessionId: legacySessionPath };
    }
  }
  if (url.searchParams.get("new") === "1") {
    return { kind: "new", workspaceDir: defaultWorkspaceDir };
  }
  return { kind: "default", workspaceDir: defaultWorkspaceDir };
}

interface Channel {
  matches: (sessionId: string | null, path?: string) => boolean;
  readonly detached: boolean;
  readonly detachedSince: number | null;
  readonly busy: boolean;
  attach: (ws: WebSocket) => void;
  dispose: () => void;
}

export async function startBridge(
  options: BridgeOptions,
  runtime?: { exitOnShutdown?: boolean },
): Promise<BridgeHandle> {
  const log = options.debug ? (msg: string) => console.error(`[bridge] ${msg}`) : () => {};
  const pi = resolvePi(
    process.platform,
    options.piCommand !== "pi" ? options.piCommand : undefined,
  );
  if (!pi.found) {
    throw new Error(
      `Command '${pi.command}' not found. Install pi or pass --pi <path>.`,
    );
  }
  const piCommand = pi.path ?? options.piCommand;
  const token = options.token ?? randomBytes(16).toString("hex");
  const sessionDir = options.sessionDir ?? defaultSessionDir();
  const getDefaultWorkspaceDir = (): string =>
    options.workspaceDir ?? resolveDefaultWorkspaceDir();
  const ensureDefaultWorkspace = (): string =>
    ensureWorkspaceDir(getDefaultWorkspaceDir());
  ensureDefaultWorkspace();
  const configStore = new ConfigStore();
  let port = options.port ?? 0;
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;

  const wss = new WebSocketServer({ noServer: true });
  const channels = new Set<Channel>();
  let activeConnections = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  let stderrWindowStart = 0;
  let stderrCount = 0;
  const stderrAllowed = (): boolean => {
    const now = Date.now();
    if (now - stderrWindowStart > 5000) {
      stderrWindowStart = now;
      stderrCount = 0;
    }
    return stderrCount++ < 25;
  };

  const handleHttp = (req: IncomingMessage, res: ServerResponse): void => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      res.writeHead(403).end("forbidden");
      return;
    }
    if (!isLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403).end("forbidden");
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      res.writeHead(400).end("bad request");
      return;
    }
    if (url.pathname === "/health") {
      if (tokensEqual(url.searchParams.get("token"), token)) {
        res.writeHead(200).end("ok");
      } else {
        res.writeHead(401).end("unauthorized");
      }
      return;
    }
    if (url.pathname === "/bridge-config.json") {
      if (!tokensEqual(url.searchParams.get("token"), token)) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          product: BRIDGE_PRODUCT,
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          wsUrl: `ws://${LOOPBACK_IP}:${port}?token=${token}`,
        }),
      );
      return;
    }
    if (options.serve) {
      serveStatic(options.serve, req, res);
      return;
    }
    res.writeHead(404).end("not found");
  };

  const server: Server = createServer(handleHttp);
  server.on("upgrade", (req, socket, head) => {
    if (
      !isLoopbackAddress(req.socket.remoteAddress) ||
      !isLoopbackHostHeader(req.headers.host) ||
      !isAllowedWsOrigin(req.headers.origin, options.serve ? port : null)
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!tokensEqual(url.searchParams.get("token"), token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  const cancelIdleTimer = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const startIdleTimer = (): void => {
    if (shuttingDown || options.idleTimeoutMs <= 0 || activeConnections > 0 || channels.size > 0) {
      return;
    }
    cancelIdleTimer();
    idleTimer = setTimeout(() => {
      log(`no client for ${options.idleTimeoutMs / 1000}s — shutting down`);
      void shutdown(0);
    }, options.idleTimeoutMs);
  };

  const createChannel = (
    ws: WebSocket,
    intent: Exclude<Intent, { kind: "invalid-session" }>,
    enablePersistent: boolean,
  ): Channel => {
    let activeWs: WebSocket | null = ws;
    let processEnded = false;
    let disposed = false;
    let currentSessionId = intent.kind === "session" ? intent.sessionId : undefined;
    let currentSessionPath = intent.kind === "session" ? intent.sessionPath : undefined;
    const sessionCwd = currentSessionPath
      ? getSessionInfo(currentSessionPath, sessionDir).cwd?.trim()
      : undefined;
    let workspaceDir = currentSessionPath
      ? sessionCwd || ensureDefaultWorkspace()
      : "workspaceDir" in intent
        ? ensureWorkspaceDir(intent.workspaceDir)
        : ensureDefaultWorkspace();

    let channel!: Channel;
    const persistent = enablePersistent
      ? new PersistentSession(() => dispose(), { idleMs: options.persistentTtlMs })
      : null;
    const extensionUiState = new ExtensionUiState();
    const modelFallback = new ModelConfigFallback();
    let lastPiCommandLine = "";

    const send = (frame: Frame): void => {
      if (frame.channel === "rpc") extensionUiState.record(frame.payload as RpcEvent);
      if (activeWs?.readyState !== WebSocket.OPEN) return;
      activeWs.send(JSON.stringify(frame));
    };

    const respond = (id: string, payload: Omit<IdeResponse, "id">): void =>
      send({ channel: "ide", payload: { ...payload, id } });

    const makePi = (
      cwd: string,
      sessionPath?: string,
      modelArgsOverride?: string[],
    ): PiProcess => {
      const modelArgs =
        modelArgsOverride ?? (sessionPath ? sessionModelArgs(sessionPath, sessionDir) : []);
      const envPrompt = buildArdiaEnvironmentPrompt({
        cwd,
        isDefaultWorkspace: samePath(cwd, getDefaultWorkspaceDir()),
      });
      const args = [
        "--append-system-prompt",
        envPrompt,
        ...options.piArgs,
        ...(sessionPath ? ["--session", sessionPath] : []),
        ...modelArgs,
      ];
      processEnded = false;
      const displayArgs = [
        "--append-system-prompt",
        "<pi-ardia-env>",
        ...options.piArgs,
        ...(sessionPath ? ["--session", sessionPath] : []),
        ...modelArgs,
      ];
      lastPiCommandLine = `${piCommand} --mode rpc ${displayArgs.join(" ")}`.trim();
      const proc = new PiProcess(
        piCommand,
        {
          onEvent: (event) => {
            if (proc !== pi || disposed) return;
            if (event.type === "response" && event.success) {
              if (event.command === "get_state") {
                const state = event.data as {
                  sessionId?: string;
                  sessionFile?: string;
                };
                if (typeof state.sessionId === "string") currentSessionId = state.sessionId;
                if (typeof state.sessionFile === "string") {
                  currentSessionPath = state.sessionFile;
                }
              } else if (
                (event.command === "switch_session" ||
                  event.command === "new_session" ||
                  event.command === "fork") &&
                !(event.data as { cancelled?: boolean } | undefined)?.cancelled
              ) {
                const data = event.data as
                  | { sessionId?: unknown; sessionFile?: unknown }
                  | undefined;
                currentSessionId =
                  typeof data?.sessionId === "string" ? data.sessionId : undefined;
                if (typeof data?.sessionFile === "string") {
                  currentSessionPath = data.sessionFile;
                } else if (event.command === "fork") {
                  currentSessionPath = undefined;
                }
                persistent?.reset();
              }
            }
            if (persistent) {
              persistent.record(event as RpcEvent);
              if (event.type === "response" && event.success && event.command === "get_messages") {
                event.live = persistent.snapshot();
              }
            }
            send({ channel: "rpc", payload: compactHistoryResponse(event as RpcEvent) });
          },
          onBoot: () => {
            if (proc !== pi || disposed) return;
            persistent?.reset();
            modelFallback.reset();
            extensionUiState.clear();
          },
          onExit: (_code, _signal, error, kind) => {
            persistent?.reset();
            if (kind === "config" && modelFallback.use()) {
              const from = currentSessionPath
                ? readSessionModel(currentSessionPath, sessionDir)
                : undefined;
              send({
                channel: "rpc",
                payload: {
                  type: "model_fallback",
                  ...(from ? { from } : {}),
                },
              });
              restartPi(currentSessionPath, []);
              return;
            }
            processEnded = true;
            if (!activeWs) {
              dispose();
              return;
            }
            send({
              channel: "rpc",
              payload: {
                type: "connection_closed",
                command: lastPiCommandLine,
                ...(error ? { error } : {}),
              },
            });
          },
          onStderr: (line) => {
            if (!line.trim()) return;
            if (stderrAllowed()) {
              send({ channel: "rpc", payload: { type: "pi_stderr", line } });
            }
          },
          onNotify: (n) => {
            send({
              channel: "rpc",
              payload: { type: "pi_notify", title: n.title, body: n.body },
            });
          },
          log,
        },
        {
          cwd,
          env: (() => {
            const { PI_ARDIA_BRIDGE_TOKEN: _dropToken, ...inheritedEnv } = process.env;
            return {
              ...inheritedEnv,
              PI_ARDIA: "1",
              PI_WEBVIEW_AUTO_INSTALL: process.env.PI_WEBVIEW_AUTO_INSTALL ?? "0",
            };
          })(),
          args,
          sessionDir,
          ...(options.startupInfoDir ? { startupInfoDir: options.startupInfoDir } : {}),
        },
      );
      return proc;
    };

    let pi = makePi(workspaceDir, currentSessionPath);
    pi.start();

    const restartPi = (sessionPath: string | undefined, modelArgsOverride?: string[]): void => {
      pi.dispose();
      extensionUiState.clear();
      currentSessionPath =
        sessionPath && existsSync(sessionPath) ? sessionPath : undefined;
      send({
        channel: "rpc",
        payload: { type: "connection_closed", reason: "restart" },
      });
      pi = makePi(workspaceDir, currentSessionPath, modelArgsOverride);
      pi.start();
      send({ channel: "rpc", payload: { type: "pi_restarted" } });
    };

    const handleIde = (req: IdeRequest): void => {
      switch (req.type) {
        case "getConfig":
          respond(req.id ?? "", { ok: true, data: configStore.get() });
          return;
        case "setConfig":
          respond(req.id ?? "", { ok: true, data: configStore.patch(req.patch) });
          return;
        case "storeSession":
          try {
            const safePath = assertSessionPathWithinRoot(req.path, sessionDir);
            currentSessionPath = safePath;
            respond(req.id ?? "", { ok: true });
          } catch (err) {
            respond(req.id ?? "", {
              ok: false,
              error: `invalid session path: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          return;
        case "getWorkspace":
          respond(req.id ?? "", { ok: true, data: { workspace: workspaceDir } });
          return;
        case "getVersion":
          respond(req.id ?? "", {
            ok: true,
            data: { source: BRIDGE_PRODUCT, version: packageVersion() },
          });
          return;
        case "getStartupInfo":
          respond(req.id ?? "", {
            ok: true,
            data: {
              info: readStartupInfo(pi.pid, options.startupInfoDir),
              statusSnapshot: extensionUiState.statuses(),
            },
          });
          return;
        case "getThinkingSettings":
          respond(req.id ?? "", {
            ok: true,
            data: readThinkingSettings(workspaceDir),
          });
          return;
        case "listSessions": {
          const limit =
            typeof req.limit === "number" && Number.isFinite(req.limit) && req.limit > 0
              ? Math.min(Math.floor(req.limit), DEFAULT_SESSION_INFO_CACHE_LIMIT)
              : undefined;
          const sessions = listSessions(sessionDir, req.workspace, limit);
          respond(req.id ?? "", {
            ok: true,
            data: { sessions, workspace: workspaceDir },
          });
          return;
        }
        case "getSessionInfo":
          try {
            respond(req.id ?? "", {
              ok: true,
              data: getSessionInfo(req.path, sessionDir),
            });
          } catch (err) {
            respond(req.id ?? "", {
              ok: false,
              error: `session info unavailable: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          return;
        case "getSessionSummary":
          try {
            respond(req.id ?? "", {
              ok: true,
              data: readSessionSummary(req.path, sessionDir, {
                maxChars: req.maxChars,
                maxMessages: req.maxMessages,
              }),
            });
          } catch (err) {
            respond(req.id ?? "", {
              ok: false,
              error: sanitizeSessionError(err, "session summary unavailable"),
            });
          }
          return;
        case "renameSession":
          try {
            renameSessionFile(req.path, req.name, sessionDir);
            respond(req.id ?? "", { ok: true, data: { path: req.path, name: req.name } });
          } catch (err) {
            respond(req.id ?? "", {
              ok: false,
              error: `rename failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          return;
        case "deleteSession":
          try {
            const safePath = assertSessionPathWithinRoot(req.path, sessionDir);
            for (const other of channels) {
              if (other !== channel && other.detached && other.matches(null, safePath)) {
                other.dispose();
              }
            }
            deleteSessionFile(safePath, sessionDir);
            if (currentSessionPath && samePath(currentSessionPath, safePath)) {
              currentSessionPath = undefined;
              currentSessionId = undefined;
            }
            respond(req.id ?? "", { ok: true });
          } catch (err) {
            respond(req.id ?? "", {
              ok: false,
              error: `deletion failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          return;
        case "branchInSession":
          try {
            const position = req.position === "at" ? "at" : "before";
            const result = branchSessionInPlace(
              req.path,
              req.entryId,
              position,
              sessionDir,
            );
            respond(req.id ?? "", { ok: true, data: result });
          } catch (err) {
            respond(req.id ?? "", {
              ok: false,
              error: sanitizeSessionError(err, "branch failed"),
            });
          }
          return;
        case "forkSessionFromEntry":
          try {
            const position = req.position === "before" ? "before" : "at";
            const result = createBranchedSessionFile(
              req.path,
              req.entryId,
              position,
              sessionDir,
            );
            respond(req.id ?? "", { ok: true, data: result });
          } catch (err) {
            respond(req.id ?? "", {
              ok: false,
              error: sanitizeSessionError(err, "fork failed"),
            });
          }
          return;
        case "restartPi":
          respond(req.id ?? "", { ok: true });
          restartPi(currentSessionPath);
          return;
        default: {
          const unknown = req as { id?: string; type?: string };
          respond(unknown.id ?? "", {
            ok: false,
            error: `unsupported IDE request: ${String(unknown.type)}`,
          });
        }
      }
    };

    const handleSocketMessage = (data: RawData): void => {
      let frame: Frame;
      try {
        frame = JSON.parse(data.toString()) as Frame;
      } catch {
        log("non-JSON frame ignored");
        return;
      }
      if (frame.channel === "rpc") {
        const payload = frame.payload as {
          type?: string;
          sessionPath?: string;
          id?: string;
        };
        if (payload.type === "extension_ui_response") persistent?.answered(payload.id);
        const recoverNewSession = shouldRestartPiForNewSession(payload.type, pi.running);
        if (payload.type === "switch_session" && payload.sessionPath) {
          try {
            const safePath = assertSessionPathWithinRoot(payload.sessionPath, sessionDir);
            currentSessionPath = safePath;
            pi.send({ ...frame.payload, sessionPath: safePath });
            return;
          } catch {
            send({
              channel: "rpc",
              payload: {
                type: "response",
                command: "switch_session",
                ...(payload.id ? { id: payload.id } : {}),
                success: false,
                error: "invalid session path",
              },
            });
            return;
          }
        } else if (payload.type === "new_session") {
          const nextWorkspaceDir = ensureDefaultWorkspace();
          const workspaceChanged = !samePath(resolve(workspaceDir), resolve(nextWorkspaceDir));
          currentSessionPath = undefined;
          if (workspaceChanged) {
            workspaceDir = nextWorkspaceDir;
          }
          if (recoverNewSession || workspaceChanged) {
            restartPi(undefined);
          }
        }
        pi.send(frame.payload);
        return;
      }
      if (frame.channel === "ide") {
        handleIde(frame.payload as IdeRequest);
      }
    };

    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      persistent?.dispose();
      pi.dispose();
      channels.delete(channel);
      startIdleTimer();
    };

    const bindSocket = (socket: WebSocket, resumed: boolean): void => {
      socket.on("message", (data) => {
        if (!disposed && socket === activeWs) handleSocketMessage(data);
      });
      socket.on("close", () => {
        if (disposed || socket !== activeWs) return;
        activeWs = null;
        if (!persistent || processEnded || shuttingDown) {
          dispose();
          return;
        }
        persistent.detach();
        evictOverflowDetachedChannels(channels, options.maxDetached);
        log(`browser client detached; retaining pi (pid=${pi.pid ?? "?"})`);
      });
      socket.on("error", () => socket.terminate());

      if (!persistent) return;
      persistent.attach();
      send({ channel: "ide", payload: { type: "persistent_session", resumed } });

      if (options.heartbeatMs > 0) {
        let awaitingPong = false;
        socket.on("pong", () => {
          awaitingPong = false;
        });
        const heartbeat = setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (awaitingPong) {
            socket.terminate();
            return;
          }
          awaitingPong = true;
          socket.ping();
        }, options.heartbeatMs);
        heartbeat.unref?.();
        socket.once("close", () => clearInterval(heartbeat));
      }
    };

    const attach = (nextWs: WebSocket): void => {
      if (disposed) {
        nextWs.close(1011, "channel closed");
        return;
      }
      const previous = activeWs;
      activeWs = nextWs;
      bindSocket(nextWs, true);
      for (const payload of extensionUiState.events()) send({ channel: "rpc", payload });
      if (previous?.readyState === WebSocket.OPEN) {
        previous.close(BRIDGE_CLOSE_CODE_TAKEN_OVER, "session taken over");
      }
      log(`channel reattached (pid=${pi.pid ?? "?"})`);
    };

    channel = {
      matches: (id, path) =>
        Boolean(persistent) &&
        ((Boolean(id) && id === currentSessionId) ||
          (Boolean(path) && path === currentSessionPath)),
      get detached() {
        return activeWs === null;
      },
      get detachedSince() {
        return persistent?.detachedSince ?? null;
      },
      get busy() {
        return persistent?.isBusy ?? false;
      },
      attach,
      dispose,
    };

    bindSocket(ws, false);
    channels.add(channel);
    return channel;
  };

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    activeConnections++;
    cancelIdleTimer();
    ws.on("close", () => {
      activeConnections--;
      if (activeConnections === 0) startIdleTimer();
    });

    const enablePersistent = url.searchParams.get("client") === "browser";
    const sessionId = url.searchParams.get("sessionId");
    if (enablePersistent && sessionId) {
      for (const existing of channels) {
        if (existing.matches(sessionId)) {
          existing.attach(ws);
          return;
        }
      }
    }

    const intent = parseIntent(url, sessionDir, getDefaultWorkspaceDir());
    if (enablePersistent && intent.kind === "session") {
      for (const existing of channels) {
        if (existing.matches(null, intent.sessionPath)) {
          existing.attach(ws);
          return;
        }
      }
    }

    if (intent.kind === "invalid-session") {
      ws.send(
        JSON.stringify({
          channel: "rpc",
          payload: {
            type: "connection_closed",
            reason: "invalid_session",
            sessionId: intent.sessionId,
          },
        } satisfies Frame),
        () => ws.close(),
      );
      return;
    }

    createChannel(ws, intent, enablePersistent);
  });

  port = await new Promise<number>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, LOOPBACK_IP);
  });

  const wsUrl = `ws://${LOOPBACK_IP}:${port}?token=${token}`;

  const shutdown = (code = 0): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    cancelIdleTimer();

    shutdownPromise = (async () => {
      // Send close code 4002 ("bridge_stopped") so clients distinguish manual stop from crash.
      const closePromises: Array<Promise<void>> = [];
      for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN) {
          closePromises.push(
            new Promise<void>((resolve) => {
              client.once("close", () => resolve());
              try {
                client.close(BRIDGE_CLOSE_CODE_STOPPED, BRIDGE_CLOSE_REASON_STOPPED);
              } catch {
                resolve();
              }
            }),
          );
        }
      }
      if (closePromises.length > 0) {
        await Promise.race([
          Promise.all(closePromises),
          new Promise<void>((resolve) => setTimeout(resolve, 250)),
        ]);
      }

      for (const ch of [...channels]) ch.dispose();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      });
      clearLock(process.pid);
      if (runtime?.exitOnShutdown) {
        process.exit(code);
      }
    })();

    return shutdownPromise;
  };

  startIdleTimer();

  return {
    port,
    token,
    wsUrl,
    shutdown,
  };
}
