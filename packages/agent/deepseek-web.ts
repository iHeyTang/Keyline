import { isIP } from "node:net";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { boundText } from "./protocol.ts";
import { WEB_READ, WEB_SEARCH_TOOL_NAME } from "./tool-names.ts";

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_WEB_CALLS = 8;
const MAX_URL_LENGTH = 8_192;
const SEARCH_RESULTS = 5;
const MODEL_SEARCH_RESULT_BYTES = 4_096;
const WEB_ERRORS: Partial<Record<number, string>> = {
  401: "请检查「AI 服务」中的 DeepSeek API 密钥。",
  402: "DeepSeek 账户余额不足。",
  403: "DeepSeek 无法访问这个网页。",
  404: "未能读取网页正文。",
  429: "DeepSeek 搜索请求过于频繁，请稍后重试。",
};

function publicUrl(value: unknown) {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH || /[\s\u0000-\u001f\u007f]/u.test(value)) return;
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return;
  const host = url.hostname.replace(/\.$/u, "");
  if (!host.includes(".") || isIP(host) || /\.(?:local|localhost|internal|test|invalid|onion)$/iu.test(host)) return;
  url.hash = "";
  return url.href.length <= MAX_URL_LENGTH ? url.href : undefined;
}

function excerpt(value: unknown, bytes: number) {
  return typeof value === "string" ? boundText(value.trim(), bytes) : "";
}

function searchText(value: unknown, apiKey: string) {
  const text = typeof value === "string" ? value.trim() : "";
  return (apiKey ? text.replaceAll(apiKey, "[已隐藏]") : text)
    .replace(/\b(Bearer\s+)[^\s"'，。]+/gi, "$1[已隐藏]");
}

function textResult(value: object) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: undefined };
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("DeepSeek 返回了空响应。");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error("DeepSeek 返回的内容过长。");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
  } catch {
    throw new Error("DeepSeek 返回的数据无法解析。");
  }
}

export function deepseekWebTools(apiKey: string, userText: string): AgentTool[] {
  const allowedUrls = new Set<string>();
  for (const [link] of userText.matchAll(/https?:\/\/[^\s<>"'`()[\]{}，。！？；]+/giu)) {
    const url = publicUrl(link.replace(/[.,;!?]+$/u, ""));
    if (url) allowedUrls.add(url);
  }
  let calls = 0;
  async function request(tool: "search" | "fetch", body: object, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (calls >= MAX_WEB_CALLS) throw new Error("已达到本次回复的联网次数上限。");
    calls++;
    const timeout = AbortSignal.timeout(15_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await fetch(`https://api.deepseek.com/v1/tools/${tool}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: combined,
      }).catch(() => { throw new Error("无法连接 DeepSeek 搜索服务。"); });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(WEB_ERRORS[response.status] ?? `DeepSeek 搜索服务请求失败（HTTP ${response.status}）。`);
      }
      return await readJson(response);
    } catch (error) {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new Error("DeepSeek 联网请求超时。");
      throw error;
    }
  }

  return [
    {
      name: WEB_SEARCH_TOOL_NAME, label: "搜索网页", replay: "never",
      description: "Search the public web for recent or source-dependent facts. Send a short public query with no private data.",
      parameters: {
        type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 128 } },
        required: ["query"], additionalProperties: false,
      },
      execute: async (_call, args, signal) => {
        const query = (args as { query: string }).query.trim();
        if (!query || [...query].length > 128) throw new Error("请输入 1 至 128 个字符的搜索词。");
        const response = await request("search", { query, count: SEARCH_RESULTS, need_content: false }, signal) as {
          results?: { url?: unknown; title?: unknown; summary?: unknown; snippet?: unknown; date?: unknown }[];
        } | null;
        if (!Array.isArray(response?.results)) throw new Error("DeepSeek 搜索结果的格式无效。");
        const results = [];
        const modelResults = [];
        let remaining = MODEL_SEARCH_RESULT_BYTES;
        for (const item of response.results) {
          const url = publicUrl(item?.url);
          if (!url) continue;
          const result = {
            url: searchText(url, apiKey),
            title: searchText(item.title, apiKey),
            date: searchText(item.date, apiKey),
            snippet: searchText(item.summary, apiKey) || searchText(item.snippet, apiKey),
          };
          results.push(result);
          if (url !== result.url) continue;
          allowedUrls.add(url);
          const modelResult = {
            url, title: excerpt(result.title, 240), date: excerpt(result.date, 48), snippet: excerpt(result.snippet, 500),
          };
          const bytes = Buffer.byteLength(JSON.stringify(modelResult)) + 1;
          if (bytes > remaining) continue;
          remaining -= bytes;
          modelResults.push(modelResult);
        }
        return {
          ...textResult({
            results: modelResults,
            ...(modelResults.length < results.length ? { totalResults: results.length } : {}),
          }),
          details: JSON.stringify({ results }),
        };
      },
    },
    {
      name: WEB_READ, label: "读取网页", replay: "never",
      description: "Read a public page from this run's search results or the latest user message. Returns a Markdown excerpt with its source URL.",
      parameters: {
        type: "object", properties: { url: { type: "string", maxLength: MAX_URL_LENGTH } },
        required: ["url"], additionalProperties: false,
      },
      execute: async (_call, args, signal) => {
        const url = publicUrl((args as { url: string }).url);
        if (!url || !allowedUrls.has(url)) throw new Error("请使用本次搜索结果或用户提供的公开网页链接。");
        const page = await request("fetch", { url }, signal) as { title?: unknown; content?: unknown } | null;
        if (typeof page?.content !== "string" || !page.content.trim()) throw new Error("未能读取网页正文。");
        return textResult({ url, title: excerpt(page.title, 240), content: excerpt(page.content, 5_000) });
      },
    },
  ];
}
