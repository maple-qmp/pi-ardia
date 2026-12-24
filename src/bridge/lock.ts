// Single-instance loopback bridge lock file (~/.pi/pi-ardia/bridge.json).

import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export interface BridgeLock {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
  bindIp?: string;
}

export function lockPath(overridePath?: string): string {
  const direct = overridePath?.trim();
  if (direct) return direct;
  const override = process.env.PI_ARDIA_LOCK_PATH?.trim();
  if (override) return override;
  const stateDir = process.env.PI_ARDIA_NATIVE_STATE_DIR?.trim();
  if (stateDir) return join(stateDir, "bridge.json");
  return join(homedir(), ".pi", "pi-ardia", "bridge.json");
}

export function readLock(path?: string): BridgeLock | null {
  try {
    const raw = readFileSync(lockPath(path), "utf-8");
    const parsed = JSON.parse(raw) as Partial<BridgeLock>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.port === "number" &&
      typeof parsed.token === "string"
    ) {
      return parsed as BridgeLock;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeLock(info: BridgeLock, path?: string): void {
  const target = lockPath(path);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, JSON.stringify(info, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(target, 0o600);
  } catch {
    // Best-effort on platforms without POSIX modes.
  }
}

export function clearLock(expectedPid?: number, path?: string): void {
  const target = lockPath(path);
  try {
    if (expectedPid !== undefined) {
      const lock = readLock(target);
      if (!lock || lock.pid !== expectedPid) return;
    }
    rmSync(target, { force: true });
  } catch {
    // Next startup validates liveness anyway.
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function healthCheck(
  port: number,
  token: string,
  timeoutMs = 1500,
): Promise<boolean> {
  try {
    const res = await fetch(
      `http://127.0.0.1:${port}/health?token=${encodeURIComponent(token)}`,
      { signal: AbortSignal.timeout(timeoutMs) },
    );
    return res.ok;
  } catch {
    return false;
  }
}
