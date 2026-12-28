import type {
  AgentProfile,
  BackgroundTask,
  MatterSummary,
  PartnerCreationAction,
  RuntimeModelCatalog,
} from "./protocol.ts";
import type { AgentStore } from "./store.ts";

interface PartnerCreationHost {
  store: AgentStore;
  publish: (task: BackgroundTask) => void;
  saved: (agent: AgentProfile) => void;
  checkRuntime: (id: string, model?: string) => Promise<{ catalog?: RuntimeModelCatalog; issue?: string }>;
  generate: (prompt: string, signal: AbortSignal, keylineOnly: boolean, timeoutMs: number) =>
    Promise<{ text: string | null; providerName?: string; allInCooldown?: boolean }>;
  timeoutMs?: number;
}

const RETIRED_MESSAGE = "Keyline 已升级为「唯一伙伴 + 空间」模式，不再创建多个专业助手；请直接新建「空间」来隔离不同业务或流程的上下文。";

/**
 * Retired compatibility stub kept only so legacy RPC callers receive a clear
 * message after Keyline's migration to Single Partner + Spaces.
 */
export class PartnerCreationService {
  constructor(_host: PartnerCreationHost) {}

  replyPrompt(_task: BackgroundTask): string {
    return "";
  }

  async acceptReply(
    _task: BackgroundTask,
    _runId: string,
    text: string,
    _instruction?: string,
    _signal?: AbortSignal,
  ): Promise<string> {
    return text;
  }

  start(_args: Record<string, unknown>): MatterSummary {
    throw new Error(RETIRED_MESSAGE);
  }

  async action(_args: PartnerCreationAction): Promise<MatterSummary> {
    throw new Error(RETIRED_MESSAGE);
  }

  abort(_id: string): void {}

  close(): void {}
}
