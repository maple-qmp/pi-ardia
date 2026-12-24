// Short-TTL PersistentSession lease for local browser side-panel connections.
// Closing the side panel detaches without killing running `pi` processes.

import type { RpcEvent } from "../shared/protocol.ts";

export const DEFAULT_LOCAL_PERSISTENT_IDLE_MS = 10 * 60_000;
export const DEFAULT_MAX_DETACHED_SESSIONS = 3;
export const DEFAULT_WS_HEARTBEAT_MS = 30_000;

export interface PersistentSessionOptions {
  idleMs?: number;
  now?: () => number;
}

export class PersistentSession {
  private connected = true;
  private detachedAt: number | null = null;
  private expiry?: ReturnType<typeof setTimeout>;
  private readonly expire: () => void;
  private readonly idleMs: number;
  private readonly now: () => number;
  private agent = false;
  private compacting = false;
  private stream: RpcEvent[] = [];
  private readonly tools = new Map<string, RpcEvent>();
  private queue?: RpcEvent;
  private question?: RpcEvent;
  private questionDeadline = 0;

  constructor(expire: () => void, options: PersistentSessionOptions = {}) {
    this.expire = expire;
    this.idleMs = Math.max(0, options.idleMs ?? DEFAULT_LOCAL_PERSISTENT_IDLE_MS);
    this.now = options.now ?? Date.now;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get isBusy(): boolean {
    return this.agent || this.compacting;
  }

  get detachedSince(): number | null {
    return this.detachedAt;
  }

  attach(): void {
    this.connected = true;
    this.detachedAt = null;
    clearTimeout(this.expiry);
    this.expiry = undefined;
  }

  detach(): void {
    if (!this.connected) return;
    this.connected = false;
    this.detachedAt = this.now();
    this.updateExpiry();
  }

  private updateExpiry(): void {
    clearTimeout(this.expiry);
    this.expiry = undefined;
    if (!this.connected && !this.agent && !this.compacting && this.idleMs > 0) {
      this.expiry = setTimeout(this.expire, this.idleMs);
    }
  }

  reset(): void {
    this.agent = this.compacting = false;
    this.tools.clear();
    this.stream = [];
    this.question = this.queue = undefined;
    this.updateExpiry();
  }

  dispose(): void {
    clearTimeout(this.expiry);
    this.expiry = undefined;
  }

  answered(id: unknown): void {
    if (this.question?.id === id) this.question = undefined;
  }

  record(event: RpcEvent): void {
    switch (event.type) {
      case "agent_start":
      case "turn_start":
        this.agent = true;
        this.updateExpiry();
        break;
      case "agent_settled":
        this.agent = false;
        this.stream = [];
        this.tools.clear();
        this.question = undefined;
        this.updateExpiry();
        break;
      case "compaction_start":
      case "compaction_end":
        this.compacting = event.type === "compaction_start";
        this.updateExpiry();
        break;
      case "message_start":
        if ((event.message as { role?: string })?.role === "assistant") {
          this.stream = [event];
        }
        if (!this.agent) this.updateExpiry();
        break;
      case "message_update":
        if (this.stream.length) appendDelta(this.stream, event);
        break;
      case "message_end":
        if ((event.message as { role?: string })?.role === "assistant") this.stream = [];
        break;
      case "tool_execution_start":
        if (typeof event.toolCallId === "string") {
          this.tools.set(event.toolCallId, {
            type: event.type,
            toolCallId: event.toolCallId,
          });
        }
        break;
      case "tool_execution_end":
        if (typeof event.toolCallId === "string") this.tools.delete(event.toolCallId);
        break;
      case "queue_update":
        this.queue = event;
        break;
      case "extension_ui_request":
        if (["confirm", "input", "select", "editor"].includes(String(event.method))) {
          this.question = event;
          this.questionDeadline =
            typeof event.timeout === "number" && event.timeout > 0
              ? this.now() + event.timeout
              : Infinity;
        }
        break;
    }
  }

  snapshot(): RpcEvent[] {
    const events: RpcEvent[] = [];
    if (this.agent) events.push({ type: "agent_start" });
    if (this.compacting) events.push({ type: "compaction_start" });
    if (this.queue) events.push(this.queue);
    // Emit message_start / message_update before tool_execution_start so replayed
    // tool cards already exist when transitioning into "running".
    for (const event of this.stream) events.push(event);
    for (const tool of this.tools.values()) events.push(tool);
    if (this.question && this.now() < this.questionDeadline) events.push(this.question);
    return events;
  }
}

export interface EvictableDetachedChannel {
  readonly detached: boolean;
  readonly detachedSince: number | null;
  readonly busy: boolean;
  dispose: () => void;
}

/**
 * Enforces an upper bound on retained detached sessions using LRU order.
 * Idle detached channels are always evicted before busy ones.
 */
export function evictOverflowDetachedChannels<T extends EvictableDetachedChannel>(
  channels: Iterable<T>,
  maxDetached: number,
): T[] {
  const limit = Math.max(0, Math.floor(maxDetached));
  const detached: T[] = [];
  for (const ch of channels) {
    if (ch.detached) detached.push(ch);
  }
  const overflow = detached.length - limit;
  if (overflow <= 0) return [];

  detached.sort((a, b) => {
    if (a.busy !== b.busy) return a.busy ? 1 : -1;
    return (a.detachedSince ?? 0) - (b.detachedSince ?? 0);
  });

  const evicted = detached.slice(0, overflow);
  for (const ch of evicted) {
    ch.dispose();
  }
  return evicted;
}

function appendDelta(stream: RpcEvent[], event: RpcEvent): void {
  const delta = event.assistantMessageEvent as RpcEvent | undefined;
  if (
    !delta ||
    delta.type === "text_end" ||
    delta.type === "text_start" ||
    delta.type === "thinking_start"
  ) {
    return;
  }
  const previous = stream.at(-1)?.assistantMessageEvent as RpcEvent | undefined;
  if (
    previous?.type === delta.type &&
    previous.contentIndex === delta.contentIndex &&
    typeof previous.delta === "string" &&
    typeof delta.delta === "string"
  ) {
    previous.delta += delta.delta;
    return;
  }
  stream.push({ type: "message_update", assistantMessageEvent: { ...delta } });
}
