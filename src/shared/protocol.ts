// Minimal shared wire protocol for pi-ardia (browser side panel <-> bridge).

export const BRIDGE_PRODUCT = "pi-ardia";
export const BRIDGE_PROTOCOL_VERSION = 1;
export const DEFAULT_BRIDGE_PORT = 7362;
export const BRIDGE_CLOSE_CODE_TAKEN_OVER = 4001;
export const BRIDGE_CLOSE_CODE_STOPPED = 4002;
export const BRIDGE_CLOSE_REASON_STOPPED = "bridge_stopped";
export const PANEL_PORT_NAME = "pi-ardia-panel";

export type NativeLauncherErrorCode =
  | "node_not_found"
  | "pi_not_found"
  | "piw_not_found"
  | "piw_start_failed"
  | "startup_timeout"
  | "auth_missing"
  | "invalid_request";

export type NativeClientErrorCode =
  | "native-host-not-installed"
  | "native-host-start-failed"
  | "native-host-timeout";

export type NativeLaunchErrorCode = NativeLauncherErrorCode | NativeClientErrorCode;

const LOOPBACK_WS_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Appends `client=browser` (and optional session selector) so PersistentSession & heartbeat activate. */
export function buildBrowserWsUrl(
  baseWsUrl: string,
  opts?: { sessionId?: string; isNew?: boolean },
): string {
  const url = new URL(baseWsUrl);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`Unsupported WebSocket protocol: ${url.protocol}`);
  }
  if (!LOOPBACK_WS_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error(`Non-loopback WebSocket host is not allowed: ${url.hostname}`);
  }
  if (url.username || url.password) {
    throw new Error("WebSocket URL must not include credentials.");
  }
  url.searchParams.set("client", "browser");
  if (opts?.sessionId) {
    url.searchParams.set("sessionId", opts.sessionId);
    url.searchParams.delete("new");
  } else if (opts?.isNew) {
    url.searchParams.set("new", "1");
    url.searchParams.delete("sessionId");
  }
  return url.toString();
}

export type Frame =
  | { channel: "rpc"; payload: RpcCommand | RpcEvent }
  | { channel: "ide"; payload: IdeRequest | IdeResponse | IdeEvent };

export type RpcCommand = { type: string; id?: string } & Record<string, unknown>;
export type RpcEvent = { type: string } & Record<string, unknown>;

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export const rpc = {
  prompt(
    message: string,
    opts?: {
      images?: ImageContent[];
      streamingBehavior?: "steer" | "followUp";
      id?: string;
    },
  ): RpcCommand {
    return {
      type: "prompt",
      message,
      ...(opts?.images ? { images: opts.images } : {}),
      ...(opts?.streamingBehavior ? { streamingBehavior: opts.streamingBehavior } : {}),
      ...(opts?.id ? { id: opts.id } : {}),
    };
  },
  steer(message: string, images?: ImageContent[]): RpcCommand {
    return { type: "steer", message, ...(images ? { images } : {}) };
  },
  followUp(message: string, images?: ImageContent[]): RpcCommand {
    return { type: "follow_up", message, ...(images ? { images } : {}) };
  },
  abort(): RpcCommand {
    return { type: "abort" };
  },
  clearQueue(): RpcCommand {
    return { type: "clear_queue" };
  },
  getState(): RpcCommand {
    return { type: "get_state" };
  },
  getMessages(): RpcCommand {
    return { type: "get_messages" };
  },
  getForkMessages(): RpcCommand {
    return { type: "get_fork_messages" };
  },
  fork(entryId: string): RpcCommand {
    return { type: "fork", entryId };
  },
  getEntries(since?: string): RpcCommand {
    return since ? { type: "get_entries", since } : { type: "get_entries" };
  },
  newSession(): RpcCommand {
    return { type: "new_session" };
  },
  switchSession(sessionPath: string): RpcCommand {
    return { type: "switch_session", sessionPath };
  },
  setModel(provider: string, modelId: string): RpcCommand {
    return { type: "set_model", provider, modelId };
  },
  setThinkingLevel(level: string): RpcCommand {
    return { type: "set_thinking_level", level };
  },
  getAvailableModels(): RpcCommand {
    return { type: "get_available_models" };
  },
  getAvailableThinkingLevels(): RpcCommand {
    return { type: "get_available_thinking_levels" };
  },
  compact(): RpcCommand {
    return { type: "compact" };
  },
  getCommands(): RpcCommand {
    return { type: "get_commands" };
  },
  extensionUiResponse(payload: {
    id: string;
    value?: string;
    confirmed?: boolean;
    cancelled?: true;
  }): RpcCommand {
    return { type: "extension_ui_response", ...payload };
  },
};

export type ThemePreference = "light" | "dark" | "system";
export type LocaleId = "zh-CN" | "en";

export type SlashCommandSource = "extension" | "prompt" | "skill" | "builtin";

export interface SlashCommandDescriptor {
  name: string;
  description?: string;
  source: SlashCommandSource;
}

export interface UserConfig {
  theme: ThemePreference;
  locale?: LocaleId;
  historyLimit?: number;
}

export interface SessionInfo {
  path: string;
  id?: string;
  cwd?: string;
  name?: string;
  model?: { provider: string; id: string };
  firstMessage?: string;
  messageCount?: number;
  lastActivity?: number;
  lastEventAt?: number;
  compactionCount?: number;
  sizeBytes?: number;
  mtime?: number;
}

export interface SessionListResult {
  sessions: SessionInfo[];
  workspace?: string;
}

export interface SessionReferenceSummary {
  path: string;
  id?: string;
  title: string;
  cwd?: string;
  updatedAt?: number;
  summary: string;
  messageCount: number;
  omittedMessages: number;
  truncated: boolean;
}

export interface BranchInSessionResult {
  path: string;
  sessionId?: string;
  branchEntryId: string;
  parentId: string | null;
  previousLeafId?: string | null;
  text?: string;
  /** Original user prompt text including injected browser/session context blocks. */
  rawText?: string;
}

export interface ForkSessionFromEntryResult {
  path: string;
  sessionId: string;
  text?: string;
}

export interface StartupInfo {
  contextFiles: string[];
  skills: string[];
  extensions: string[];
}

export interface ThinkingSettings {
  hideThinkingBlock: boolean;
}

export interface BrowserSelectionRange {
  text: string;
}

export interface BrowserPageContext {
  url: string;
  title: string;
  faviconUrl?: string;
  ranges: BrowserSelectionRange[];
  selectionTruncated?: boolean;
  documentId?: string;
  restricted?: boolean;
}

export type IdeRequest =
  | { type: "getConfig"; id?: string }
  | { type: "setConfig"; patch: Partial<UserConfig>; id?: string }
  | { type: "storeSession"; path: string; id?: string }
  | { type: "listSessions"; workspace?: string; limit?: number; id?: string }
  | { type: "getSessionInfo"; path: string; id?: string }
  | {
      type: "getSessionSummary";
      path: string;
      maxChars?: number;
      maxMessages?: number;
      id?: string;
    }
  | { type: "renameSession"; path: string; name: string; id?: string }
  | { type: "deleteSession"; path: string; id?: string }
  | {
      type: "branchInSession";
      path: string;
      entryId: string;
      position?: "before" | "at";
      id?: string;
    }
  | {
      type: "forkSessionFromEntry";
      path: string;
      entryId: string;
      position?: "before" | "at";
      id?: string;
    }
  | { type: "getWorkspace"; id?: string }
  | { type: "getVersion"; id?: string }
  | { type: "getStartupInfo"; id?: string }
  | { type: "getThinkingSettings"; id?: string }
  | { type: "restartPi"; id?: string };

export interface IdeResponse {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export type BridgeSyntheticEvent =
  | { type: "model_fallback"; from?: { provider: string; id: string } }
  | { type: "connection_closed"; command?: string; error?: string; reason?: string; sessionId?: string }
  | { type: "pi_stderr"; line: string }
  | { type: "pi_notify"; title: string; body: string }
  | { type: "pi_restarted" };

export interface GetMessagesRpcResponse {
  type: "response";
  command: "get_messages";
  id?: string;
  success: boolean;
  data?: unknown;
  live?: RpcEvent[];
  error?: string;
}

export type PanelPortMessage =
  | { type: "panel_ready"; windowId?: number }
  | { type: "panel_refresh"; windowId?: number };

export interface ContentScriptMessage {
  type: "page_selection";
  ranges: BrowserSelectionRange[];
  truncated?: boolean;
  documentId?: string;
}

export type IdeEvent =
  | { type: "browser_context_changed"; context: BrowserPageContext }
  | { type: "browser_context_cleared"; reason?: string }
  | { type: "persistent_session"; resumed: boolean };

export interface ExtensionStatus {
  statusKey: string;
  statusText: string;
}

export const ideResponse = (
  id: string,
  ok: boolean,
  data?: unknown,
  error?: string,
): IdeResponse => (ok ? { id, ok, data } : { id, ok, error });
