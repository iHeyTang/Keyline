import {
  createModels, createProvider, type Api, type AssistantMessage, type Model,
} from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { Connection } from "./protocol.ts";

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
