import { isAbsolute } from "node:path";
import { errorMessage } from "./protocol.ts";
import {
  RUNTIME_BROKER_VERSION,
  RuntimeBrokerServer,
} from "./runtime-broker-server.ts";

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx < 0) return undefined;
  const val = process.argv[idx + 1];
  return typeof val === "string" && val.length > 0 && !val.startsWith("--") ? val : undefined;
}

const dataDir = readArg("--data-dir") ?? "";
if (!dataDir || !isAbsolute(dataDir)) {
  throw new Error("Runtime Broker requires an absolute --data-dir.");
}

const socketPath = readArg("--socket");
const brokerVersion = readArg("--broker-version") ?? RUNTIME_BROKER_VERSION;
const rawIdleMs = readArg("--idle-exit-ms");
const idleOrphanExitMs = rawIdleMs && Number.isFinite(Number(rawIdleMs)) ? Number(rawIdleMs) : undefined;
const rawMcpGraceMs = readArg("--mcp-grace-ms");
const mcpReconnectGraceMs = rawMcpGraceMs && Number.isFinite(Number(rawMcpGraceMs)) ? Number(rawMcpGraceMs) : undefined;

process.on("unhandledRejection", (reason) => {
  try {
    process.stderr.write(`[keyline-runtime-broker] unhandledRejection: ${errorMessage(reason)}\n`);
  } catch { /* ignore */ }
});

const server = new RuntimeBrokerServer({
  dataDir,
  ...(socketPath ? { socketPath } : {}),
  brokerVersion,
  ...(idleOrphanExitMs ? { idleOrphanExitMs } : {}),
  ...(mcpReconnectGraceMs ? { mcpReconnectGraceMs } : {}),
  onShutdownComplete: () => {
    process.exit(0);
  },
});

const onSignal = () => {
  void server.shutdown({ killProcesses: true }).finally(() => process.exit(0));
};
process.once("SIGTERM", onSignal);
process.once("SIGINT", onSignal);

server.start().catch((err) => {
  try {
    process.stderr.write(`[keyline-runtime-broker] failed to start: ${errorMessage(err)}\n`);
  } catch { /* ignore */ }
  process.exit(1);
});
