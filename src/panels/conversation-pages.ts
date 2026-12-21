import { createContext } from "react";
import type { RunTrace, Snapshot } from "../../packages/agent/protocol.ts";

// Only the web workbench requests compact pages. Native workspace bundles
// already contain the trace, and use their own history pagination.
export const ConversationPagesContext = createContext<{
  readConversationPage(channelId: string, beforeRunId?: string): Promise<Snapshot>;
  readRunTrace(runId: string, scope: { taskId: string } | { channelId: string }): Promise<RunTrace | null>;
} | null>(null);
