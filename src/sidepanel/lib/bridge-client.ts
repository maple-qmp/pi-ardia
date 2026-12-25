// Side Panel bridge client wrapping Native Messaging launch + loopback WebSocket.
// Enforces POLA-118 / POLA-120 / POLA-121 contracts:
// 1. Always attaches `client=browser` via `buildBrowserWsUrl`.
// 2. Issues follow-up `get_state` if `switch_session` / `new_session` omits `sessionId`.
// 3. Unlocks composer at 0ms when state + history load with no error logs.
// 4. Halts auto-reconnect on close code 4002 (`bridge_stopped`) and 4001 (`taken_over`).
// 5. Never auto-retries NativeLaunchError; exposes exact `--browser ardia` install command.

import {
  NativeLaunchError,
  type NativeLaunchResult,
  ensureLocalBridgeViaNativeHost,
} from "../../extension/native-launcher.ts";
import {
  type BranchInSessionResult,
  type ForkSessionFromEntryResult,
  BRIDGE_CLOSE_CODE_STOPPED,
  BRIDGE_CLOSE_CODE_TAKEN_OVER,
  DEFAULT_BRIDGE_PORT,
  type Frame,
  type GetMessagesRpcResponse,
  type IdeRequest,
  type IdeResponse,
  type LocaleId,
  type NativeLaunchErrorCode,
  type RpcCommand,
  type RpcEvent,
  type SessionInfo,
  type SessionListResult,
  type SessionReferenceSummary,
  type SlashCommandDescriptor,
  type SlashCommandSource,
  type ThemePreference,
  type ThinkingSettings,
  type UserConfig,
  buildBrowserWsUrl,
  rpc,
} from "../../shared/protocol.ts";
import { randomId } from "../../shared/random-id.ts";
import {
  type KeyValueStorage,
  buildInstallCommand,
  createBrowserStorage,
} from "./chrome.ts";
import {
  type ChatState,
  type ChatMessage,
  appendOptimisticUserMessage,
  applyRpcEvent,
  createEmptyChatState,
  parseHistoryMessages,
  replayLiveEvents,
  resetStreamingState,
} from "./chat-state.ts";
import { canUnlockComposer } from "./session-loading.ts";
import { summarizeUserMessageText } from "../../shared/skill-blocks.ts";
import {
  type ForkMessageEntry,
  type SessionEntryLike,
  matchForkEntryId,
  resolveActiveBranchEntryId,
} from "./message-actions.ts";
import {
  clampThinkingLevel,
  deriveThinkingLevelsFromModel,
  resolveAvailableThinkingLevels,
} from "./thinking-levels.ts";

export const STORAGE_KEY_SESSION_ID = "pi_ardia_session_id";
export const DEFAULT_BRIDGE_SERVER_URL = `http://127.0.0.1:${DEFAULT_BRIDGE_PORT}`;
export const MAX_RECONNECT_ATTEMPTS = 3;
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000] as const;

export type ConnectionPhase =
  | "idle"
  | "launching"
  | "connecting"
  | "loading"
  | "connected"
  | "reconnecting"
  | "stopped"
  | "taken_over"
  | "error"
  | "disconnected";

export interface ModelDescriptor {
  id: string;
  name?: string;
  provider?: string;
  input?: string[];
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, unknown>;
  supportedThinkingLevels?: string[];
  thinkingLevels?: string[];
}

export interface BranchActionResult {
  ok: boolean;
  mode?: "in_session" | "new_session";
  prefillText?: string;
  /** Original prompt text (with injected context blocks) for faithful re-sends. */
  rawText?: string;
  sessionId?: string | null;
  sessionPath?: string | null;
  reason?: "busy" | "entry_not_found" | "cancelled" | "branch_failed";
  resyncNeeded?: boolean;
}

export interface BridgeSnapshot {
  phase: ConnectionPhase;
  reconnectAttempt: number;
  maxReconnectAttempts: number;
  errorCode: NativeLaunchErrorCode | null;
  errorMessage: string | null;
  errorDetail: string | null;
  installCommand: string | null;
  sessionId: string | null;
  sessionPath: string | null;
  sessions: SessionInfo[];
  workspace: string | null;
  currentModel: ModelDescriptor | null;
  availableModels: ModelDescriptor[];
  availableCommands: SlashCommandDescriptor[];
  commandsLoaded: boolean;
  thinkingLevel: string;
  availableThinkingLevels: string[];
  hideThinkingBlock: boolean;
  config: UserConfig | null;
  stateLoaded: boolean;
  historyLoaded: boolean;
  composerUnlocked: boolean;
  chat: ChatState;
}

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export const WS_OPEN = 1;

export interface BridgeClientOptions {
  serverUrl?: string;
  extensionId?: string;
  ensureBridge?: (serverUrl: string) => Promise<NativeLaunchResult>;
  createWebSocket?: (url: string) => WebSocketLike;
  storage?: KeyValueStorage;
  reconnectBackoffMs?: readonly number[];
  stateRetryDelayMs?: number;
  maxStateRetries?: number;
  requestTimeoutMs?: number;
  onSessionReset?: () => void;
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type BridgeListener = (snapshot: BridgeSnapshot) => void;

export type QueuedPromptMode = "steer" | "followUp";

export type SendPromptResult =
  | { ok: true }
  | { ok: false; reason: "locked" | "cancelled" | "error"; error?: string };

type ScheduledNotify =
  | { kind: "raf"; handle: number }
  | { kind: "timeout"; handle: ReturnType<typeof setTimeout> };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((x): x is string => typeof x === "string");
}

function parseModelDescriptor(raw: unknown): ModelDescriptor | null {
  const model = asRecord(raw);
  if (!model || typeof model.id !== "string") return null;
  const input = parseStringArray(model.input);
  const supportedThinkingLevels = parseStringArray(model.supportedThinkingLevels);
  const thinkingLevels = parseStringArray(model.thinkingLevels);
  const thinkingLevelMap = asRecord(model.thinkingLevelMap);
  return {
    id: model.id,
    ...(typeof model.name === "string" ? { name: model.name } : {}),
    ...(typeof model.provider === "string" ? { provider: model.provider } : {}),
    ...(input ? { input } : {}),
    ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(supportedThinkingLevels ? { supportedThinkingLevels } : {}),
    ...(thinkingLevels ? { thinkingLevels } : {}),
  };
}

function parseSlashCommandDescriptor(raw: unknown): SlashCommandDescriptor | null {
  const item = asRecord(raw);
  if (!item || typeof item.name !== "string") return null;
  const name = item.name.trim().replace(/^\/+/, "");
  if (!name) return null;
  const rawSource = typeof item.source === "string" ? item.source.toLowerCase() : "";
  const source: SlashCommandSource =
    rawSource === "prompt" || rawSource === "skill" || rawSource === "extension"
      ? rawSource
      : "extension";
  const description =
    typeof item.description === "string" && item.description.trim()
      ? item.description.trim()
      : undefined;
  return {
    name,
    ...(description ? { description } : {}),
    source,
  };
}

export class BridgeClient {
  private readonly serverUrl: string;
  private readonly extensionId?: string;
  private readonly ensureBridge: (serverUrl: string) => Promise<NativeLaunchResult>;
  private readonly createWebSocket: (url: string) => WebSocketLike;
  private readonly storage: KeyValueStorage;
  private readonly reconnectBackoffMs: readonly number[];
  private readonly stateRetryDelayMs: number;
  private readonly maxStateRetries: number;
  private readonly requestTimeoutMs: number;
  private readonly onSessionReset?: () => void;

  private readonly listeners = new Set<BridgeListener>();
  private readonly pendingRpc = new Map<string, PendingRequest>();
  private readonly pendingIde = new Map<string, PendingRequest>();

  private socket: WebSocketLike | null = null;
  private baseWsUrl: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private retriedInvalidSession = false;
  private hadConnected = false;
  private sessionEpoch = 0;
  private scheduledNotify: ScheduledNotify | null = null;
  private snapshot: BridgeSnapshot = {
    phase: "idle",
    reconnectAttempt: 0,
    maxReconnectAttempts: MAX_RECONNECT_ATTEMPTS,
    errorCode: null,
    errorMessage: null,
    errorDetail: null,
    installCommand: null,
    sessionId: null,
    sessionPath: null,
    sessions: [],
    workspace: null,
    currentModel: null,
    availableModels: [],
    availableCommands: [],
    commandsLoaded: false,
    thinkingLevel: "",
    availableThinkingLevels: [],
    hideThinkingBlock: false,
    config: null,
    stateLoaded: false,
    historyLoaded: false,
    composerUnlocked: false,
    chat: createEmptyChatState(),
  };

  constructor(options: BridgeClientOptions = {}) {
    this.serverUrl = options.serverUrl ?? DEFAULT_BRIDGE_SERVER_URL;
    this.extensionId = options.extensionId;
    this.ensureBridge =
      options.ensureBridge ??
      ((url: string) => ensureLocalBridgeViaNativeHost(url));
    this.createWebSocket =
      options.createWebSocket ?? ((url: string) => new WebSocket(url) as WebSocketLike);
    this.storage = options.storage ?? createBrowserStorage();
    this.reconnectBackoffMs = options.reconnectBackoffMs ?? RECONNECT_BACKOFF_MS;
    this.stateRetryDelayMs = options.stateRetryDelayMs ?? 300;
    this.maxStateRetries = options.maxStateRetries ?? 8;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.onSessionReset = options.onSessionReset;
  }

  getSnapshot(): BridgeSnapshot {
    return this.snapshot;
  }

  subscribe(listener: BridgeListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private update(
    patch: Partial<BridgeSnapshot>,
    opts?: { defer?: boolean },
  ): void {
    const next: BridgeSnapshot = { ...this.snapshot, ...patch };
    next.composerUnlocked = canUnlockComposer({
      connected: next.phase === "connected",
      stateLoaded: next.stateLoaded,
      historyLoaded: next.historyLoaded,
    });
    this.snapshot = next;
    if (opts?.defer) {
      this.scheduleNotify();
      return;
    }
    this.cancelScheduledNotify();
    this.notifyListeners();
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      listener(this.snapshot);
    }
  }

  /**
   * Coalesce high-frequency streaming deltas into at most one listener
   * notification per animation frame so React re-renders (and Markdown
   * re-parses) stay bounded regardless of token rate.
   */
  private scheduleNotify(): void {
    if (this.scheduledNotify || this.disposed) return;
    const flush = () => {
      this.scheduledNotify = null;
      if (!this.disposed) this.notifyListeners();
    };
    if (typeof requestAnimationFrame === "function") {
      this.scheduledNotify = { kind: "raf", handle: requestAnimationFrame(flush) };
    } else {
      this.scheduledNotify = { kind: "timeout", handle: setTimeout(flush, 16) };
    }
  }

  private cancelScheduledNotify(): void {
    const scheduled = this.scheduledNotify;
    if (!scheduled) return;
    this.scheduledNotify = null;
    if (scheduled.kind === "raf") {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scheduled.handle);
    } else {
      clearTimeout(scheduled.handle);
    }
  }

  private nextEpoch(): number {
    this.sessionEpoch += 1;
    return this.sessionEpoch;
  }

  private isEpochCurrent(epoch: number): boolean {
    return !this.disposed && epoch === this.sessionEpoch;
  }

  clearLoadErrors(): void {
    if (this.snapshot.chat.loadErrors.length === 0) return;
    this.update({
      chat: {
        ...this.snapshot.chat,
        loadErrors: [],
      },
    });
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectAllPending(reason: string): void {
    const err = new Error(reason);
    for (const pending of this.pendingRpc.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingRpc.clear();
    for (const pending of this.pendingIde.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingIde.clear();
  }

  private closeSocket(): void {
    const current = this.socket;
    this.socket = null;
    if (!current) return;
    current.onopen = null;
    current.onmessage = null;
    current.onclose = null;
    current.onerror = null;
    try {
      current.close();
    } catch {
      // Already closed.
    }
  }

  async connect(opts?: { isNew?: boolean; sessionId?: string }): Promise<void> {
    if (this.disposed) return;
    const epoch = this.nextEpoch();
    this.clearReconnectTimer();
    this.closeSocket();
    this.rejectAllPending("reconnecting");
    this.retriedInvalidSession = false;
    this.hadConnected = false;
    this.baseWsUrl = null;

    this.update({
      phase: "launching",
      errorCode: null,
      errorMessage: null,
      errorDetail: null,
      installCommand: null,
      reconnectAttempt: 0,
      stateLoaded: false,
      historyLoaded: false,
      chat: {
        ...resetStreamingState(this.snapshot.chat),
        loadErrors: [],
      },
    });

    let launch: NativeLaunchResult;
    try {
      launch = await this.ensureBridge(this.serverUrl);
      // Validate protocol and loopback host before storing or connecting.
      buildBrowserWsUrl(launch.wsUrl);
    } catch (error) {
      if (!this.isEpochCurrent(epoch)) return;
      const code: NativeLaunchErrorCode =
        error instanceof NativeLaunchError ? error.code : "native-host-start-failed";
      const message = error instanceof Error ? error.message : String(error);
      const detail = error instanceof NativeLaunchError ? error.detail ?? null : null;
      this.update({
        phase: "error",
        errorCode: code,
        errorMessage: message,
        errorDetail: detail,
        installCommand: buildInstallCommand(this.extensionId),
      });
      return;
    }

    if (!this.isEpochCurrent(epoch)) return;

    let sessionId = opts?.sessionId;
    if (!sessionId && !opts?.isNew) {
      const saved = await this.storage.get(STORAGE_KEY_SESSION_ID);
      if (!this.isEpochCurrent(epoch)) return;
      if (saved && saved.trim()) sessionId = saved.trim();
    }

    this.baseWsUrl = launch.wsUrl;
    this.openSocket(
      launch.wsUrl,
      {
        ...(sessionId ? { sessionId } : {}),
        ...(opts?.isNew ? { isNew: true } : {}),
      },
      epoch,
    );
  }

  async restart(): Promise<void> {
    await this.connect();
  }

  async reconnect(): Promise<void> {
    if (this.disposed) return;
    if (this.baseWsUrl) {
      const epoch = this.nextEpoch();
      this.clearReconnectTimer();
      this.closeSocket();
      this.rejectAllPending("reconnecting");
      this.hadConnected = false;
      this.openSocket(
        this.baseWsUrl,
        this.snapshot.sessionId ? { sessionId: this.snapshot.sessionId } : undefined,
        epoch,
      );
      return;
    }
    await this.connect();
  }

  dispose(): void {
    this.disposed = true;
    this.nextEpoch();
    this.clearReconnectTimer();
    this.closeSocket();
    this.rejectAllPending("disposed");
    this.cancelScheduledNotify();
    this.listeners.clear();
  }

  private openSocket(
    baseWsUrl: string,
    opts?: { sessionId?: string; isNew?: boolean },
    epoch = this.nextEpoch(),
  ): void {
    if (!this.isEpochCurrent(epoch)) return;
    const wsUrl = buildBrowserWsUrl(baseWsUrl, opts);
    this.update({
      phase: this.snapshot.reconnectAttempt > 0 ? "reconnecting" : "connecting",
      stateLoaded: false,
      historyLoaded: false,
    });

    const socket = this.createWebSocket(wsUrl);
    this.socket = socket;

    socket.onopen = () => {
      if (this.socket !== socket || !this.isEpochCurrent(epoch)) return;
      this.hadConnected = true;
      this.update({
        phase: "loading",
        reconnectAttempt: 0,
        errorCode: null,
        errorMessage: null,
        errorDetail: null,
      });
      void this.bootstrapSession(epoch);
    };

    socket.onmessage = (event) => {
      if (this.socket !== socket || this.disposed) return;
      this.handleMessage(event.data);
    };

    socket.onclose = (event) => {
      if (this.socket !== socket || this.disposed) return;
      this.socket = null;
      this.rejectAllPending(`socket closed (${event.code})`);
      const settledChat = resetStreamingState(this.snapshot.chat);

      if (event.code === BRIDGE_CLOSE_CODE_STOPPED) {
        this.clearReconnectTimer();
        this.update({ phase: "stopped", chat: settledChat });
        return;
      }

      if (event.code === BRIDGE_CLOSE_CODE_TAKEN_OVER) {
        this.clearReconnectTimer();
        this.update({ phase: "taken_over", chat: settledChat });
        return;
      }

      if (!this.hadConnected) {
        this.baseWsUrl = null;
        this.clearReconnectTimer();
        this.update({
          phase: "error",
          errorCode: "native-host-start-failed",
          errorMessage: "WebSocket connection failed.",
          errorDetail: event.reason ? `close ${event.code}: ${event.reason}` : `close ${event.code}`,
          installCommand: buildInstallCommand(this.extensionId),
          chat: settledChat,
        });
        return;
      }

      this.scheduleReconnect(settledChat);
    };

    socket.onerror = () => {
      // onclose handles state transitions and reconnect backoff.
    };
  }

  private scheduleReconnect(settledChat?: ChatState): void {
    if (this.disposed) return;
    const nextAttempt = this.snapshot.reconnectAttempt + 1;
    if (nextAttempt > this.reconnectBackoffMs.length) {
      this.clearReconnectTimer();
      this.update({
        phase: "disconnected",
        ...(settledChat ? { chat: settledChat } : {}),
      });
      return;
    }

    const delay =
      this.reconnectBackoffMs[nextAttempt - 1] ??
      this.reconnectBackoffMs[this.reconnectBackoffMs.length - 1] ??
      1_000;
    this.update({
      phase: "reconnecting",
      reconnectAttempt: nextAttempt,
      ...(settledChat ? { chat: settledChat } : {}),
    });
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || !this.baseWsUrl) return;
      this.openSocket(
        this.baseWsUrl,
        this.snapshot.sessionId ? { sessionId: this.snapshot.sessionId } : undefined,
        this.nextEpoch(),
      );
    }, delay);
  }

  private handleMessage(rawData: unknown): void {
    if (typeof rawData !== "string") return;
    let frame: Frame;
    try {
      frame = JSON.parse(rawData) as Frame;
    } catch {
      return;
    }

    if (frame.channel === "ide") {
      const payload = frame.payload as Record<string, unknown>;
      if (typeof payload.id === "string" && payload.id.length > 0) {
        const pending = this.pendingIde.get(payload.id);
        if (pending) {
          this.pendingIde.delete(payload.id);
          clearTimeout(pending.timer);
          pending.resolve(payload);
        }
      }
      return;
    }

    if (frame.channel !== "rpc") return;
    const evt = frame.payload as RpcEvent;

    if (evt.type === "response" && typeof evt.id === "string") {
      const pending = this.pendingRpc.get(evt.id);
      if (pending) {
        this.pendingRpc.delete(evt.id);
        clearTimeout(pending.timer);
        pending.resolve(evt);
        return;
      }
    }

    if (evt.type === "connection_closed") {
      const reason = typeof evt.reason === "string" ? evt.reason : "";
      if (reason === "invalid_session" && !this.retriedInvalidSession && this.baseWsUrl) {
        const epoch = this.nextEpoch();
        this.retriedInvalidSession = true;
        this.rejectAllPending("invalid_session");
        void this.storage.remove(STORAGE_KEY_SESSION_ID);
        this.update({ sessionId: null, sessionPath: null, chat: createEmptyChatState() });
        this.onSessionReset?.();
        this.closeSocket();
        this.openSocket(this.baseWsUrl, undefined, epoch);
      }
      return;
    }

    if (evt.type === "thinking_level_changed") {
      const level = typeof evt.level === "string" ? evt.level : "";
      this.update({ thinkingLevel: level });
      return;
    }

    const nextChat = applyRpcEvent(this.snapshot.chat, evt);
    if (nextChat !== this.snapshot.chat) {
      const defer =
        evt.type === "message_update" || evt.type === "tool_execution_update";
      this.update({ chat: nextChat }, { defer });
    }
  }

  private sendFrame(frame: Frame): boolean {
    if (!this.socket || this.socket.readyState !== WS_OPEN) return false;
    this.socket.send(JSON.stringify(frame));
    return true;
  }

  sendRpc(command: RpcCommand): Promise<RpcEvent> {
    const id = command.id ?? randomId();
    const withId: RpcCommand = { ...command, id };
    if (!this.socket || this.socket.readyState !== WS_OPEN) {
      return Promise.reject(new Error("WebSocket is not connected."));
    }
    return new Promise<RpcEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`RPC timeout: ${command.type}`));
      }, this.requestTimeoutMs);
      this.pendingRpc.set(id, {
        resolve: (value) => resolve(value as RpcEvent),
        reject,
        timer,
      });
      this.sendFrame({ channel: "rpc", payload: withId });
    });
  }

  sendIde(request: IdeRequest): Promise<IdeResponse> {
    const id = request.id ?? randomId();
    const withId: IdeRequest = { ...request, id };
    if (!this.socket || this.socket.readyState !== WS_OPEN) {
      return Promise.reject(new Error("WebSocket is not connected."));
    }
    return new Promise<IdeResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingIde.delete(id);
        reject(new Error(`IDE timeout: ${request.type}`));
      }, this.requestTimeoutMs);
      this.pendingIde.set(id, {
        resolve: (value) => resolve(value as IdeResponse),
        reject,
        timer,
      });
      this.sendFrame({ channel: "ide", payload: withId });
    });
  }

  private async fetchStateWithRetry(epoch: number): Promise<RpcEvent | null> {
    for (let attempt = 0; attempt <= this.maxStateRetries; attempt += 1) {
      if (!this.isEpochCurrent(epoch) || !this.socket) return null;
      try {
        const res = await this.sendRpc(rpc.getState());
        if (!this.isEpochCurrent(epoch)) return null;
        if (res.success === true) return res;
      } catch {
        // Retry while pi process finishes booting.
      }
      if (attempt < this.maxStateRetries) {
        await new Promise((r) => setTimeout(r, this.stateRetryDelayMs));
        if (!this.isEpochCurrent(epoch) || !this.socket) return null;
      }
    }
    return null;
  }

  private applyStatePayload(raw: unknown, epoch: number): boolean {
    if (!this.isEpochCurrent(epoch)) return false;
    const data = asRecord(raw);
    if (!data) return false;

    let hasSessionId = false;
    const patch: Partial<BridgeSnapshot> = { stateLoaded: true };
    if (typeof data.sessionId === "string" && data.sessionId.length > 0) {
      hasSessionId = true;
      patch.sessionId = data.sessionId;
      void this.storage.set(STORAGE_KEY_SESSION_ID, data.sessionId);
    }
    if (typeof data.sessionFile === "string" && data.sessionFile.length > 0) {
      patch.sessionPath = data.sessionFile;
    }
    const parsedModel = parseModelDescriptor(data.model);
    if (parsedModel) {
      patch.currentModel = parsedModel;
      if (this.snapshot.availableThinkingLevels.length === 0) {
        const derived = deriveThinkingLevelsFromModel(parsedModel);
        if (derived.length > 0) patch.availableThinkingLevels = derived;
      }
    }
    if (typeof data.thinkingLevel === "string") {
      patch.thinkingLevel = data.thinkingLevel;
    }
    this.update(patch);
    return hasSessionId;
  }

  private async loadHistory(epoch: number): Promise<void> {
    const res = (await this.sendRpc(rpc.getMessages())) as unknown as GetMessagesRpcResponse;
    if (!this.isEpochCurrent(epoch)) return;
    const data = asRecord(res.data);
    const rawMessages = Array.isArray(data?.messages) ? data.messages : [];
    let chat: ChatState = {
      ...createEmptyChatState(),
      messages: parseHistoryMessages(rawMessages),
      loadErrors: this.snapshot.chat.loadErrors,
    };
    if (Array.isArray(res.live) && res.live.length > 0) {
      chat = replayLiveEvents(chat, res.live);
    }
    // 0ms unlock: flip connected + historyLoaded immediately with no silence timer.
    this.update({
      phase: "connected",
      historyLoaded: true,
      chat,
    });
  }

  private async refreshMetadata(epoch: number): Promise<void> {
    const tasks = [
      this.sendRpc(rpc.getAvailableModels())
        .then((res) => {
          if (!this.isEpochCurrent(epoch)) return;
          const models = asRecord(res.data)?.models;
          if (Array.isArray(models)) {
            this.update({
              availableModels: models
                .map((m) => parseModelDescriptor(m))
                .filter((m): m is ModelDescriptor => m !== null),
            });
          }
        })
        .catch(() => {}),
      this.sendRpc(rpc.getCommands())
        .then((res) => {
          if (!this.isEpochCurrent(epoch)) return;
          const rawCommands = asRecord(res.data)?.commands;
          if (res.success && Array.isArray(rawCommands)) {
            this.update({
              availableCommands: rawCommands
                .map((c) => parseSlashCommandDescriptor(c))
                .filter((c): c is SlashCommandDescriptor => c !== null),
              commandsLoaded: true,
            });
          } else {
            this.update({ commandsLoaded: true });
          }
        })
        .catch(() => {
          if (!this.isEpochCurrent(epoch)) return;
          this.update({ commandsLoaded: true });
        }),
      this.sendRpc(rpc.getAvailableThinkingLevels())
        .then((res) => {
          if (!this.isEpochCurrent(epoch)) return;
          const levels = resolveAvailableThinkingLevels(
            asRecord(res.data)?.levels,
            this.snapshot.currentModel,
          );
          if (levels.length > 0) {
            this.update({ availableThinkingLevels: levels });
          }
        })
        .catch(() => {
          if (!this.isEpochCurrent(epoch)) return;
          if (this.snapshot.availableThinkingLevels.length === 0) {
            const derived = deriveThinkingLevelsFromModel(this.snapshot.currentModel);
            if (derived.length > 0) {
              this.update({ availableThinkingLevels: derived });
            }
          }
        }),
      this.sendIde({ type: "getConfig" })
        .then((res) => {
          if (!this.isEpochCurrent(epoch)) return;
          if (res.ok && res.data && typeof res.data === "object") {
            this.update({ config: res.data as UserConfig });
          }
        })
        .catch(() => {}),
      this.sendIde({ type: "getWorkspace" })
        .then((res) => {
          if (!this.isEpochCurrent(epoch)) return;
          const ws = asRecord(res.data)?.workspace;
          if (res.ok && typeof ws === "string") {
            this.update({ workspace: ws });
          }
        })
        .catch(() => {}),
      this.sendIde({ type: "getThinkingSettings" })
        .then((res) => {
          if (!this.isEpochCurrent(epoch)) return;
          if (res.ok && res.data && typeof res.data === "object") {
            const settings = res.data as ThinkingSettings;
            this.update({ hideThinkingBlock: Boolean(settings.hideThinkingBlock) });
          }
        })
        .catch(() => {}),
      this.refreshSessions(epoch),
    ];
    await Promise.all(tasks);
  }

  async refreshSessions(epoch = this.sessionEpoch): Promise<void> {
    try {
      const res = await this.sendIde({ type: "listSessions" });
      if (!this.isEpochCurrent(epoch)) return;
      if (res.ok && res.data && typeof res.data === "object") {
        const result = res.data as SessionListResult;
        this.update({
          sessions: Array.isArray(result.sessions) ? result.sessions : [],
          ...(result.workspace ? { workspace: result.workspace } : {}),
        });
      }
    } catch {
      // Ignore metadata refresh failures.
    }
  }

  private async bootstrapSession(epoch: number): Promise<void> {
    const stateRes = await this.fetchStateWithRetry(epoch);
    if (!this.isEpochCurrent(epoch) || !this.socket) return;
    if (stateRes?.data) {
      this.applyStatePayload(stateRes.data, epoch);
    } else {
      this.update({ stateLoaded: true });
    }

    try {
      await this.loadHistory(epoch);
    } catch {
      if (!this.isEpochCurrent(epoch)) return;
      this.update({ phase: "connected", historyLoaded: true });
    }

    if (!this.isEpochCurrent(epoch)) return;
    void this.refreshMetadata(epoch);
  }

  async sendPrompt(
    messageToSend: string,
    displayText: string,
    options?: { onCommit?: () => void },
  ): Promise<boolean> {
    const res = await this.sendPromptDetailed(messageToSend, displayText, options);
    return res.ok;
  }

  /**
   * Send a prompt with an optimistic user bubble. On rejection the optimistic
   * bubble is removed again so callers can restore the draft without leaving a
   * phantom (non-branchable) user message behind.
   */
  async sendPromptDetailed(
    messageToSend: string,
    displayText: string,
    options?: { onCommit?: () => void },
  ): Promise<SendPromptResult> {
    if (!this.snapshot.composerUnlocked) return { ok: false, reason: "locked" };
    const epoch = this.sessionEpoch;
    const optimisticChat = appendOptimisticUserMessage(this.snapshot.chat, displayText);
    const optimisticId =
      optimisticChat !== this.snapshot.chat ? optimisticChat.messages.at(-1)?.id : undefined;
    this.update({ chat: optimisticChat });
    const dropOptimistic = (messages: ChatMessage[]): ChatMessage[] =>
      optimisticId
        ? messages.filter((m) => !(m.id === optimisticId && m.optimistic))
        : messages;
    const fail = (errMsg: string): SendPromptResult => {
      this.update({
        chat: {
          ...this.snapshot.chat,
          isStreaming: false,
          messages: [
            ...dropOptimistic(this.snapshot.chat.messages),
            {
              id: `err-${Date.now()}`,
              role: "system",
              text: errMsg,
              thinking: "",
              toolCalls: [],
              timestamp: Date.now(),
              level: "error",
            },
          ],
        },
      });
      return { ok: false, reason: "error", error: errMsg };
    };
    try {
      const res = await this.sendRpc(rpc.prompt(messageToSend));
      if (!this.isEpochCurrent(epoch)) return { ok: false, reason: "cancelled" };
      if (res.success !== true) {
        const errMsg =
          typeof res.error === "string" && res.error.trim().length > 0
            ? res.error
            : "Prompt failed";
        return fail(errMsg);
      }
      if (asRecord(res.data)?.cancelled === true) {
        this.update({
          chat: {
            ...this.snapshot.chat,
            isStreaming: false,
            messages: dropOptimistic(this.snapshot.chat.messages),
          },
        });
        return { ok: false, reason: "cancelled" };
      }
      options?.onCommit?.();
      void this.refreshSessions(epoch);
      return { ok: true };
    } catch (error) {
      if (!this.isEpochCurrent(epoch)) return { ok: false, reason: "cancelled" };
      const errMsg = error instanceof Error ? error.message : String(error);
      return fail(errMsg);
    }
  }

  /**
   * Queue a message while the agent is running. `steer` is delivered after the
   * current tool batch (before the next LLM call); `followUp` waits until the
   * agent fully finishes. Delivery is reflected via `queue_update` and the
   * eventual user `message_start`, so no optimistic bubble is inserted here.
   */
  async sendQueuedPrompt(
    messageToSend: string,
    mode: QueuedPromptMode,
    options?: { onCommit?: () => void },
  ): Promise<SendPromptResult> {
    if (!this.snapshot.composerUnlocked) return { ok: false, reason: "locked" };
    const epoch = this.sessionEpoch;
    try {
      const res = await this.sendRpc(
        mode === "steer" ? rpc.steer(messageToSend) : rpc.followUp(messageToSend),
      );
      if (!this.isEpochCurrent(epoch)) return { ok: false, reason: "cancelled" };
      if (res.success !== true) {
        const errMsg =
          typeof res.error === "string" && res.error.trim().length > 0
            ? res.error
            : mode === "steer"
              ? "Steer failed"
              : "Follow-up failed";
        return { ok: false, reason: "error", error: errMsg };
      }
      options?.onCommit?.();
      return { ok: true };
    } catch (error) {
      if (!this.isEpochCurrent(epoch)) return { ok: false, reason: "cancelled" };
      return {
        ok: false,
        reason: "error",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Remove queued steer / follow-up messages and return their (display) text. */
  async clearQueue(): Promise<{ steering: string[]; followUp: string[] } | null> {
    try {
      const res = await this.sendRpc(rpc.clearQueue());
      if (res.success !== true) return null;
      const data = asRecord(res.data);
      const pick = (value: unknown): string[] =>
        Array.isArray(value)
          ? value
              .filter((x): x is string => typeof x === "string")
              .map((x) => summarizeUserMessageText(x).trim())
              .filter(Boolean)
          : [];
      const cleared = { steering: pick(data?.steering), followUp: pick(data?.followUp) };
      if (this.snapshot.chat.queue) {
        this.update({ chat: { ...this.snapshot.chat, queue: null } });
      }
      return cleared;
    } catch {
      return null;
    }
  }

  async abort(): Promise<void> {
    try {
      await this.sendRpc(rpc.abort());
    } catch {
      // Ignore abort errors when socket is closing.
    }
  }

  async compactSession(): Promise<{ ok: boolean; error?: string }> {
    if (this.snapshot.phase !== "connected") {
      return { ok: false, error: "Not connected." };
    }
    try {
      const res = await this.sendRpc(rpc.compact());
      if (res.success === true) return { ok: true };
      return {
        ok: false,
        error:
          typeof res.error === "string" && res.error.trim()
            ? res.error
            : "Compact failed",
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async restartPi(): Promise<boolean> {
    if (this.snapshot.phase !== "connected") return false;
    try {
      const res = await this.sendIde({ type: "restartPi" });
      return res.ok === true;
    } catch {
      return false;
    }
  }

  async getSessionSummary(
    sessionPath: string,
    opts?: { maxChars?: number; maxMessages?: number },
  ): Promise<SessionReferenceSummary | null> {
    if (this.snapshot.phase !== "connected") return null;
    try {
      const res = await this.sendIde({
        type: "getSessionSummary",
        path: sessionPath,
        ...(opts?.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
        ...(opts?.maxMessages !== undefined ? { maxMessages: opts.maxMessages } : {}),
      });
      if (!res.ok || !res.data || typeof res.data !== "object") return null;
      const data = res.data as Partial<SessionReferenceSummary>;
      if (typeof data.path !== "string" || typeof data.summary !== "string") return null;
      return {
        path: data.path,
        ...(typeof data.id === "string" ? { id: data.id } : {}),
        title: typeof data.title === "string" && data.title.trim() ? data.title : data.path,
        ...(typeof data.cwd === "string" ? { cwd: data.cwd } : {}),
        ...(typeof data.updatedAt === "number" ? { updatedAt: data.updatedAt } : {}),
        summary: data.summary,
        messageCount: typeof data.messageCount === "number" ? data.messageCount : 0,
        omittedMessages:
          typeof data.omittedMessages === "number" ? data.omittedMessages : 0,
        truncated: Boolean(data.truncated),
      };
    } catch {
      return null;
    }
  }

  /**
   * Reviewer constraint #2: when `new_session` / `switch_session` omits `sessionId`,
   * immediately send a follow-up `get_state` so local state & sessionId stay in sync.
   */
  private async syncSessionAfterSwitch(
    data: Record<string, unknown> | undefined,
    epoch: number,
  ): Promise<void> {
    if (!this.isEpochCurrent(epoch)) return;
    const hasSessionId =
      typeof data?.sessionId === "string" && data.sessionId.length > 0;
    if (hasSessionId) {
      const sid = data.sessionId as string;
      const sfile =
        typeof data.sessionFile === "string" ? data.sessionFile : this.snapshot.sessionPath;
      void this.storage.set(STORAGE_KEY_SESSION_ID, sid);
      this.update({
        sessionId: sid,
        ...(sfile ? { sessionPath: sfile } : {}),
        stateLoaded: true,
      });
    } else {
      const stateRes = await this.sendRpc(rpc.getState()).catch(() => null);
      if (!this.isEpochCurrent(epoch)) return;
      if (stateRes?.success && stateRes.data) {
        const appliedSessionId = this.applyStatePayload(stateRes.data, epoch);
        if (!appliedSessionId) {
          void this.storage.remove(STORAGE_KEY_SESSION_ID);
          this.update({ sessionId: null });
        }
      } else {
        void this.storage.remove(STORAGE_KEY_SESSION_ID);
        this.update({ sessionId: null, stateLoaded: true });
      }
    }

    if (!this.isEpochCurrent(epoch)) return;
    this.onSessionReset?.();
    await this.loadHistory(epoch).catch(() => {
      if (this.isEpochCurrent(epoch)) {
        this.update({ phase: "connected", historyLoaded: true });
      }
    });
    if (!this.isEpochCurrent(epoch)) return;
    void this.refreshMetadata(epoch);
  }

  async newSession(): Promise<boolean> {
    if (this.snapshot.phase !== "connected") return false;
    const epoch = this.nextEpoch();
    const prevSessionId = this.snapshot.sessionId;
    const prevSessionPath = this.snapshot.sessionPath;
    this.update({
      stateLoaded: false,
      historyLoaded: false,
    });

    const res = await this.sendRpc(rpc.newSession()).catch(() => null);
    if (!this.isEpochCurrent(epoch)) return false;
    const data = asRecord(res?.data);
    if (!res?.success || data?.cancelled === true) {
      if (this.snapshot.phase === "connected") {
        this.update({
          sessionId: prevSessionId,
          sessionPath: prevSessionPath,
          stateLoaded: true,
          historyLoaded: true,
        });
      }
      return false;
    }

    this.update({
      sessionId: null,
      sessionPath: null,
      chat: createEmptyChatState(),
    });
    await this.syncSessionAfterSwitch(data, epoch);
    return this.isEpochCurrent(epoch);
  }

  async switchSession(sessionPath: string): Promise<boolean> {
    if (this.snapshot.phase !== "connected") return false;
    const epoch = this.nextEpoch();
    const prevSessionId = this.snapshot.sessionId;
    const prevSessionPath = this.snapshot.sessionPath;
    this.update({
      stateLoaded: false,
      historyLoaded: false,
    });

    const res = await this.sendRpc(rpc.switchSession(sessionPath)).catch(() => null);
    if (!this.isEpochCurrent(epoch)) return false;
    const data = asRecord(res?.data);
    if (!res?.success || data?.cancelled === true) {
      if (this.snapshot.phase === "connected") {
        this.update({
          sessionId: prevSessionId,
          sessionPath: prevSessionPath,
          stateLoaded: true,
          historyLoaded: true,
        });
      }
      return false;
    }

    this.update({
      sessionPath,
      chat: createEmptyChatState(),
    });
    await this.syncSessionAfterSwitch(data, epoch);
    return this.isEpochCurrent(epoch);
  }

  async deleteSession(sessionPath: string): Promise<boolean> {
    if (this.snapshot.phase !== "connected") return false;
    const targetSession = this.snapshot.sessions.find((s) => s.path === sessionPath);
    const isCurrent =
      (Boolean(this.snapshot.sessionPath) && this.snapshot.sessionPath === sessionPath) ||
      (Boolean(this.snapshot.sessionId) &&
        Boolean(targetSession?.id) &&
        targetSession?.id === this.snapshot.sessionId);
    const epoch = this.sessionEpoch;
    const res = await this.sendIde({ type: "deleteSession", path: sessionPath }).catch(
      () => null,
    );
    if (!this.isEpochCurrent(epoch) || !res?.ok) return false;

    this.update({
      sessions: this.snapshot.sessions.filter((s) => s.path !== sessionPath),
    });

    if (isCurrent) {
      await this.storage.remove(STORAGE_KEY_SESSION_ID);
      if (this.snapshot.chat.isStreaming) {
        await this.abort();
      }
      const created = await this.newSession();
      if (!created && !this.disposed) {
        this.update({
          sessionId: null,
          sessionPath: null,
          chat: createEmptyChatState(),
        });
        this.onSessionReset?.();
        await this.refreshSessions();
      }
      return true;
    }

    await this.refreshSessions(epoch);
    return true;
  }

  respondExtensionUi(response: {
    id: string;
    value?: string;
    confirmed?: boolean;
    cancelled?: true;
  }): boolean {
    const sent = this.sendFrame({
      channel: "rpc",
      payload: rpc.extensionUiResponse(response),
    });
    if (this.snapshot.chat.pendingInteraction?.id === response.id) {
      this.update({
        chat: {
          ...this.snapshot.chat,
          pendingInteraction: null,
        },
      });
    }
    return sent;
  }

  private async resolveEntryIdForMessage(targetMessageId: string): Promise<{
    entryId: string;
    role: "user" | "assistant";
    text: string;
    leafId?: string | null;
  } | null> {
    const target = this.snapshot.chat.messages.find((m) => m.id === targetMessageId);
    if (!target || (target.role !== "user" && target.role !== "assistant")) return null;

    const entriesRes = await this.sendRpc(rpc.getEntries()).catch(() => null);
    if (entriesRes?.success) {
      const data = asRecord(entriesRes.data);
      const rawEntries = Array.isArray(data?.entries)
        ? (data.entries as SessionEntryLike[])
        : [];
      const leafId = typeof data?.leafId === "string" ? data.leafId : null;
      const entryId = resolveActiveBranchEntryId(
        rawEntries,
        leafId,
        this.snapshot.chat.messages,
        targetMessageId,
      );
      if (entryId) {
        return {
          entryId,
          role: target.role,
          text: target.role === "user" ? summarizeUserMessageText(target.text) : target.text,
          leafId,
        };
      }
    }

    if (target.role === "user") {
      const forkListRes = await this.sendRpc(rpc.getForkMessages()).catch(() => null);
      const rawEntries = asRecord(forkListRes?.data)?.messages;
      if (forkListRes?.success && Array.isArray(rawEntries)) {
        const forkMessages: ForkMessageEntry[] = [];
        for (const item of rawEntries) {
          const rec = asRecord(item);
          if (typeof rec?.entryId === "string" && typeof rec.text === "string") {
            forkMessages.push({ entryId: rec.entryId, text: rec.text });
          }
        }
        const entryId = matchForkEntryId(
          forkMessages,
          this.snapshot.chat.messages,
          targetMessageId,
        );
        if (entryId) {
          return {
            entryId,
            role: "user",
            text: summarizeUserMessageText(target.text),
          };
        }
      }
    }

    return null;
  }

  /**
   * "Edit from here": create an in-session tree branch before a user message
   * while keeping the same sessionId & JSONL file, then reload active context.
   */
  async editFromHere(targetMessageId: string): Promise<BranchActionResult> {
    if (this.snapshot.phase !== "connected" || this.snapshot.chat.isStreaming) {
      return { ok: false, reason: "busy" };
    }
    const sessionPath = this.snapshot.sessionPath;
    if (!sessionPath) {
      return { ok: false, reason: "branch_failed" };
    }
    const resolved = await this.resolveEntryIdForMessage(targetMessageId);
    if (!resolved || resolved.role !== "user") {
      return { ok: false, reason: "entry_not_found" };
    }

    const branchRes = await this.sendIde({
      type: "branchInSession",
      path: sessionPath,
      entryId: resolved.entryId,
      position: "before",
    }).catch(() => null);
    if (!branchRes?.ok) {
      return { ok: false, reason: "branch_failed" };
    }
    const branchData = branchRes.data as Partial<BranchInSessionResult> | undefined;
    const rollbackLeafId = branchData?.previousLeafId ?? resolved.leafId ?? null;
    const prefillText =
      typeof branchData?.text === "string" && branchData.text.trim()
        ? summarizeUserMessageText(branchData.text)
        : resolved.text;

    const epoch = this.nextEpoch();
    const prevSessionId = this.snapshot.sessionId;
    const prevSessionPath = this.snapshot.sessionPath;
    this.update({ stateLoaded: false, historyLoaded: false });

    const swRes = await this.sendRpc(rpc.switchSession(sessionPath)).catch(() => null);
    if (!this.isEpochCurrent(epoch)) return { ok: false, reason: "branch_failed" };
    const swData = asRecord(swRes?.data);
    if (!swRes?.success || swData?.cancelled === true) {
      let compensated = false;
      if (rollbackLeafId) {
        const compRes = await this.sendIde({
          type: "branchInSession",
          path: sessionPath,
          entryId: rollbackLeafId,
          position: "at",
        }).catch(() => null);
        compensated = compRes?.ok === true;
      }
      if (this.snapshot.phase === "connected") {
        this.update({
          sessionId: prevSessionId,
          sessionPath: prevSessionPath,
          stateLoaded: true,
          historyLoaded: true,
        });
      }
      return {
        ok: false,
        reason: swData?.cancelled === true ? "cancelled" : "branch_failed",
        ...(!compensated ? { resyncNeeded: true } : {}),
      };
    }

    this.update({
      sessionPath,
      chat: createEmptyChatState(),
    });
    await this.syncSessionAfterSwitch(swData, epoch);
    if (!this.isEpochCurrent(epoch)) return { ok: false, reason: "branch_failed" };
    return {
      ok: true,
      mode: "in_session",
      prefillText,
      ...(typeof branchData?.rawText === "string" && branchData.rawText.trim()
        ? { rawText: branchData.rawText }
        : {}),
      sessionId: this.snapshot.sessionId,
      sessionPath: this.snapshot.sessionPath ?? sessionPath,
    };
  }

  /**
   * "New session from message": derive an independent forked session file
   * (leaving the original untouched) and switch to it.
   * - User messages use `pi`'s native `fork(entryId)` RPC (with prefill).
   * - Assistant messages use Bridge `forkSessionFromEntry(..., "at")` + `switch_session`.
   */
  async newSessionFromMessage(targetMessageId: string): Promise<BranchActionResult> {
    if (this.snapshot.phase !== "connected" || this.snapshot.chat.isStreaming) {
      return { ok: false, reason: "busy" };
    }
    const resolved = await this.resolveEntryIdForMessage(targetMessageId);
    if (!resolved) {
      return { ok: false, reason: "entry_not_found" };
    }

    if (resolved.role === "user") {
      const epoch = this.nextEpoch();
      const prevSessionId = this.snapshot.sessionId;
      const prevSessionPath = this.snapshot.sessionPath;
      this.update({ stateLoaded: false, historyLoaded: false });

      const res = await this.sendRpc(rpc.fork(resolved.entryId)).catch(() => null);
      if (!this.isEpochCurrent(epoch)) return { ok: false, reason: "branch_failed" };
      const data = asRecord(res?.data);
      if (!res?.success || data?.cancelled === true) {
        if (this.snapshot.phase === "connected") {
          this.update({
            sessionId: prevSessionId,
            sessionPath: prevSessionPath,
            stateLoaded: true,
            historyLoaded: true,
          });
        }
        return {
          ok: false,
          reason: data?.cancelled === true ? "cancelled" : "branch_failed",
        };
      }

      const rawPrefill =
        typeof data?.text === "string" ? summarizeUserMessageText(data.text) : "";
      const prefillText = rawPrefill || resolved.text;
      this.update({
        sessionId: null,
        sessionPath: null,
        chat: createEmptyChatState(),
      });
      await this.syncSessionAfterSwitch(data, epoch);
      if (!this.isEpochCurrent(epoch)) return { ok: false, reason: "branch_failed" };
      return {
        ok: true,
        mode: "new_session",
        prefillText,
        sessionId: this.snapshot.sessionId,
        sessionPath: this.snapshot.sessionPath,
      };
    }

    // Assistant message: fork at this entry via Bridge and switch_session to new file.
    const sourcePath = this.snapshot.sessionPath;
    if (!sourcePath) {
      return { ok: false, reason: "branch_failed" };
    }
    const forkRes = await this.sendIde({
      type: "forkSessionFromEntry",
      path: sourcePath,
      entryId: resolved.entryId,
      position: "at",
    }).catch(() => null);
    const forkData = forkRes?.data as Partial<ForkSessionFromEntryResult> | undefined;
    if (!forkRes?.ok || typeof forkData?.path !== "string" || !forkData.path) {
      return { ok: false, reason: "branch_failed" };
    }

    const epoch = this.nextEpoch();
    const prevSessionId = this.snapshot.sessionId;
    const prevSessionPath = this.snapshot.sessionPath;
    this.update({ stateLoaded: false, historyLoaded: false });

    const swRes = await this.sendRpc(rpc.switchSession(forkData.path)).catch(() => null);
    if (!this.isEpochCurrent(epoch)) return { ok: false, reason: "branch_failed" };
    const swData = asRecord(swRes?.data);
    if (!swRes?.success || swData?.cancelled === true) {
      await this.sendIde({ type: "deleteSession", path: forkData.path }).catch(() => null);
      if (this.snapshot.phase === "connected") {
        this.update({
          sessionId: prevSessionId,
          sessionPath: prevSessionPath,
          stateLoaded: true,
          historyLoaded: true,
        });
      }
      return {
        ok: false,
        reason: swData?.cancelled === true ? "cancelled" : "branch_failed",
      };
    }

    this.update({
      sessionId: typeof forkData.sessionId === "string" ? forkData.sessionId : null,
      sessionPath: forkData.path,
      chat: createEmptyChatState(),
    });
    await this.syncSessionAfterSwitch(swData, epoch);
    if (!this.isEpochCurrent(epoch)) return { ok: false, reason: "branch_failed" };
    return {
      ok: true,
      mode: "new_session",
      sessionId: this.snapshot.sessionId ?? forkData.sessionId ?? null,
      sessionPath: this.snapshot.sessionPath ?? forkData.path,
    };
  }

  async forkBeforeUserMessage(targetMessageId: string): Promise<{
    forked: boolean;
    reason?: "busy" | "entry_not_found" | "cancelled" | "fork_failed";
  }> {
    if (this.snapshot.phase !== "connected" || this.snapshot.chat.isStreaming) {
      return { forked: false, reason: "busy" };
    }
    const forkListRes = await this.sendRpc(rpc.getForkMessages()).catch(() => null);
    const rawEntries = asRecord(forkListRes?.data)?.messages;
    if (!forkListRes?.success || !Array.isArray(rawEntries)) {
      return { forked: false, reason: "entry_not_found" };
    }
    const forkMessages: ForkMessageEntry[] = [];
    for (const item of rawEntries) {
      const rec = asRecord(item);
      if (typeof rec?.entryId === "string" && typeof rec.text === "string") {
        forkMessages.push({ entryId: rec.entryId, text: rec.text });
      }
    }
    const entryId = matchForkEntryId(
      forkMessages,
      this.snapshot.chat.messages,
      targetMessageId,
    );
    if (!entryId) {
      return { forked: false, reason: "entry_not_found" };
    }

    const epoch = this.nextEpoch();
    const prevSessionId = this.snapshot.sessionId;
    const prevSessionPath = this.snapshot.sessionPath;
    this.update({
      stateLoaded: false,
      historyLoaded: false,
    });

    const res = await this.sendRpc(rpc.fork(entryId)).catch(() => null);
    if (!this.isEpochCurrent(epoch)) return { forked: false, reason: "fork_failed" };
    const data = asRecord(res?.data);
    if (!res?.success || data?.cancelled === true) {
      if (this.snapshot.phase === "connected") {
        this.update({
          sessionId: prevSessionId,
          sessionPath: prevSessionPath,
          stateLoaded: true,
          historyLoaded: true,
        });
      }
      return {
        forked: false,
        reason: data?.cancelled === true ? "cancelled" : "fork_failed",
      };
    }

    this.update({
      sessionId: null,
      sessionPath: null,
      chat: createEmptyChatState(),
    });
    await this.syncSessionAfterSwitch(data, epoch);
    return { forked: this.isEpochCurrent(epoch) };
  }

  async setModel(model: ModelDescriptor): Promise<void> {
    const epoch = this.sessionEpoch;
    const res = await this.sendRpc(
      rpc.setModel(model.provider ?? "", model.id),
    ).catch(() => null);
    if (!this.isEpochCurrent(epoch) || !res?.success) return;
    const resolvedModel = parseModelDescriptor(res.data) ?? model;
    this.update({ currentModel: resolvedModel });

    const [levelsRes, stateRes] = await Promise.all([
      this.sendRpc(rpc.getAvailableThinkingLevels()).catch(() => null),
      this.sendRpc(rpc.getState()).catch(() => null),
    ]);
    if (!this.isEpochCurrent(epoch)) return;

    const stateThinking = asRecord(stateRes?.data)?.thinkingLevel;
    if (typeof stateThinking === "string") {
      this.update({ thinkingLevel: stateThinking });
    }

    const levels = resolveAvailableThinkingLevels(
      asRecord(levelsRes?.data)?.levels,
      resolvedModel,
    );
    if (levels.length === 0) return;
    this.update({ availableThinkingLevels: levels });
    const clamped = clampThinkingLevel(this.snapshot.thinkingLevel, levels);
    if (clamped !== this.snapshot.thinkingLevel) {
      if (!clamped) {
        this.update({ thinkingLevel: "" });
      } else {
        const applied = await this.sendRpc(rpc.setThinkingLevel(clamped)).catch(
          () => null,
        );
        if (this.isEpochCurrent(epoch) && applied?.success) {
          this.update({ thinkingLevel: clamped });
        }
      }
    }
  }

  async setThinkingLevel(level: string): Promise<void> {
    const epoch = this.sessionEpoch;
    const levels = this.snapshot.availableThinkingLevels;
    const target = levels.length > 0 ? clampThinkingLevel(level, levels) || level : level;
    const res = await this.sendRpc(rpc.setThinkingLevel(target)).catch(() => null);
    if (this.isEpochCurrent(epoch) && res?.success) {
      this.update({ thinkingLevel: target });
    }
  }

  async patchConfig(patch: { theme?: ThemePreference; locale?: LocaleId }): Promise<void> {
    const nextConfig: UserConfig = {
      theme: patch.theme ?? this.snapshot.config?.theme ?? "system",
      ...(patch.locale ?? this.snapshot.config?.locale
        ? { locale: patch.locale ?? this.snapshot.config?.locale }
        : {}),
      ...(this.snapshot.config?.historyLimit !== undefined
        ? { historyLimit: this.snapshot.config.historyLimit }
        : {}),
    };
    this.update({ config: nextConfig });
    if (this.socket?.readyState === WS_OPEN) {
      await this.sendIde({ type: "setConfig", patch }).catch(() => {});
    }
  }
}
