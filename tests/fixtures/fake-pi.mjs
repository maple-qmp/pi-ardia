// Deterministic fake `pi --mode rpc` subprocess for lifecycle tests.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const startupInfoDir = process.env.PI_ARDIA_TEST_WRITE_STARTUP_INFO_DIR;
if (startupInfoDir) {
  mkdirSync(startupInfoDir, { recursive: true });
  writeFileSync(
    join(startupInfoDir, `startup-info-${process.pid}.json`),
    JSON.stringify({ contextFiles: ["AGENTS.md"], skills: [], extensions: [] }),
    "utf8",
  );
}

const sessionId = randomUUID();
const messages = [];
let active = false;

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const delta = (text) =>
  emit({
    type: "message_update",
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: 0,
      delta: text,
    },
  });
const message = (role, text) => ({
  role,
  content: [{ type: "text", text }],
  timestamp: Date.now(),
});

function respond({ type, id }) {
  let data = {};
  if (type === "get_state") {
    data = {
      sessionId,
      isStreaming: active,
      pid: process.pid,
      cwd: process.cwd(),
      autoInstall: process.env.PI_WEBVIEW_AUTO_INSTALL,
      model: { id: "fake", provider: "fake" },
    };
  } else if (type === "get_messages") {
    data = { messages };
  } else if (type === "get_entries") {
    data = { entries: [] };
  } else if (type === "prompt") {
    active = true;
    emit({ type: "agent_start" });
    const user = message("user", "work");
    messages.push(user);
    emit({ type: "message_start", message: user });
    setTimeout(() => {
      const completed = message("assistant", "completed offline");
      messages.push(completed);
      emit({ type: "message_start", message: completed });
      delta("completed offline");
      emit({ type: "message_end", message: completed });
      emit({ type: "turn_start" });
      emit({ type: "message_start", message: message("assistant", "") });
      delta("still ");
      delta("working");
    }, 150);
  } else if (type === "finish") {
    active = false;
    const completed = message("assistant", "still working... done");
    messages.push(completed);
    delta("... done");
    emit({ type: "message_end", message: completed });
    emit({ type: "agent_settled" });
  }
  emit({ type: "response", command: type, id, success: true, data });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const lines = (buffer + chunk).split("\n");
  buffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    respond(JSON.parse(line));
  }
});
