export const HOST_NAME: string;
export const DEFAULT_PORT: number;

export interface ResolveManifestDirsOptions {
  browser?: string;
  manifestDir?: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallNativeHostOptions {
  extensionIds: string[];
  browser?: string;
  manifestDir?: string;
  stateDir?: string;
  repoRoot?: string;
  nodePath?: string;
  piPath?: string;
  hostEntry?: string;
  bridgeEntry?: string;
  port?: number;
  idleTimeoutSec?: number;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
}

export interface InstallNativeHostResult {
  hostName: string;
  wrapperPath: string;
  configPath: string;
  manifestPaths: string[];
  config: Record<string, unknown>;
  manifest: Record<string, unknown>;
  dryRun: boolean;
}

export interface UninstallNativeHostOptions {
  browser?: string;
  manifestDir?: string;
  stateDir?: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
}

export interface UninstallNativeHostResult {
  hostName: string;
  removed: string[];
  dryRun: boolean;
}

export function validateExtensionId(raw: string): string;
export function resolveManifestDirs(options?: ResolveManifestDirsOptions): string[];
export function buildWrapperSource(options: {
  nodePath: string;
  hostEntryPath: string;
  platform?: NodeJS.Platform;
}): string;
export function installNativeHost(
  options: InstallNativeHostOptions,
): InstallNativeHostResult;
export function uninstallNativeHost(
  options?: UninstallNativeHostOptions,
): UninstallNativeHostResult;
export function parseInstallArgs(argv: string[]): Record<string, unknown>;
