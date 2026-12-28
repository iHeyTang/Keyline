import { boundText, type RuntimeProviderRecord, type RunUsage } from "./protocol.ts";
import type { RuntimeEvent, RuntimeInlineImage, RuntimeLaunchRequest } from "./runtime-adapter.ts";

export type QuickHttpProtocol = "openai" | "anthropic" | "gemini";

export interface QuickHttpTarget {
  protocol: QuickHttpProtocol;
  baseUrl: string;
  apiKey: string;
  authScheme: "bearer" | "anthropic_x_api_key" | "google_x_api_key";
  model: string;
  isOfficialEndpoint: boolean;
}

export type QuickHttpRunOutcome =
  | { status: "completed" }
  | { status: "failed"; error: string }
  | { status: "fallback"; reason: string };

const CLI_SHORTHAND_ALIASES = new Set([
  "auto",
  "default",
  "fast",
  "sonnet",
  "opus",
  "haiku",
  "pro",
  "flash",
  "mini",
  "codex",
  "chat",
  "reasoner",
]);

function isConcreteApiModelId(raw: string | undefined): raw is string {
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (!clean || clean.length > 160 || /\s/.test(clean)) return false;
  if (CLI_SHORTHAND_ALIASES.has(clean.toLowerCase())) return false;
  // Require a recognizable concrete model identifier shape (e.g. gpt-5.4-mini, claude-haiku-4-5,
  // gemini-2.5-flash, o3, qwen2.5:7b, openai/gpt-4.1-mini).
  return /^o[134]$/.test(clean.toLowerCase()) || /[-./:]/.test(clean);
}

function normalizeHttpBaseUrl(raw: string | undefined, fallback: string): { url: string; official: boolean } | null {
  const candidate = (raw?.trim() || fallback).replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  const isLoopback = parsed.hostname === "127.0.0.1"
    || parsed.hostname === "localhost"
    || parsed.hostname === "::1"
    || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const normalizedFallback = fallback.replace(/\/+$/, "");
  return {
    url: candidate,
    official: candidate.toLowerCase() === normalizedFallback.toLowerCase(),
  };
}

function cleanEnvValue(env: Record<string, string> | undefined, key: string): string {
  const val = env?.[key];
  return typeof val === "string" ? val.trim() : "";
}

/**
 * Resolves a direct in-process HTTP LLM target strictly from explicit API key credentials
 * configured on the provider slot itself (`provider.config.env`). Never inspects OAuth
 * caches, OS Keychain OAuth tokens, or ambient `process.env`.
 */
export function resolveQuickHttpTarget(
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "config">,
  modelOverride?: string,
  extraEnv?: Record<string, string>,
): QuickHttpTarget | null {
  const cfg = (provider.config ?? {}) as Record<string, unknown>;
  const rawProviderEnv = cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)
    ? cfg.env as Record<string, string>
    : {};
  const env: Record<string, string> = { ...rawProviderEnv, ...(extraEnv ?? {}) };

  const rawModel = modelOverride?.trim()
    || (typeof cfg.model === "string" ? cfg.model.trim() : "");
  if (!isConcreteApiModelId(rawModel)) return null;

  const preset = (provider.preset ?? "").toLowerCase();

  // 1. Anthropic Messages API
  const anthropicKey = cleanEnvValue(env, "ANTHROPIC_API_KEY");
  const anthropicAuthToken = cleanEnvValue(env, "ANTHROPIC_AUTH_TOKEN");
  if ((anthropicKey || anthropicAuthToken) && (preset === "claude" || preset === "codebuddy" || preset === "droid" || preset === "amp" || preset === "pi" || preset === "aider" || preset === "opencode" || preset === "custom")) {
    const base = normalizeHttpBaseUrl(cleanEnvValue(env, "ANTHROPIC_BASE_URL"), "https://api.anthropic.com");
    if (!base) return null;
    return {
      protocol: "anthropic",
      baseUrl: base.url,
      apiKey: anthropicKey || anthropicAuthToken,
      authScheme: anthropicKey ? "anthropic_x_api_key" : "bearer",
      model: rawModel,
      isOfficialEndpoint: base.official,
    };
  }

  // 2. Google Gemini API
  const geminiKey = cleanEnvValue(env, "GEMINI_API_KEY") || cleanEnvValue(env, "GOOGLE_API_KEY");
  if (geminiKey && (preset === "gemini" || preset === "agy" || preset === "opencode" || preset === "pi" || preset === "custom")) {
    const base = normalizeHttpBaseUrl(
      cleanEnvValue(env, "GEMINI_BASE_URL") || cleanEnvValue(env, "GOOGLE_GEMINI_BASE_URL"),
      "https://generativelanguage.googleapis.com",
    );
    if (!base) return null;
    return {
      protocol: "gemini",
      baseUrl: base.url,
      apiKey: geminiKey,
      authScheme: "google_x_api_key",
      model: rawModel,
      isOfficialEndpoint: base.official,
    };
  }

  // 3. OpenAI & OpenAI-compatible endpoints
  const openAiKey = cleanEnvValue(env, "OPENAI_API_KEY");
  if (openAiKey) {
    const base = normalizeHttpBaseUrl(cleanEnvValue(env, "OPENAI_BASE_URL"), "https://api.openai.com/v1");
    if (!base) return null;
    return {
      protocol: "openai",
      baseUrl: base.url,
      apiKey: openAiKey,
      authScheme: "bearer",
      model: rawModel,
      isOfficialEndpoint: base.official,
    };
  }

  const deepseekKey = cleanEnvValue(env, "DEEPSEEK_API_KEY");
  if (deepseekKey) {
    const base = normalizeHttpBaseUrl(cleanEnvValue(env, "DEEPSEEK_BASE_URL"), "https://api.deepseek.com/v1");
    if (!base) return null;
    return {
      protocol: "openai",
      baseUrl: base.url,
      apiKey: deepseekKey,
      authScheme: "bearer",
      model: rawModel,
      isOfficialEndpoint: base.official,
    };
  }

  const openRouterKey = cleanEnvValue(env, "OPENROUTER_API_KEY");
  if (openRouterKey) {
    const base = normalizeHttpBaseUrl(cleanEnvValue(env, "OPENROUTER_BASE_URL"), "https://openrouter.ai/api/v1");
    if (!base) return null;
    return {
      protocol: "openai",
      baseUrl: base.url,
      apiKey: openRouterKey,
      authScheme: "bearer",
      model: rawModel,
      isOfficialEndpoint: base.official,
    };
  }

  const dashscopeKey = cleanEnvValue(env, "DASHSCOPE_API_KEY");
  if (dashscopeKey) {
    const base = normalizeHttpBaseUrl(
      cleanEnvValue(env, "DASHSCOPE_BASE_URL"),
      "https://dashscope.aliyuncs.com/compatible-mode/v1",
    );
    if (!base) return null;
    return {
      protocol: "openai",
      baseUrl: base.url,
      apiKey: dashscopeKey,
      authScheme: "bearer",
      model: rawModel,
      isOfficialEndpoint: base.official,
    };
  }

  const moonshotKey = cleanEnvValue(env, "MOONSHOT_API_KEY") || cleanEnvValue(env, "KIMI_API_KEY");
  if (moonshotKey) {
    const base = normalizeHttpBaseUrl(
      cleanEnvValue(env, "MOONSHOT_BASE_URL") || cleanEnvValue(env, "KIMI_BASE_URL"),
      "https://api.moonshot.cn/v1",
    );
    if (!base) return null;
    return {
      protocol: "openai",
      baseUrl: base.url,
      apiKey: moonshotKey,
      authScheme: "bearer",
      model: rawModel,
      isOfficialEndpoint: base.official,
    };
  }

  return null;
}

function buildOpenAiEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  if (clean.endsWith("/chat/completions")) return clean;
  return `${clean}/chat/completions`;
}

function buildAnthropicEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  if (clean.endsWith("/v1/messages") || clean.endsWith("/messages")) return clean;
  if (clean.endsWith("/v1")) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

function buildGeminiEndpoint(baseUrl: string, model: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  const encodedModel = encodeURIComponent(model.replace(/^models\//, ""));
  if (clean.endsWith("/v1beta") || clean.endsWith("/v1")) {
    return `${clean}/models/${encodedModel}:streamGenerateContent?alt=sse`;
  }
  return `${clean}/v1beta/models/${encodedModel}:streamGenerateContent?alt=sse`;
}

function buildUserContentOpenAi(prompt: string, images?: readonly RuntimeInlineImage[]): unknown {
  if (!images?.length) return prompt;
  const parts: unknown[] = [];
  if (prompt) parts.push({ type: "text", text: prompt });
  for (const img of images.slice(0, 4)) {
    if (!img.base64) continue;
    parts.push({
      type: "image_url",
      image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
    });
  }
  return parts;
}

function buildUserContentAnthropic(prompt: string, images?: readonly RuntimeInlineImage[]): unknown {
  if (!images?.length) return prompt;
  const parts: unknown[] = [];
  for (const img of images.slice(0, 4)) {
    if (!img.base64) continue;
    parts.push({
      type: "image",
      source: {
        type: "base64",
        media_type: img.mimeType,
        data: img.base64,
      },
    });
  }
  if (prompt) parts.push({ type: "text", text: prompt });
  return parts;
}

function buildUserPartsGemini(prompt: string, images?: readonly RuntimeInlineImage[]): unknown[] {
  const parts: unknown[] = [];
  for (const img of images?.slice(0, 4) ?? []) {
    if (!img.base64) continue;
    parts.push({
      inlineData: {
        mimeType: img.mimeType,
        data: img.base64,
      },
    });
  }
  if (prompt) parts.push({ text: prompt });
  return parts;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractSafeHttpErrorMessage(status: number, bodyText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const errObj = parsed.error && typeof parsed.error === "object"
        ? parsed.error as Record<string, unknown>
        : undefined;
      const msg = (typeof errObj?.message === "string" && errObj.message.trim())
        || (typeof parsed.message === "string" && parsed.message.trim())
        || (typeof parsed.error === "string" && parsed.error.trim());
      if (msg) return boundText(msg, 320);
    } catch {
      // ignore non-JSON
    }
  }
  return trimmed ? `HTTP ${status}: ${boundText(trimmed, 240)}` : `HTTP ${status}`;
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (payload) onData(payload);
  };

  try {
    while (true) {
      if (signal.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).replace(/\r$/, "");
        buffer = buffer.slice(newlineIdx + 1);
        if (line === "") {
          flushEvent();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
        newlineIdx = buffer.indexOf("\n");
      }
    }
    const tail = buffer + decoder.decode();
    for (const rawLine of tail.split(/\r?\n/)) {
      if (rawLine === "") {
        flushEvent();
      } else if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    flushEvent();
  } finally {
    reader.releaseLock();
  }
}

function buildRequestSpec(
  target: QuickHttpTarget,
  systemPrompt: string,
  userPrompt: string,
  images?: readonly RuntimeInlineImage[],
): { url: string; headers: Record<string, string>; body: string } {
  const maxOutputTokens = 2_048;

  if (target.protocol === "anthropic") {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
      "anthropic-version": "2023-06-01",
      ...(target.authScheme === "anthropic_x_api_key"
        ? { "x-api-key": target.apiKey }
        : { authorization: `Bearer ${target.apiKey}` }),
    };
    const payload: Record<string, unknown> = {
      model: target.model,
      max_tokens: maxOutputTokens,
      stream: true,
      ...(systemPrompt ? { system: systemPrompt } : {}),
      messages: [
        { role: "user", content: buildUserContentAnthropic(userPrompt, images) },
      ],
    };
    return {
      url: buildAnthropicEndpoint(target.baseUrl),
      headers,
      body: JSON.stringify(payload),
    };
  }

  if (target.protocol === "gemini") {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
      "x-goog-api-key": target.apiKey,
    };
    const payload: Record<string, unknown> = {
      ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
      contents: [
        { role: "user", parts: buildUserPartsGemini(userPrompt, images) },
      ],
      generationConfig: {
        maxOutputTokens,
      },
    };
    return {
      url: buildGeminiEndpoint(target.baseUrl, target.model),
      headers,
      body: JSON.stringify(payload),
    };
  }

  // OpenAI & OpenAI-compatible
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
    authorization: `Bearer ${target.apiKey}`,
  };
  const bareModel = target.model.toLowerCase().replace(/^[^/]+\//, "");
  const usesCompletionTokensField = /^(?:o[134](?:[-.]|$)|gpt-5(?:[-.]|$))/.test(bareModel);
  const messages: Record<string, unknown>[] = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content: buildUserContentOpenAi(userPrompt, images) });
  const payload: Record<string, unknown> = {
    model: target.model,
    stream: true,
    stream_options: { include_usage: true },
    messages,
    ...(usesCompletionTokensField
      ? { max_completion_tokens: maxOutputTokens, reasoning_effort: "low" }
      : { max_tokens: maxOutputTokens }),
  };
  return {
    url: buildOpenAiEndpoint(target.baseUrl),
    headers,
    body: JSON.stringify(payload),
  };
}

/**
 * Executes a single-turn, tool-free streaming completion directly over HTTP.
 * Returns `{ status: "fallback" }` only if no text was emitted yet and the failure looks
 * like an endpoint/compatibility mismatch, allowing the caller to fall back cleanly to CLI.
 */
export async function runQuickHttpCompletion(
  target: QuickHttpTarget,
  request: Pick<RuntimeLaunchRequest, "systemContext" | "prompt" | "turnContext" | "inlineImages" | "timeoutMs" | "signal">,
  emit: (event: RuntimeEvent) => void,
  fetchImpl: typeof fetch = fetch,
): Promise<QuickHttpRunOutcome> {
  if (request.signal.aborted) {
    return { status: "failed", error: "运行已停止。" };
  }

  const systemPrompt = request.systemContext.trim();
  const userPrompt = [request.turnContext?.trim(), request.prompt.trim()].filter(Boolean).join("\n\n");
  const spec = buildRequestSpec(target, systemPrompt, userPrompt, request.inlineImages);

  const timeoutController = new AbortController();
  const timeoutMs = Math.max(4_000, Math.min(request.timeoutMs || 45_000, 120_000));
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  timer.unref?.();
  const combinedSignal = AbortSignal.any([request.signal, timeoutController.signal]);

  let emittedAnyText = false;
  let collected = "";
  let anthropicInputTokens = 0;
  let anthropicCachedTokens = 0;
  let anthropicCacheWriteTokens = 0;
  let anthropicOutputTokens = 0;
  let latestUsage: RunUsage | undefined;

  try {
    const response = await fetchImpl(spec.url, {
      method: "POST",
      headers: spec.headers,
      body: spec.body,
      signal: combinedSignal,
      redirect: "error",
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      const detail = extractSafeHttpErrorMessage(response.status, errorBody);
      if (response.status === 429) {
        emit({ type: "rate_limit", windows: [], limitReached: true, message: detail });
        return { status: "failed", error: detail };
      }
      if ((response.status === 401 || response.status === 403) && target.isOfficialEndpoint) {
        return { status: "failed", error: detail };
      }
      return { status: "fallback", reason: detail };
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!response.body || !contentType.includes("text/event-stream")) {
      // Handle non-streaming JSON responses gracefully if a proxy ignores stream=true.
      if (contentType.includes("application/json")) {
        const json = await response.json().catch(() => null) as Record<string, unknown> | null;
        const text = extractNonStreamText(target.protocol, json);
        if (text) {
          emittedAnyText = true;
          collected = text;
          emit({ type: "text_delta", text });
          emit({ type: "completed", finalText: text });
          return { status: "completed" };
        }
      } else {
        await response.body?.cancel().catch(() => {});
      }
      return { status: "fallback", reason: `unexpected content-type: ${contentType || "none"}` };
    }

    let streamError: string | undefined;
    await consumeSseStream(response.body, (data) => {
      if (data === "[DONE]") return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }

      if (target.protocol === "openai") {
        const err = parsed.error;
        if (err) {
          streamError = extractSafeHttpErrorMessage(500, JSON.stringify({ error: err }));
          return;
        }
        const choices = Array.isArray(parsed.choices) ? parsed.choices as Record<string, unknown>[] : [];
        const deltaObj = choices[0]?.delta as Record<string, unknown> | undefined;
        const delta = typeof deltaObj?.content === "string" ? deltaObj.content : "";
        if (delta) {
          emittedAnyText = true;
          collected += delta;
          emit({ type: "text_delta", text: delta });
        }
        const u = parsed.usage && typeof parsed.usage === "object" ? parsed.usage as Record<string, unknown> : undefined;
        if (u) {
          const promptDetails = u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
            ? u.prompt_tokens_details as Record<string, unknown>
            : undefined;
          const completionDetails = u.completion_tokens_details && typeof u.completion_tokens_details === "object"
            ? u.completion_tokens_details as Record<string, unknown>
            : undefined;
          latestUsage = {
            model: typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : target.model,
            inputTokens: asNumber(u.prompt_tokens),
            cachedInputTokens: asNumber(promptDetails?.cached_tokens ?? u.prompt_cache_hit_tokens),
            outputTokens: asNumber(u.completion_tokens),
            reasoningTokens: asNumber(completionDetails?.reasoning_tokens),
          };
        }
        return;
      }

      if (target.protocol === "anthropic") {
        const type = typeof parsed.type === "string" ? parsed.type : "";
        if (type === "error") {
          streamError = extractSafeHttpErrorMessage(500, JSON.stringify(parsed));
          return;
        }
        if (type === "message_start") {
          const msg = parsed.message && typeof parsed.message === "object" ? parsed.message as Record<string, unknown> : undefined;
          const u = msg?.usage && typeof msg.usage === "object" ? msg.usage as Record<string, unknown> : undefined;
          if (u) {
            anthropicInputTokens = asNumber(u.input_tokens) ?? 0;
            anthropicCachedTokens = asNumber(u.cache_read_input_tokens) ?? 0;
            anthropicCacheWriteTokens = asNumber(u.cache_creation_input_tokens) ?? 0;
          }
          return;
        }
        if (type === "content_block_delta") {
          const deltaObj = parsed.delta && typeof parsed.delta === "object" ? parsed.delta as Record<string, unknown> : undefined;
          if (deltaObj?.type === "text_delta" && typeof deltaObj.text === "string" && deltaObj.text) {
            emittedAnyText = true;
            collected += deltaObj.text;
            emit({ type: "text_delta", text: deltaObj.text });
          }
          return;
        }
        if (type === "message_delta") {
          const u = parsed.usage && typeof parsed.usage === "object" ? parsed.usage as Record<string, unknown> : undefined;
          if (u && asNumber(u.output_tokens) !== undefined) {
            anthropicOutputTokens = asNumber(u.output_tokens)!;
          }
          latestUsage = {
            model: target.model,
            inputTokens: anthropicInputTokens + anthropicCachedTokens + anthropicCacheWriteTokens,
            ...(anthropicCachedTokens > 0 ? { cachedInputTokens: anthropicCachedTokens } : {}),
            ...(anthropicCacheWriteTokens > 0 ? { cacheWriteTokens: anthropicCacheWriteTokens } : {}),
            ...(anthropicOutputTokens > 0 ? { outputTokens: anthropicOutputTokens } : {}),
          };
        }
        return;
      }

      if (target.protocol === "gemini") {
        if (parsed.error) {
          streamError = extractSafeHttpErrorMessage(500, JSON.stringify(parsed));
          return;
        }
        const candidates = Array.isArray(parsed.candidates) ? parsed.candidates as Record<string, unknown>[] : [];
        const content = candidates[0]?.content as Record<string, unknown> | undefined;
        const parts = Array.isArray(content?.parts) ? content.parts as Record<string, unknown>[] : [];
        for (const part of parts) {
          if (part?.thought === true) continue;
          if (typeof part?.text === "string" && part.text) {
            emittedAnyText = true;
            collected += part.text;
            emit({ type: "text_delta", text: part.text });
          }
        }
        const um = parsed.usageMetadata && typeof parsed.usageMetadata === "object"
          ? parsed.usageMetadata as Record<string, unknown>
          : undefined;
        if (um) {
          latestUsage = {
            model: target.model,
            inputTokens: asNumber(um.promptTokenCount),
            cachedInputTokens: asNumber(um.cachedContentTokenCount),
            outputTokens: asNumber(um.candidatesTokenCount),
            reasoningTokens: asNumber(um.thoughtsTokenCount),
          };
        }
      }
    }, combinedSignal);

    if (request.signal.aborted) {
      return { status: "failed", error: "运行已停止。" };
    }
    if (timeoutController.signal.aborted) {
      return { status: "failed", error: "请求超时，请重试。" };
    }
    if (streamError) {
      return emittedAnyText
        ? { status: "failed", error: streamError }
        : { status: "fallback", reason: streamError };
    }
    const finalText = collected.trim();
    if (!finalText) {
      return { status: "fallback", reason: "empty stream response" };
    }
    if (latestUsage) {
      emit({ type: "usage", usage: latestUsage });
    }
    emit({ type: "completed", finalText });
    return { status: "completed" };
  } catch (err) {
    if (request.signal.aborted) {
      return { status: "failed", error: "运行已停止。" };
    }
    if (timeoutController.signal.aborted) {
      return { status: "failed", error: "请求超时，请重试。" };
    }
    const reason = err instanceof Error ? err.message : String(err);
    return emittedAnyText
      ? { status: "failed", error: boundText(reason, 240) }
      : { status: "fallback", reason };
  } finally {
    clearTimeout(timer);
  }
}

function extractNonStreamText(protocol: QuickHttpProtocol, json: Record<string, unknown> | null): string {
  if (!json) return "";
  if (protocol === "openai") {
    const choices = Array.isArray(json.choices) ? json.choices as Record<string, unknown>[] : [];
    const msg = choices[0]?.message as Record<string, unknown> | undefined;
    return typeof msg?.content === "string" ? msg.content.trim() : "";
  }
  if (protocol === "anthropic") {
    const content = Array.isArray(json.content) ? json.content as Record<string, unknown>[] : [];
    return content
      .filter((b) => b?.type === "text" && typeof b?.text === "string")
      .map((b) => String(b.text))
      .join("")
      .trim();
  }
  if (protocol === "gemini") {
    const candidates = Array.isArray(json.candidates) ? json.candidates as Record<string, unknown>[] : [];
    const content = candidates[0]?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts as Record<string, unknown>[] : [];
    return parts
      .filter((p) => p?.thought !== true && typeof p?.text === "string")
      .map((p) => String(p.text))
      .join("")
      .trim();
  }
  return "";
}
