import {
  createModels, createProvider, type Api, type AssistantMessage, type Model,
} from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { Connection, RuntimeModelOption } from "./protocol.ts";

const providers = {
  openai: { create: openaiProvider, api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
  anthropic: { create: anthropicProvider, api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
  google: { create: googleProvider, api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com" },
  deepseek: { create: deepseekProvider, api: "openai-completions", baseUrl: "https://api.deepseek.com" },
} as const;

export function connect(connection: Connection) {
  const models = createModels({ authContext: {
    env: async () => undefined,
    fileExists: async () => false,
  } });
  const { provider, apiKey, model: id } = connection;
  if (typeof id !== "string" || !id.trim() || id.length > 256 ||
      (!apiKey && provider !== "compatible") || (apiKey && (typeof apiKey !== "string" || apiKey.length > 8_192))) {
    throw new Error("请检查「Agent 设置」里的模型和「AI 服务」里的凭据。");
  }

  const unlisted = (api: Api, baseUrl: string): Model<Api> => ({
    id, name: id, api, provider, baseUrl, reasoning: false,
    input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 16_384, maxTokens: 2_048,
  });
  let model: Model<Api>;
  if (provider === "compatible") {
    const url = new URL(connection.baseUrl ?? "");
    const local = url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
        url.username || url.password || url.search || url.hash) throw new Error("AI 服务地址无效。");
    const baseUrl = url.toString().replace(/\/$/, "");
    model = unlisted("openai-completions", baseUrl);
    models.setProvider(createProvider({
      id: provider,
      baseUrl,
      auth: { apiKey: { name: "Keyline", resolve: async () => ({ auth: {} }) } },
      models: [model],
      api: openAICompletionsApi(),
    }));
  } else {
    if (!Object.hasOwn(providers, provider)) throw new Error("AI 服务类型无效。");
    const integration = providers[provider];
    models.setProvider(integration.create());
    model = models.getModel(provider, id) ?? unlisted(integration.api, integration.baseUrl);
  }
  const transport: typeof fetch | undefined = apiKey ? undefined : (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.delete("authorization");
    return fetch(input, { ...init, headers });
  };
  return { models, model, apiKey: apiKey || "keyline-no-api-key", transport };
}

export function listBuiltinProviderModels(
  provider: string,
  configuredModel?: string,
): RuntimeModelOption[] {
  const cleanConfigured = configuredModel?.trim() || "";
  if (!Object.hasOwn(providers, provider)) {
    return cleanConfigured
      ? [{ id: cleanConfigured, displayName: cleanConfigured, description: "当前配置的兼容服务模型", isDefault: true }]
      : [];
  }
  const models = createModels({ authContext: {
    env: async () => undefined,
    fileExists: async () => false,
  } });
  const integration = providers[provider as keyof typeof providers];
  models.setProvider(integration.create());
  const raw = models.getModels(provider);

  const formatCtx = (tokens?: number): string => {
    if (!tokens || !Number.isFinite(tokens)) return "";
    if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M 上下文`;
    return `${Math.round(tokens / 1_000)}K 上下文`;
  };

  const options: RuntimeModelOption[] = raw.map((item) => {
    const meta: string[] = [];
    const ctx = formatCtx(item.contextWindow);
    if (ctx) meta.push(ctx);
    if (item.reasoning) meta.push("支持推理");
    if (Array.isArray(item.input) && item.input.includes("image")) meta.push("图像");
    return {
      id: item.id,
      displayName: item.name && item.name !== item.id ? item.name : item.id,
      ...(meta.length ? { description: meta.join(" · ") } : {}),
      ...(cleanConfigured && item.id === cleanConfigured ? { isDefault: true } : {}),
    };
  });

  // Sort newer versions toward the top while keeping configured default pinned first.
  options.sort((a, b) => {
    if (a.isDefault && !b.isDefault) return -1;
    if (!a.isDefault && b.isDefault) return 1;
    return b.id.localeCompare(a.id, undefined, { numeric: true, sensitivity: "base" });
  });

  if (cleanConfigured && !options.some((item) => item.id === cleanConfigured)) {
    options.unshift({
      id: cleanConfigured,
      displayName: cleanConfigured,
      description: "当前全局默认模型",
      isDefault: true,
    });
  }
  return options;
}

export function assistantTemplate(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [], stopReason: "stop", timestamp: Date.now(),
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}
