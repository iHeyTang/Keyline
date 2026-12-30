import { createContext } from "react";
import type { RunTrace, Snapshot } from "../../packages/agent/protocol.ts";

// Remote workbenches read through the selected computer. Local matter pages
// fetch traces via native RPC, while local channel snapshots include them.
export const ConversationPagesContext = createContext<{
  readConversationPage(channelId: string, beforeRunId?: string): Promise<Snapshot>;
  readRunTrace(runId: string, scope: { taskId: string } | { channelId: string }): Promise<RunTrace | null>;
  readToolOutput?(runId: string, toolCallId: string): Promise<{ output: string }>;
} | null>(null);
