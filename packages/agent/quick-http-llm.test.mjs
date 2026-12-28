import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveQuickHttpTarget, runQuickHttpCompletion } from "./quick-http-llm.ts";
import { BUILTIN_CLI_PRESETS, CliProcessAdapter } from "./runtime-adapter.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { trackChildProcesses } from "./test-child-processes.mjs";

function sseResponse(chunks, status = 200, headers = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8", ...headers },
  });
}

test("resolveQuickHttpTarget activates only for explicit API keys + concrete model IDs and rejects OAuth/aliases/insecure URLs", () => {
  // OAuth slot (no explicit API key in provider.config.env) -> null
  assert.equal(
    resolveQuickHttpTarget({
      id: "rt:claude",
      preset: "claude",
      config: { model: "claude-haiku-4-5" },
    }),
    null,
  );

  // Ambiguous CLI alias -> null (let CLI resolve its own alias)
  assert.equal(
    resolveQuickHttpTarget({
      id: "rt:claude:api",
      preset: "claude",
      config: { model: "haiku", env: { ANTHROPIC_API_KEY: "sk-ant-test" } },
    }),
    null,
  );

  // Concrete Anthropic API key slot
  const anthropic = resolveQuickHttpTarget({
    id: "rt:claude:api",
    preset: "claude",
    config: { model: "claude-haiku-4-5", env: { ANTHROPIC_API_KEY: "sk-ant-test" } },
  });
  assert.deepEqual(anthropic, {
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    apiKey: "sk-ant-test",
    authScheme: "anthropic_x_api_key",
    model: "claude-haiku-4-5",
    isOfficialEndpoint: true,
  });

  // Anthropic auth token with custom HTTPS proxy
  const anthropicProxy = resolveQuickHttpTarget({
    id: "rt:claude:proxy",
    preset: "claude",
    config: {
      model: "claude-sonnet-4-6",
      env: { ANTHROPIC_AUTH_TOKEN: "tok-1", ANTHROPIC_BASE_URL: "https://proxy.example.com/" },
    },
  });
  assert.equal(anthropicProxy?.authScheme, "bearer");
  assert.equal(anthropicProxy?.isOfficialEndpoint, false);
  assert.equal(anthropicProxy?.baseUrl, "https://proxy.example.com");

  // Local loopback HTTP (e.g., Ollama / LM Studio) is allowed, remote plain HTTP is rejected
  const localOpenAi = resolveQuickHttpTarget({
    id: "rt:codex:local",
    preset: "codex",
    config: {
      model: "qwen2.5:7b",
      env: { OPENAI_API_KEY: "ollama", OPENAI_BASE_URL: "http://127.0.0.1:11434/v1" },
    },
  });
  assert.equal(localOpenAi?.protocol, "openai");
  assert.equal(localOpenAi?.baseUrl, "http://127.0.0.1:11434/v1");

  assert.equal(
    resolveQuickHttpTarget({
      id: "rt:codex:insecure",
      preset: "codex",
      config: {
        model: "gpt-5.4-mini",
        env: { OPENAI_API_KEY: "sk-1", OPENAI_BASE_URL: "http://evil.example.com/v1" },
      },
    }),
    null,
  );

  // Google Gemini API key slot
  const gemini = resolveQuickHttpTarget({
    id: "rt:gemini:api",
    preset: "gemini",
    config: { model: "gemini-2.5-flash", env: { GEMINI_API_KEY: "gm-key" } },
  });
  assert.equal(gemini?.protocol, "gemini");
  assert.equal(gemini?.authScheme, "google_x_api_key");
});

test("runQuickHttpCompletion streams OpenAI, Anthropic, and Gemini SSE responses with usage and image parts", async () => {
  // 1. OpenAI gpt-5 family uses max_completion_tokens + reasoning_effort="low"
  let seenOpenAiBody = null;
  const openAiEvents = [];
  const openAiOutcome = await runQuickHttpCompletion(
    {
      protocol: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      authScheme: "bearer",
      model: "gpt-5.4-mini",
      isOfficialEndpoint: true,
    },
    {
      systemContext: "翻译为中文",
      prompt: "Hello world",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    },
    (e) => openAiEvents.push(e),
    async (url, init) => {
      assert.equal(url, "https://api.openai.com/v1/chat/completions");
      assert.equal(init.headers.authorization, "Bearer sk-test");
      seenOpenAiBody = JSON.parse(init.body);
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"，世界"}}]}\n\n',
        'data: {"model":"gpt-5.4-mini","choices":[],"usage":{"prompt_tokens":32,"completion_tokens":8,"prompt_tokens_details":{"cached_tokens":10}}}\n\n',
        "data: [DONE]\n\n",
      ]);
    },
  );
  assert.equal(openAiOutcome.status, "completed");
  assert.equal(seenOpenAiBody.max_completion_tokens, 2048);
  assert.equal(seenOpenAiBody.reasoning_effort, "low");
  assert.equal(openAiEvents.find((e) => e.type === "completed")?.finalText, "你好，世界");
  assert.deepEqual(openAiEvents.find((e) => e.type === "usage")?.usage, {
    model: "gpt-5.4-mini",
    inputTokens: 32,
    cachedInputTokens: 10,
    outputTokens: 8,
    reasoningTokens: undefined,
  });

  // 2. Anthropic Messages streaming + inline image + usage
  let seenAnthropicBody = null;
  const anthropicEvents = [];
  const anthropicOutcome = await runQuickHttpCompletion(
    {
      protocol: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant",
      authScheme: "anthropic_x_api_key",
      model: "claude-haiku-4-5",
      isOfficialEndpoint: true,
    },
    {
      systemContext: "提取文字",
      prompt: "识别图片",
      inlineImages: [{ name: "shot.png", mimeType: "image/png", base64: "iVBORw==" }],
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    },
    (e) => anthropicEvents.push(e),
    async (url, init) => {
      assert.equal(url, "https://api.anthropic.com/v1/messages");
      assert.equal(init.headers["x-api-key"], "sk-ant");
      seenAnthropicBody = JSON.parse(init.body);
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_read_input_tokens":12}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"识别结果"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":6}}\n\n',
      ]);
    },
  );
  assert.equal(anthropicOutcome.status, "completed");
  assert.equal(seenAnthropicBody.messages[0].content[0].type, "image");
  assert.equal(anthropicEvents.find((e) => e.type === "completed")?.finalText, "识别结果");
  assert.equal(anthropicEvents.find((e) => e.type === "usage")?.usage.inputTokens, 62);
  assert.equal(anthropicEvents.find((e) => e.type === "usage")?.usage.outputTokens, 6);

  // 3. Gemini streaming filters thought parts and passes API key via header only
  const geminiEvents = [];
  const geminiOutcome = await runQuickHttpCompletion(
    {
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "gm-secret",
      authScheme: "google_x_api_key",
      model: "gemini-2.5-flash",
      isOfficialEndpoint: true,
    },
    {
      systemContext: "总结",
      prompt: "Text",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    },
    (e) => geminiEvents.push(e),
    async (url, init) => {
      assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
      assert.equal(init.headers["x-goog-api-key"], "gm-secret");
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"internal thought","thought":true},{"text":"精炼结论"}]}}],"usageMetadata":{"promptTokenCount":18,"candidatesTokenCount":5}}\n\n',
      ]);
    },
  );
  assert.equal(geminiOutcome.status, "completed");
  assert.equal(geminiEvents.find((e) => e.type === "completed")?.finalText, "精炼结论");
  assert.equal(geminiEvents.find((e) => e.type === "usage")?.usage.inputTokens, 18);
});

test("runQuickHttpCompletion reports 429 rate_limit and triggers CLI fallback on 404 proxy mismatch", async () => {
  const rlEvents = [];
  const rl = await runQuickHttpCompletion(
    {
      protocol: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-1",
      authScheme: "bearer",
      model: "gpt-5.4-mini",
      isOfficialEndpoint: true,
    },
    { systemContext: "", prompt: "hi", timeoutMs: 5_000, signal: new AbortController().signal },
    (e) => rlEvents.push(e),
    async () => new Response(JSON.stringify({ error: { message: "Rate limit reached" } }), { status: 429 }),
  );
  assert.equal(rl.status, "failed");
  assert.equal(rlEvents.some((e) => e.type === "rate_limit" && e.limitReached), true);

  const fb = await runQuickHttpCompletion(
    {
      protocol: "openai",
      baseUrl: "https://proxy.example.com/v1",
      apiKey: "sk-1",
      authScheme: "bearer",
      model: "gpt-5.4-mini",
      isOfficialEndpoint: false,
    },
    { systemContext: "", prompt: "hi", timeoutMs: 5_000, signal: new AbortController().signal },
    () => {},
    async () => new Response("not found", { status: 404 }),
  );
  assert.equal(fb.status, "fallback");
});

test("CliProcessAdapter uses direct HTTP fast path in quickMode on API-key slot and falls back cleanly on mismatch", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-quick-http-cli-");
  trackChildProcesses(t, dir, onCleanup);
  const mockCli = join(dir, "mock-cli.mjs");
  writeFileSync(mockCli, `#!/usr/bin/env node
console.log(JSON.stringify({ type: "result", subtype: "success", result: "CLI_FALLBACK_OK" }));
`, { mode: 0o755 });

  const originalFetch = globalThis.fetch;
  let mode = "ok";
  let httpHits = 0;
  globalThis.fetch = async (url, init) => {
    httpHits++;
    assert.equal(url, "https://proxy.example.invalid/v1/chat/completions");
    assert.equal(init.headers.authorization, "Bearer sk-mock");
    if (mode === "404") {
      return new Response("not found", { status: 404 });
    }
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"HTTP_DIRECT_OK"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const adapter = new CliProcessAdapter();
  onCleanup(() => adapter.dispose());
  const baseRequest = {
    runId: "q-1",
    channelId: "ch",
    cwd: dir,
    taskDir: dir,
    prompt: "hello",
    systemContext: "translate",
    attachments: [],
    quickMode: true,
    timeoutMs: 8_000,
    signal: new AbortController().signal,
    agent: { id: "a", runtimeOverride: { model: "gpt-5.4-mini" } },
    provider: {
      id: "rt:custom-api",
      kind: "cli_process",
      preset: "custom",
      command: mockCli,
      config: {
        ...BUILTIN_CLI_PRESETS.claude.config,
        env: { OPENAI_API_KEY: "sk-mock", OPENAI_BASE_URL: "https://proxy.example.invalid/v1" },
      },
    },
  };

  // 1. Direct HTTP succeeds without launching mockCli
  const ev1 = [];
  await adapter.run(baseRequest, (e) => ev1.push(e));
  assert.equal(httpHits, 1);
  assert.equal(ev1.find((e) => e.type === "completed")?.finalText, "HTTP_DIRECT_OK");

  // 2. Proxy 404 falls back transparently to mockCli
  mode = "404";
  const ev2 = [];
  await adapter.run(baseRequest, (e) => ev2.push(e));
  assert.equal(httpHits, 2);
  assert.equal(ev2.find((e) => e.type === "completed")?.finalText, "CLI_FALLBACK_OK");
});
