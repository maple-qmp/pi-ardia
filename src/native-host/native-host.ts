// Thin Native Messaging launcher host for pi-ardia.
// Optimizations built in from Day 1 (POLA-118):
// 1. Returns `wsUrl` directly in `ensure_running` and `status` responses.
// 2. Skips redundant `recheck` inside lock when there was zero lock contention.
// 3. Polls readiness with a single `probeBridgeEndpoint` call validating `token`.
// 4. Injects `PI_WEBVIEW_AUTO_INSTALL=0` by default when spawning the bridge.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BridgeLock,
  healthCheck,
  pidAlive,
  readLock,
  writeLock,
} from "../bridge/lock.ts";
import {
  findPiFallback,
  findPiViaShell,
  piBinName,
  resolvePi,
} from "../bridge/spawn.ts";
import { BRIDGE_PRODUCT, DEFAULT_BRIDGE_PORT } from "../shared/protocol.ts";
import {
  type NativeLauncherErrorCode,
  type NativeLauncherErrorResponse,
  type NativeLauncherRequest,
  type NativeLauncherResponse,
  type NativeLauncherStatusResponse,
  type NativeLauncherSuccessResponse,
  createNativeMessageDecoder,
  encodeNativeMessage,
  sanitizeNativeDetail,
} from "./native-messaging.ts";

export const NATIVE_HOST_VERSION = "0.1.0";
export const DEFAULT_LAUNCHER_PORT = DEFAULT_BRIDGE_PORT;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const MIN_STARTUP_TIMEOUT_MS = 1_000;
const MAX_STARTUP_TIMEOUT_MS = 30_000;
const STALE_LAUNCHER_LOCK_MS = 30_000;
const POLL_INTERVAL_MS = 120;
const MAX_BRIDGE_LOG_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const PROVIDER_API_KEY_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "CEREBRAS_API_KEY",
] as const;

export interface NativeHostConfig {
  repoRoot?: string;
  nodePath?: string;
  bridgeEntry?: string;
  webDir?: string;
  piPath?: string;
  defaultPort?: number;
  idleTimeoutSec?: number;
}

export interface BridgeLaunchSpec {
  entry: string;
  webDir?: string;
  cwd: string;
}

export type BridgeProbeResult =
  | { status: "ok"; wsUrl: string }
  | { status: "unauthorized" }
  | { status: "non-piw" }
  | { status: "unreachable" };

export interface ExistingBridgeCheckResult {
  status: "alive" | "auth_missing" | "port_occupied" | "not_running";
  port?: number;
  pid?: number;
  wsUrl?: string;
}

export interface SpawnedBridgeHandle {
  pid?: number;
  unref(): void;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

export interface NativeHostDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  stateDir: string;
  configPath: string;
  agentDir: string;
  fetchImpl: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  loadConfig: (configPath: string) => NativeHostConfig;
  isExecutable: (candidate: string) => boolean;
  exists: (candidate: string) => boolean;
  resolvePiExecutable: (
    augmentedPath: string,
    configuredPiPath?: string,
  ) => Promise<{ found: boolean; path: string | null }>;
  resolveBridgeSpec: (
    config: NativeHostConfig,
    augmentedPath: string,
  ) => BridgeLaunchSpec | null;
  readLock: () => BridgeLock | null;
  writeLock: (info: BridgeLock) => void;
  pidAlive: (pid: number) => boolean;
  healthCheck: (port: number, token: string, timeoutMs?: number) => Promise<boolean>;
  killProcess: (pid: number, signal: NodeJS.Signals) => void;
  spawnBridge: (options: {
    nodePath: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    logPath: string;
  }) => { handle: SpawnedBridgeHandle; logStartOffset: number };
  readLogTail: (logPath: string, startOffset: number) => string | undefined;
}

function defaultStateDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  const override = env.PI_ARDIA_NATIVE_STATE_DIR?.trim();
  return override || join(homeDir, ".pi", "pi-ardia");
}

function defaultAgentDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  const override = env.PI_CODING_AGENT_DIR?.trim();
  return override || join(homeDir, ".pi", "agent");
}

function defaultIsExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function loadNativeHostConfig(configPath: string): NativeHostConfig {
  const raw = readJsonObject(configPath);
  if (!raw) return {};
  return {
    ...(typeof raw.repoRoot === "string" ? { repoRoot: raw.repoRoot } : {}),
    ...(typeof raw.nodePath === "string" ? { nodePath: raw.nodePath } : {}),
    ...(typeof raw.bridgeEntry === "string" ? { bridgeEntry: raw.bridgeEntry } : {}),
    ...(typeof raw.webDir === "string" ? { webDir: raw.webDir } : {}),
    ...(typeof raw.piPath === "string" ? { piPath: raw.piPath } : {}),
    ...(typeof raw.defaultPort === "number" && Number.isInteger(raw.defaultPort)
      ? { defaultPort: raw.defaultPort }
      : {}),
    ...(typeof raw.idleTimeoutSec === "number" && Number.isFinite(raw.idleTimeoutSec)
      ? { idleTimeoutSec: raw.idleTimeoutSec }
      : {}),
  };
}

function findExecutableOnPath(
  bin: string,
  pathEnv: string,
  platform: NodeJS.Platform,
  isExecutable: (candidate: string) => boolean,
): string | null {
  const sep = platform === "win32" ? ";" : ":";
  const exts = platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  const pathApi = platform === "win32" ? win32 : posix;
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = pathApi.join(dir, bin + ext);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

export function buildAugmentedPath(
  nodePath: string,
  extraDirs: string[] = [],
  currentPath: string = process.env.PATH ?? "",
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
): string {
  const sep = platform === "win32" ? ";" : ":";
  const pathApi = platform === "win32" ? win32 : posix;
  const wellKnown =
    platform === "win32"
      ? [...(process.env.APPDATA ? [win32.join(process.env.APPDATA, "npm")] : [])]
      : [
          join(homeDir, ".local", "bin"),
          join(homeDir, ".npm-global", "bin"),
          join(homeDir, ".npm-packages", "bin"),
          join(homeDir, ".node", "bin"),
          join(homeDir, ".local", "share", "pnpm"),
          join(homeDir, ".bun", "bin"),
          join(homeDir, ".volta", "bin"),
          join(homeDir, ".cargo", "bin"),
          "/opt/homebrew/bin",
          "/opt/homebrew/sbin",
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
          "/usr/sbin",
          "/sbin",
        ];
  const parts = [
    ...(nodePath ? [pathApi.dirname(nodePath)] : []),
    ...extraDirs,
    ...currentPath.split(sep),
    ...wellKnown,
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    const dir = raw.trim();
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out.join(sep);
}

export function resolveNodeExecutable(
  configuredNodePath: string | undefined,
  env: NodeJS.ProcessEnv,
  isExecutable: (candidate: string) => boolean = defaultIsExecutable,
): { ok: true; nodePath: string } | { ok: false; error: string } {
  const envOverride = env.PI_ARDIA_NODE_PATH?.trim();
  if (envOverride) {
    if (isExecutable(envOverride)) return { ok: true, nodePath: envOverride };
    return {
      ok: false,
      error: `Configured Node executable not found or not executable: ${envOverride}`,
    };
  }
  const candidate = configuredNodePath?.trim() || process.execPath;
  if (candidate && isExecutable(candidate)) {
    return { ok: true, nodePath: candidate };
  }
  return {
    ok: false,
    error: `Node executable not found or not executable: ${candidate || "<empty>"}`,
  };
}

export async function resolvePiExecutableDefault(
  augmentedPath: string,
  configuredPiPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
  isExecutable: (candidate: string) => boolean = defaultIsExecutable,
): Promise<{ found: boolean; path: string | null }> {
  const explicit = configuredPiPath?.trim();
  if (explicit) {
    if (explicit.includes("/") || explicit.includes("\\")) {
      return isExecutable(explicit)
        ? { found: true, path: explicit }
        : { found: false, path: null };
    }
    const onAugmented = findExecutableOnPath(explicit, augmentedPath, platform, isExecutable);
    return { found: onAugmented !== null, path: onAugmented };
  }

  const bin = piBinName(platform);
  const onAugmented = findExecutableOnPath(bin, augmentedPath, platform, isExecutable);
  if (onAugmented) return { found: true, path: onAugmented };

  const direct = resolvePi(platform);
  if (direct.found && direct.path) return { found: true, path: direct.path };

  const fallback = findPiFallback(platform);
  if (fallback?.found && fallback.path) return { found: true, path: fallback.path };

  const probed = await findPiViaShell();
  if (probed?.found && probed.path) return { found: true, path: probed.path };

  return { found: false, path: null };
}

export function resolveBridgeLaunchSpec(
  config: NativeHostConfig,
  exists: (candidate: string) => boolean = existsSync,
): BridgeLaunchSpec | null {
  const cwd = config.repoRoot && exists(config.repoRoot) ? config.repoRoot : homedir();
  const webDir = config.webDir && exists(config.webDir) ? config.webDir : undefined;

  if (config.bridgeEntry) {
    if (exists(config.bridgeEntry)) {
      return { entry: config.bridgeEntry, ...(webDir ? { webDir } : {}), cwd };
    }
    return null;
  }

  if (config.repoRoot) {
    const candidates = [
      join(config.repoRoot, "dist", "native-host", "bridge.cjs"),
      join(config.repoRoot, "src", "bridge", "index.ts"),
    ];
    for (const entry of candidates) {
      if (exists(entry)) {
        return { entry, ...(webDir ? { webDir } : {}), cwd };
      }
    }
  }

  return null;
}

export function detectPiAuthStatus(options: {
  agentDir: string;
  env: NodeJS.ProcessEnv;
}): "configured" | "missing" {
  const auth = readJsonObject(join(options.agentDir, "auth.json"));
  if (auth && Object.keys(auth).length > 0) return "configured";

  const models = readJsonObject(join(options.agentDir, "models.json"));
  const providers = models?.providers;
  if (
    providers &&
    typeof providers === "object" &&
    !Array.isArray(providers) &&
    Object.keys(providers as Record<string, unknown>).length > 0
  ) {
    return "configured";
  }

  for (const key of PROVIDER_API_KEY_ENV_VARS) {
    const val = options.env[key];
    if (typeof val === "string" && val.trim().length > 0) return "configured";
  }
  return "missing";
}

function errorResponse(
  errorCode: NativeLauncherErrorCode,
  error: string,
  detail?: string,
): NativeLauncherErrorResponse {
  const cleanDetail = sanitizeNativeDetail(detail);
  return {
    ok: false,
    errorCode,
    error,
    ...(cleanDetail ? { detail: cleanDetail } : {}),
    hostVersion: NATIVE_HOST_VERSION,
  };
}

function clampTimeout(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_STARTUP_TIMEOUT_MS;
  }
  return Math.min(MAX_STARTUP_TIMEOUT_MS, Math.max(MIN_STARTUP_TIMEOUT_MS, Math.round(value)));
}

function parsePortValue(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 65535) {
    return raw;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  }
  return null;
}

export function parseTarget(
  request: NativeLauncherRequest,
  defaultPort: number = DEFAULT_LAUNCHER_PORT,
): { ok: true; port: number } | { ok: false; error: string } {
  if (request.port !== undefined) {
    const parsed = parsePortValue(request.port);
    if (parsed === null) {
      return { ok: false, error: "Invalid port number requested." };
    }
    return { ok: true, port: parsed };
  }

  if (request.serverUrl !== undefined) {
    let url: URL;
    try {
      url = new URL(request.serverUrl);
    } catch {
      return { ok: false, error: "Invalid serverUrl." };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { ok: false, error: "Only http:// or https:// loopback URLs are supported." };
    }
    const hostname = url.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(hostname)) {
      return {
        ok: false,
        error: `Refusing to launch local bridge for non-loopback host: ${hostname}`,
      };
    }
    if (url.port) {
      const parsed = parsePortValue(url.port);
      if (parsed === null) return { ok: false, error: "Invalid port in serverUrl." };
      return { ok: true, port: parsed };
    }
    return { ok: true, port: defaultPort };
  }

  return { ok: true, port: defaultPort };
}

/**
 * Single-call bridge probe against `/bridge-config.json`.
 * When `token` is provided, also validates that the returned `wsUrl` carries the
 * exact expected token (eliminating the extra `/health` round-trip).
 */
export async function probeBridgeEndpoint(
  port: number,
  fetcher: typeof fetch = fetch,
  token?: string,
  timeoutMs = 2_000,
): Promise<BridgeProbeResult> {
  const url = new URL(`http://127.0.0.1:${port}/bridge-config.json`);
  if (token) url.searchParams.set("token", token);
  let res: Response;
  try {
    res = await fetcher(url.toString(), {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { status: "unreachable" };
  }
  if (res.status === 401 || res.status === 403) return { status: "unauthorized" };
  if (!res.ok) return { status: "non-piw" };
  try {
    const data = (await res.json()) as { product?: unknown; wsUrl?: unknown };
    if (data.product !== BRIDGE_PRODUCT || typeof data.wsUrl !== "string") {
      return { status: "non-piw" };
    }
    if (token) {
      let wsUrl: URL;
      try {
        wsUrl = new URL(data.wsUrl);
      } catch {
        return { status: "non-piw" };
      }
      if (
        wsUrl.protocol !== "ws:" ||
        !LOOPBACK_HOSTS.has(wsUrl.hostname.toLowerCase())
      ) {
        return { status: "non-piw" };
      }
      if (wsUrl.searchParams.get("token") !== token) return { status: "unauthorized" };
    }
    return { status: "ok", wsUrl: data.wsUrl };
  } catch {
    return { status: "non-piw" };
  }
}

export async function findExistingLiveBridge(
  requestedPort: number,
  deps: Pick<NativeHostDeps, "fetchImpl" | "readLock" | "pidAlive" | "healthCheck">,
): Promise<ExistingBridgeCheckResult> {
  const lock = deps.readLock();
  if (lock && lock.port === requestedPort && deps.pidAlive(lock.pid)) {
    const lockedProbe = await probeBridgeEndpoint(
      lock.port,
      deps.fetchImpl,
      lock.token,
    );
    if (lockedProbe.status === "ok") {
      return {
        status: "alive",
        port: lock.port,
        wsUrl: lockedProbe.wsUrl,
        pid: lock.pid,
      };
    }
    if (lockedProbe.status === "non-piw") {
      return { status: "port_occupied", port: requestedPort };
    }
    if (lockedProbe.status === "unauthorized") {
      return { status: "auth_missing", port: requestedPort };
    }
    return { status: "not_running" };
  }

  const direct = await probeBridgeEndpoint(requestedPort, deps.fetchImpl);
  if (direct.status === "ok") {
    return {
      status: "alive",
      port: requestedPort,
      wsUrl: direct.wsUrl,
    };
  }
  if (direct.status === "unauthorized") {
    return { status: "auth_missing", port: requestedPort };
  }
  if (direct.status === "non-piw") {
    return { status: "port_occupied", port: requestedPort };
  }

  if (lock && lock.port !== requestedPort && deps.pidAlive(lock.pid)) {
    const lockedProbe = await probeBridgeEndpoint(lock.port, deps.fetchImpl, lock.token);
    if (lockedProbe.status === "ok") {
      return {
        status: "alive",
        port: lock.port,
        wsUrl: lockedProbe.wsUrl,
        pid: lock.pid,
      };
    }
  }

  return { status: "not_running" };
}

function readLauncherLock(lockFile: string): { pid?: number; createdAt?: number } | null {
  const raw = readJsonObject(lockFile);
  if (!raw) return null;
  return {
    ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
    ...(typeof raw.createdAt === "number" ? { createdAt: raw.createdAt } : {}),
  };
}

function tryAcquireLauncherLock(
  lockFile: string,
  pid: number,
  nowMs: number,
  isAlive: (pid: number) => boolean,
): boolean {
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid, createdAt: nowMs }) + "\n", "utf8");
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw error;
      const existing = readLauncherLock(lockFile);
      const stale =
        !existing ||
        typeof existing.pid !== "number" ||
        typeof existing.createdAt !== "number" ||
        nowMs - existing.createdAt > STALE_LAUNCHER_LOCK_MS ||
        !isAlive(existing.pid);
      if (stale) {
        try {
          rmSync(lockFile, { force: true });
        } catch {
          // Another contender may have removed it.
        }
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseLauncherLock(lockFile: string, ownerPid: number): void {
  const existing = readLauncherLock(lockFile);
  if (existing?.pid === ownerPid) {
    try {
      rmSync(lockFile, { force: true });
    } catch {
      // Ignore cleanup error.
    }
  }
}

function defaultSpawnBridge(options: {
  nodePath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  logPath: string;
}): { handle: SpawnedBridgeHandle; logStartOffset: number } {
  mkdirSync(dirname(options.logPath), { recursive: true, mode: 0o700 });
  let logStartOffset = 0;
  try {
    const st = statSync(options.logPath);
    if (st.size > MAX_BRIDGE_LOG_BYTES) {
      writeFileSync(options.logPath, "");
      logStartOffset = 0;
    } else {
      logStartOffset = st.size;
    }
  } catch {
    logStartOffset = 0;
  }

  const logFd = openSync(options.logPath, "a", 0o600);
  try {
    const child = spawn(options.nodePath, options.args, {
      cwd: options.cwd,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: options.env,
    });
    return { handle: child, logStartOffset };
  } finally {
    closeSync(logFd);
  }
}

function defaultReadLogTail(logPath: string, startOffset: number): string | undefined {
  let fd: number | null = null;
  try {
    const size = statSync(logPath).size;
    if (size <= startOffset) return undefined;
    const readLen = Math.min(2048, size - startOffset);
    const readPos = size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    fd = openSync(logPath, "r");
    const bytesRead = readSync(fd, buf, 0, readLen, readPos);
    return sanitizeNativeDetail(buf.subarray(0, bytesRead).toString("utf8"));
  } catch {
    return undefined;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore.
      }
    }
  }
}

export function createDefaultNativeHostDeps(
  overrides?: Partial<NativeHostDeps>,
): NativeHostDeps {
  const env = overrides?.env ?? process.env;
  const homeDir = overrides?.homeDir ?? homedir();
  const stateDir = overrides?.stateDir ?? defaultStateDir(homeDir, env);
  const configPath =
    overrides?.configPath ??
    env.PI_ARDIA_NATIVE_CONFIG_PATH?.trim() ??
    join(stateDir, "native-host.json");
  const agentDir = overrides?.agentDir ?? defaultAgentDir(homeDir, env);
  const bridgeLockPath = env.PI_ARDIA_LOCK_PATH?.trim() || join(stateDir, "bridge.json");
  const platform = overrides?.platform ?? process.platform;
  const isExecutable = overrides?.isExecutable ?? defaultIsExecutable;
  const exists = overrides?.exists ?? existsSync;

  return {
    platform,
    env,
    homeDir,
    stateDir,
    configPath,
    agentDir,
    fetchImpl: overrides?.fetchImpl ?? fetch,
    now: overrides?.now ?? Date.now,
    sleep:
      overrides?.sleep ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    loadConfig: overrides?.loadConfig ?? loadNativeHostConfig,
    isExecutable,
    exists,
    resolvePiExecutable:
      overrides?.resolvePiExecutable ??
      ((augmentedPath, configuredPiPath) =>
        resolvePiExecutableDefault(augmentedPath, configuredPiPath, platform, isExecutable)),
    resolveBridgeSpec:
      overrides?.resolveBridgeSpec ??
      ((config) => resolveBridgeLaunchSpec(config, exists)),
    readLock: overrides?.readLock ?? (() => readLock(bridgeLockPath)),
    writeLock: overrides?.writeLock ?? ((info) => writeLock(info, bridgeLockPath)),
    pidAlive: overrides?.pidAlive ?? pidAlive,
    healthCheck: overrides?.healthCheck ?? healthCheck,
    killProcess:
      overrides?.killProcess ??
      ((pid, signal) => {
        try {
          process.kill(pid, signal);
        } catch {
          // Process already exited.
        }
      }),
    spawnBridge: overrides?.spawnBridge ?? defaultSpawnBridge,
    readLogTail: overrides?.readLogTail ?? defaultReadLogTail,
  };
}

function mergeConfigWithEnv(
  fileConfig: NativeHostConfig,
  env: NodeJS.ProcessEnv,
): NativeHostConfig {
  const envPort = parsePortValue(env.PI_ARDIA_DEFAULT_PORT);
  const envIdleRaw = env.PI_ARDIA_IDLE_TIMEOUT?.trim();
  const envIdle =
    envIdleRaw !== undefined && /^-?\d+$/.test(envIdleRaw) ? Number(envIdleRaw) : undefined;
  return {
    ...fileConfig,
    ...(env.PI_ARDIA_NODE_PATH?.trim() ? { nodePath: env.PI_ARDIA_NODE_PATH.trim() } : {}),
    ...(env.PI_ARDIA_PI_PATH?.trim() ? { piPath: env.PI_ARDIA_PI_PATH.trim() } : {}),
    ...(env.PI_ARDIA_BRIDGE_ENTRY?.trim()
      ? { bridgeEntry: env.PI_ARDIA_BRIDGE_ENTRY.trim() }
      : {}),
    ...(envPort !== null ? { defaultPort: envPort } : {}),
    ...(envIdle !== undefined ? { idleTimeoutSec: envIdle } : {}),
  };
}

function successResponse(
  port: number,
  wsUrl: string,
  started: boolean,
  authStatus: "configured" | "missing",
  pid?: number,
): NativeLauncherSuccessResponse {
  return {
    ok: true,
    url: `http://127.0.0.1:${port}`,
    wsUrl,
    port,
    started,
    ...(pid !== undefined ? { pid } : {}),
    authStatus,
    hostVersion: NATIVE_HOST_VERSION,
  };
}

export async function handleNativeLauncherRequest(
  rawRequest: unknown,
  deps: NativeHostDeps = createDefaultNativeHostDeps(),
): Promise<NativeLauncherResponse> {
  if (!rawRequest || typeof rawRequest !== "object" || Array.isArray(rawRequest)) {
    return errorResponse("invalid_request", "Native launcher request must be a JSON object.");
  }
  const request = rawRequest as Partial<NativeLauncherRequest>;
  if (
    request.action !== "ping" &&
    request.action !== "status" &&
    request.action !== "ensure_running"
  ) {
    return errorResponse(
      "invalid_request",
      "Unsupported action. Expected ensure_running, status, or ping.",
    );
  }

  const config = mergeConfigWithEnv(deps.loadConfig(deps.configPath), deps.env);
  const defaultPort = config.defaultPort ?? DEFAULT_LAUNCHER_PORT;
  const authStatus = detectPiAuthStatus({ agentDir: deps.agentDir, env: deps.env });

  if (request.action === "ping") {
    const nodeResolved = resolveNodeExecutable(config.nodePath, deps.env, deps.isExecutable);
    return {
      ok: true,
      running: false,
      piFound: false,
      nodePath: nodeResolved.ok ? nodeResolved.nodePath : "",
      authStatus,
      hostVersion: NATIVE_HOST_VERSION,
    } satisfies NativeLauncherStatusResponse;
  }

  const target = parseTarget(request as NativeLauncherRequest, defaultPort);
  if (!target.ok) {
    return errorResponse("invalid_request", target.error);
  }

  const nodeResolved = resolveNodeExecutable(config.nodePath, deps.env, deps.isExecutable);
  if (request.action === "status") {
    const existing = await findExistingLiveBridge(target.port, deps);
    const augmentedPath = nodeResolved.ok
      ? buildAugmentedPath(
          nodeResolved.nodePath,
          [],
          deps.env.PATH ?? "",
          deps.platform,
          deps.homeDir,
        )
      : buildAugmentedPath("", [], deps.env.PATH ?? "", deps.platform, deps.homeDir);
    const piResolved = await deps.resolvePiExecutable(augmentedPath, config.piPath);
    return {
      ok: true,
      running: existing.status === "alive",
      ...(existing.status === "alive" && existing.port && existing.wsUrl
        ? {
            url: `http://127.0.0.1:${existing.port}`,
            wsUrl: existing.wsUrl,
            port: existing.port,
          }
        : {}),
      ...(existing.pid !== undefined ? { pid: existing.pid } : {}),
      piFound: piResolved.found,
      nodePath: nodeResolved.ok ? nodeResolved.nodePath : "",
      authStatus,
      hostVersion: NATIVE_HOST_VERSION,
    } satisfies NativeLauncherStatusResponse;
  }

  if (!nodeResolved.ok) {
    return errorResponse("node_not_found", nodeResolved.error);
  }

  const timeoutMs = clampTimeout(request.timeoutMs);
  const deadline = deps.now() + timeoutMs;

  // Fast path: reuse live bridge or fail immediately before touching the lock.
  const firstCheck = await findExistingLiveBridge(target.port, deps);
  if (firstCheck.status === "alive" && firstCheck.port && firstCheck.wsUrl) {
    return successResponse(
      firstCheck.port,
      firstCheck.wsUrl,
      false,
      authStatus,
      firstCheck.pid,
    );
  }
  if (firstCheck.status === "auth_missing") {
    return errorResponse(
      "auth_missing",
      `Existing endpoint on port ${target.port} rejected unauthenticated access.`,
    );
  }
  if (firstCheck.status === "port_occupied") {
    return errorResponse(
      "piw_start_failed",
      `Port ${target.port} is already occupied by a non-pi-ardia process.`,
    );
  }

  const launcherLockPath = join(deps.stateDir, "native-launcher.lock");
  let holdsLock = false;
  let waitedForLock = false;
  while (deps.now() <= deadline) {
    holdsLock = tryAcquireLauncherLock(
      launcherLockPath,
      process.pid,
      deps.now(),
      deps.pidAlive,
    );
    if (holdsLock) break;

    waitedForLock = true;
    await deps.sleep(POLL_INTERVAL_MS);
    const polled = await findExistingLiveBridge(target.port, deps);
    if (polled.status === "alive" && polled.port && polled.wsUrl) {
      return successResponse(polled.port, polled.wsUrl, false, authStatus, polled.pid);
    }
    if (polled.status === "auth_missing") {
      return errorResponse(
        "auth_missing",
        `Existing endpoint on port ${target.port} rejected unauthenticated access.`,
      );
    }
  }

  if (!holdsLock) {
    return errorResponse(
      "startup_timeout",
      "Timed out waiting for another bridge startup attempt to finish.",
    );
  }

  try {
    // Zero lock contention skips redundant recheck (POLA-118).
    if (waitedForLock) {
      const recheck = await findExistingLiveBridge(target.port, deps);
      if (recheck.status === "alive" && recheck.port && recheck.wsUrl) {
        return successResponse(recheck.port, recheck.wsUrl, false, authStatus, recheck.pid);
      }
      if (recheck.status === "auth_missing") {
        return errorResponse(
          "auth_missing",
          `Existing endpoint on port ${target.port} rejected unauthenticated access.`,
        );
      }
      if (recheck.status === "port_occupied") {
        return errorResponse(
          "piw_start_failed",
          `Port ${target.port} is already occupied by a non-pi-ardia process.`,
        );
      }
    }

    const requirePiAuth =
      request.requirePiAuth === true || deps.env.PI_ARDIA_REQUIRE_PI_AUTH === "1";
    if (requirePiAuth && authStatus === "missing") {
      return errorResponse(
        "auth_missing",
        "No Pi provider authentication found in ~/.pi/agent/auth.json, models.json, or environment.",
      );
    }

    const augmentedPath = buildAugmentedPath(
      nodeResolved.nodePath,
      [],
      deps.env.PATH ?? "",
      deps.platform,
      deps.homeDir,
    );
    const piResolved = await deps.resolvePiExecutable(augmentedPath, config.piPath);
    if (!piResolved.found || !piResolved.path) {
      return errorResponse(
        "pi_not_found",
        "Could not locate the `pi` CLI executable.",
        config.piPath
          ? `configured piPath not found: ${config.piPath}`
          : "Install with: npm install -g @earendil-works/pi-coding-agent",
      );
    }

    const bridgeSpec = deps.resolveBridgeSpec(config, augmentedPath);
    if (!bridgeSpec) {
      return errorResponse(
        "piw_not_found",
        "Could not locate the pi-ardia bridge entry.",
        config.repoRoot
          ? `checked repoRoot: ${config.repoRoot}`
          : "Run pnpm build:ext or configure bridgeEntry in native-host.json",
      );
    }

    const token = randomBytes(16).toString("hex");
    const idleTimeoutSec =
      typeof request.idleTimeoutSec === "number" && Number.isFinite(request.idleTimeoutSec)
        ? Math.max(0, Math.round(request.idleTimeoutSec))
        : typeof config.idleTimeoutSec === "number" && Number.isFinite(config.idleTimeoutSec)
          ? Math.max(0, Math.round(config.idleTimeoutSec))
          : 0;

    const args = [
      bridgeSpec.entry,
      ...(bridgeSpec.webDir ? ["--serve", bridgeSpec.webDir] : []),
      "--port",
      String(target.port),
      "--pi",
      piResolved.path,
      ...(idleTimeoutSec > 0 ? ["--idle-timeout", String(idleTimeoutSec)] : ["--no-idle"]),
    ];

    const logPath = join(deps.stateDir, "native-bridge.log");
    const childEnv: NodeJS.ProcessEnv = {
      ...deps.env,
      PATH: augmentedPath,
      // Pass bridge secret via env instead of argv so it does not show up in `ps`.
      PI_ARDIA_BRIDGE_TOKEN: token,
      // Disable background IDE companion auto-install probes (e.g. `code --list-extensions`).
      PI_WEBVIEW_AUTO_INSTALL: deps.env.PI_WEBVIEW_AUTO_INSTALL ?? "0",
    };

    let spawned: { handle: SpawnedBridgeHandle; logStartOffset: number };
    try {
      spawned = deps.spawnBridge({
        nodePath: nodeResolved.nodePath,
        args,
        cwd: bridgeSpec.cwd,
        env: childEnv,
        logPath,
      });
    } catch (error) {
      return errorResponse(
        "piw_start_failed",
        "Failed to spawn pi-ardia bridge process.",
        error instanceof Error ? error.message : String(error),
      );
    }

    const { handle, logStartOffset } = spawned;
    const childState: {
      spawnError: Error | null;
      exited: { code: number | null; signal: NodeJS.Signals | null } | null;
    } = { spawnError: null, exited: null };
    handle.once("error", (error) => {
      childState.spawnError = error;
    });
    handle.once("exit", (code, signal) => {
      childState.exited = { code, signal };
    });
    handle.unref();

    while (deps.now() <= deadline) {
      if (childState.spawnError) {
        return errorResponse(
          "piw_start_failed",
          "Failed to start pi-ardia bridge process.",
          childState.spawnError.message,
        );
      }
      if (childState.exited) {
        const tail = deps.readLogTail(logPath, logStartOffset);
        return errorResponse(
          "piw_start_failed",
          `pi-ardia bridge exited before becoming ready (code=${childState.exited.code ?? childState.exited.signal ?? "unknown"}).`,
          tail,
        );
      }
      // Single-call readiness poll validating product + token + returning wsUrl.
      const probe = await probeBridgeEndpoint(target.port, deps.fetchImpl, token, 1_000);
      if (probe.status === "ok") {
        const pid = handle.pid;
        if (typeof pid === "number") {
          deps.writeLock({
            pid,
            port: target.port,
            token,
            startedAt: new Date(deps.now()).toISOString(),
            bindIp: "127.0.0.1",
          });
        }
        return successResponse(target.port, probe.wsUrl, true, authStatus, pid);
      }
      await deps.sleep(POLL_INTERVAL_MS);
    }

    if (typeof handle.pid === "number") {
      deps.killProcess(handle.pid, "SIGTERM");
    }
    const tail = deps.readLogTail(logPath, logStartOffset);
    return errorResponse(
      "startup_timeout",
      `pi-ardia bridge did not become ready within ${timeoutMs}ms.`,
      tail,
    );
  } finally {
    releaseLauncherLock(launcherLockPath, process.pid);
  }
}

export function runNativeHostStdio(deps?: NativeHostDeps): void {
  const hostDeps = deps ?? createDefaultNativeHostDeps();
  let queue: Promise<void> = Promise.resolve();
  let stdinEnded = false;
  let pendingCount = 0;

  const maybeExit = () => {
    if (stdinEnded && pendingCount === 0) {
      if (process.stdout.writableLength > 0) {
        process.stdout.once("drain", () => process.exit(0));
      } else {
        process.exit(0);
      }
    }
  };

  const writeResponse = (response: NativeLauncherResponse) => {
    try {
      const frame = encodeNativeMessage(response);
      process.stdout.write(frame);
    } catch (error) {
      const fallback = encodeNativeMessage(
        errorResponse(
          "piw_start_failed",
          "Failed to encode native launcher response.",
          error instanceof Error ? error.message : String(error),
        ),
      );
      process.stdout.write(fallback);
    }
  };

  const decoder = createNativeMessageDecoder(
    (message) => {
      pendingCount++;
      queue = queue.then(async () => {
        try {
          const response = await handleNativeLauncherRequest(message, hostDeps);
          writeResponse(response);
        } catch (error) {
          writeResponse(
            errorResponse(
              "piw_start_failed",
              "Unexpected error inside native launcher host.",
              error instanceof Error ? error.message : String(error),
            ),
          );
        } finally {
          pendingCount--;
          maybeExit();
        }
      });
    },
    {
      onError(error) {
        writeResponse(errorResponse("invalid_request", error.message));
      },
    },
  );

  process.stdin.on("data", (chunk: Buffer | string) => {
    decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  process.stdin.on("end", () => {
    stdinEnded = true;
    maybeExit();
  });
  process.stdin.on("error", () => {
    stdinEnded = true;
    maybeExit();
  });
  process.stdin.resume();
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  runNativeHostStdio();
}
