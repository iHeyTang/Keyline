import { createHash } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageSizeFromFile } from "image-size/fromFile";
import {
  KEYLINE_MEDIA_CAPABILITY,
  KEYLINE_MEDIA_CATALOG_CAPABILITY,
  KEYLINE_MEDIA_VIDEO_CAPABILITY,
} from "../keyline-cloud.ts";
import { type McpRunGrant, type McpToolContext, UNHANDLED_MCP_TOOL } from "./types.ts";

const IMAGE_TOOL_NAME = "keyline_generate_image";
const VIDEO_TOOL_NAME = "keyline_generate_video";
const JOB_TOOL_NAME = "keyline_get_media_job";

export const MEDIA_TOOL_NAMES = new Set([IMAGE_TOOL_NAME, VIDEO_TOOL_NAME, JOB_TOOL_NAME]);

const DIMENSIONS = /^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$/;
const ASPECT_RATIO = /^[1-9][0-9]{0,2}:[1-9][0-9]{0,2}$/;
const SAFE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_LABEL = /^[a-zA-Z0-9._-]{1,64}$/;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_VIDEO_BYTES = 256 * 1024 * 1024;
const VALID_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MEDIA_JOBS_SETTING_KEY = "keyline_media_jobs_v1";
const MAX_PERSISTED_JOBS = 50;
const JOB_PERSIST_TTL_MS = 2 * 60 * 60 * 1000;

interface ImageModelSpec {
  id: string;
  aliases: string[];
  displayName: string;
  sizeMode: "exact_pixels" | "aspect_resolution";
  sizes: string[];
  defaultSize?: string;
  aspectRatios: string[];
  defaultAspectRatio?: string;
  resolutions: string[];
  defaultResolution?: string;
  qualities: string[];
  defaultQuality?: string;
  backgrounds: string[];
  defaultBackground?: string;
  outputFormats: string[];
  defaultOutputFormat?: string;
  maxPromptLength: number;
  legacy: boolean;
}

interface VideoModelSpec {
  id: string;
  aliases: string[];
  displayName: string;
  aspectRatios: string[];
  defaultAspectRatio: string;
  resolutions: string[];
  defaultResolution: string;
  durationSec: { min: number; max: number; default: number; allowed?: number[] };
  maxPromptLength: number;
}

interface ImageCallState {
  resolvedModel?: string;
  requestPayload?: Record<string, unknown>;
  sizeMode?: "exact_pixels" | "aspect_resolution";
  requestedSize?: string;
  result?: Promise<unknown>;
}

interface PersistedMediaJob {
  jobId: string;
  accountScope: string;
  taskScope: string;
  requestHash: string;
  model: string;
  status: "queued" | "in_progress" | "completed" | "failed" | "expired";
  artifactId?: string;
  createdAt: number;
  updatedAt: number;
}

const mediaCalls = new WeakMap<McpRunGrant, Map<string, ImageCallState>>();

const errors: Record<string, string> = {
  insufficient_ai_balance: "Keyline AI 可用额度不足。",
  media_unavailable: "Keyline 媒体生成服务当前不可用。",
  media_busy: "Keyline 媒体生成服务正忙，可在本轮以相同参数重试。",
  media_request_in_progress: "同一请求正在生成，可在本轮以相同参数重试。",
  media_outcome_unknown: "生成结果待核对。请勿另发同一请求，以免产生额外用量。",
  media_result_expired: "云端取件时间已过，已保存的任务成品仍可打开。",
  invalid_media_output: "生成服务返回了无效媒体内容，未登记成品。",
  generation_rejected: "生成服务拒绝了这次请求。",
  invalid_request: "媒体生成参数无效，请检查模型、规格和提示词。",
  media_not_found: "未找到对应的媒体生成任务。",
};

export const mediaImageTool = {
  name: IMAGE_TOOL_NAME,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  description: "Generate one image with Keyline's enabled official image models using the current Keyline account allowance. Preserve any user-specified model and dimensions/aspect ratio/resolution/background; never silently downgrade or change them without confirming. The result is published as a native artifact. Reuse identical arguments within the same turn to safely retry.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: 4000, description: "Image generation prompt." },
      model: { type: "string", description: "Optional enabled model ID or alias (for example seedream, seedream-5.5, gpt-image-2.6, nano-banana-3). Omit to use the server default." },
      size: { type: "string", description: "Exact pixel dimensions for exact-pixel models (for example 2048x2048 or 1024x1024)." },
      aspectRatio: { type: "string", description: "Aspect ratio for aspect/resolution models (for example 1:1, 16:9, 9:16, 3:4)." },
      resolution: { type: "string", description: "Resolution tier for aspect/resolution models (for example 1K, 2K, 4K, 8K)." },
      quality: { type: "string", description: "Optional quality tier when supported by the model (for example low, medium, high, auto)." },
      background: { type: "string", enum: ["auto", "opaque", "transparent"], description: "Optional background mode when supported by the model." },
      outputFormat: { type: "string", enum: ["image/png", "image/jpeg", "image/webp"], description: "Optional output MIME type when supported by the model." },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
};

export const mediaVideoTool = {
  name: VIDEO_TOOL_NAME,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  description: "Generate a video clip with Keyline's enabled official async video models (for example Seedance, Gemini Omni Flash, Kling) using the current Keyline account allowance. Creates an async job, persists the job handle locally for crash/restart recovery without duplicate submission, polls until completion (or returns the resumable jobId), and publishes the MP4 as a native artifact.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: 4000, description: "Video generation prompt." },
      model: { type: "string", description: "Optional enabled video model ID (for example seedance-2.6, gemini-omni-1.2-flash, kling-4.5)." },
      aspectRatio: { type: "string", description: "Aspect ratio (for example 16:9, 9:16, 1:1)." },
      resolution: { type: "string", description: "Resolution tier (for example 720p, 1080p, 4k)." },
      durationSec: { type: "integer", minimum: 1, maximum: 60, description: "Requested video duration in seconds." },
      waitForCompletion: { type: "boolean", description: "Whether to wait and poll until completion in this call (default true)." },
      waitSec: { type: "integer", minimum: 0, maximum: 300, description: "Max seconds to poll before returning a resumable in-progress handle (default 180)." },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
};

export const mediaGetJobTool = {
  name: JOB_TOOL_NAME,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  description: "Poll an existing Keyline async media video job by jobId without creating a new request or incurring extra charges. When completed, downloads and validates the MP4 and registers it as a native artifact.",
  inputSchema: {
    type: "object",
    properties: {
      jobId: { type: "string", description: "Existing async media job ID returned by keyline_generate_video." },
      waitForCompletion: { type: "boolean", description: "Whether to poll until completion within waitSec (default true)." },
      waitSec: { type: "integer", minimum: 0, maximum: 300, description: "Max seconds to wait before returning current status (default 180)." },
    },
    required: ["jobId"],
    additionalProperties: false,
  },
};

function hasBaseMediaGrant(ctx: McpToolContext, grant: McpRunGrant): boolean {
  return Boolean(grant.mediaAccountId && grant.mediaAccountId === ctx.callbacks.mediaCloud?.getMediaAccountId()
    && grant.agent.mcpPolicy.artifacts && grant.agent.executionSafetyMode !== "readonly"
    && (grant.externalTrustScope ?? "owner") === "owner"
    && !grant.externalLink && !grant.externalInboundMessageId);
}

export function canUseMediaImage(ctx: McpToolContext, grant: McpRunGrant): boolean {
  if (!hasBaseMediaGrant(ctx, grant)) return false;
  const cloud = ctx.callbacks.mediaCloud;
  if (!cloud?.hasMediaCapability) return true;
  return cloud.hasMediaCapability(KEYLINE_MEDIA_CAPABILITY) || cloud.hasMediaCapability(KEYLINE_MEDIA_CATALOG_CAPABILITY);
}

export function canUseMediaVideo(ctx: McpToolContext, grant: McpRunGrant): boolean {
  if (!hasBaseMediaGrant(ctx, grant)) return false;
  return Boolean(ctx.callbacks.mediaCloud?.hasMediaCapability?.(KEYLINE_MEDIA_VIDEO_CAPABILITY));
}

function mediaError(response: Response, data?: { error?: string; code?: string } | null) {
  const code = data?.error || data?.code;
  return new Error(code && Object.hasOwn(errors, code) ? errors[code] : `Keyline 媒体生成请求失败（HTTP ${response.status}）。`);
}

function accountScopeOf(mediaAccountId: string): string {
  const dot = mediaAccountId.indexOf(".");
  return dot > 0 ? mediaAccountId.slice(0, dot) : mediaAccountId;
}

function loadPersistedJobs(ctx: McpToolContext): PersistedMediaJob[] {
  const saved = ctx.store.workspace.getWorkspaceSettingJson<unknown>(MEDIA_JOBS_SETTING_KEY);
  if (!Array.isArray(saved)) return [];
  const cutoff = Date.now() - JOB_PERSIST_TTL_MS;
  return saved.filter((item): item is PersistedMediaJob =>
    Boolean(item && typeof item === "object"
      && typeof (item as PersistedMediaJob).jobId === "string"
      && typeof (item as PersistedMediaJob).accountScope === "string"
      && typeof (item as PersistedMediaJob).updatedAt === "number"
      && (item as PersistedMediaJob).updatedAt >= cutoff),
  );
}

function savePersistedJob(ctx: McpToolContext, entry: PersistedMediaJob): void {
  const existing = loadPersistedJobs(ctx).filter(item => item.jobId !== entry.jobId);
  existing.push(entry);
  existing.sort((a, b) => b.updatedAt - a.updatedAt);
  ctx.store.workspace.setWorkspaceSettingJson(MEDIA_JOBS_SETTING_KEY, existing.slice(0, MAX_PERSISTED_JOBS));
}

async function streamToFile(response: Response, path: string, maxBytes: number, signal: AbortSignal): Promise<number> {
  if (!response.body) throw new Error("媒体服务未返回文件。");
  const file = await open(path, "wx", 0o600);
  let bytes = 0;
  try {
    await response.body.pipeTo(new WritableStream<Uint8Array>({
      async write(chunk) {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) throw new Error("媒体服务返回的文件过大。");
        await file.writeFile(chunk);
      },
    }), { signal });
  } finally {
    await file.close();
  }
  return bytes;
}

async function assertMp4FileHeader(path: string, fileSize: number): Promise<void> {
  if (fileSize < 16) throw new Error("视频文件不完整，未登记成品。");
  const handle = await open(path, "r");
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    if (bytesRead < 12 || buf.toString("ascii", 4, 8) !== "ftyp") {
      throw new Error("视频内容格式无效，未登记成品。");
    }
  } finally {
    await handle.close();
  }
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("操作已中止。"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseImageCatalogStatus(status: Record<string, unknown> | null): {
  enabled: boolean;
  defaultModel?: string;
  models: ImageModelSpec[];
} {
  if (!status || typeof status !== "object") return { enabled: false, models: [] };
  const images = status.images as Record<string, unknown> | undefined;
  if (images && typeof images === "object" && Array.isArray(images.models)) {
    const models: ImageModelSpec[] = [];
    for (const raw of images.models) {
      if (!raw || typeof raw !== "object") continue;
      const m = raw as Record<string, unknown>;
      if (typeof m.id !== "string" || !SAFE_LABEL.test(m.id)) continue;
      const sizeMode = m.sizeMode === "aspect_resolution" ? "aspect_resolution" : "exact_pixels";
      const sizes = Array.isArray(m.sizes) ? m.sizes.filter((v): v is string => typeof v === "string" && DIMENSIONS.test(v)) : [];
      const aspectRatios = Array.isArray(m.aspectRatios) ? m.aspectRatios.filter((v): v is string => typeof v === "string" && ASPECT_RATIO.test(v)) : [];
      const resolutions = Array.isArray(m.resolutions) ? m.resolutions.filter((v): v is string => typeof v === "string" && SAFE_LABEL.test(v)) : [];
      const qualities = Array.isArray(m.qualities) ? m.qualities.filter((v): v is string => typeof v === "string" && SAFE_LABEL.test(v)) : [];
      const backgrounds = Array.isArray(m.backgrounds) ? m.backgrounds.filter((v): v is string => typeof v === "string") : [];
      const outputFormats = Array.isArray(m.outputFormats)
        ? m.outputFormats.filter((v): v is string => typeof v === "string" && VALID_IMAGE_TYPES.has(v))
        : ["image/png", "image/jpeg"];
      models.push({
        id: m.id,
        aliases: Array.isArray(m.aliases) ? m.aliases.filter((v): v is string => typeof v === "string") : [],
        displayName: typeof m.displayName === "string" ? m.displayName : m.id,
        sizeMode,
        sizes,
        defaultSize: typeof m.defaultSize === "string" ? m.defaultSize : sizes[0],
        aspectRatios,
        defaultAspectRatio: typeof m.defaultAspectRatio === "string" ? m.defaultAspectRatio : aspectRatios[0],
        resolutions,
        defaultResolution: typeof m.defaultResolution === "string" ? m.defaultResolution : resolutions[0],
        qualities,
        defaultQuality: typeof m.defaultQuality === "string" ? m.defaultQuality : qualities[0],
        backgrounds,
        defaultBackground: typeof m.defaultBackground === "string" ? m.defaultBackground : backgrounds[0],
        outputFormats: outputFormats.length ? outputFormats : ["image/png", "image/jpeg"],
        defaultOutputFormat: typeof m.defaultOutputFormat === "string" ? m.defaultOutputFormat : undefined,
        maxPromptLength: typeof m.maxPromptLength === "number" && m.maxPromptLength > 0 ? m.maxPromptLength : 4000,
        legacy: false,
      });
    }
    return {
      enabled: images.enabled === true && models.length > 0,
      defaultModel: typeof images.defaultModel === "string" ? images.defaultModel : models[0]?.id,
      models,
    };
  }

  // Legacy single-model Seedream fallback
  if (status.enabled === true && status.capability === KEYLINE_MEDIA_CAPABILITY && status.model === "seedream"
      && Array.isArray(status.sizes)) {
    const sizes = status.sizes.filter((v): v is string => typeof v === "string" && DIMENSIONS.test(v));
    if (sizes.length > 0) {
      return {
        enabled: true,
        defaultModel: "seedream",
        models: [{
          id: "seedream",
          aliases: [],
          displayName: "Seedream",
          sizeMode: "exact_pixels",
          sizes,
          defaultSize: typeof status.defaultSize === "string" ? status.defaultSize : sizes[0],
          aspectRatios: [],
          resolutions: [],
          qualities: [],
          backgrounds: [],
          outputFormats: ["image/png", "image/jpeg"],
          maxPromptLength: 4000,
          legacy: true,
        }],
      };
    }
  }
  return { enabled: false, models: [] };
}

function parseVideoCatalogStatus(status: Record<string, unknown> | null): {
  enabled: boolean;
  defaultModel?: string;
  models: VideoModelSpec[];
} {
  if (!status || typeof status !== "object") return { enabled: false, models: [] };
  const videos = status.videos as Record<string, unknown> | undefined;
  if (!videos || typeof videos !== "object" || !Array.isArray(videos.models)) return { enabled: false, models: [] };
  const models: VideoModelSpec[] = [];
  for (const raw of videos.models) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    if (typeof m.id !== "string" || !SAFE_LABEL.test(m.id)) continue;
    const aspectRatios = Array.isArray(m.aspectRatios) ? m.aspectRatios.filter((v): v is string => typeof v === "string" && ASPECT_RATIO.test(v)) : [];
    const resolutions = Array.isArray(m.resolutions) ? m.resolutions.filter((v): v is string => typeof v === "string" && SAFE_LABEL.test(v)) : [];
    const dur = m.durationSec as Record<string, unknown> | undefined;
    const min = typeof dur?.min === "number" ? dur.min : 3;
    const max = typeof dur?.max === "number" ? dur.max : 15;
    const def = typeof dur?.default === "number" ? dur.default : min;
    const allowed = Array.isArray(dur?.allowed) ? dur.allowed.filter((v): v is number => typeof v === "number") : undefined;
    if (aspectRatios.length === 0 || resolutions.length === 0) continue;
    models.push({
      id: m.id,
      aliases: Array.isArray(m.aliases) ? m.aliases.filter((v): v is string => typeof v === "string") : [],
      displayName: typeof m.displayName === "string" ? m.displayName : m.id,
      aspectRatios,
      defaultAspectRatio: typeof m.defaultAspectRatio === "string" ? m.defaultAspectRatio : aspectRatios[0]!,
      resolutions,
      defaultResolution: typeof m.defaultResolution === "string" ? m.defaultResolution : resolutions[0]!,
      durationSec: { min, max, default: def, ...(allowed?.length ? { allowed } : {}) },
      maxPromptLength: typeof m.maxPromptLength === "number" && m.maxPromptLength > 0 ? m.maxPromptLength : 4000,
    });
  }
  return {
    enabled: videos.enabled === true && models.length > 0,
    defaultModel: typeof videos.defaultModel === "string" ? videos.defaultModel : models[0]?.id,
    models,
  };
}

function findModel<T extends { id: string; aliases: string[] }>(models: T[], requested?: string): T | undefined {
  if (!requested) return undefined;
  return models.find(m => m.id === requested || m.aliases.includes(requested));
}

async function handleImageTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  args: Record<string, unknown>,
): Promise<unknown> {
  const cloud = ctx.callbacks.mediaCloud;
  const account = grant.mediaAccountId;
  const assertActive = () => {
    ctx.assertActiveGrant(grant);
    if (!canUseMediaImage(ctx, grant)) throw new Error("Keyline 登录已变更或当前任务无权使用官方生图。");
  };
  assertActive();
  if (!cloud || !account) throw new Error("Keyline 生图服务不可用。");

  const allowedKeys = new Set(["prompt", "model", "size", "aspectRatio", "resolution", "quality", "background", "outputFormat"]);
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt || prompt.length > 4000 || Object.keys(args).some(key => !allowedKeys.has(key))) {
    throw new Error("请提供 1 至 4000 字符的生图提示词。首轮每次生成一张图。");
  }
  const requestedModel = typeof args.model === "string" ? args.model.trim() : undefined;
  if (args.model !== undefined && (!requestedModel || !SAFE_LABEL.test(requestedModel))) {
    throw new Error("生图模型标识格式无效。");
  }
  const size = typeof args.size === "string" ? args.size.trim().toLowerCase().replace(/\s*[x×]\s*/u, "x") : undefined;
  if (args.size !== undefined && (!size || !DIMENSIONS.test(size))) {
    throw new Error("请用 2048x2048 这类精确像素格式指定尺寸。");
  }
  const aspectRatio = typeof args.aspectRatio === "string" ? args.aspectRatio.trim() : undefined;
  if (args.aspectRatio !== undefined && (!aspectRatio || !ASPECT_RATIO.test(aspectRatio))) {
    throw new Error("画面比例格式无效，请使用如 16:9 或 1:1 的格式。");
  }
  const resolution = typeof args.resolution === "string" ? args.resolution.trim() : undefined;
  if (args.resolution !== undefined && (!resolution || !SAFE_LABEL.test(resolution))) {
    throw new Error("分辨率档位格式无效。");
  }
  const quality = typeof args.quality === "string" ? args.quality.trim() : undefined;
  if (args.quality !== undefined && (!quality || !SAFE_LABEL.test(quality))) {
    throw new Error("画质档位格式无效。");
  }
  const background = typeof args.background === "string" ? args.background.trim() : undefined;
  if (args.background !== undefined && !["auto", "opaque", "transparent"].includes(background ?? "")) {
    throw new Error("背景模式仅支持 auto、opaque 或 transparent。");
  }
  const outputFormat = typeof args.outputFormat === "string" ? args.outputFormat.trim() : undefined;
  if (args.outputFormat !== undefined && (!outputFormat || !VALID_IMAGE_TYPES.has(outputFormat))) {
    throw new Error("输出格式仅支持 image/png、image/jpeg 或 image/webp。");
  }

  const runSignal = ctx.callbacks.getRunAbortSignal?.(grant.runId);
  const timeout = AbortSignal.timeout(360_000);
  const signal = runSignal ? AbortSignal.any([runSignal, timeout]) : timeout;

  const key = createHash("sha256").update(JSON.stringify([
    grant.runId, requestedModel, prompt, size, aspectRatio, resolution, quality, background, outputFormat,
  ])).digest("hex");
  let requests = mediaCalls.get(grant);
  if (!requests) mediaCalls.set(grant, requests = new Map());
  const call: ImageCallState = requests.get(key) ?? {};
  if (call.result) {
    const result = await call.result;
    assertActive();
    return result;
  }

  const generate = async () => {
    if (!call.requestPayload) {
      const probe = await cloud.requestMedia(account, signal, { kind: "status" });
      const rawStatus = await probe.json().catch(() => null) as Record<string, unknown> | null;
      assertActive();
      const catalog = parseImageCatalogStatus(probe.ok ? rawStatus : null);
      if (!probe.ok || !catalog.enabled) throw new Error("Keyline 官方生图服务当前不可用。");

      const targetModelId = requestedModel ?? catalog.defaultModel;
      const spec = findModel(catalog.models, targetModelId);
      if (!spec) {
        const available = catalog.models.map(m => m.id).join("、");
        throw new Error(`当前未启用模型「${requestedModel}」。可用生图模型为：${available}，请先确认是否切换。`);
      }
      if (prompt.length > spec.maxPromptLength) {
        throw new Error(`模型 ${spec.displayName} 提示词长度不能超过 ${spec.maxPromptLength} 字符。`);
      }

      const payload: Record<string, unknown> = { prompt, model: spec.legacy ? "seedream" : spec.id };
      let requestedSize: string | undefined;

      if (spec.sizeMode === "exact_pixels") {
        if (aspectRatio !== undefined || resolution !== undefined) {
          throw new Error(`${spec.displayName} 仅支持精确像素尺寸（${spec.sizes.join("、")}），不支持按比例/分辨率档位提交。`);
        }
        const chosenSize = size ?? spec.defaultSize;
        if (!chosenSize || !spec.sizes.includes(chosenSize)) {
          throw new Error(`${spec.displayName} 当前支持的精确尺寸为 ${spec.sizes.join("、") || "无"}。请确认后再提交。`);
        }
        payload.size = chosenSize;
        requestedSize = chosenSize;
      } else {
        if (size !== undefined) {
          throw new Error(`${spec.displayName} 使用比例与分辨率档位（比例：${spec.aspectRatios.join("、")}；分辨率：${spec.resolutions.join("、")}），不支持精确像素尺寸。`);
        }
        const chosenRatio = aspectRatio ?? spec.defaultAspectRatio;
        const chosenRes = resolution ?? spec.defaultResolution;
        if (!chosenRatio || !spec.aspectRatios.includes(chosenRatio)) {
          throw new Error(`${spec.displayName} 当前支持的画面比例为 ${spec.aspectRatios.join("、")}。`);
        }
        if (!chosenRes || !spec.resolutions.includes(chosenRes)) {
          throw new Error(`${spec.displayName} 当前支持的分辨率档位为 ${spec.resolutions.join("、")}。`);
        }
        payload.aspectRatio = chosenRatio;
        payload.resolution = chosenRes;
        requestedSize = `${chosenRatio}@${chosenRes}`;
      }

      if (quality !== undefined) {
        if (!spec.qualities.includes(quality)) {
          throw new Error(`${spec.displayName} 不支持画质「${quality}」${spec.qualities.length ? `（支持：${spec.qualities.join("、")}）` : ""}。`);
        }
        payload.quality = quality;
      }
      if (background !== undefined) {
        if (!spec.backgrounds.includes(background)) {
          throw new Error(`${spec.displayName} 不支持背景模式「${background}」${spec.backgrounds.length ? `（支持：${spec.backgrounds.join("、")}）` : ""}。`);
        }
        payload.background = background;
      }
      if (outputFormat !== undefined) {
        if (!spec.outputFormats.includes(outputFormat)) {
          throw new Error(`${spec.displayName} 不支持格式「${outputFormat}」（支持：${spec.outputFormats.join("、")}）。`);
        }
        payload.outputFormat = outputFormat;
      }
      const effectiveFormat = outputFormat ?? (background === "transparent" ? "image/png" : spec.defaultOutputFormat);
      if (background === "transparent" && effectiveFormat === "image/jpeg") {
        throw new Error("透明背景（transparent）不支持 JPEG 格式，请改用 image/png 或 image/webp。");
      }

      call.resolvedModel = spec.id;
      call.requestPayload = payload;
      call.sizeMode = spec.sizeMode;
      call.requestedSize = requestedSize;
    }

    const body = JSON.stringify(call.requestPayload);
    const response = await cloud.requestMedia(account, signal, { kind: "generate", key, body, source: grant.mediaSource });
    const receipt = await response.json().catch(() => null);
    assertActive();
    const mismatch = response.status === 422 && receipt?.error === "invalid_media_output" && typeof receipt.id === "string";
    if (!response.ok && !mismatch) throw mediaError(response, receipt);
    const { id, model, size: actualSize, contentType, usage } = receipt ?? {};
    const exactCheckInvalid = call.sizeMode === "exact_pixels" && mismatch !== (actualSize !== call.requestedSize);
    if (typeof id !== "string" || !SAFE_ID.test(id) || typeof model !== "string" || !model
        || typeof actualSize !== "string" || !DIMENSIONS.test(actualSize) || exactCheckInvalid
        || typeof contentType !== "string" || !VALID_IMAGE_TYPES.has(contentType)
        || usage?.generatedImages !== 1 || !Number.isSafeInteger(usage.chargedTokens) || usage.chargedTokens < 0) {
      throw new Error("Keyline 生图服务返回了无效的生成回执。");
    }

    const ext = contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : "jpg";
    const expectedFileType = contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : "jpg";
    const prefix = (call.resolvedModel ?? "media").replace(/[^a-zA-Z0-9_-]/g, "-");
    const name = `${prefix}-${id}.${ext}`;
    const dir = await mkdtemp(join(tmpdir(), "keyline-media-"));
    try {
      assertActive();
      const image = await cloud.requestMedia(account, signal, { kind: "result", id });
      if (!image.ok) throw mediaError(image, await image.json().catch(() => null));
      if (image.headers.get("content-type")?.split(";")[0]?.trim() !== contentType) {
        await image.body?.cancel();
        throw new Error("图片格式与生成回执不符。");
      }
      const path = join(dir, name);
      const fileSize = await streamToFile(image, path, MAX_IMAGE_BYTES, signal);
      const file = await imageSizeFromFile(path);
      if (`${file.width}x${file.height}` !== actualSize || file.type !== expectedFileType) {
        throw new Error("图片内容与生成回执不符，未登记成品。");
      }
      assertActive();
      signal.throwIfAborted();
      const artifact = ctx.store.findMatchingRunOutputArtifactByFile(grant.runId, name, path, fileSize)
        ?? ctx.store.putArtifactFromFile(grant.runId, name, contentType, path);
      return {
        id,
        model,
        requestedSize: call.requestedSize,
        size: actualSize,
        matchesRequestedSize: !mismatch,
        usage,
        artifact,
        previewLink: `keyline://artifact/${artifact.id}`,
        autoRenderedAsCard: true,
        ...(mismatch ? { warning: `生成尺寸为 ${actualSize}，与请求的 ${call.requestedSize} 不符。已保留原图供查看。` } : {}),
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

async function pollAndDeliverVideo(
  ctx: McpToolContext,
  grant: McpRunGrant,
  jobId: string,
  account: string,
  persisted: PersistedMediaJob | undefined,
  waitForCompletion: boolean,
  waitSec: number,
  signal: AbortSignal,
): Promise<unknown> {
  const cloud = ctx.callbacks.mediaCloud!;
  const assertActive = () => {
    ctx.assertActiveGrant(grant);
    if (!canUseMediaVideo(ctx, grant)) throw new Error("Keyline 登录已变更或当前任务无权使用官方视频生成。");
  };
  const deadline = Date.now() + waitSec * 1000;
  const accountScope = accountScopeOf(account);

  for (;;) {
    assertActive();
    const res = await cloud.requestMedia(account, signal, { kind: "video_status", id: jobId });
    const data = await res.json().catch(() => null) as Record<string, unknown> | null;
    assertActive();
    if (!res.ok && res.status !== 202) throw mediaError(res, data);
    const status = typeof data?.status === "string" ? data.status : undefined;
    const model = typeof data?.model === "string" ? data.model : (persisted?.model ?? "video");

    if (status === "queued" || status === "in_progress") {
      if (persisted) {
        savePersistedJob(ctx, { ...persisted, model, status, updatedAt: Date.now() });
      }
      const remaining = deadline - Date.now();
      if (!waitForCompletion || remaining <= 0) {
        return {
          jobId,
          model,
          status,
          resumable: true,
          message: "视频仍在云端生成中，可使用 keyline_get_media_job 查询原任务进度，请勿重复提交。",
        };
      }
      const rawPollMs = typeof data?.pollAfterMs === "number" && Number.isFinite(data.pollAfterMs)
        ? data.pollAfterMs
        : 5_000;
      const delay = Math.min(Math.max(rawPollMs, 10), 15_000, remaining);
      await sleepAbortable(delay, signal);
      continue;
    }

    if (status === "completed") {
      const contentType = typeof data?.contentType === "string" ? data.contentType : "video/mp4";
      if (contentType !== "video/mp4") throw new Error("视频服务返回了不支持的媒体格式。");
      const prefix = model.replace(/[^a-zA-Z0-9_-]/g, "-");
      const name = `${prefix}-${jobId}.mp4`;
      const dir = await mkdtemp(join(tmpdir(), "keyline-video-"));
      try {
        assertActive();
        const videoRes = await cloud.requestMedia(account, signal, { kind: "video_content", id: jobId });
        if (!videoRes.ok) throw mediaError(videoRes, await videoRes.json().catch(() => null));
        if (videoRes.headers.get("content-type")?.split(";")[0]?.trim() !== "video/mp4") {
          await videoRes.body?.cancel();
          throw new Error("视频格式与任务回执不符。");
        }
        const path = join(dir, name);
        const fileSize = await streamToFile(videoRes, path, MAX_VIDEO_BYTES, signal);
        await assertMp4FileHeader(path, fileSize);
        assertActive();
        signal.throwIfAborted();
        const artifact = ctx.store.findMatchingRunOutputArtifactByFile(grant.runId, name, path, fileSize)
          ?? ctx.store.putArtifactFromFile(grant.runId, name, "video/mp4", path);
        savePersistedJob(ctx, {
          jobId,
          accountScope,
          taskScope: persisted?.taskScope ?? grant.rootTaskId ?? grant.taskId ?? grant.channelId,
          requestHash: persisted?.requestHash ?? jobId,
          model,
          status: "completed",
          artifactId: artifact.id,
          createdAt: persisted?.createdAt ?? Date.now(),
          updatedAt: Date.now(),
        });
        return {
          jobId,
          model,
          status: "completed",
          contentType: "video/mp4",
          sizeBytes: fileSize,
          ...(typeof data?.durationSec === "number" ? { durationSec: data.durationSec } : {}),
          ...(typeof data?.aspectRatio === "string" ? { aspectRatio: data.aspectRatio } : {}),
          ...(typeof data?.resolution === "string" ? { resolution: data.resolution } : {}),
          usage: data?.usage ?? {},
          artifact,
          previewLink: `keyline://artifact/${artifact.id}`,
          autoRenderedAsCard: true,
        };
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }

    const failedStatus = status === "expired" ? "expired" : "failed";
    if (persisted) {
      savePersistedJob(ctx, { ...persisted, model, status: failedStatus, updatedAt: Date.now() });
    }
    const errCode = typeof data?.error === "string" ? data.error : undefined;
    throw new Error(errCode && Object.hasOwn(errors, errCode) ? errors[errCode] : "视频生成任务未成功完成。");
  }
}

async function handleVideoGenerateTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  args: Record<string, unknown>,
): Promise<unknown> {
  const cloud = ctx.callbacks.mediaCloud;
  const account = grant.mediaAccountId;
  const assertActive = () => {
    ctx.assertActiveGrant(grant);
    if (!canUseMediaVideo(ctx, grant)) throw new Error("Keyline 登录已变更或当前任务无权使用官方视频生成。");
  };
  assertActive();
  if (!cloud || !account) throw new Error("Keyline 视频生成服务不可用。");

  const allowedKeys = new Set(["prompt", "model", "aspectRatio", "resolution", "durationSec", "waitForCompletion", "waitSec"]);
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt || prompt.length > 4000 || Object.keys(args).some(key => !allowedKeys.has(key))) {
    throw new Error("请提供 1 至 4000 字符的视频提示词。");
  }
  const requestedModel = typeof args.model === "string" ? args.model.trim() : undefined;
  if (args.model !== undefined && (!requestedModel || !SAFE_LABEL.test(requestedModel))) {
    throw new Error("视频模型标识格式无效。");
  }
  const aspectRatio = typeof args.aspectRatio === "string" ? args.aspectRatio.trim() : undefined;
  if (args.aspectRatio !== undefined && (!aspectRatio || !ASPECT_RATIO.test(aspectRatio))) {
    throw new Error("画面比例格式无效，请使用如 16:9 或 9:16 的格式。");
  }
  const resolution = typeof args.resolution === "string" ? args.resolution.trim() : undefined;
  if (args.resolution !== undefined && (!resolution || !SAFE_LABEL.test(resolution))) {
    throw new Error("视频分辨率格式无效。");
  }
  const durationSec = typeof args.durationSec === "number" ? args.durationSec : undefined;
  if (args.durationSec !== undefined && (!Number.isInteger(durationSec) || durationSec! < 1 || durationSec! > 60)) {
    throw new Error("视频时长必须为 1 至 60 秒之间的整数。");
  }
  const waitForCompletion = args.waitForCompletion === undefined ? true : Boolean(args.waitForCompletion);
  const waitSec = typeof args.waitSec === "number" && Number.isInteger(args.waitSec) && args.waitSec >= 0 && args.waitSec <= 300
    ? args.waitSec
    : 180;

  const runSignal = ctx.callbacks.getRunAbortSignal?.(grant.runId);
  const timeout = AbortSignal.timeout((waitSec + 120) * 1000);
  const signal = runSignal ? AbortSignal.any([runSignal, timeout]) : timeout;

  const probe = await cloud.requestMedia(account, signal, { kind: "status" });
  const rawStatus = await probe.json().catch(() => null) as Record<string, unknown> | null;
  assertActive();
  const catalog = parseVideoCatalogStatus(probe.ok ? rawStatus : null);
  if (!probe.ok || !catalog.enabled) throw new Error("Keyline 官方视频生成服务当前不可用。");

  const targetModelId = requestedModel ?? catalog.defaultModel;
  const spec = findModel(catalog.models, targetModelId);
  if (!spec) {
    const available = catalog.models.map(m => m.id).join("、");
    throw new Error(`当前未启用视频模型「${requestedModel}」。可用视频模型为：${available}，请先确认是否切换。`);
  }
  const chosenRatio = aspectRatio ?? spec.defaultAspectRatio;
  if (!spec.aspectRatios.includes(chosenRatio)) {
    throw new Error(`${spec.displayName} 当前支持的画面比例为 ${spec.aspectRatios.join("、")}。`);
  }
  const chosenRes = resolution ?? spec.defaultResolution;
  if (!spec.resolutions.includes(chosenRes)) {
    throw new Error(`${spec.displayName} 当前支持的分辨率为 ${spec.resolutions.join("、")}。`);
  }
  const chosenDur = durationSec ?? spec.durationSec.default;
  if (chosenDur < spec.durationSec.min || chosenDur > spec.durationSec.max
      || (spec.durationSec.allowed && !spec.durationSec.allowed.includes(chosenDur))) {
    const range = spec.durationSec.allowed
      ? spec.durationSec.allowed.map(d => `${d}s`).join("、")
      : `${spec.durationSec.min}s–${spec.durationSec.max}s`;
    throw new Error(`${spec.displayName} 当前支持的视频时长为 ${range}。`);
  }

  const accountScope = accountScopeOf(account);
  const taskScope = grant.rootTaskId ?? grant.taskId ?? grant.channelId;
  const requestHash = createHash("sha256").update(JSON.stringify([
    taskScope, spec.id, prompt, chosenRatio, chosenRes, chosenDur,
  ])).digest("hex");

  // Crash/restart recovery: if an in-flight job for this exact request already exists under the
  // same Keyline account, recover and poll the original job instead of submitting a duplicate.
  const persistedJobs = loadPersistedJobs(ctx);
  const existing = persistedJobs.find(job =>
    job.accountScope === accountScope
    && job.requestHash === requestHash
    && (job.status === "queued" || job.status === "in_progress"),
  );
  if (existing) {
    return pollAndDeliverVideo(ctx, grant, existing.jobId, account, existing, waitForCompletion, waitSec, signal);
  }
  const priorTerminalCount = persistedJobs.filter(job =>
    job.accountScope === accountScope
    && job.requestHash === requestHash
    && (job.status === "completed" || job.status === "failed" || job.status === "expired"),
  ).length;
  const idempotencyKey = priorTerminalCount > 0
    ? createHash("sha256").update(`${requestHash}:take:${priorTerminalCount}`).digest("hex")
    : requestHash;

  const body = JSON.stringify({
    prompt,
    model: spec.id,
    aspectRatio: chosenRatio,
    resolution: chosenRes,
    durationSec: chosenDur,
  });
  const createRes = await cloud.requestMedia(account, signal, {
    kind: "video_create",
    key: idempotencyKey,
    body,
    source: grant.mediaSource,
  });
  const created = await createRes.json().catch(() => null) as Record<string, unknown> | null;
  assertActive();
  if (!createRes.ok && createRes.status !== 202) throw mediaError(createRes, created);
  const jobId = typeof created?.id === "string" ? created.id : "";
  if (!SAFE_ID.test(jobId)) throw new Error("Keyline 视频服务返回了无效的任务编号。");
  const initialStatus = created?.status === "in_progress" ? "in_progress" : "queued";

  const persisted: PersistedMediaJob = {
    jobId,
    accountScope,
    taskScope,
    requestHash,
    model: spec.id,
    status: initialStatus,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  savePersistedJob(ctx, persisted);

  if (!waitForCompletion || waitSec === 0) {
    return {
      jobId,
      model: spec.id,
      status: initialStatus,
      aspectRatio: chosenRatio,
      resolution: chosenRes,
      durationSec: chosenDur,
      resumable: true,
      message: "视频生成任务已提交，可使用 keyline_get_media_job 查询原任务进度与取件。",
    };
  }
  return pollAndDeliverVideo(ctx, grant, jobId, account, persisted, true, waitSec, signal);
}

async function handleGetMediaJobTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  args: Record<string, unknown>,
): Promise<unknown> {
  const cloud = ctx.callbacks.mediaCloud;
  const account = grant.mediaAccountId;
  const assertActive = () => {
    ctx.assertActiveGrant(grant);
    if (!canUseMediaVideo(ctx, grant)) throw new Error("Keyline 登录已变更或当前任务无权查询视频任务。");
  };
  assertActive();
  if (!cloud || !account) throw new Error("Keyline 视频服务不可用。");

  const allowedKeys = new Set(["jobId", "waitForCompletion", "waitSec"]);
  const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
  if (!jobId || !SAFE_ID.test(jobId) || Object.keys(args).some(key => !allowedKeys.has(key))) {
    throw new Error("请提供有效的媒体任务编号（jobId）。");
  }
  const waitForCompletion = args.waitForCompletion === undefined ? true : Boolean(args.waitForCompletion);
  const waitSec = typeof args.waitSec === "number" && Number.isInteger(args.waitSec) && args.waitSec >= 0 && args.waitSec <= 300
    ? args.waitSec
    : 180;

  const accountScope = accountScopeOf(account);
  const persisted = loadPersistedJobs(ctx).find(job => job.jobId === jobId);
  if (persisted && persisted.accountScope !== accountScope) {
    throw new Error("该视频任务不属于当前登录的 Keyline 账号。");
  }

  const runSignal = ctx.callbacks.getRunAbortSignal?.(grant.runId);
  const timeout = AbortSignal.timeout((waitSec + 120) * 1000);
  const signal = runSignal ? AbortSignal.any([runSignal, timeout]) : timeout;
  return pollAndDeliverVideo(ctx, grant, jobId, account, persisted, waitForCompletion, waitSec, signal);
}

export async function handleMediaMcpTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (name === IMAGE_TOOL_NAME) return handleImageTool(ctx, grant, args);
  if (name === VIDEO_TOOL_NAME) return handleVideoGenerateTool(ctx, grant, args);
  if (name === JOB_TOOL_NAME) return handleGetMediaJobTool(ctx, grant, args);
  return UNHANDLED_MCP_TOOL;
}
