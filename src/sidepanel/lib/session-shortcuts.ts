// Side-panel keyboard shortcut matchers and availability guards for session actions.

export interface ShortcutKeyInput {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
}

export interface NewSessionAvailability {
  connected: boolean;
  isCurrentEmpty: boolean;
  isStreaming: boolean;
}

/**
 * Matches `Ctrl+N` inside the side panel while ignoring IME composition,
 * key auto-repeat, already-handled events, and extra modifier combinations.
 */
export function isNewSessionShortcut(event: ShortcutKeyInput): boolean {
  if (event.defaultPrevented || event.repeat) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  return event.key.toLowerCase() === "n";
}

/**
 * Mirrors the header "New session" button availability: requires an active
 * bridge connection and either a non-empty session or an in-flight stream.
 */
export function canCreateNewSession({
  connected,
  isCurrentEmpty,
  isStreaming,
}: NewSessionAvailability): boolean {
  return connected && (!isCurrentEmpty || isStreaming);
}
