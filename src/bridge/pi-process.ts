// `pi --mode rpc` subprocess manager with startup-info-<pid>.json cleanup.

import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { createJsonlParser, writeJsonl } from "./jsonl.ts";
import { isModelConfigError } from "./pi-config-errors.ts";
import { resolveDirectNode } from "./spawn.ts";
import { sessionHistoryPrefix } from "./sessions.ts";
import { cleanupStartupInfo } from "./startup-info.ts";

export interface PiProcessOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  args?: string[];
  startupInfoDir?: string;
  sessionDir?: string;
}

export type PiExitKind = "spawn" | "config";

export interface PiProcessCallbacks {
  onEvent: (event: Record<string, unknown>) => void;
  onExit?: (
    code: number | null,
    signal: NodeJS.Signals | null,
    error?: string,
    kind?: PiExitKind,
  ) => void;
  onBoot?: () => void;
  onStderr?: (line: string) => void;
  onNotify?: (n: { title: string; body: string }) => void;
  log?: (msg: string) => void;
}

export class PiProcess {
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private lastPid: number | undefined;
  private stopping = false;
  private restarts = 0;
  private sending = false;
  private queue: unknown[] = [];
  private historySession?: { path: string; id: string };
  private historyPrefixes = new Map<string, unknown[]>();
  private stabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private spawnError = false;
  private bootWatchdog: ReturnType<typeof setTimeout> | null = null;
  private booted = false;
  private stderrTail: string[] = [];
  private command: string;
  private cb: PiProcessCallbacks;
  private opts: PiProcessOptions;

  constructor(command: string, cb: PiProcessCallbacks, opts: PiProcessOptions = {}) {
    this.command = command;
    this.cb = cb;
    this.opts = opts;
  }

  get running(): boolean {
    return this.child !== null;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  start(): void {
    if (this.stopping || this.child) return;
    this.restartTimer = null;
    this.spawnError = false;
    this.historySession = undefined;
    this.historyPrefixes.clear();
    const args = ["--mode", "rpc", ...(this.opts.args ?? [])];
    const direct = resolveDirectNode(this.command);
    const childEnv = direct?.env
      ? { ...(this.opts.env ?? process.env), ...direct.env }
      : this.opts.env;
    const childOpts = {
      stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
      ...(childEnv ? { env: childEnv } : {}),
      ...(this.opts.cwd ? { cwd: this.opts.cwd } : {}),
    };
    const child = direct
      ? spawn(direct.node, [direct.script, ...args], childOpts)
      : process.platform === "win32"
        ? spawn("cmd", ["/c", this.command, ...args], childOpts)
        : spawn(this.command, args, childOpts);
    this.cb.log?.(
      `spawn: ${direct ? `${direct.node} ${direct.script}` : this.command} ${args.join(" ")}`,
    );
    this.child = child;
    this.lastPid = child.pid;
    this.booted = false;
    this.stderrTail = [];
    this.bootWatchdog = setTimeout(() => {
      this.bootWatchdog = null;
      if (this.stopping || this.booted || !this.child) return;
      this.cb.log?.("pi startup still pending after 45s; waiting for RPC readiness");
    }, 45_000);

    child.stdin.on("error", (err) => {
      if (!this.stopping) this.cb.log?.(`stdin pi: ${err.message}`);
    });

    const parser = createJsonlParser((line) => {
      let payload: unknown;
      if (!this.booted) {
        this.booted = true;
        if (this.bootWatchdog) {
          clearTimeout(this.bootWatchdog);
          this.bootWatchdog = null;
        }
        this.stabilityTimer = setTimeout(() => {
          this.restarts = 0;
        }, 30_000);
        this.cb.onBoot?.();
      }
      try {
        payload = JSON.parse(line);
      } catch {
        this.cb.log?.(`non-JSON line from pi ignored: ${line.slice(0, 120)}`);
        return;
      }
      const event = payload as Record<string, unknown>;
      if (event.type === "response") this.handleHistoryResponse(event);
      this.cb.onEvent(event);
    });
    child.stdout.on("data", (chunk: Buffer) => parser.push(chunk));
    child.stdout.on("end", () => parser.flush());

    let stderrBuffer = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuffer += chunk.toString("utf-8");
      for (;;) {
        const oscStart = stderrBuffer.indexOf("\u001b]");
        if (oscStart < 0) break;
        const after = stderrBuffer.slice(oscStart + 2);
        const termIdx = after.search(/\u0007|\u001b\\/);
        if (termIdx === -1) break;
        const content = after.slice(0, termIdx);
        const notifyPrefix = "777;notify;";
        if (content.startsWith(notifyPrefix)) {
          const rest = content.slice(notifyPrefix.length);
          const semi = rest.indexOf(";");
          const title = semi === -1 ? "" : rest.slice(0, semi);
          const body = semi === -1 ? rest : rest.slice(semi + 1);
          if (title || body.trim()) this.cb.onNotify?.({ title, body });
        }
        stderrBuffer = stderrBuffer.slice(0, oscStart) + after.slice(termIdx + 1);
      }
      let idx: number;
      while ((idx = stderrBuffer.indexOf("\n")) !== -1) {
        const line = stderrBuffer.slice(0, idx);
        stderrBuffer = stderrBuffer.slice(idx + 1);
        if (line.trim()) {
          this.rememberStderr(line);
          this.cb.onStderr?.(line);
        }
      }
    });
    child.stderr.on("end", () => {
      if (stderrBuffer.trim()) {
        this.rememberStderr(stderrBuffer);
        this.cb.onStderr?.(stderrBuffer);
      }
    });

    child.on("error", (err) => {
      if (this.stopping) return;
      this.spawnError = true;
      this.clearTimers();
      this.cleanupCurrentStartupInfo();
      this.child = null;
      this.cb.log?.(`spawn pi failed: ${err.message}`);
      this.cb.onExit?.(null, null, err.message, "spawn");
    });

    child.on("exit", (code, signal) => {
      if (this.spawnError) return;
      this.clearTimers();
      this.cleanupCurrentStartupInfo();
      this.child = null;
      if (this.stopping) return;
      const configError = this.stderrTail.find((line) => isModelConfigError(line));
      if (configError) {
        this.cb.log?.("pi: invalid model/provider config — skipping retry");
        this.cb.onExit?.(code, signal, configError.trim(), "config");
        return;
      }
      this.restarts++;
      if (this.restarts > 5) {
        this.cb.log?.("pi kept crashing — stopping retries");
        this.cb.onExit?.(code, signal);
        return;
      }
      this.cb.log?.(`pi exited (code=${code}, signal=${signal}); restarting in 1s`);
      this.restartTimer = setTimeout(() => this.start(), 1_000);
    });
  }

  private clearTimers(): void {
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }
    if (this.bootWatchdog) {
      clearTimeout(this.bootWatchdog);
      this.bootWatchdog = null;
    }
  }

  private cleanupCurrentStartupInfo(): void {
    if (this.lastPid !== undefined) {
      cleanupStartupInfo(this.lastPid, this.opts.startupInfoDir);
    }
  }

  private handleHistoryResponse(event: Record<string, unknown>): void {
    const data = event.data as Record<string, unknown> | undefined;
    if (event.command === "get_state" && event.success) {
      this.historySession =
        typeof data?.sessionFile === "string" && typeof data.sessionId === "string"
          ? { path: data.sessionFile, id: data.sessionId }
          : undefined;
    } else if (event.command === "get_entries" && typeof event.id === "string") {
      const prefix = this.historyPrefixes.get(event.id);
      if (!prefix) return;
      this.historyPrefixes.delete(event.id);
      if (event.success && Array.isArray(data?.entries)) {
        data.entries = prefix.concat(data.entries);
      }
    }
  }

  send(obj: Record<string, unknown>): void {
    if (obj.type === "switch_session" || obj.type === "new_session") {
      this.historySession = undefined;
    } else if (
      obj.type === "get_entries" &&
      obj.since === undefined &&
      typeof obj.id === "string" &&
      this.historySession
    ) {
      const { path, id } = this.historySession;
      let prefix;
      try {
        prefix = sessionHistoryPrefix(path, id, this.opts.sessionDir);
      } catch {
        prefix = undefined;
      }
      if (prefix) {
        this.historyPrefixes.set(obj.id, prefix.entries);
        obj = { ...obj, since: prefix.since };
      }
    }
    this.queue.push(obj);
    this.pump();
  }

  private rememberStderr(line: string): void {
    this.stderrTail.push(line);
    if (this.stderrTail.length > 20) this.stderrTail.shift();
  }

  private pump(): void {
    if (this.sending || !this.child || !this.child.stdin.writable) return;
    const item = this.queue.shift();
    if (item === undefined) return;
    this.sending = true;
    const ok = writeJsonl(this.child.stdin, item);
    if (ok) {
      this.sending = false;
      this.pump();
    } else {
      this.child.stdin.once("drain", () => {
        this.sending = false;
        this.pump();
      });
    }
  }

  dispose(): void {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.clearTimers();
    const pid = this.child?.pid ?? this.lastPid;
    if (this.child) {
      if (process.platform === "win32" && this.child.pid !== undefined) {
        const killer = spawn("taskkill", ["/pid", String(this.child.pid), "/T", "/F"], {
          stdio: "ignore",
        });
        killer.on("error", () => {});
      } else {
        this.child.kill();
      }
    }
    this.child = null;
    if (pid !== undefined) {
      cleanupStartupInfo(pid, this.opts.startupInfoDir);
    }
  }
}
