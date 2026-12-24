// Minimal user config store and pi thinking settings reader.

import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { ThinkingSettings, UserConfig } from "../shared/protocol.ts";

export const DEFAULT_CONFIG: UserConfig = {
  theme: "system",
  locale: "zh-CN",
  historyLimit: 120,
};

function readHideThinkingBlock(path: string): boolean | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      hideThinkingBlock?: unknown;
    };
    return typeof parsed.hideThinkingBlock === "boolean"
      ? parsed.hideThinkingBlock
      : undefined;
  } catch {
    return undefined;
  }
}

export function readThinkingSettings(
  workspace?: string,
  agentDir: string = process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
): ThinkingSettings {
  let hideThinkingBlock = readHideThinkingBlock(join(agentDir, "settings.json")) ?? false;
  if (workspace) {
    hideThinkingBlock =
      readHideThinkingBlock(join(workspace, ".pi", "settings.json")) ?? hideThinkingBlock;
  }
  return { hideThinkingBlock };
}

function expandHomePrefix(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function resolveDefaultWorkspaceDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string {
  const override = env.PI_ARDIA_WORKSPACE_DIR?.trim();
  if (override) return resolve(expandHomePrefix(override, homeDir));
  const stateDir = env.PI_ARDIA_NATIVE_STATE_DIR?.trim();
  if (stateDir) return join(resolve(expandHomePrefix(stateDir, homeDir)), "workspace");
  return join(homeDir, ".pi", "pi-ardia", "workspace");
}

export function ensureWorkspaceDir(dir: string = resolveDefaultWorkspaceDir()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function userConfigDir(platform: NodeJS.Platform = process.platform): string {
  const home = homedir();
  switch (platform) {
    case "win32": {
      const windowsHome = process.env.USERPROFILE ?? home;
      return process.env.APPDATA
        ? win32.join(process.env.APPDATA, "pi-ardia")
        : win32.join(windowsHome, "AppData", "Roaming", "pi-ardia");
    }
    case "darwin":
      return posix.join(
        process.env.HOME ?? home,
        "Library",
        "Application Support",
        "pi-ardia",
      );
    default:
      return process.env.XDG_CONFIG_HOME
        ? posix.join(process.env.XDG_CONFIG_HOME, "pi-ardia")
        : posix.join(process.env.HOME ?? home, ".config", "pi-ardia");
  }
}

export class ConfigStore {
  private config: UserConfig;
  private dir: string;

  constructor(dir: string = userConfigDir()) {
    this.dir = dir;
    this.config = this.read();
  }

  private configPath(): string {
    return join(this.dir, "config.json");
  }

  private read(): UserConfig {
    try {
      const raw = readFileSync(this.configPath(), "utf-8");
      const parsed = JSON.parse(raw) as Partial<UserConfig>;
      return { ...DEFAULT_CONFIG, ...parsed };
    } catch {
      return { ...DEFAULT_CONFIG };
    }
  }

  get(): UserConfig {
    return { ...this.config };
  }

  patch(patch: Partial<UserConfig>): UserConfig {
    this.config = { ...this.config, ...patch };
    this.write();
    return this.get();
  }

  private write(): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = this.configPath() + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.config, null, 2) + "\n");
    renameSync(tmp, this.configPath());
  }
}
