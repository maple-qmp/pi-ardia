import type { RpcEvent } from "./protocol.ts";

export const AGENT_STOP_ENTRY_TYPE = "pi-webview-agent-stop";
export const AGENT_STOP_ENTRY_DATA = { version: 1 } as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function isAgentStopEntry(value: unknown): boolean {
  const entry = record(value);
  return (
    entry?.type === "custom" &&
    entry.customType === AGENT_STOP_ENTRY_TYPE &&
    record(entry.data)?.version === AGENT_STOP_ENTRY_DATA.version
  );
}

function messageIdentity(value: unknown): unknown {
  const message = record(value);
  if (!message) return undefined;
  return {
    role: message.role,
    timestamp: message.timestamp,
    toolCallId: message.toolCallId,
    customType: message.customType,
  };
}

/** Keeps the entry graph and message identities without duplicating tool outputs/images. */
export function compactHistoryEntry(value: unknown): unknown {
  const entry = record(value);
  if (!entry) return null;
  return {
    id: entry.id,
    parentId: entry.parentId,
    type: entry.type,
    timestamp: entry.timestamp,
    ...(entry.type === "message" ? { message: messageIdentity(entry.message) } : {}),
    ...(entry.type === "custom" || entry.type === "custom_message"
      ? { customType: entry.customType }
      : {}),
    ...(isAgentStopEntry(entry) ? { data: AGENT_STOP_ENTRY_DATA } : {}),
    ...(entry.type === "compaction"
      ? {
          firstKeptEntryId: entry.firstKeptEntryId,
          systemMessage: messageIdentity(entry.systemMessage),
        }
      : {}),
  };
}

/** Compacts get_entries responses before sending over WebSocket. */
export function compactHistoryResponse(event: RpcEvent): RpcEvent {
  if (event.type !== "response" || event.command !== "get_entries") return event;
  const data = record(event.data);
  if (event.success !== true || !Array.isArray(data?.entries)) return event;
  return {
    ...event,
    data: {
      ...data,
      entries: data.entries.map(compactHistoryEntry),
    },
  };
}
