// Per-process startup info file management with cleanup on process dispose/exit.

import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync, rmSync } from "node:fs";
import type { StartupInfo } from "../shared/protocol.ts";

export function startupInfoDir(override?: string): string {
  const dir = override?.trim() || process.env.PI_ARDIA_STARTUP_INFO_DIR?.trim();
  if (dir) return dir;
  // Matches the directory written by the pi-side extension.
  return join(homedir(), ".pi", "pi-webview");
}

export function startupInfoFile(pid?: number, dir?: string): string {
  return join(startupInfoDir(dir), `startup-info-${pid ?? process.pid}.json`);
}

export function readStartupInfo(pid?: number, dir?: string): StartupInfo | null {
  if (pid === undefined) return null;
  try {
    const data: unknown = JSON.parse(readFileSync(startupInfoFile(pid, dir), "utf8"));
    if (typeof data !== "object" || data === null) return null;
    const info = data as Partial<StartupInfo>;
    if (
      !Array.isArray(info.contextFiles) ||
      !Array.isArray(info.skills) ||
      !Array.isArray(info.extensions)
    ) {
      return null;
    }
    return {
      contextFiles: info.contextFiles,
      skills: info.skills,
      extensions: info.extensions,
    };
  } catch {
    return null;
  }
}

/** Removes startup-info-<pid>.json if present. Returns true when a file was deleted. */
export function cleanupStartupInfo(pid?: number, dir?: string): boolean {
  if (pid === undefined) return false;
  const file = startupInfoFile(pid, dir);
  try {
    const existed = existsSync(file);
    rmSync(file, { force: true });
    return existed;
  } catch {
    return false;
  }
}
