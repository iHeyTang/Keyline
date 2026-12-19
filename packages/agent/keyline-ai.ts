import type { KeylineCloudService } from "./keyline-cloud.ts";
import type { RuntimeAuthStateInfo, RuntimeProviderInput, RuntimeQuotaSnapshot, RuntimeQuotaWindow } from "./protocol.ts";
import type { AgentRuntimeAdapter, RuntimeEvent, RuntimeLaunchRequest, RuntimeProbeResult } from "./runtime-adapter.ts";
import { KEYLINE_AI_MODEL, KEYLINE_RUNTIME, KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import { clearPiSessions, runPiHarness } from "./pi-harness.ts";

interface AiStatus {
  enabled: boolean;
  model: string;
  limitTokens: number;
  remainingTokens: number;
  limitRequests: number;
  remainingRequests: number;
  resetsAt: number;
}

interface Availability {
  probe: RuntimeProbeResult;
  quota?: AiStatus;
}

const signedOut: Availability = {
  probe: { available: false, authState: "login_required", message: "请先登录 Keyline 账号。" },
};

export function keylineProvider(available: boolean): RuntimeProviderInput {
  const { id, name, kind, preset, command } = KEYLINE_RUNTIME;
  return { id, name, kind, preset, command, config: { model: KEYLINE_AI_MODEL }, available };
}

function quotaWindow(id: string, label: string, remaining: number, limit: number, resetsAt: number): RuntimeQuotaWindow {
  const remainingPercent = limit > 0 ? Math.max(0, Math.min(100, 100 * remaining / limit)) : 0;
  return {
    id, label, resetsAt, windowMinutes: 1440, remainingPercent, usedPercent: 100 - remainingPercent,
    status: remainingPercent === 0 ? "limit_reached" : remainingPercent <= 10 ? "warning" : "ok",
  };
}

export class KeylineAiAdapter implements AgentRuntimeAdapter {
  readonly kind = KEYLINE_RUNTIME.kind;
  private readonly cloud: KeylineCloudService;
  private identity?: string;
  private cached?: { value: Availability; until: number };
  private pending?: Promise<Availability>;
  private generation = 0;

  constructor(cloud: KeylineCloudService) {
    this.cloud = cloud;
  }

  reset(): void {
    this.generation++;
    this.identity = undefined;
    this.cached = undefined;
    this.pending = undefined;
    clearPiSessions();
  }

  accountChanged(): boolean {
    const next = this.cloud.getAiAccountId();
    if (this.identity === next) return false;
    this.reset();
    this.identity = next;
    return true;
  }

  private async load(account: string): Promise<Availability> {
    try {
      const response = await this.cloud.requestAi(account, AbortSignal.timeout(6000));
      if (response.status === 401 || response.status === 403) return signedOut;
      if (response.status === 404) throw new Error("当前云端版本尚不支持 Keyline AI。");
      if (!response.ok) throw new Error("Keyline AI 暂时无法连接，请稍后刷新。");
      const data = await response.json() as AiStatus;
      if (!data?.enabled) throw new Error("当前云端尚未开通 Keyline AI。");
      if (data.model !== KEYLINE_AI_MODEL || ![data.limitTokens, data.remainingTokens, data.limitRequests,
        data.remainingRequests, data.resetsAt].every(n => Number.isSafeInteger(n) && n >= 0)) {
        throw new Error("云端返回了不兼容的 Keyline AI 配置。");
      }
      return { probe: { available: true, authState: "ready", message: "已登录 Keyline，使用 DeepSeek Flash。" }, quota: data };
    } catch (err) {
      const message = err instanceof Error && /^(?:当前|云端|Keyline AI)/.test(err.message)
        ? err.message : "暂时无法连接 Keyline AI，请检查网络后刷新。";
      return { probe: { available: false, authState: "unknown", message } };
    }
  }

  private async state(force = false): Promise<Availability> {
    this.accountChanged();
    if (!this.identity) return signedOut;
    if (!force && this.cached && this.cached.until > Date.now()) return this.cached.value;
    if (this.pending) return this.pending;
    const generation = this.generation;
    this.pending = this.load(this.identity).then((value) => {
      if (generation !== this.generation || this.identity !== this.cloud.getAiAccountId()) return signedOut;
      this.cached = { value, until: Date.now() + (value.quota ? 30_000 : 5_000) };
      return value;
    }).finally(() => {
      if (generation === this.generation) this.pending = undefined;
    });
    return this.pending;
  }

  async probe(): Promise<RuntimeProbeResult> {
    return (await this.state(true)).probe;
  }

  async auth(force: boolean): Promise<RuntimeAuthStateInfo> {
    const { probe } = await this.state(force);
    return {
      providerId: KEYLINE_RUNTIME_ID, preset: "keyline", checkedAt: Date.now(), detail: probe.message,
      status: probe.available ? "authenticated" : probe.authState === "login_required" ? "unauthenticated" : "unknown",
    };
  }

  async quota(): Promise<Omit<RuntimeQuotaSnapshot, "localUsage">> {
    const { quota, probe } = await this.state(true);
    return {
      providerId: KEYLINE_RUNTIME_ID, preset: "keyline", checkedAt: Date.now(), source: "Keyline 云端",
      billingMode: "unknown", coverage: quota ? "live_quota" : "local_only",
      windows: quota ? [
        quotaWindow("daily-tokens", "每日 Token", quota.remainingTokens, quota.limitTokens, quota.resetsAt),
        quotaWindow("daily-requests", "每日模型请求", quota.remainingRequests, quota.limitRequests, quota.resetsAt),
      ] : [],
      note: quota
        ? `今日剩余 ${quota.remainingTokens.toLocaleString("zh-CN")} Token，最多 ${quota.remainingRequests} 次模型请求。一次任务可能多次请求模型。`
        : probe.message,
    };
  }

  async run(request: RuntimeLaunchRequest, emit: (event: RuntimeEvent) => void): Promise<void> {
    const account = this.cloud.getAiAccountId();
    if (!account) throw new Error(signedOut.probe.message);
    if (request.provider.id !== KEYLINE_RUNTIME_ID || request.provider.preset !== "keyline") {
      throw new Error("无效的 Keyline AI 引擎。");
    }
    const model = typeof request.agent.runtimeOverride?.model === "string" ? request.agent.runtimeOverride.model.trim() : undefined;
    if (model && model !== KEYLINE_AI_MODEL) throw new Error("Keyline AI 当前仅支持 DeepSeek Flash。");
    const { probe } = await this.state();
    if (!probe.available || account !== this.cloud.getAiAccountId()) throw new Error(probe.message || "请检查 Keyline 登录状态。");
    request.signal.throwIfAborted();
    // Pi's SDK builds the completion payload. The local host replaces both the URL and all headers.
    const send: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.url !== "https://keyline.invalid/v1/chat/completions" || req.method !== "POST") {
        throw new Error("未授权的模型接口。");
      }
      const body = await req.text();
      if (Buffer.byteLength(body) > 8 * 1024 * 1024) throw new Error("请求过大，请减少或压缩图片后重试。");
      const res = await this.cloud.requestAi(account, AbortSignal.any([request.signal, req.signal]), body);
      if (!res.ok) {
        if (res.status === 429) emit({ type: "rate_limit", windows: [], limitReached: true, message: "云端额度不足或请求过于频繁。" });
        return res;
      }
      if (!res.headers.get("content-type")?.includes("text/event-stream")) {
        await res.body?.cancel().catch(() => {});
        throw new Error("云端没有返回模型数据流，请检查云端版本。");
      }
      return res;
    };
    try {
      await runPiHarness(request, emit, { fetch: send, accountId: account });
    } finally {
      this.cached = undefined;
    }
  }
}
