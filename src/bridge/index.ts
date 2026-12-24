#!/usr/bin/env node
// CLI entrypoint for the pi-ardia loopback bridge.

import { parseBridgeArgs, startBridge } from "./server.ts";

async function main(): Promise<void> {
  const options = parseBridgeArgs(process.argv.slice(2));
  const handle = await startBridge(options, { exitOnShutdown: true });
  console.log(`BRIDGE_READY ${handle.wsUrl}`);
  if (options.serve) {
    console.log(`UI:  http://127.0.0.1:${handle.port}/`);
  } else {
    console.log(`WS:  ${handle.wsUrl}`);
  }
  const onSignal = () => {
    void handle.shutdown(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

main().catch((error: unknown) => {
  console.error(
    `[bridge] failed to start: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
