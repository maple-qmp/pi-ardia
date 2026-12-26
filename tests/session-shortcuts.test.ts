import assert from "node:assert/strict";
import test from "node:test";
import { t } from "../src/sidepanel/lib/i18n.ts";
import {
  canCreateNewSession,
  isNewSessionShortcut,
  type ShortcutKeyInput,
} from "../src/sidepanel/lib/session-shortcuts.ts";

const baseKey: ShortcutKeyInput = {
  key: "n",
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  isComposing: false,
  keyCode: 78,
  defaultPrevented: false,
};

test("isNewSessionShortcut matches Ctrl+N and rejects modified, repeated, or IME events", () => {
  assert.equal(isNewSessionShortcut({ ...baseKey, ctrlKey: true, key: "n" }), true);
  assert.equal(isNewSessionShortcut({ ...baseKey, ctrlKey: true, key: "N" }), true);

  // Extra or wrong modifiers must not match.
  assert.equal(isNewSessionShortcut({ ...baseKey, ctrlKey: false }), false);
  assert.equal(isNewSessionShortcut({ ...baseKey, metaKey: true }), false);
  assert.equal(
    isNewSessionShortcut({ ...baseKey, ctrlKey: true, shiftKey: true }),
    false,
  );
  assert.equal(
    isNewSessionShortcut({ ...baseKey, ctrlKey: true, altKey: true }),
    false,
  );
  assert.equal(
    isNewSessionShortcut({ ...baseKey, ctrlKey: true, metaKey: true }),
    false,
  );

  // Other keys must not match.
  assert.equal(isNewSessionShortcut({ ...baseKey, ctrlKey: true, key: "k" }), false);

  // Auto-repeat, IME composition, and already-handled events must be ignored.
  assert.equal(
    isNewSessionShortcut({ ...baseKey, ctrlKey: true, repeat: true }),
    false,
  );
  assert.equal(
    isNewSessionShortcut({ ...baseKey, ctrlKey: true, isComposing: true }),
    false,
  );
  assert.equal(
    isNewSessionShortcut({ ...baseKey, ctrlKey: true, keyCode: 229 }),
    false,
  );
  assert.equal(
    isNewSessionShortcut({ ...baseKey, ctrlKey: true, defaultPrevented: true }),
    false,
  );
});

test("canCreateNewSession matches Header availability rules", () => {
  assert.equal(
    canCreateNewSession({ connected: false, isCurrentEmpty: false, isStreaming: false }),
    false,
  );
  assert.equal(
    canCreateNewSession({ connected: false, isCurrentEmpty: false, isStreaming: true }),
    false,
  );
  assert.equal(
    canCreateNewSession({ connected: true, isCurrentEmpty: true, isStreaming: false }),
    false,
  );
  assert.equal(
    canCreateNewSession({ connected: true, isCurrentEmpty: true, isStreaming: true }),
    true,
  );
  assert.equal(
    canCreateNewSession({ connected: true, isCurrentEmpty: false, isStreaming: false }),
    true,
  );
});

test("newSessionTooltip includes Ctrl+N hint in both locales", () => {
  assert.equal(t("zh-CN", "newSessionTooltip"), "新会话 (Ctrl+N)");
  assert.equal(t("en", "newSessionTooltip"), "New session (Ctrl+N)");
});
