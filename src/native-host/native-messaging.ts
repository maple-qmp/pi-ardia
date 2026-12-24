// Chrome Native Messaging 4-byte LE framing (strict 1 MiB hard cap) and
// thin launcher protocol shared by the host, tools, and tests.

import type { NativeLauncherErrorCode } from "../shared/protocol.ts";

export type { NativeLauncherErrorCode };

export const PI_ARDIA_NATIVE_HOST_NAME = "com.pi_ardia.launcher";
export const NATIVE_MESSAGE_MAX_BYTES = 1024 * 1024;
export const NATIVE_RESPONSE_SOFT_MAX_BYTES = 64 * 1024;

export type NativeLauncherAction = "ensure_running" | "status" | "ping";

export interface NativeLauncherRequest {
  action: NativeLauncherAction;
  serverUrl?: string;
  port?: number;
  idleTimeoutSec?: number;
  timeoutMs?: number;
  requirePiAuth?: boolean;
}

export interface NativeLauncherSuccessResponse {
  ok: true;
  url: string;
  wsUrl: string;
  port: number;
  started: boolean;
  pid?: number;
  authStatus?: "configured" | "missing";
  hostVersion?: string;
}

export interface NativeLauncherStatusResponse {
  ok: true;
  running: boolean;
  url?: string;
  wsUrl?: string;
  port?: number;
  pid?: number;
  piFound: boolean;
  nodePath: string;
  authStatus: "configured" | "missing";
  hostVersion?: string;
}

export interface NativeLauncherErrorResponse {
  ok: false;
  errorCode: NativeLauncherErrorCode;
  error: string;
  detail?: string;
  hostVersion?: string;
}

export type NativeLauncherResponse =
  | NativeLauncherSuccessResponse
  | NativeLauncherStatusResponse
  | NativeLauncherErrorResponse;

export function encodeNativeMessage(
  payload: unknown,
  maxBytes: number = NATIVE_RESPONSE_SOFT_MAX_BYTES,
): Buffer {
  const limit = Math.min(maxBytes, NATIVE_MESSAGE_MAX_BYTES);
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  if (body.byteLength === 0 || body.byteLength > limit) {
    throw new Error(
      `Native message size ${body.byteLength} bytes exceeds allowed limit (1..${limit}).`,
    );
  }
  const frame = Buffer.allocUnsafe(4 + body.byteLength);
  frame.writeUInt32LE(body.byteLength, 0);
  body.copy(frame, 4);
  return frame;
}

export interface NativeMessageDecoderOptions {
  maxBytes?: number;
  onError?: (error: Error) => void;
}

export interface NativeMessageDecoder {
  push(chunk: Buffer): void;
  reset(): void;
}

export function createNativeMessageDecoder(
  onMessage: (message: unknown) => void,
  options?: NativeMessageDecoderOptions,
): NativeMessageDecoder {
  const maxBytes = Math.min(
    options?.maxBytes ?? NATIVE_MESSAGE_MAX_BYTES,
    NATIVE_MESSAGE_MAX_BYTES,
  );
  const onError = options?.onError;
  let buffer: Buffer = Buffer.alloc(0);

  return {
    push(chunk: Buffer): void {
      if (chunk.byteLength === 0) return;
      buffer = buffer.byteLength === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);

      while (buffer.byteLength >= 4) {
        const frameLength = buffer.readUInt32LE(0);
        if (frameLength === 0 || frameLength > maxBytes) {
          buffer = Buffer.alloc(0);
          onError?.(
            new Error(
              `Invalid native message frame length ${frameLength} (expected 1..${maxBytes}).`,
            ),
          );
          return;
        }
        if (buffer.byteLength < 4 + frameLength) return;
        const jsonBytes = buffer.subarray(4, 4 + frameLength);
        buffer = buffer.subarray(4 + frameLength);
        let parsed: unknown;
        try {
          parsed = JSON.parse(jsonBytes.toString("utf8"));
        } catch (error) {
          onError?.(
            new Error(
              `Invalid JSON in native message frame: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
          continue;
        }
        onMessage(parsed);
      }
    },
    reset(): void {
      buffer = Buffer.alloc(0);
    },
  };
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

export function sanitizeNativeDetail(
  text: string | undefined,
  maxChars = 240,
): string | undefined {
  if (!text) return undefined;
  const cleaned = text.replace(ANSI_ESCAPE_RE, "").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}
