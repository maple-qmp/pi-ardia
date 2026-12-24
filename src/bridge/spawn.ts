// Cross-platform `pi` binary resolution.

import { accessSync, constants, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  win32,
} from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function piBinName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "pi.cmd" : "pi";
}

export function findOnPath(
  bin: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathEnv = process.env.PATH ?? "";
  const sep = platform === "win32" ? ";" : ":";
  const exts = platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  const pathApi = platform === "win32" ? win32 : posix;
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = pathApi.join(dir, bin + ext);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Next candidate.
      }
    }
  }
  return null;
}

export interface PiResolution {
  command: string;
  found: boolean;
  path: string | null;
}

export interface DirectNodeInvocation {
  node: string;
  script: string;
  env?: NodeJS.ProcessEnv;
}

export function resolveDirectNode(
  piPath: string | null,
  platform: NodeJS.Platform = process.platform,
): DirectNodeInvocation | null {
  if (platform !== "win32" || !piPath) return null;
  const exe = process.execPath.toLowerCase();
  const isNode =
    /node(\.exe)?$/.test(exe) && !/(electron|code|code-insiders)(\.exe)?$/.test(exe);
  const node = isNode
    ? process.execPath
    : (findOnPath("node.exe", platform) ?? fallbackNodePath());
  if (!node) return null;
  const launcher = parseShimScript(piPath);
  if (!launcher) return null;
  const managed = resolveManagedPiLauncher(launcher);
  return managed
    ? {
        node,
        script: managed.script,
        env: { PI_MANAGED_INSTALL_ROOT: managed.installRoot },
      }
    : { node, script: launcher };
}

function resolveManagedPiLauncher(
  launcher: string,
): { script: string; installRoot: string } | null {
  if (basename(launcher).toLowerCase() !== "pi-launcher.js") return null;
  try {
    const agentDir = dirname(dirname(launcher));
    const installRoot = join(agentDir, "install");
    const version = readFileSync(join(installRoot, "current-version"), "utf8").trim();
    if (!version || version === "." || version === ".." || !/^[0-9A-Za-z._+-]+$/.test(version)) {
      return null;
    }
    const packageDir = join(
      installRoot,
      "releases",
      version,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    const packageJson = JSON.parse(
      readFileSync(join(packageDir, "package.json"), "utf8"),
    ) as { bin?: string | Record<string, string> };
    const binPath = typeof packageJson.bin === "string" ? packageJson.bin : packageJson.bin?.pi;
    if (!binPath) return null;
    const script = resolve(packageDir, binPath);
    const localPath = relative(packageDir, script);
    if (localPath.startsWith("..") || isAbsolute(localPath) || !statSync(script).isFile()) {
      return null;
    }
    return { script, installRoot };
  } catch {
    return null;
  }
}

function fallbackNodePath(): string | null {
  const pf = process.env.ProgramFiles;
  const pfX86 = process.env["ProgramFiles(x86)"];
  const candidates = [
    pf ? join(pf, "nodejs", "node.exe") : null,
    pfX86 ? join(pfX86, "nodejs", "node.exe") : null,
  ].filter((p): p is string => p !== null);
  for (const p of candidates) {
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // Next candidate.
    }
  }
  return null;
}

function parseShimScript(shim: string): string | null {
  let text: string;
  try {
    text = readFileSync(shim, "utf8");
  } catch {
    return null;
  }
  const localLauncher = text.match(/\bnode(?:\.exe)?\s+"%~dp0([^"\r\n]+\.js)"/i)?.[1];
  if (
    localLauncher &&
    !localLauncher.includes("..") &&
    !localLauncher.startsWith("\\") &&
    !localLauncher.startsWith("/") &&
    !localLauncher.includes(":")
  ) {
    const script = join(dirname(shim), ...localLauncher.split(/[\\/]+/));
    try {
      accessSync(script, constants.X_OK);
      return script;
    } catch {
      return null;
    }
  }
  const marker = "node_modules\\";
  const i = text.indexOf(marker);
  if (i < 0) return null;
  let end = i + marker.length;
  while (end < text.length && !/["'%\s]/.test(text[end] ?? "")) end++;
  const rel = text.slice(i + marker.length, end).replace(/\//g, "\\");
  if (!rel.toLowerCase().endsWith(".js") || rel.includes("..")) return null;
  const script = join(dirname(shim), "node_modules", rel);
  try {
    accessSync(script, constants.X_OK);
    return script;
  } catch {
    return null;
  }
}

export function resolvePi(
  platform: NodeJS.Platform = process.platform,
  override?: string | undefined,
): PiResolution {
  const requested = (override ?? "").trim();
  if (requested) {
    if (requested.includes("/") || requested.includes("\\")) {
      try {
        accessSync(requested, constants.X_OK);
        return { command: requested, found: true, path: requested };
      } catch {
        return { command: requested, found: false, path: null };
      }
    }
    const onPath = findOnPath(requested, platform);
    return { command: requested, found: onPath !== null, path: onPath };
  }
  const bin = piBinName(platform);
  const path = findOnPath(bin, platform);
  return { command: bin, found: path !== null, path };
}

export function findPiFallback(
  platform: NodeJS.Platform = process.platform,
): PiResolution | null {
  const home = homedir();
  const candidates =
    platform === "win32"
      ? process.env.APPDATA
        ? [join(process.env.APPDATA, "npm", piBinName(platform))]
        : []
      : [
          join(home, ".local", "bin", piBinName(platform)),
          join(home, ".npm-global", "bin", piBinName(platform)),
          join(home, ".npm-packages", "bin", piBinName(platform)),
          join(home, ".node", "bin", piBinName(platform)),
          join(home, ".local", "share", "pnpm", piBinName(platform)),
          join(home, ".bun", "bin", piBinName(platform)),
          join(home, ".volta", "bin", piBinName(platform)),
          join(home, ".cargo", "bin", piBinName(platform)),
          "/usr/local/bin/" + piBinName(platform),
          "/opt/homebrew/bin/" + piBinName(platform),
        ];
  for (const p of candidates) {
    try {
      accessSync(p, constants.X_OK);
      return { command: p, found: true, path: p };
    } catch {
      // Next candidate.
    }
  }
  if (platform !== "win32") {
    try {
      const piNodeDir = join(home, ".local", "share", "pi-node");
      for (const entry of readdirSync(piNodeDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith("node-")) continue;
        const p = join(piNodeDir, entry.name, "bin", piBinName(platform));
        try {
          accessSync(p, constants.X_OK);
          return { command: p, found: true, path: p };
        } catch {
          // Next version.
        }
      }
    } catch {
      // No pi-node dir.
    }
  }
  return null;
}

let shellProbePromise: Promise<PiResolution | null> | null = null;

export function findPiViaShell(): Promise<PiResolution | null> {
  if (!shellProbePromise) shellProbePromise = probeShell();
  return shellProbePromise;
}

async function probeShell(): Promise<PiResolution | null> {
  if (process.platform === "win32") return null;
  const shells = [
    ...new Set([process.env.SHELL, "bash", "zsh", "sh"].filter((s): s is string => !!s)),
  ];
  const variants: string[][] = [["-lic"], ["-ic"], ["-lc"]];
  for (const flags of variants) {
    for (const shell of shells) {
      try {
        const { stdout } = await execFileAsync(shell, [...flags, "command -v pi"], {
          timeout: 6000,
        });
        const p = stdout.trim().split(/\r?\n/)[0] ?? "";
        if (p) {
          try {
            accessSync(p, constants.X_OK);
            return { command: p, found: true, path: p };
          } catch {
            // Try next variant.
          }
        }
      } catch {
        // Shell missing or command failed.
      }
    }
  }
  return null;
}
