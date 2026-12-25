import { stripBrowserContext } from "../../shared/context-engine.ts";
import {
  isOptimisticSkillMatch,
  summarizeUserMessageText,
} from "../../shared/skill-blocks.ts";
import type { RpcEvent } from "../../shared/protocol.ts";

export type ToolStatus = "pending" | "running" | "success" | "error";

export interface ToolCallItem {
  id: string;
  name: string;
  args: string;
  status: ToolStatus;
  output?: string;
  diff?: string;
  isError?: boolean;
  startedAt?: number;
  durationMs?: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  thinking: string;
  toolCalls: ToolCallItem[];
  errorMessage?: string;
  aborted?: boolean;
  timestamp: number;
  streaming?: boolean;
  thinkingDone?: boolean;
  thinkingStartedAt?: number;
  thinkingDurationMs?: number;
  level?: "info" | "warn" | "error";
  optimistic?: boolean;
}

export interface ActiveStreamBuffer {
  messageId: string;
  textByIndex: Map<number, string>;
  thinkingByIndex: Map<number, string>;
  toolArgsByIndex: Map<number, string>;
  toolCallIndexById: Map<string, number>;
  toolCallsByIndex: Map<number, ToolCallItem>;
  thinkingEndedIndices: Set<number>;
}

export interface PendingExtensionInteraction {
  id: string;
  method: "confirm" | "select" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

export interface PendingMessageQueue {
  /** Steering messages delivered after the current tool batch, before the next LLM call. */
  steering: string[];
  /** Follow-up messages delivered only once the agent has fully finished. */
  followUp: string[];
}

export interface ChatState {
  messages: ChatMessage[];
  isStreaming: boolean;
  activeStream: ActiveStreamBuffer | null;
  pendingToolStarts?: Record<string, number>;
  pendingInteraction?: PendingExtensionInteraction | null;
  loadErrors: string[];
  systemNotice: string | null;
  /** Pending steer / follow-up queue mirrored from pi `queue_update`. */
  queue?: PendingMessageQueue | null;
  /** True while pi is compacting session context (`compaction_start` → `compaction_end`). */
  compacting?: boolean;
}

function normalizeQueueList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const text = summarizeUserMessageText(stripBrowserContext(item)).trim();
    if (text) out.push(text);
  }
  return out;
}

export function hasQueuedMessages(queue: PendingMessageQueue | null | undefined): boolean {
  return Boolean(queue && (queue.steering.length > 0 || queue.followUp.length > 0));
}

let nextLocalId = 1;
export function generateLocalMessageId(prefix = "msg"): string {
  return `${prefix}-${Date.now().toString(36)}-${(nextLocalId++).toString(36)}`;
}

export function createEmptyChatState(): ChatState {
  return {
    messages: [],
    isStreaming: false,
    activeStream: null,
    pendingInteraction: null,
    loadErrors: [],
    systemNotice: null,
  };
}

export function resetStreamingState(state: ChatState): ChatState {
  const hasStreamingMessage = state.messages.some((msg) => msg.streaming);
  const hasPendingTools =
    state.pendingToolStarts !== undefined &&
    Object.keys(state.pendingToolStarts).length > 0;
  const hasPendingInteraction = Boolean(state.pendingInteraction);
  const hasQueue = hasQueuedMessages(state.queue);
  if (
    !state.isStreaming &&
    !state.activeStream &&
    !hasStreamingMessage &&
    !hasPendingTools &&
    !hasPendingInteraction &&
    !hasQueue &&
    !state.compacting
  ) {
    return state;
  }
  return {
    ...state,
    isStreaming: false,
    activeStream: null,
    pendingToolStarts: undefined,
    pendingInteraction: null,
    queue: null,
    compacting: false,
    messages: hasStreamingMessage
      ? state.messages.map((msg) => {
          if (!msg.streaming) return msg;
          const thinkingDurationMs =
            msg.thinkingDurationMs ??
            (msg.thinkingStartedAt !== undefined
              ? Math.max(0, Date.now() - msg.thinkingStartedAt)
              : undefined);
          return {
            ...msg,
            streaming: false,
            thinkingDone: true,
            ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
          };
        })
      : state.messages,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function readExplicitTimestamp(msg: Record<string, unknown>): number | null {
  const ts = msg.timestamp;
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) return ts;
  if (typeof ts === "string") {
    const num = Number(ts);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function parseTimestamp(msg: Record<string, unknown>): number {
  return readExplicitTimestamp(msg) ?? Date.now();
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    const block = asRecord(item);
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function extractThinkingFromContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    const block = asRecord(item);
    if (block?.type === "thinking" && typeof block.thinking === "string") {
      if (block.thinking.trim()) parts.push(block.thinking);
    }
  }
  return parts.join("\n\n").trim();
}

function joinIndexedMap(map: Map<number, string>): string {
  return [...map.keys()]
    .sort((a, b) => a - b)
    .map((idx) => map.get(idx) ?? "")
    .join("");
}

function toolCallsFromBuffer(buffer: ActiveStreamBuffer): ToolCallItem[] {
  return [...buffer.toolCallsByIndex.keys()]
    .sort((a, b) => a - b)
    .map((idx) => buffer.toolCallsByIndex.get(idx))
    .filter((tc): tc is ToolCallItem => tc !== undefined)
    .map((tc) => ({ ...tc }));
}

function createStreamBuffer(messageId: string): ActiveStreamBuffer {
  return {
    messageId,
    textByIndex: new Map(),
    thinkingByIndex: new Map(),
    toolArgsByIndex: new Map(),
    toolCallIndexById: new Map(),
    toolCallsByIndex: new Map(),
    thinkingEndedIndices: new Set(),
  };
}

function cloneBuffer(buf: ActiveStreamBuffer): ActiveStreamBuffer {
  return {
    messageId: buf.messageId,
    textByIndex: new Map(buf.textByIndex),
    thinkingByIndex: new Map(buf.thinkingByIndex),
    toolArgsByIndex: new Map(buf.toolArgsByIndex),
    toolCallIndexById: new Map(buf.toolCallIndexById),
    toolCallsByIndex: new Map(
      [...buf.toolCallsByIndex.entries()].map(([k, v]) => [k, { ...v }]),
    ),
    thinkingEndedIndices: new Set(buf.thinkingEndedIndices),
  };
}

export function parseHistoryMessages(rawMessages: unknown[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const toolLocation = new Map<string, { msgIndex: number; toolIndex: number; startedAt: number }>();

  for (let i = 0; i < rawMessages.length; i += 1) {
    const raw = asRecord(rawMessages[i]);
    if (!raw) continue;
    const role = typeof raw.role === "string" ? raw.role : "";
    const ts = parseTimestamp(raw);

    if (role === "user") {
      const rawText = extractTextFromContent(raw.content);
      const cleaned = stripBrowserContext(rawText);
      if (!cleaned) continue;
      messages.push({
        id: typeof raw.id === "string" ? raw.id : `hist-u-${i}`,
        role: "user",
        text: cleaned,
        thinking: "",
        toolCalls: [],
        timestamp: ts,
      });
      continue;
    }

    if (role === "assistant") {
      const blocks = Array.isArray(raw.content) ? raw.content : [];
      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const toolCalls: ToolCallItem[] = [];

      for (const item of blocks) {
        const block = asRecord(item);
        if (!block) continue;
        if (block.type === "text" && typeof block.text === "string") {
          textParts.push(block.text);
        } else if (block.type === "thinking" && typeof block.thinking === "string") {
          if (block.thinking.trim()) thinkingParts.push(block.thinking);
        } else if (block.type === "toolCall" && typeof block.name === "string") {
          const rawArgs = block.arguments;
          const args =
            typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {});
          const id =
            typeof block.id === "string" && block.id.length > 0
              ? block.id
              : `tc-${i}-${toolCalls.length}`;
          toolCalls.push({
            id,
            name: block.name,
            args,
            status: "success",
            startedAt: ts,
          });
        }
      }

      const aborted = raw.stopReason === "aborted";
      const nestedMsg = asRecord(raw.message);
      const rawErr =
        typeof raw.errorMessage === "string" && raw.errorMessage.length > 0
          ? raw.errorMessage
          : typeof nestedMsg?.errorMessage === "string" &&
              nestedMsg.errorMessage.length > 0
            ? nestedMsg.errorMessage
            : raw.stopReason === "error"
              ? "Unknown provider error"
              : undefined;

      const text = textParts.join("\n").trim();
      const thinking = thinkingParts.join("\n\n").trim();

      if (!text && !thinking && toolCalls.length === 0 && !aborted && !rawErr) {
        continue;
      }

      const msgIndex = messages.length;
      messages.push({
        id: typeof raw.id === "string" ? raw.id : `hist-a-${i}`,
        role: "assistant",
        text,
        thinking,
        toolCalls,
        ...(aborted ? { aborted: true } : {}),
        ...(rawErr && !aborted ? { errorMessage: rawErr } : {}),
        timestamp: ts,
        thinkingDone: true,
      });

      for (let ti = 0; ti < toolCalls.length; ti += 1) {
        const tc = toolCalls[ti];
        if (tc?.id) {
          toolLocation.set(tc.id, { msgIndex, toolIndex: ti, startedAt: ts });
        }
      }
      continue;
    }

    if (role === "toolResult" || role === "bashExecution") {
      const tcId = typeof raw.toolCallId === "string" ? raw.toolCallId : undefined;
      const output =
        role === "bashExecution"
          ? String(raw.output ?? raw.command ?? "")
          : extractTextFromContent(raw.content);
      const isError = raw.isError === true;
      const details = asRecord(raw.details);
      const diff = typeof details?.diff === "string" ? details.diff : undefined;

      const loc = tcId ? toolLocation.get(tcId) : undefined;
      if (loc) {
        const targetMsg = messages[loc.msgIndex];
        const targetTool = targetMsg?.toolCalls[loc.toolIndex];
        if (targetTool) {
          targetTool.status = isError ? "error" : "success";
          targetTool.isError = isError;
          if (output) targetTool.output = output;
          if (diff) targetTool.diff = diff;
          if (ts > 0 && loc.startedAt > 0 && ts >= loc.startedAt) {
            targetTool.durationMs = ts - loc.startedAt;
          }
        }
      } else if (role === "bashExecution" && output.trim()) {
        messages.push({
          id: `hist-bash-${i}`,
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [
            {
              id: tcId ?? `bash-${i}`,
              name: "bash",
              args: JSON.stringify({ command: String(raw.command ?? "") }),
              status: isError ? "error" : "success",
              isError,
              output,
            },
          ],
          timestamp: ts,
        });
      }
    }
  }

  return messages;
}

export function appendOptimisticUserMessage(state: ChatState, text: string): ChatState {
  const cleaned = text.trim();
  if (!cleaned) return state;
  const msg: ChatMessage = {
    id: generateLocalMessageId("user"),
    role: "user",
    text: cleaned,
    thinking: "",
    toolCalls: [],
    timestamp: Date.now(),
    optimistic: true,
  };
  return {
    ...state,
    messages: [...state.messages, msg],
    isStreaming: true,
  };
}

function updateToolAcrossMessages(
  messages: ChatMessage[],
  toolCallId: string,
  updater: (tool: ToolCallItem) => ToolCallItem,
): { messages: ChatMessage[]; found: boolean } {
  let found = false;
  const next = messages.map((msg) => {
    if (msg.role !== "assistant" || msg.toolCalls.length === 0) return msg;
    const idx = msg.toolCalls.findIndex((tc) => tc.id === toolCallId);
    if (idx < 0) return msg;
    found = true;
    const toolCalls = msg.toolCalls.slice();
    const current = toolCalls[idx];
    if (current) toolCalls[idx] = updater(current);
    return { ...msg, toolCalls };
  });
  return { messages: found ? next : messages, found };
}

function appendSystemNote(
  messages: ChatMessage[],
  level: "info" | "warn" | "error",
  text: string,
): ChatMessage[] {
  return [
    ...messages,
    {
      id: generateLocalMessageId("sys"),
      role: "system",
      text,
      thinking: "",
      toolCalls: [],
      timestamp: Date.now(),
      level,
    },
  ];
}

export function applyRpcEvent(state: ChatState, evt: RpcEvent): ChatState {
  switch (evt.type) {
    case "queue_update": {
      const queue: PendingMessageQueue = {
        steering: normalizeQueueList(evt.steering),
        followUp: normalizeQueueList(evt.followUp),
      };
      if (!hasQueuedMessages(queue)) {
        return hasQueuedMessages(state.queue) ? { ...state, queue: null } : state;
      }
      return { ...state, queue };
    }

    case "compaction_start":
      return state.compacting ? state : { ...state, compacting: true };

    case "compaction_end":
      return state.compacting ? { ...state, compacting: false } : state;

    case "agent_start":
    case "turn_start":
      return state.isStreaming ? state : { ...state, isStreaming: true };

    case "agent_end":
    case "agent_settled": {
      const now = Date.now();
      const messages = state.activeStream
        ? state.messages.map((msg) => {
            if (msg.id !== state.activeStream?.messageId) return msg;
            const thinkingDurationMs =
              msg.thinkingDurationMs ??
              (msg.thinkingStartedAt !== undefined
                ? Math.max(0, now - msg.thinkingStartedAt)
                : undefined);
            return {
              ...msg,
              streaming: false,
              thinkingDone: true,
              ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
            };
          })
        : state.messages;
      return {
        ...state,
        messages,
        isStreaming: false,
        activeStream: null,
        pendingToolStarts: undefined,
        pendingInteraction: null,
      };
    }

    case "message_start": {
      const rawMsg = asRecord(evt.message);
      const role = typeof rawMsg?.role === "string" ? rawMsg.role : "assistant";

      if (role === "user") {
        const text = stripBrowserContext(extractTextFromContent(rawMsg?.content));
        if (!text) return state;
        // Skip duplicate if we already appended an optimistic user message matching this text
        // (including `/skill:<name>` expanded by Pi CLI into `<skill ...>...</skill>`).
        const last = state.messages.at(-1);
        if (last?.role === "user" && last.optimistic && isOptimisticSkillMatch(last.text, text)) {
          const updated = state.messages.slice();
          const explicitTs = rawMsg ? readExplicitTimestamp(rawMsg) : null;
          updated[updated.length - 1] = {
            ...last,
            text,
            optimistic: false,
            ...(explicitTs !== null ? { timestamp: explicitTs } : {}),
          };
          return { ...state, messages: updated };
        }
        return {
          ...state,
          messages: [
            ...state.messages,
            {
              id: generateLocalMessageId("user"),
              role: "user",
              text,
              thinking: "",
              toolCalls: [],
              timestamp: parseTimestamp(rawMsg ?? {}),
            },
          ],
        };
      }

      if (role !== "assistant") return state;

      const messageId = generateLocalMessageId("asst");
      const buffer = createStreamBuffer(messageId);
      const assistantMsg: ChatMessage = {
        id: messageId,
        role: "assistant",
        text: "",
        thinking: "",
        toolCalls: [],
        timestamp: parseTimestamp(rawMsg ?? {}),
        streaming: true,
        thinkingDone: false,
      };
      return {
        ...state,
        isStreaming: true,
        activeStream: buffer,
        messages: [...state.messages, assistantMsg],
      };
    }

    case "message_update": {
      const delta = asRecord(evt.assistantMessageEvent);
      if (!delta) return state;
      const deltaType = typeof delta.type === "string" ? delta.type : "";
      const index = typeof delta.contentIndex === "number" ? delta.contentIndex : 0;

      let buffer = state.activeStream ? cloneBuffer(state.activeStream) : null;
      let messages = state.messages;

      if (!buffer) {
        const messageId = generateLocalMessageId("asst");
        buffer = createStreamBuffer(messageId);
        messages = [
          ...messages,
          {
            id: messageId,
            role: "assistant",
            text: "",
            thinking: "",
            toolCalls: [],
            timestamp: Date.now(),
            streaming: true,
            thinkingDone: false,
          },
        ];
      }

      let changed = false;
      let thinkingDone: boolean | undefined;
      let pendingToolStarts = state.pendingToolStarts;

      const consumePendingStart = (toolId: string): number | undefined => {
        if (!pendingToolStarts || pendingToolStarts[toolId] === undefined) return undefined;
        const startedAt = pendingToolStarts[toolId];
        const rest = { ...pendingToolStarts };
        delete rest[toolId];
        pendingToolStarts = Object.keys(rest).length > 0 ? rest : undefined;
        return startedAt;
      };

      switch (deltaType) {
        case "text_delta": {
          const piece = typeof delta.delta === "string" ? delta.delta : "";
          if (!piece) return state;
          buffer.textByIndex.set(index, (buffer.textByIndex.get(index) ?? "") + piece);
          if (buffer.thinkingByIndex.size > 0) thinkingDone = true;
          changed = true;
          break;
        }
        case "thinking_delta": {
          const piece = typeof delta.delta === "string" ? delta.delta : "";
          if (!piece) return state;
          buffer.thinkingByIndex.set(
            index,
            (buffer.thinkingByIndex.get(index) ?? "") + piece,
          );
          thinkingDone = false;
          changed = true;
          break;
        }
        case "thinking_end": {
          if (
            typeof delta.content === "string" &&
            delta.content &&
            !buffer.thinkingByIndex.get(index)
          ) {
            buffer.thinkingByIndex.set(index, delta.content);
          }
          buffer.thinkingEndedIndices.add(index);
          thinkingDone = true;
          changed = true;
          break;
        }
        case "toolcall_start": {
          const partial = asRecord(delta.partial);
          const contentArr = Array.isArray(partial?.content) ? partial.content : undefined;
          const content = asRecord(contentArr?.[index]);
          const id =
            typeof content?.id === "string"
              ? content.id
              : typeof delta.id === "string"
                ? delta.id
                : "";
          const name =
            typeof content?.name === "string"
              ? content.name
              : typeof delta.toolName === "string"
                ? delta.toolName
                : "tool";
          const itemId = id || `tc-${buffer.messageId}-${index}`;
          const pendingStartedAt = consumePendingStart(itemId);
          const item: ToolCallItem = {
            id: itemId,
            name,
            args: "",
            status: pendingStartedAt !== undefined ? "running" : "pending",
            ...(pendingStartedAt !== undefined ? { startedAt: pendingStartedAt } : {}),
          };
          buffer.toolCallsByIndex.set(index, item);
          if (item.id) buffer.toolCallIndexById.set(item.id, index);
          if (buffer.thinkingByIndex.size > 0) thinkingDone = true;
          changed = true;
          break;
        }
        case "toolcall_delta": {
          const piece = typeof delta.delta === "string" ? delta.delta : "";
          if (!piece) return state;
          const nextArgs = (buffer.toolArgsByIndex.get(index) ?? "") + piece;
          buffer.toolArgsByIndex.set(index, nextArgs);
          const existing = buffer.toolCallsByIndex.get(index);
          if (existing) {
            buffer.toolCallsByIndex.set(index, { ...existing, args: nextArgs });
            changed = true;
          }
          break;
        }
        case "toolcall_end": {
          const tc = asRecord(delta.toolCall);
          if (tc) {
            const id =
              typeof tc.id === "string" && tc.id
                ? tc.id
                : buffer.toolCallsByIndex.get(index)?.id ||
                  `tc-${buffer.messageId}-${index}`;
            const name =
              typeof tc.name === "string" && tc.name
                ? tc.name
                : buffer.toolCallsByIndex.get(index)?.name || "tool";
            const args =
              typeof tc.arguments === "string"
                ? tc.arguments
                : JSON.stringify(tc.arguments ?? {});
            const existing = buffer.toolCallsByIndex.get(index);
            const pendingStartedAt = consumePendingStart(id);
            buffer.toolCallsByIndex.set(index, {
              ...existing,
              id,
              name,
              args,
              status:
                pendingStartedAt !== undefined
                  ? "running"
                  : (existing?.status ?? "pending"),
              ...(pendingStartedAt !== undefined
                ? { startedAt: existing?.startedAt ?? pendingStartedAt }
                : {}),
            });
            buffer.toolCallIndexById.set(id, index);
            changed = true;
          }
          break;
        }
        default:
          return state;
      }

      if (!changed) return state;

      const nextText = joinIndexedMap(buffer.textByIndex);
      const nextThinking = joinIndexedMap(buffer.thinkingByIndex);
      const nextTools = toolCallsFromBuffer(buffer);
      const now = Date.now();
      const nextMessages = messages.map((msg) => {
        if (msg.id !== buffer.messageId) return msg;
        const thinkingStartedAt =
          deltaType === "thinking_delta"
            ? (msg.thinkingStartedAt ?? now)
            : msg.thinkingStartedAt;
        const thinkingDurationMs =
          thinkingDone === true &&
          msg.thinkingDurationMs === undefined &&
          thinkingStartedAt !== undefined
            ? Math.max(0, now - thinkingStartedAt)
            : msg.thinkingDurationMs;
        return {
          ...msg,
          text: nextText,
          thinking: nextThinking,
          toolCalls: nextTools,
          ...(thinkingDone !== undefined ? { thinkingDone } : {}),
          ...(thinkingStartedAt !== undefined ? { thinkingStartedAt } : {}),
          ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
        };
      });

      return {
        ...state,
        isStreaming: true,
        activeStream: buffer,
        pendingToolStarts,
        messages: nextMessages,
      };
    }

    case "message_end": {
      const rawMsg = asRecord(evt.message);
      const role = typeof rawMsg?.role === "string" ? rawMsg.role : "assistant";
      if (role !== "assistant") return state;

      const aborted = rawMsg?.stopReason === "aborted";
      const errorMessage = aborted
        ? undefined
        : typeof rawMsg?.errorMessage === "string" && rawMsg.errorMessage.length > 0
          ? rawMsg.errorMessage
          : rawMsg?.stopReason === "error"
            ? "Unknown provider error"
            : undefined;

      const buffer = state.activeStream;
      if (!buffer) {
        if (!errorMessage && !aborted) return state;
        return {
          ...state,
          messages: [
            ...state.messages,
            {
              id: generateLocalMessageId("asst"),
              role: "assistant",
              text: "",
              thinking: "",
              toolCalls: [],
              timestamp: parseTimestamp(rawMsg ?? {}),
              streaming: false,
              thinkingDone: true,
              ...(aborted ? { aborted: true } : {}),
              ...(errorMessage ? { errorMessage } : {}),
            },
          ],
        };
      }

      const finalText = joinIndexedMap(buffer.textByIndex);
      const finalThinking = joinIndexedMap(buffer.thinkingByIndex);
      const finalTools = toolCallsFromBuffer(buffer);
      const fallbackText = extractTextFromContent(rawMsg?.content).trim();
      const fallbackThinking = extractThinkingFromContent(rawMsg?.content);
      const explicitTs = rawMsg ? readExplicitTimestamp(rawMsg) : null;
      const now = Date.now();
      const nextMessages = state.messages.map((msg) => {
        if (msg.id !== buffer.messageId) return msg;
        const thinkingDurationMs =
          msg.thinkingDurationMs ??
          (msg.thinkingStartedAt !== undefined
            ? Math.max(0, now - msg.thinkingStartedAt)
            : undefined);
        return {
          ...msg,
          text: finalText || msg.text || fallbackText,
          thinking: finalThinking || msg.thinking || fallbackThinking,
          toolCalls: finalTools.length > 0 ? finalTools : msg.toolCalls,
          timestamp: explicitTs ?? msg.timestamp,
          streaming: false,
          thinkingDone: true,
          ...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
          ...(aborted ? { aborted: true } : {}),
          ...(errorMessage ? { errorMessage } : {}),
        };
      });

      return {
        ...state,
        activeStream: null,
        messages: nextMessages,
      };
    }

    case "tool_execution_start": {
      const id = typeof evt.toolCallId === "string" ? evt.toolCallId : "";
      if (!id) return state;
      const now = Date.now();
      let buffer = state.activeStream;
      if (buffer) {
        const idx = buffer.toolCallIndexById.get(id);
        if (idx !== undefined) {
          const item = buffer.toolCallsByIndex.get(idx);
          if (item) {
            buffer = cloneBuffer(buffer);
            buffer.toolCallsByIndex.set(idx, {
              ...item,
              status: "running",
              startedAt: item.startedAt ?? now,
            });
          }
        }
      }
      const { messages, found } = updateToolAcrossMessages(state.messages, id, (tc) => ({
        ...tc,
        status: "running",
        startedAt: tc.startedAt ?? now,
      }));
      if (!found && buffer === state.activeStream) {
        return {
          ...state,
          pendingToolStarts: {
            ...state.pendingToolStarts,
            [id]: state.pendingToolStarts?.[id] ?? now,
          },
        };
      }
      return { ...state, activeStream: buffer, messages };
    }

    case "tool_execution_update": {
      const id = typeof evt.toolCallId === "string" ? evt.toolCallId : "";
      if (!id) return state;
      const part = asRecord(evt.partialResult);
      const chunk = extractTextFromContent(part?.content);
      if (!chunk) return state;
      const { messages, found } = updateToolAcrossMessages(state.messages, id, (tc) => ({
        ...tc,
        status: "running",
        output: (tc.output ?? "") + chunk,
      }));
      return found ? { ...state, messages } : state;
    }

    case "tool_execution_end": {
      const id = typeof evt.toolCallId === "string" ? evt.toolCallId : "";
      if (!id) return state;
      const isError = evt.isError === true;
      const result = asRecord(evt.result);
      const output = extractTextFromContent(result?.content);
      const details = asRecord(result?.details);
      const diff = typeof details?.diff === "string" ? details.diff : undefined;
      const now = Date.now();

      let buffer = state.activeStream;
      if (buffer) {
        const idx = buffer.toolCallIndexById.get(id);
        if (idx !== undefined) {
          const item = buffer.toolCallsByIndex.get(idx);
          if (item) {
            buffer = cloneBuffer(buffer);
            buffer.toolCallsByIndex.set(idx, {
              ...item,
              status: isError ? "error" : "success",
              isError,
              ...(output ? { output } : {}),
              ...(diff ? { diff } : {}),
              ...(item.startedAt ? { durationMs: Math.max(0, now - item.startedAt) } : {}),
            });
          }
        }
      }

      const { messages, found } = updateToolAcrossMessages(state.messages, id, (tc) => ({
        ...tc,
        status: isError ? "error" : "success",
        isError,
        ...(output ? { output } : {}),
        ...(diff ? { diff } : {}),
        ...(tc.startedAt ? { durationMs: Math.max(0, now - tc.startedAt) } : {}),
      }));
      let pendingToolStarts = state.pendingToolStarts;
      if (pendingToolStarts && pendingToolStarts[id] !== undefined) {
        const rest = { ...pendingToolStarts };
        delete rest[id];
        pendingToolStarts = Object.keys(rest).length > 0 ? rest : undefined;
      }
      if (!found && buffer === state.activeStream) {
        return pendingToolStarts === state.pendingToolStarts
          ? state
          : { ...state, pendingToolStarts };
      }
      return { ...state, activeStream: buffer, pendingToolStarts, messages };
    }

    case "auto_retry_start": {
      const attempt = Number(evt.attempt ?? 0);
      const max = Number(evt.maxAttempts ?? 0);
      const delay = (Number(evt.delayMs ?? 0) / 1000).toFixed(1);
      const err = String(evt.errorMessage ?? "Unknown error");
      return {
        ...state,
        messages: appendSystemNote(
          state.messages,
          "warn",
          `Retrying (${attempt}/${max}) in ${delay}s — ${err}`,
        ),
      };
    }

    case "auto_retry_end": {
      if (evt.success === true) return state;
      const err =
        typeof evt.finalError === "string" && evt.finalError
          ? evt.finalError
          : "Retry exhausted";
      return {
        ...state,
        messages: appendSystemNote(state.messages, "error", err),
      };
    }

    case "model_fallback":
      return {
        ...state,
        systemNotice: "model_fallback",
      };

    case "extension_ui_request": {
      const method = typeof evt.method === "string" ? evt.method : "";
      if (
        method !== "confirm" &&
        method !== "select" &&
        method !== "input" &&
        method !== "editor"
      ) {
        return state;
      }
      const id = typeof evt.id === "string" ? evt.id : "";
      if (!id) return state;
      const title = typeof evt.title === "string" ? evt.title : "";
      const options = Array.isArray(evt.options)
        ? evt.options.filter((item): item is string => typeof item === "string")
        : undefined;
      const interaction: PendingExtensionInteraction = {
        id,
        method,
        title,
        ...(typeof evt.message === "string" ? { message: evt.message } : {}),
        ...(options ? { options } : {}),
        ...(typeof evt.placeholder === "string" ? { placeholder: evt.placeholder } : {}),
        ...(typeof evt.prefill === "string" ? { prefill: evt.prefill } : {}),
      };
      return {
        ...state,
        pendingInteraction: interaction,
      };
    }

    case "pi_stderr": {
      const line = typeof evt.line === "string" ? evt.line.trim() : "";
      if (!line) return state;
      return {
        ...state,
        loadErrors: [...state.loadErrors.slice(-19), line],
      };
    }

    default:
      return state;
  }
}

export function replayLiveEvents(state: ChatState, liveEvents: RpcEvent[]): ChatState {
  let next = state;
  for (const evt of liveEvents) {
    next = applyRpcEvent(next, evt);
  }
  return next;
}
