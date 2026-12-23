import { createHash } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageSizeFromFile } from "image-size/fromFile";
import { KEYLINE_MEDIA_CAPABILITY } from "../keyline-cloud.ts";
import { type McpRunGrant, type McpToolContext, UNHANDLED_MCP_TOOL } from "./types.ts";

const TOOL_NAME = "keyline_generate_image";
const DIMENSIONS = /^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$/;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
interface MediaCall { size?: string; result?: Promise<unknown> }
const mediaCalls = new WeakMap<McpRunGrant, Map<string, MediaCall>>();
const errors: Record<string, string> = {
  insufficient_ai_balance: "Keyline AI 可用额度不足。",
  media_unavailable: "Keyline 生图服务当前不可用。",
  media_busy: "Keyline 生图服务正忙，可在本轮以相同参数重试。",
  media_request_in_progress: "同一请求正在生成，可在本轮以相同参数重试。",
  media_outcome_unknown: "生成结果待核对。请勿另发同一生图请求，以免产生额外用量。",
  media_result_expired: "原图的云端取件时间已过，已保存的任务成品仍可打开。",
  invalid_media_output: "生成服务返回了无效图片，未登记成品。",
  generation_rejected: "生成服务拒绝了这次请求。",
  invalid_request: "生图参数无效，请检查模型、尺寸和提示词。",
};

export const mediaImageTool = {
  name: TOOL_NAME,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  description: "Generate one image with Keyline's official Seedream using the current Keyline account allowance. Call for a user-requested image using Seedream or an unspecified model. For version-specific or other model requests, ask before changing to the enabled Seedream model. Preserve the exact pixel size and ask before changing it. The result appears as a native artifact. Reuse the same arguments within this turn to retry the same request.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: 4000, description: "Image generation prompt." },
      model: { type: "string", enum: ["seedream"], description: "Specify seedream for Keyline's Seedream model." },
      size: { type: "string", description: "Exact pixel dimensions, for example 2048x2048. Omit only when no size was requested." },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
};

export function canUseMediaImage(ctx: McpToolContext, grant: McpRunGrant): boolean {
  return Boolean(grant.mediaAccountId && grant.mediaAccountId === ctx.callbacks.mediaCloud?.getMediaAccountId()
    && grant.agent.mcpPolicy.artifacts && grant.agent.executionSafetyMode !== "readonly"
    && (grant.externalTrustScope ?? "owner") === "owner"
    && !grant.externalLink && !grant.externalInboundMessageId);
}

function mediaError(response: Response, data?: { error?: string; code?: string } | null) {
  const code = data?.error || data?.code;
  return new Error(code && Object.hasOwn(errors, code) ? errors[code] : `Keyline 生图请求失败（HTTP ${response.status}）。`);
}

async function readImage(response: Response, path: string, signal: AbortSignal): Promise<number> {
  if (!response.body) throw new Error("生图服务未返回文件。");
  const file = await open(path, "wx", 0o600);
  let bytes = 0;
  try {
    await response.body.pipeTo(new WritableStream<Uint8Array>({
      async write(chunk) {
        bytes += chunk.byteLength;
        if (bytes > MAX_IMAGE_BYTES) throw new Error("生图服务返回的文件过大。");
        await file.writeFile(chunk);
      },
    }), { signal });
  } finally {
    await file.close();
  }
  return bytes;
}

export async function handleMediaMcpTool(
  ctx: McpToolContext, grant: McpRunGrant, name: string, args: Record<string, unknown>,
): Promise<unknown> {
  if (name !== TOOL_NAME) return UNHANDLED_MCP_TOOL;
  const cloud = ctx.callbacks.mediaCloud;
  const account = grant.mediaAccountId;
  const assertActive = () => {
    ctx.assertActiveGrant(grant);
    if (!canUseMediaImage(ctx, grant)) throw new Error("Keyline 登录已变更或当前任务无权使用官方生图。");
  };
  assertActive();
  if (!cloud || !account) throw new Error("Keyline 生图服务不可用。");
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt || prompt.length > 4000 || Object.keys(args).some((key) => !["prompt", "model", "size"].includes(key))) {
    throw new Error("请提供 1 至 4000 字符的生图提示词。首轮每次生成一张图。");
  }
  if (args.model !== undefined && args.model !== "seedream") throw new Error("当前仅支持 Seedream，请先确认是否改用该模型。");
  const size = typeof args.size === "string" ? args.size.trim().toLowerCase().replace(/\s*[x×]\s*/u, "x") : undefined;
  if (args.size !== undefined && (!size || !DIMENSIONS.test(size))) throw new Error("请用 2048x2048 这类精确像素格式指定尺寸。");
  const runSignal = ctx.callbacks.getRunAbortSignal?.(grant.runId);
  const timeout = AbortSignal.timeout(300_000);
  const signal = runSignal ? AbortSignal.any([runSignal, timeout]) : timeout;

  const key = createHash("sha256").update(JSON.stringify([grant.runId, prompt, size])).digest("hex");
  let requests = mediaCalls.get(grant);
  if (!requests) mediaCalls.set(grant, requests = new Map());
  const call: MediaCall = requests.get(key) ?? {};
  if (call.result) {
    const result = await call.result;
    assertActive();
    return result;
  }

  const generate = async () => {
    if (!call.size) {
      const probe = await cloud.requestMedia(account, signal, { kind: "status" });
      const status = await probe.json().catch(() => null);
      assertActive();
      if (!probe.ok || status?.enabled !== true || status.capability !== KEYLINE_MEDIA_CAPABILITY || status.model !== "seedream"
          || !Array.isArray(status.sizes)) throw new Error("Keyline Seedream 当前不可用。");
      const sizes = status.sizes.filter((value: unknown): value is string => typeof value === "string" && DIMENSIONS.test(value));
      const requested = size ?? status.defaultSize;
      if (typeof requested !== "string" || !sizes.includes(requested)) {
        throw new Error(`Seedream 当前支持的精确尺寸为 ${sizes.join("、") || "无"}。请确认后再提交。`);
      }
      call.size = requested;
    }
    const requestedSize = call.size;
    const body = JSON.stringify({ prompt, model: "seedream", size: requestedSize });
    const response = await cloud.requestMedia(account, signal, { kind: "generate", key, body, source: grant.mediaSource });
    const receipt = await response.json().catch(() => null);
    assertActive();
    const mismatch = response.status === 422 && receipt?.error === "invalid_media_output" && typeof receipt.id === "string";
    if (!response.ok && !mismatch) throw mediaError(response, receipt);
    const { id, model, size: actualSize, contentType, usage } = receipt ?? {};
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || typeof model !== "string" || !model
        || typeof actualSize !== "string" || !DIMENSIONS.test(actualSize) || mismatch !== (actualSize !== requestedSize)
        || (contentType !== "image/jpeg" && contentType !== "image/png")
        || usage?.generatedImages !== 1 || !Number.isSafeInteger(usage.chargedTokens) || usage.chargedTokens < 0) {
      throw new Error("Keyline 生图服务返回了无效的生成回执。");
    }
    const name = `seedream-${id}.${contentType === "image/png" ? "png" : "jpg"}`;
    const dir = await mkdtemp(join(tmpdir(), "keyline-seedream-"));
    try {
      assertActive();
      const image = await cloud.requestMedia(account, signal, { kind: "result", id });
      if (!image.ok) throw mediaError(image, await image.json().catch(() => null));
      if (image.headers.get("content-type")?.split(";")[0].trim() !== contentType) {
        await image.body?.cancel();
        throw new Error("图片格式与生成回执不符。");
      }
      const path = join(dir, name);
      const fileSize = await readImage(image, path, signal);
      const file = await imageSizeFromFile(path);
      if (`${file.width}x${file.height}` !== actualSize || file.type !== (contentType === "image/png" ? "png" : "jpg")) {
        throw new Error("图片内容与生成回执不符，未登记成品。");
      }
      assertActive();
      signal.throwIfAborted();
      const artifact = ctx.store.findMatchingRunOutputArtifactByFile(grant.runId, name, path, fileSize)
        ?? ctx.store.putArtifactFromFile(grant.runId, name, contentType, path);
      return {
        id, model, requestedSize, size: actualSize, matchesRequestedSize: !mismatch, usage, artifact,
        previewLink: `keyline://artifact/${artifact.id}`, autoRenderedAsCard: true,
        ...(mismatch ? { warning: `生成尺寸为 ${actualSize}，与请求的 ${requestedSize} 不符。已保留原图供查看。` } : {}),
      };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };

  requests.set(key, call);
  call.result = generate().catch((error: unknown) => {
    call.result = undefined;
    throw error;
  });
  return call.result;
}
