// Extension-side helper to invoke the local Native Messaging launcher host
// and receive `wsUrl` directly without an extra `/bridge-config.json` round-trip.

import {
  type NativeLaunchErrorCode,
  type NativeLauncherErrorCode,
  buildBrowserWsUrl,
} from "../shared/protocol.ts";

export const PI_ARDIA_NATIVE_HOST_NAME = "com.pi_ardia.launcher";
const DEFAULT_NATIVE_LAUNCH_TIMEOUT_MS = 20_000;
const MISSING_HOST_RE =
  /not found|forbidden|not allowed|specified native messaging host|no such native/i;

const KNOWN_LAUNCHER_ERROR_CODES = new Set<NativeLauncherErrorCode>([
  "node_not_found",
  "pi_not_found",
  "piw_not_found",
  "piw_start_failed",
  "startup_timeout",
  "auth_missing",
  "invalid_request",
]);

function normalizeLauncherErrorCode(raw: unknown): NativeLaunchErrorCode {
  if (
    typeof raw === "string" &&
    KNOWN_LAUNCHER_ERROR_CODES.has(raw as NativeLauncherErrorCode)
  ) {
    return raw as NativeLauncherErrorCode;
  }
  return "native-host-start-failed";
}

export interface NativePortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
}

export interface NativeRuntimeLike {
  id?: string;
  connectNative?(application: string): NativePortLike;
  lastError?: { message?: string };
}

export interface NativeLaunchResult {
  url: string;
  wsUrl: string;
  port: number;
  started: boolean;
  pid?: number;
  authStatus?: "configured" | "missing";
}

export class NativeLaunchError extends Error {
  readonly code: NativeLaunchErrorCode;
  readonly detail?: string;

  constructor(code: NativeLaunchErrorCode, message: string, detail?: string) {
    super(message);
    this.name = "NativeLaunchError";
    this.code = code;
    if (detail) this.detail = detail;
  }
}

export interface NativeLaunchOptions {
  api?: { runtime?: NativeRuntimeLike } | null;
  hostName?: string;
  port?: number;
  timeoutMs?: number;
  idleTimeoutSec?: number;
  requirePiAuth?: boolean;
}

const inFlightLaunches = new Map<string, Promise<NativeLaunchResult>>();

export function ensureLocalBridgeViaNativeHost(
  serverUrl: string,
  options?: NativeLaunchOptions,
): Promise<NativeLaunchResult> {
  const runtime =
    options?.api !== undefined
      ? options.api?.runtime
      : (globalThis as unknown as { chrome?: { runtime?: NativeRuntimeLike } }).chrome
          ?.runtime;
  const hostName = options?.hostName ?? PI_ARDIA_NATIVE_HOST_NAME;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_NATIVE_LAUNCH_TIMEOUT_MS;

  if (!runtime?.connectNative) {
    return Promise.reject(
      new NativeLaunchError(
        "native-host-not-installed",
        "Chrome Native Messaging is unavailable in this extension runtime.",
      ),
    );
  }

  const key = `${hostName}:${options?.port ?? serverUrl}`;
  const existing = inFlightLaunches.get(key);
  if (existing) return existing;

  const task = new Promise<NativeLaunchResult>((resolve, reject) => {
    let settled = false;
    let port: NativePortLike | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (port) {
        const current = port;
        port = null;
        try {
          current.disconnect();
        } catch {
          // Already disconnected.
        }
      }
    };

    const fail = (error: NativeLaunchError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const succeed = (result: NativeLaunchResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    try {
      port = runtime.connectNative!(hostName);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      fail(
        new NativeLaunchError(
          MISSING_HOST_RE.test(msg)
            ? "native-host-not-installed"
            : "native-host-start-failed",
          msg,
          msg,
        ),
      );
      return;
    }

    timer = setTimeout(() => {
      fail(
        new NativeLaunchError(
          "native-host-timeout",
          `Timed out waiting for native launcher host after ${timeoutMs}ms.`,
        ),
      );
    }, timeoutMs);

    port.onMessage.addListener((raw) => {
      const msg = raw as {
        ok?: unknown;
        url?: unknown;
        wsUrl?: unknown;
        port?: unknown;
        started?: unknown;
        pid?: unknown;
        authStatus?: unknown;
        errorCode?: unknown;
        error?: unknown;
        detail?: unknown;
      };
      if (
        msg &&
        msg.ok === true &&
        typeof msg.url === "string" &&
        typeof msg.wsUrl === "string" &&
        typeof msg.port === "number"
      ) {
        let wsUrl: string;
        try {
          wsUrl = buildBrowserWsUrl(msg.wsUrl);
        } catch (error) {
          fail(
            new NativeLaunchError(
              "native-host-start-failed",
              "Native launcher host returned an invalid wsUrl.",
              error instanceof Error ? error.message : String(error),
            ),
          );
          return;
        }
        succeed({
          url: msg.url,
          wsUrl,
          port: msg.port,
          started: msg.started === true,
          ...(typeof msg.pid === "number" ? { pid: msg.pid } : {}),
          ...(msg.authStatus === "configured" || msg.authStatus === "missing"
            ? { authStatus: msg.authStatus }
            : {}),
        });
        return;
      }
      fail(
        new NativeLaunchError(
          normalizeLauncherErrorCode(msg?.errorCode),
          typeof msg?.error === "string" && msg.error.trim()
            ? msg.error.trim()
            : "Native launcher host failed to start pi-ardia bridge.",
          typeof msg?.detail === "string" ? msg.detail : undefined,
        ),
      );
    });

    port.onDisconnect.addListener(() => {
      if (settled) return;
      const lastErr = runtime.lastError?.message?.trim() ?? "";
      fail(
        new NativeLaunchError(
          !lastErr || MISSING_HOST_RE.test(lastErr)
            ? "native-host-not-installed"
            : "native-host-start-failed",
          lastErr || "Native messaging host is not installed.",
          lastErr || undefined,
        ),
      );
    });

    port.postMessage({
      action: "ensure_running",
      serverUrl,
      ...(options?.port !== undefined ? { port: options.port } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.idleTimeoutSec !== undefined
        ? { idleTimeoutSec: options.idleTimeoutSec }
        : {}),
      ...(options?.requirePiAuth !== undefined
        ? { requirePiAuth: options.requirePiAuth }
        : {}),
    });
  }).finally(() => {
    inFlightLaunches.delete(key);
  });

  inFlightLaunches.set(key, task);
  return task;
}
