import { createHash } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageSizeFromFile } from "image-size/fromFile";
import {
  KEYLINE_MEDIA_AUDIO_CAPABILITY,
  KEYLINE_MEDIA_CAPABILITY,
  KEYLINE_MEDIA_CATALOG_CAPABILITY,
  KEYLINE_MEDIA_VIDEO_CAPABILITY,
} from "../keyline-cloud.ts";
import {
  formatMediaModelLabel,
  type ArtifactMediaProvenance,
  type OfficialMediaKind,
} from "../media-provenance.ts";
import type { Artifact } from "../protocol.ts";
import {
  McpStructuredToolError,
  type McpRunGrant,
  type McpToolContext,
  UNHANDLED_MCP_TOOL,
} from "./types.ts";

const IMAGE_TOOL_NAME = "keyline_generate_image";
const VIDEO_TOOL_NAME = "keyline_generate_video";
const MUSIC_TOOL_NAME = "keyline_generate_music";
const SPEECH_TOOL_NAME = "keyline_generate_speech";
const JOB_TOOL_NAME = "keyline_get_media_job";

export const MEDIA_TOOL_NAMES = new Set([
  IMAGE_TOOL_NAME,
  VIDEO_TOOL_NAME,
  MUSIC_TOOL_NAME,
  SPEECH_TOOL_NAME,
  JOB_TOOL_NAME,
]);

const DIMENSIONS = /^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$/;
const ASPECT_RATIO = /^[1-9][0-9]{0,2}:[1-9][0-9]{0,2}$/;
const SAFE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_LABEL = /^[a-zA-Z0-9._-]{1,64}$/;
const SAFE_VOICE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_VIDEO_BYTES = 256 * 1024 * 1024;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const VALID_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const VALID_AUDIO_TYPES = new Set(["audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "audio/flac"]);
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

interface MusicModelSpec {
  id: string;
  aliases: string[];
  displayName: string;
  async: boolean;
  supportsLyrics: boolean;
  supportsInstrumental: boolean;
  maxPromptLength: number;
  maxLyricsLength: number;
  durationSec?: { min: number; max: number; default: number; allowed?: number[] };
  outputFormats: string[];
  defaultOutputFormat: string;
}

interface SpeechModelSpec {
  id: string;
  aliases: string[];
  displayName: string;
  voices: string[];
  defaultVoice?: string;
  speedRange?: { min: number; max: number; default: number };
  maxTextLength: number;
  outputFormats: string[];
  defaultOutputFormat: string;
}

interface ImageCallState {
  resolvedModel?: string;
  resolvedDisplayName?: string;
  requestPayload?: Record<string, unknown>;
  sizeMode?: "exact_pixels" | "aspect_resolution";
  requestedSize?: string;
  result?: Promise<unknown>;
}

interface SpeechCallState {
  resolvedModel?: string;
  resolvedDisplayName?: string;
  requestPayload?: Record<string, unknown>;
  result?: Promise<unknown>;
}

interface PersistedMediaJob {
  jobId: string;
  mediaKind?: "video" | "music";
  accountScope: string;
  taskScope: string;
  requestHash: string;
  model: string;
  modelLabel?: string;
  status: "queued" | "in_progress" | "completed" | "failed" | "expired";
  artifactId?: string;
  createdAt: number;
  updatedAt: number;
}

const mediaCalls = new WeakMap<McpRunGrant, Map<string, ImageCallState>>();
const speechCalls = new WeakMap<McpRunGrant, Map<string, SpeechCallState>>();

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
  description: "Generate one image with Keyline's enabled image models using the current Keyline account allowance. Preserve any user-specified model and dimensions/aspect ratio/resolution/background; never silently downgrade or change them without confirming. The result is published as a native artifact. Reuse identical arguments within the same turn to safely retry.",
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
  description: "Generate a video clip with Keyline's enabled async video models (for example Seedance, Gemini Omni Flash, Kling) using the current Keyline account allowance. Creates an async job, persists the job handle locally for crash/restart recovery without duplicate submission, polls until completion (or returns the resumable jobId), and publishes the MP4 as a native artifact.",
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

export const mediaMusicTool = {
  name: MUSIC_TOOL_NAME,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  description: "Generate background music, instrumental tracks, or vocal songs with Keyline's enabled music models (for example Seed-Audio 1.5 or Mureka) using the current Keyline account allowance. Handles both synchronous and asynchronous music models, persists async job handles for crash/restart recovery without duplicate submission, and publishes the verified audio file as a playable native artifact.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: 4000, description: "Music style, mood, tempo, instruments, or scene description." },
      model: { type: "string", description: "Optional enabled music model ID (for example seed-audio-1.5, mureka-song). Omit to use the server default." },
      lyrics: { type: "string", maxLength: 8000, description: "Optional song lyrics for vocal-capable models (omit for pure instrumental music)." },
      instrumental: { type: "boolean", description: "Request pure instrumental music without vocals when supported by the model." },
      durationSec: { type: "integer", minimum: 1, maximum: 600, description: "Optional target duration in seconds when supported by the model." },
      outputFormat: { type: "string", enum: ["audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "audio/flac"], description: "Optional audio MIME format when supported by the model." },
      waitForCompletion: { type: "boolean", description: "For async music models, whether to wait and poll until completion (default true)." },
      waitSec: { type: "integer", minimum: 0, maximum: 300, description: "Max seconds to poll async music models before returning a resumable job handle (default 180)." },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
};

export const mediaSpeechTool = {
  name: SPEECH_TOOL_NAME,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  description: "Synthesize speech, voiceovers, or narration with Keyline's enabled TTS models (for example OpenAI-compatible TTS, Seed-Audio 1.5 narration, or Doubao TTS 3.0) using the current Keyline account allowance. Publishes the verified audio file as a playable native artifact. Reuse identical arguments within the same turn to safely retry.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", minLength: 1, maxLength: 16000, description: "Text script to speak." },
      model: { type: "string", description: "Optional enabled speech model ID (for example doubao-tts-3.0, seed-audio-1.5-tts, gpt-4o-mini-tts). Omit to use the server default." },
      voice: { type: "string", description: "Optional speaker/voice ID supported by the chosen speech model." },
      speed: { type: "number", minimum: 0.25, maximum: 4, description: "Optional speaking speed multiplier when supported by the model (for example 1.0)." },
      instructions: { type: "string", maxLength: 1000, description: "Optional style, tone, or emotion instructions when supported by the model." },
      outputFormat: { type: "string", enum: ["audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "audio/flac"], description: "Optional output audio MIME format when supported by the model." },
    },
    required: ["text"],
    additionalProperties: false,
  },
};

export const mediaGetJobTool = {
  name: JOB_TOOL_NAME,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  description: "Poll an existing Keyline async video or music job by jobId without creating a new request or incurring extra charges. When completed, downloads and validates the media file and registers it as a native artifact.",
  inputSchema: {
    type: "object",
    properties: {
      jobId: { type: "string", description: "Existing async media job ID returned by keyline_generate_video or keyline_generate_music." },
      mediaKind: { type: "string", enum: ["video", "music"], description: "Optional media job kind (auto-detected from persisted jobs when omitted)." },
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

export function canUseMediaAudio(ctx: McpToolContext, grant: McpRunGrant): boolean {
  if (!hasBaseMediaGrant(ctx, grant)) return false;
  return Boolean(ctx.callbacks.mediaCloud?.hasMediaCapability?.(KEYLINE_MEDIA_AUDIO_CAPABILITY));
}

export function canUseMediaJob(ctx: McpToolContext, grant: McpRunGrant): boolean {
  return canUseMediaVideo(ctx, grant) || canUseMediaAudio(ctx, grant);
}

/**
 * True only when the grant itself retains eligible owner/artifact/non-readonly media scope,
 * was originally bound to a Keyline media account, and the live cloud session has since signed out
 * or switched accounts. Used strictly on `tools/call` for `keyline_get_media_job` to surface
 * structured `auth_required` instead of raw unauthorized errors after mid-run logout.
 */
export function isMediaJobSessionExpired(ctx: McpToolContext, grant: McpRunGrant): boolean {
  const cloud = ctx.callbacks.mediaCloud;
  if (!cloud || !grant.mediaAccountId) return false;
  if (grant.mediaAccountId === cloud.getMediaAccountId()) return false;
  return Boolean(
    grant.agent.mcpPolicy.artifacts
    && grant.agent.executionSafetyMode !== "readonly"
    && !grant.privateChatTaskRouting
    && (grant.externalTrustScope ?? "owner") === "owner"
    && !grant.externalLink
    && !grant.externalInboundMessageId,
  );
}

function resolveMediaPollTimeoutMs(ctx: McpToolContext, waitSec: number): number {
  const custom = ctx.callbacks.mediaPollTimeoutMs;
  if (typeof custom === "number" && Number.isFinite(custom) && custom > 0) {
    return custom;
  }
  return (waitSec + 120) * 1000;
}

function pollTimeoutError(
  jobId: string,
  mediaKind: "video" | "music",
  model: string | undefined,
): McpStructuredToolError {
  return new McpStructuredToolError(
    "Keyline 媒体任务状态查询超时，请稍后重试查询原任务，切勿重复提交。",
    {
      jobId,
      mediaKind,
      ...(model ? { model } : {}),
      status: "poll_unavailable",
      retryable: true,
      errorCode: "media_poll_timeout",
    },
  );
}

function mediaError(response: Response, data?: { error?: string; code?: string } | null) {
  const code = data?.error || data?.code;
  return new Error(code && Object.hasOwn(errors, code) ? errors[code] : `Keyline 媒体生成请求失败（HTTP ${response.status}）。`);
}

function pollHttpFailureError(
  jobId: string,
  mediaKind: "video" | "music",
  model: string | undefined,
  response: Response,
  data?: { error?: string; code?: string } | null,
  _phase: "status" | "content" = "status",
): McpStructuredToolError {
  const code = typeof data?.error === "string"
    ? data.error
    : (typeof data?.code === "string" ? data.code : undefined);
  if (response.status === 401 || response.status === 403) {
    const authMessage = "Keyline 登录会话已失效或设备权限已撤销，请重新登录后再查询。";
    return new McpStructuredToolError(authMessage, {
      jobId,
      mediaKind,
      ...(model ? { model } : {}),
      status: "auth_required",
      httpStatus: response.status,
      ...(code ? { errorCode: code } : {}),
    });
  }
  const isDownloadExpired = response.status === 410 || code === "media_result_expired";
  if (isDownloadExpired) {
    return new McpStructuredToolError(errors.media_result_expired, {
      jobId,
      mediaKind,
      ...(model ? { model } : {}),
      status: "download_expired",
      httpStatus: response.status,
      errorCode: "media_result_expired",
    });
  }
  const isNotFound = response.status === 404 || code === "media_not_found";
  if (isNotFound) {
    // Never overwrite a persisted media job record or misreport a 404 lookup miss as generation failure.
    return new McpStructuredToolError(errors.media_not_found, {
      jobId,
      mediaKind,
      ...(model ? { model } : {}),
      status: "not_found",
      httpStatus: response.status,
      errorCode: "media_not_found",
    });
  }
  const message = mediaError(response, data).message;
  // Never overwrite a persisted media job record on HTTP 404/401/403/5xx; only explicit
  // terminal cloud status payloads (failed/expired) may mark the persisted job terminal.
  return new McpStructuredToolError(message, {
    jobId,
    mediaKind,
    ...(model ? { model } : {}),
    status: "poll_unavailable",
    retryable: true,
    httpStatus: response.status,
    ...(code ? { errorCode: code } : {}),
  });
}

function assertPollActive(
  ctx: McpToolContext,
  grant: McpRunGrant,
  cloud: NonNullable<McpToolContext["callbacks"]["mediaCloud"]>,
  account: string,
  jobId: string,
  mediaKind: "video" | "music",
  model?: string,
): void {
  ctx.assertActiveGrant(grant);
  const currentAccount = cloud.getMediaAccountId();
  if (!currentAccount || currentAccount !== account) {
    throw new McpStructuredToolError(
      "Keyline 登录会话已变更或已退出，请重新登录后再查询。",
      {
        jobId,
        mediaKind,
        ...(model ? { model } : {}),
        status: "auth_required",
        errorCode: "auth_required",
      },
    );
  }
  const allowed = mediaKind === "music" ? canUseMediaAudio(ctx, grant) : canUseMediaVideo(ctx, grant);
  if (!allowed) {
    throw new McpStructuredToolError(
      "Keyline 登录会话或媒体权限已失效，请重新登录后再查询。",
      {
        jobId,
        mediaKind,
        ...(model ? { model } : {}),
        status: "auth_required",
        errorCode: "auth_required",
      },
    );
  }
}

function pollTransportFailureError(
  err: unknown,
  cloud: NonNullable<McpToolContext["callbacks"]["mediaCloud"]>,
  account: string,
  jobId: string,
  mediaKind: "video" | "music",
  model: string | undefined,
): Error {
  const errMsg = err instanceof Error ? err.message : String(err ?? "");
  const statusCode = err && typeof err === "object" && "statusCode" in err && typeof (err as { statusCode?: unknown }).statusCode === "number"
    ? (err as { statusCode: number }).statusCode
    : undefined;
  const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  const causeCode = err && typeof err === "object" && "cause" in err && (err as { cause?: unknown }).cause && typeof (err as { cause?: unknown }).cause === "object"
    ? String(((err as { cause?: { code?: unknown } }).cause)?.code ?? "")
    : "";
  const sessionChanged = !cloud.getMediaAccountId() || cloud.getMediaAccountId() !== account;
  const isAuthErr = sessionChanged
    || statusCode === 401
    || statusCode === 403
    || /^(?:DEVICE_REVOKED|INVALID_REFRESH_TOKEN|REFRESH_TOKEN_EXPIRED|REFRESH_TOKEN_REUSE|DEVICE_MISMATCH|USER_NOT_FOUND|UNAUTHORIZED|FORBIDDEN)$/i.test(code)
    || /登录|设备已被移除|会话已失效|刷新.*令牌|令牌.*失效|授权.*失效|unauthoriz|forbidden|revoked|device_revoked/i.test(errMsg);
  if (isAuthErr) {
    const cleanMsg = /请重新登录|登录已变更|设备已被移除/.test(errMsg)
      ? errMsg
      : "Keyline 登录会话已失效或设备权限已撤销，请重新登录后再查询。";
    return new McpStructuredToolError(cleanMsg, {
      jobId,
      mediaKind,
      ...(model ? { model } : {}),
      status: "auth_required",
      ...(statusCode ? { httpStatus: statusCode } : {}),
      errorCode: code || "auth_required",
    });
  }
  const isTransientHttp = statusCode !== undefined && (statusCode >= 500 || statusCode === 429 || statusCode === 408);
  const isNetworkErr =
    isTransientHttp
    || err instanceof TypeError
    || /^(?:ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_)/i.test(code)
    || /^(?:ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_)/i.test(causeCode)
    || /fetch failed|network|socket|timeout|timed out|ECONNRESET|ETIMEDOUT/i.test(errMsg);
  if (isNetworkErr) {
    return new McpStructuredToolError("Keyline 媒体任务状态暂时无法查询，请稍后重试。", {
      jobId,
      mediaKind,
      ...(model ? { model } : {}),
      status: "poll_unavailable",
      retryable: true,
      ...(statusCode ? { httpStatus: statusCode } : {}),
      errorCode: isTransientHttp ? (code || "media_unavailable") : "media_poll_network_error",
    });
  }
  return err instanceof Error ? err : new Error(errMsg || "Keyline 媒体任务查询失败。");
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

function audioExtension(contentType: string): string {
  switch (contentType) {
    case "audio/wav": return "wav";
    case "audio/ogg": return "ogg";
    case "audio/mp4": return "m4a";
    case "audio/flac": return "flac";
    default: return "mp3";
  }
}

async function assertAudioFileHeader(path: string, fileSize: number, expectedMime: string): Promise<void> {
  if (fileSize < 12) throw new Error("音频文件不完整，未登记成品。");
  const handle = await open(path, "r");
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    if (bytesRead < 12) throw new Error("音频文件不完整，未登记成品。");
    let detected: string | undefined;
    if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE") {
      detected = "audio/wav";
    } else if (buf.toString("ascii", 0, 4) === "OggS") {
      detected = "audio/ogg";
    } else if (buf.toString("ascii", 0, 4) === "fLaC") {
      detected = "audio/flac";
    } else if (buf.toString("ascii", 4, 8) === "ftyp") {
      detected = "audio/mp4";
    } else if (buf.toString("ascii", 0, 3) === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) {
      detected = "audio/mpeg";
    }
    if (!detected || detected !== expectedMime) {
      throw new Error("音频内容与生成回执不符，未登记成品。");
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

function parseMusicCatalogStatus(status: Record<string, unknown> | null): {
  enabled: boolean;
  defaultModel?: string;
  models: MusicModelSpec[];
} {
  if (!status || typeof status !== "object") return { enabled: false, models: [] };
  const music = status.music as Record<string, unknown> | undefined;
  if (!music || typeof music !== "object" || !Array.isArray(music.models)) return { enabled: false, models: [] };
  const models: MusicModelSpec[] = [];
  for (const raw of music.models) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    if (typeof m.id !== "string" || !SAFE_LABEL.test(m.id)) continue;
    const outputFormats = Array.isArray(m.outputFormats)
      ? m.outputFormats.filter((v): v is string => typeof v === "string" && VALID_AUDIO_TYPES.has(v))
      : ["audio/mpeg"];
    const durRaw = m.durationSec as Record<string, unknown> | undefined;
    let durationSec: MusicModelSpec["durationSec"];
    if (durRaw && typeof durRaw === "object" && typeof durRaw.min === "number" && typeof durRaw.max === "number") {
      const def = typeof durRaw.default === "number" ? durRaw.default : durRaw.min;
      const allowed = Array.isArray(durRaw.allowed)
        ? durRaw.allowed.filter((v): v is number => typeof v === "number")
        : undefined;
      durationSec = { min: durRaw.min, max: durRaw.max, default: def, ...(allowed?.length ? { allowed } : {}) };
    }
    const formats = outputFormats.length ? outputFormats : ["audio/mpeg"];
    models.push({
      id: m.id,
      aliases: Array.isArray(m.aliases) ? m.aliases.filter((v): v is string => typeof v === "string") : [],
      displayName: typeof m.displayName === "string" ? m.displayName : m.id,
      async: m.async === true,
      supportsLyrics: m.supportsLyrics === true,
      supportsInstrumental: m.supportsInstrumental !== false,
      maxPromptLength: typeof m.maxPromptLength === "number" && m.maxPromptLength > 0 ? m.maxPromptLength : 4000,
      maxLyricsLength: typeof m.maxLyricsLength === "number" && m.maxLyricsLength > 0 ? m.maxLyricsLength : 8000,
      ...(durationSec ? { durationSec } : {}),
      outputFormats: formats,
      defaultOutputFormat: typeof m.defaultOutputFormat === "string" && formats.includes(m.defaultOutputFormat)
        ? m.defaultOutputFormat
        : formats[0]!,
    });
  }
  return {
    enabled: music.enabled === true && models.length > 0,
    defaultModel: typeof music.defaultModel === "string" ? music.defaultModel : models[0]?.id,
    models,
  };
}

function parseSpeechCatalogStatus(status: Record<string, unknown> | null): {
  enabled: boolean;
  defaultModel?: string;
  models: SpeechModelSpec[];
} {
  if (!status || typeof status !== "object") return { enabled: false, models: [] };
  const speech = status.speech as Record<string, unknown> | undefined;
  if (!speech || typeof speech !== "object" || !Array.isArray(speech.models)) return { enabled: false, models: [] };
  const models: SpeechModelSpec[] = [];
  for (const raw of speech.models) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    if (typeof m.id !== "string" || !SAFE_LABEL.test(m.id)) continue;
    const voices = Array.isArray(m.voices)
      ? m.voices.filter((v): v is string => typeof v === "string" && SAFE_VOICE_ID.test(v))
      : [];
    const outputFormats = Array.isArray(m.outputFormats)
      ? m.outputFormats.filter((v): v is string => typeof v === "string" && VALID_AUDIO_TYPES.has(v))
      : ["audio/mpeg"];
    const speedRaw = m.speedRange as Record<string, unknown> | undefined;
    let speedRange: SpeechModelSpec["speedRange"];
    if (speedRaw && typeof speedRaw === "object"
      && typeof speedRaw.min === "number" && typeof speedRaw.max === "number") {
      speedRange = {
        min: speedRaw.min,
        max: speedRaw.max,
        default: typeof speedRaw.default === "number" ? speedRaw.default : 1,
      };
    }
    const formats = outputFormats.length ? outputFormats : ["audio/mpeg"];
    models.push({
      id: m.id,
      aliases: Array.isArray(m.aliases) ? m.aliases.filter((v): v is string => typeof v === "string") : [],
      displayName: typeof m.displayName === "string" ? m.displayName : m.id,
      voices,
      defaultVoice: typeof m.defaultVoice === "string" ? m.defaultVoice : voices[0],
      ...(speedRange ? { speedRange } : {}),
      maxTextLength: typeof m.maxTextLength === "number" && m.maxTextLength > 0 ? m.maxTextLength : 4000,
      outputFormats: formats,
      defaultOutputFormat: typeof m.defaultOutputFormat === "string" && formats.includes(m.defaultOutputFormat)
        ? m.defaultOutputFormat
        : formats[0]!,
    });
  }
  return {
    enabled: speech.enabled === true && models.length > 0,
    defaultModel: typeof speech.defaultModel === "string" ? speech.defaultModel : models[0]?.id,
    models,
  };
}

function resolveUsageCostCny(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const u = usage as Record<string, unknown>;
  if (typeof u.costCny === "number" && Number.isFinite(u.costCny) && u.costCny > 0) {
    return Number(u.costCny.toFixed(6));
  }
  if (typeof u.chargedTokens === "number" && Number.isFinite(u.chargedTokens) && u.chargedTokens > 0) {
    return Number((u.chargedTokens / 1_000_000).toFixed(6));
  }
  return undefined;
}

function attachOfficialMediaProvenance(
  ctx: McpToolContext,
  grant: McpRunGrant,
  artifact: Artifact,
  info: { kind: OfficialMediaKind; model: string; modelLabel?: string; usage?: unknown },
): Artifact {
  const costCny = resolveUsageCostCny(info.usage);
  const provenance: ArtifactMediaProvenance = {
    provider: "keyline",
    kind: info.kind,
    model: info.model,
    modelLabel: formatMediaModelLabel(info.model, info.modelLabel),
    ...(costCny !== undefined ? { costCny } : {}),
    ...(grant.mediaSource ? { source: grant.mediaSource } : {}),
  };
  ctx.store.recordArtifactMediaProvenance(artifact.id, provenance);
  return { ...artifact, mediaProvenance: provenance };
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
    if (!canUseMediaImage(ctx, grant)) throw new Error("Keyline 登录已变更或当前任务无权使用 Keyline 生图服务。");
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
      if (!probe.ok || !catalog.enabled) throw new Error("Keyline 生图服务当前不可用。");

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
      call.resolvedDisplayName = spec.displayName;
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
      const rawArtifact = ctx.store.findMatchingRunOutputArtifactByFile(grant.runId, name, path, fileSize)
        ?? ctx.store.putArtifactFromFile(grant.runId, name, contentType, path);
      const artifact = attachOfficialMediaProvenance(ctx, grant, rawArtifact, {
        kind: "image",
        model: call.resolvedModel ?? model,
        modelLabel: call.resolvedDisplayName,
        usage,
      });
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
  runSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
): Promise<unknown> {
  const cloud = ctx.callbacks.mediaCloud!;
  const assertActive = (currentModel = persisted?.model) =>
    assertPollActive(ctx, grant, cloud, account, jobId, "video", currentModel);
  const rethrowIfCancelledOrTimedOut = (err: unknown, currentModel = persisted?.model): void => {
    if (runSignal?.aborted) throw err;
    if (timeoutSignal.aborted) {
      assertActive(currentModel);
      throw pollTimeoutError(jobId, "video", currentModel);
    }
    if (signal.aborted) throw err;
  };
  const deadline = Date.now() + waitSec * 1000;
  const accountScope = accountScopeOf(account);

  for (;;) {
    assertActive();
    let res: Response;
    try {
      res = await cloud.requestMedia(account, signal, { kind: "video_status", id: jobId });
    } catch (err) {
      rethrowIfCancelledOrTimedOut(err);
      throw pollTransportFailureError(err, cloud, account, jobId, "video", persisted?.model);
    }
    let data: Record<string, unknown> | null = null;
    let bodyDecodeFailed = false;
    try {
      const parsed = await res.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      } else {
        bodyDecodeFailed = true;
      }
    } catch (err) {
      rethrowIfCancelledOrTimedOut(err);
      bodyDecodeFailed = true;
    }
    assertActive();
    if (!res.ok && res.status !== 202) {
      throw pollHttpFailureError(jobId, "video", persisted?.model, res, data, "status");
    }
    if (bodyDecodeFailed || !data) {
      throw new McpStructuredToolError(
        "Keyline 媒体任务状态响应不完整，请稍后重试查询原任务，切勿重复提交。",
        {
          jobId,
          mediaKind: "video",
          ...(persisted?.model ? { model: persisted.model } : {}),
          status: "poll_unavailable",
          retryable: true,
          httpStatus: res.status,
          errorCode: "media_poll_invalid_response",
        },
      );
    }
    const status = typeof data.status === "string" ? data.status : undefined;
    const model = typeof data.model === "string" ? data.model : (persisted?.model ?? "video");

    if (status === "queued" || status === "in_progress") {
      if (persisted) {
        savePersistedJob(ctx, { ...persisted, mediaKind: "video", model, status, updatedAt: Date.now() });
      }
      const remaining = deadline - Date.now();
      if (!waitForCompletion || remaining <= 0) {
        return {
          jobId,
          mediaKind: "video",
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
      try {
        await sleepAbortable(delay, signal);
      } catch (err) {
        rethrowIfCancelledOrTimedOut(err, model);
        throw err;
      }
      continue;
    }

    if (status === "completed") {
      const contentType = typeof data?.contentType === "string" ? data.contentType : "video/mp4";
      if (contentType !== "video/mp4") throw new Error("视频服务返回了不支持的媒体格式。");
      const prefix = model.replace(/[^a-zA-Z0-9_-]/g, "-");
      const name = `${prefix}-${jobId}.mp4`;
      const dir = await mkdtemp(join(tmpdir(), "keyline-video-"));
      try {
        assertActive(model);
        let videoRes: Response;
        try {
          videoRes = await cloud.requestMedia(account, signal, { kind: "video_content", id: jobId });
        } catch (err) {
          rethrowIfCancelledOrTimedOut(err, model);
          throw pollTransportFailureError(err, cloud, account, jobId, "video", model);
        }
        if (!videoRes.ok) {
          let errData: { error?: string; code?: string } | null = null;
          try {
            const parsed = await videoRes.json();
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              errData = parsed as { error?: string; code?: string };
            }
          } catch (err) {
            rethrowIfCancelledOrTimedOut(err, model);
          }
          assertActive(model);
          throw pollHttpFailureError(jobId, "video", model, videoRes, errData, "content");
        }
        if (videoRes.headers.get("content-type")?.split(";")[0]?.trim() !== "video/mp4") {
          await videoRes.body?.cancel();
          throw new Error("视频格式与任务回执不符。");
        }
        const path = join(dir, name);
        let fileSize: number;
        try {
          fileSize = await streamToFile(videoRes, path, MAX_VIDEO_BYTES, signal);
        } catch (err) {
          rethrowIfCancelledOrTimedOut(err, model);
          assertActive(model);
          throw pollTransportFailureError(err, cloud, account, jobId, "video", model);
        }
        await assertMp4FileHeader(path, fileSize);
        assertActive(model);
        if (runSignal?.aborted) runSignal.throwIfAborted();
        if (timeoutSignal.aborted) throw pollTimeoutError(jobId, "video", model);
        signal.throwIfAborted();
        const rawArtifact = ctx.store.findMatchingRunOutputArtifactByFile(grant.runId, name, path, fileSize)
          ?? ctx.store.putArtifactFromFile(grant.runId, name, "video/mp4", path);
        const artifact = attachOfficialMediaProvenance(ctx, grant, rawArtifact, {
          kind: "video",
          model,
          modelLabel: persisted?.modelLabel,
          usage: data?.usage,
        });
        savePersistedJob(ctx, {
          jobId,
          mediaKind: "video",
          accountScope,
          taskScope: persisted?.taskScope ?? grant.rootTaskId ?? grant.taskId ?? grant.channelId,
          requestHash: persisted?.requestHash ?? jobId,
          model,
          ...(persisted?.modelLabel ? { modelLabel: persisted.modelLabel } : {}),
          status: "completed",
          artifactId: artifact.id,
          createdAt: persisted?.createdAt ?? Date.now(),
          updatedAt: Date.now(),
        });
        return {
          jobId,
          mediaKind: "video",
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

    if (res.status === 200 && (status === "failed" || status === "expired")) {
      if (persisted) {
        savePersistedJob(ctx, { ...persisted, mediaKind: "video", model, status, updatedAt: Date.now() });
      }
      const errCode = typeof data.error === "string" ? data.error : undefined;
      const errMsg = errCode && Object.hasOwn(errors, errCode) ? errors[errCode] : "视频生成任务未成功完成。";
      throw new McpStructuredToolError(errMsg, {
        jobId,
        mediaKind: "video",
        model,
        status,
        ...(errCode ? { errorCode: errCode } : {}),
      });
    }
    throw new McpStructuredToolError(
      "Keyline 媒体任务返回了暂未识别的状态，请稍后重试查询原任务，切勿重复提交。",
      {
        jobId,
        mediaKind: "video",
        model,
        status: "poll_unavailable",
        retryable: true,
        httpStatus: res.status,
        errorCode: "media_poll_unknown_status",
      },
    );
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
    if (!canUseMediaVideo(ctx, grant)) throw new Error("Keyline 登录已变更或当前任务无权使用 Keyline 视频生成服务。");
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
  const timeoutSignal = AbortSignal.timeout(resolveMediaPollTimeoutMs(ctx, waitSec));
  const signal = runSignal ? AbortSignal.any([runSignal, timeoutSignal]) : timeoutSignal;

  const probe = await cloud.requestMedia(account, signal, { kind: "status" });
  const rawStatus = await probe.json().catch(() => null) as Record<string, unknown> | null;
  assertActive();
  const catalog = parseVideoCatalogStatus(probe.ok ? rawStatus : null);
  if (!probe.ok || !catalog.enabled) throw new Error("Keyline 视频生成服务当前不可用。");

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
    return pollAndDeliverVideo(ctx, grant, existing.jobId, account, existing, waitForCompletion, waitSec, signal, runSignal, timeoutSignal);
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
    mediaKind: "video",
    accountScope,
    taskScope,
    requestHash,
    model: spec.id,
    modelLabel: spec.displayName,
    status: initialStatus,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  savePersistedJob(ctx, persisted);

  if (!waitForCompletion || waitSec === 0) {
    return {
      jobId,
      mediaKind: "video",
      model: spec.id,
      status: initialStatus,
      aspectRatio: chosenRatio,
      resolution: chosenRes,
      durationSec: chosenDur,
      resumable: true,
      message: "视频生成任务已提交，可使用 keyline_get_media_job 查询原任务进度与取件。",
    };
  }
  return pollAndDeliverVideo(ctx, grant, jobId, account, persisted, true, waitSec, signal, runSignal, timeoutSignal);
}

async function downloadAndDeliverMusic(
  ctx: McpToolContext,
  grant: McpRunGrant,
  jobId: string,
  account: string,
  model: string,
  data: Record<string, unknown>,
  persisted: PersistedMediaJob | undefined,
  signal: AbortSignal,
  runSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
  assertActive: () => void,
): Promise<unknown> {
  const cloud = ctx.callbacks.mediaCloud!;
  const rethrowIfCancelledOrTimedOut = (err: unknown): void => {
    if (runSignal?.aborted) throw err;
    if (timeoutSignal.aborted) {
      assertActive();
      throw pollTimeoutError(jobId, "music", model);
    }
    if (signal.aborted) throw err;
  };
  const contentType = typeof data.contentType === "string" ? data.contentType : "audio/mpeg";
  if (!VALID_AUDIO_TYPES.has(contentType)) throw new Error("音乐服务返回了不支持的音频格式。");
  const prefix = model.replace(/[^a-zA-Z0-9_-]/g, "-");
  const name = `${prefix}-${jobId}.${audioExtension(contentType)}`;
  const dir = await mkdtemp(join(tmpdir(), "keyline-music-"));
  const accountScope = accountScopeOf(account);
  try {
    assertActive();
    let audioRes: Response;
    try {
      audioRes = await cloud.requestMedia(account, signal, { kind: "music_content", id: jobId });
    } catch (err) {
      rethrowIfCancelledOrTimedOut(err);
      throw pollTransportFailureError(err, cloud, account, jobId, "music", model);
    }
    if (!audioRes.ok) {
      let errData: { error?: string; code?: string } | null = null;
      try {
        const parsed = await audioRes.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          errData = parsed as { error?: string; code?: string };
        }
      } catch (err) {
        rethrowIfCancelledOrTimedOut(err);
      }
      assertActive();
      throw pollHttpFailureError(jobId, "music", model, audioRes, errData, "content");
    }
    if (audioRes.headers.get("content-type")?.split(";")[0]?.trim() !== contentType) {
      await audioRes.body?.cancel();
      throw new Error("音乐格式与任务回执不符。");
    }
    const path = join(dir, name);
    let fileSize: number;
    try {
      fileSize = await streamToFile(audioRes, path, MAX_AUDIO_BYTES, signal);
    } catch (err) {
      rethrowIfCancelledOrTimedOut(err);
      assertActive();
      throw pollTransportFailureError(err, cloud, account, jobId, "music", model);
    }
    await assertAudioFileHeader(path, fileSize, contentType);
    assertActive();
    if (runSignal?.aborted) runSignal.throwIfAborted();
    if (timeoutSignal.aborted) throw pollTimeoutError(jobId, "music", model);
    signal.throwIfAborted();
    const rawArtifact = ctx.store.findMatchingRunOutputArtifactByFile(grant.runId, name, path, fileSize)
      ?? ctx.store.putArtifactFromFile(grant.runId, name, contentType, path);
    const artifact = attachOfficialMediaProvenance(ctx, grant, rawArtifact, {
      kind: "music",
      model,
      modelLabel: persisted?.modelLabel,
      usage: data.usage,
    });
    savePersistedJob(ctx, {
      jobId,
      mediaKind: "music",
      accountScope,
      taskScope: persisted?.taskScope ?? grant.rootTaskId ?? grant.taskId ?? grant.channelId,
      requestHash: persisted?.requestHash ?? jobId,
      model,
      ...(persisted?.modelLabel ? { modelLabel: persisted.modelLabel } : {}),
      status: "completed",
      artifactId: artifact.id,
      createdAt: persisted?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    });
    return {
      jobId,
      mediaKind: "music",
      model,
      status: "completed",
      contentType,
      sizeBytes: fileSize,
      ...(typeof data.durationSec === "number" ? { durationSec: data.durationSec } : {}),
      ...(typeof data.durationMs === "number" ? { durationMs: data.durationMs } : {}),
      usage: data.usage ?? {},
      artifact,
      previewLink: `keyline://artifact/${artifact.id}`,
      autoRenderedAsCard: true,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function pollAndDeliverMusic(
  ctx: McpToolContext,
  grant: McpRunGrant,
  jobId: string,
  account: string,
  persisted: PersistedMediaJob | undefined,
  waitForCompletion: boolean,
  waitSec: number,
  signal: AbortSignal,
  runSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
): Promise<unknown> {
  const cloud = ctx.callbacks.mediaCloud!;
  const assertActive = (currentModel = persisted?.model) =>
    assertPollActive(ctx, grant, cloud, account, jobId, "music", currentModel);
  const rethrowIfCancelledOrTimedOut = (err: unknown, currentModel = persisted?.model): void => {
    if (runSignal?.aborted) throw err;
    if (timeoutSignal.aborted) {
      assertActive(currentModel);
      throw pollTimeoutError(jobId, "music", currentModel);
    }
    if (signal.aborted) throw err;
  };
  const deadline = Date.now() + waitSec * 1000;

  for (;;) {
    assertActive();
    let res: Response;
    try {
      res = await cloud.requestMedia(account, signal, { kind: "music_status", id: jobId });
    } catch (err) {
      rethrowIfCancelledOrTimedOut(err);
      throw pollTransportFailureError(err, cloud, account, jobId, "music", persisted?.model);
    }
    let data: Record<string, unknown> | null = null;
    let bodyDecodeFailed = false;
    try {
      const parsed = await res.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      } else {
        bodyDecodeFailed = true;
      }
    } catch (err) {
      rethrowIfCancelledOrTimedOut(err);
      bodyDecodeFailed = true;
    }
    assertActive();
    if (!res.ok && res.status !== 202) {
      throw pollHttpFailureError(jobId, "music", persisted?.model, res, data, "status");
    }
    if (bodyDecodeFailed || !data) {
      throw new McpStructuredToolError(
        "Keyline 媒体任务状态响应不完整，请稍后重试查询原任务，切勿重复提交。",
        {
          jobId,
          mediaKind: "music",
          ...(persisted?.model ? { model: persisted.model } : {}),
          status: "poll_unavailable",
          retryable: true,
          httpStatus: res.status,
          errorCode: "media_poll_invalid_response",
        },
      );
    }
    const status = typeof data.status === "string" ? data.status : undefined;
    const model = typeof data.model === "string" ? data.model : (persisted?.model ?? "music");

    if (status === "queued" || status === "in_progress") {
      if (persisted) {
        savePersistedJob(ctx, { ...persisted, mediaKind: "music", model, status, updatedAt: Date.now() });
      }
      const remaining = deadline - Date.now();
      if (!waitForCompletion || remaining <= 0) {
        return {
          jobId,
          mediaKind: "music",
          model,
          status,
          resumable: true,
          message: "音乐仍在云端生成中，可使用 keyline_get_media_job 查询原任务进度，请勿重复提交。",
        };
      }
      const rawPollMs = typeof data?.pollAfterMs === "number" && Number.isFinite(data.pollAfterMs)
        ? data.pollAfterMs
        : 5_000;
      const delay = Math.min(Math.max(rawPollMs, 10), 15_000, remaining);
      try {
        await sleepAbortable(delay, signal);
      } catch (err) {
        rethrowIfCancelledOrTimedOut(err, model);
        throw err;
      }
      continue;
    }

    if (status === "completed") {
      return downloadAndDeliverMusic(
        ctx,
        grant,
        jobId,
        account,
        model,
        data,
        persisted,
        signal,
        runSignal,
        timeoutSignal,
        () => assertActive(model),
      );
    }

    if (res.status === 200 && (status === "failed" || status === "expired")) {
      if (persisted) {
        savePersistedJob(ctx, { ...persisted, mediaKind: "music", model, status, updatedAt: Date.now() });
      }
      const errCode = typeof data.error === "string" ? data.error : undefined;
      const errMsg = errCode && Object.hasOwn(errors, errCode) ? errors[errCode] : "音乐生成任务未成功完成。";
      throw new McpStructuredToolError(errMsg, {
        jobId,
        mediaKind: "music",
        model,
        status,
        ...(errCode ? { errorCode: errCode } : {}),
      });
    }
    throw new McpStructuredToolError(
      "Keyline 媒体任务返回了暂未识别的状态，请稍后重试查询原任务，切勿重复提交。",
      {
        jobId,
        mediaKind: "music",
        model,
        status: "poll_unavailable",
        retryable: true,
        httpStatus: res.status,
        errorCode: "media_poll_unknown_status",
      },
    );
  }
}

async function handleMusicGenerateTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  args: Record<string, unknown>,
): Promise<unknown> {
  const cloud = ctx.callbacks.mediaCloud;
  const account = grant.mediaAccountId;
  const assertActive = () => {
    ctx.assertActiveGrant(grant);
    if (!canUseMediaAudio(ctx, grant)) throw new Error("Keyline 登录已变更或当前任务无权使用 Keyline 音乐生成服务。");
  };
  assertActive();
  if (!cloud || !account) throw new Error("Keyline 音乐生成服务不可用。");

  const allowedKeys = new Set([
    "prompt", "model", "lyrics", "instrumental", "durationSec", "outputFormat", "waitForCompletion", "waitSec",
  ]);
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt || prompt.length > 4000 || Object.keys(args).some(key => !allowedKeys.has(key))) {
    throw new Error("请提供 1 至 4000 字符的音乐风格或创作提示词。");
  }
  const requestedModel = typeof args.model === "string" ? args.model.trim() : undefined;
  if (args.model !== undefined && (!requestedModel || !SAFE_LABEL.test(requestedModel))) {
    throw new Error("音乐模型标识格式无效。");
  }
  const lyrics = typeof args.lyrics === "string" ? args.lyrics.trim() || undefined : undefined;
  if (args.lyrics !== undefined && typeof args.lyrics !== "string") {
    throw new Error("歌词必须为文本格式。");
  }
  const requestedInstrumental = args.instrumental === undefined ? undefined : Boolean(args.instrumental);
  const durationSec = typeof args.durationSec === "number" ? args.durationSec : undefined;
  if (args.durationSec !== undefined && (!Number.isInteger(durationSec) || durationSec! < 1 || durationSec! > 600)) {
    throw new Error("音乐时长必须为 1 至 600 秒之间的整数。");
  }
  const outputFormat = typeof args.outputFormat === "string" ? args.outputFormat.trim() : undefined;
  if (args.outputFormat !== undefined && (!outputFormat || !VALID_AUDIO_TYPES.has(outputFormat))) {
    throw new Error("音乐输出格式仅支持 audio/mpeg、audio/wav、audio/ogg、audio/mp4 或 audio/flac。");
  }
  const waitForCompletion = args.waitForCompletion === undefined ? true : Boolean(args.waitForCompletion);
  const waitSec = typeof args.waitSec === "number" && Number.isInteger(args.waitSec) && args.waitSec >= 0 && args.waitSec <= 300
    ? args.waitSec
    : 180;

  const runSignal = ctx.callbacks.getRunAbortSignal?.(grant.runId);
  const timeoutSignal = AbortSignal.timeout(resolveMediaPollTimeoutMs(ctx, waitSec));
  const signal = runSignal ? AbortSignal.any([runSignal, timeoutSignal]) : timeoutSignal;

  const probe = await cloud.requestMedia(account, signal, { kind: "status" });
  const rawStatus = await probe.json().catch(() => null) as Record<string, unknown> | null;
  assertActive();
  const catalog = parseMusicCatalogStatus(probe.ok ? rawStatus : null);
  if (!probe.ok || !catalog.enabled) throw new Error("Keyline 音乐生成服务当前不可用。");

  const targetModelId = requestedModel ?? catalog.defaultModel;
  const spec = findModel(catalog.models, targetModelId);
  if (!spec) {
    const available = catalog.models.map(m => m.id).join("、");
    throw new Error(`当前未启用音乐模型「${requestedModel}」。可用音乐模型为：${available}，请先确认是否切换。`);
  }
  if (prompt.length > spec.maxPromptLength) {
    throw new Error(`模型 ${spec.displayName} 提示词长度不能超过 ${spec.maxPromptLength} 字符。`);
  }
  if (lyrics !== undefined) {
    if (!spec.supportsLyrics) {
      throw new Error(`${spec.displayName} 仅支持纯音乐/配乐，不支持歌词人声。`);
    }
    if (lyrics.length > spec.maxLyricsLength) {
      throw new Error(`${spec.displayName} 歌词长度不能超过 ${spec.maxLyricsLength} 字符。`);
    }
  }
  const instrumental = requestedInstrumental !== undefined ? requestedInstrumental : (!lyrics && spec.supportsInstrumental);
  if (instrumental && !spec.supportsInstrumental) {
    throw new Error(`${spec.displayName} 不支持纯伴奏模式。`);
  }
  if (instrumental && lyrics) {
    throw new Error("纯伴奏（instrumental: true）与歌词（lyrics）不能同时指定。");
  }
  if (!instrumental && !spec.supportsLyrics) {
    throw new Error(`${spec.displayName} 不支持人声歌曲模式，请切换支持歌词的模型或使用纯音乐模式。`);
  }

  let chosenDur = durationSec;
  if (spec.durationSec) {
    chosenDur = durationSec ?? spec.durationSec.default;
    if (chosenDur < spec.durationSec.min || chosenDur > spec.durationSec.max
        || (spec.durationSec.allowed && !spec.durationSec.allowed.includes(chosenDur))) {
      const range = spec.durationSec.allowed
        ? spec.durationSec.allowed.map(d => `${d}s`).join("、")
        : `${spec.durationSec.min}s–${spec.durationSec.max}s`;
      throw new Error(`${spec.displayName} 当前支持的音乐时长为 ${range}。`);
    }
  }
  const chosenFormat = outputFormat ?? spec.defaultOutputFormat;
  if (!spec.outputFormats.includes(chosenFormat)) {
    throw new Error(`${spec.displayName} 不支持格式「${chosenFormat}」（支持：${spec.outputFormats.join("、")}）。`);
  }

  const accountScope = accountScopeOf(account);
  const taskScope = grant.rootTaskId ?? grant.taskId ?? grant.channelId;
  const requestHash = createHash("sha256").update(JSON.stringify([
    taskScope, "music", spec.id, prompt, lyrics ?? "", instrumental, chosenDur ?? null, chosenFormat,
  ])).digest("hex");

  const persistedJobs = loadPersistedJobs(ctx);
  const existing = persistedJobs.find(job =>
    job.accountScope === accountScope
    && job.requestHash === requestHash
    && (job.mediaKind ?? "video") === "music"
    && (job.status === "queued" || job.status === "in_progress"),
  );
  if (existing) {
    return pollAndDeliverMusic(ctx, grant, existing.jobId, account, existing, waitForCompletion, waitSec, signal, runSignal, timeoutSignal);
  }
  const priorTerminalCount = persistedJobs.filter(job =>
    job.accountScope === accountScope
    && job.requestHash === requestHash
    && (job.mediaKind ?? "video") === "music"
    && (job.status === "completed" || job.status === "failed" || job.status === "expired"),
  ).length;
  const idempotencyKey = priorTerminalCount > 0
    ? createHash("sha256").update(`${requestHash}:take:${priorTerminalCount}`).digest("hex")
    : requestHash;

  const payload: Record<string, unknown> = {
    prompt,
    model: spec.id,
    instrumental,
    outputFormat: chosenFormat,
  };
  if (lyrics !== undefined) payload.lyrics = lyrics;
  if (chosenDur !== undefined) payload.durationSec = chosenDur;

  const createRes = await cloud.requestMedia(account, signal, {
    kind: "music_create",
    key: idempotencyKey,
    body: JSON.stringify(payload),
    source: grant.mediaSource,
  });
  const created = await createRes.json().catch(() => null) as Record<string, unknown> | null;
  assertActive();
  if (!createRes.ok && createRes.status !== 202) throw mediaError(createRes, created);
  const jobId = typeof created?.id === "string" ? created.id : "";
  if (!SAFE_ID.test(jobId)) throw new Error("Keyline 音乐服务返回了无效的任务编号。");

  const status = typeof created?.status === "string" ? created.status : (spec.async ? "queued" : "completed");
  const persisted: PersistedMediaJob = {
    jobId,
    mediaKind: "music",
    accountScope,
    taskScope,
    requestHash,
    model: spec.id,
    modelLabel: spec.displayName,
    status: status === "queued" ? "queued" : "in_progress",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  savePersistedJob(ctx, persisted);

  if (status === "completed") {
    const resolvedModel = typeof created?.model === "string" ? created.model : spec.id;
    return downloadAndDeliverMusic(
      ctx,
      grant,
      jobId,
      account,
      resolvedModel,
      created ?? {},
      persisted,
      signal,
      runSignal,
      timeoutSignal,
      () => assertPollActive(ctx, grant, cloud, account, jobId, "music", resolvedModel),
    );
  }
  if (status === "failed" || status === "expired") {
    savePersistedJob(ctx, { ...persisted, status, updatedAt: Date.now() });
    const errCode = typeof created?.error === "string" ? created.error : undefined;
    const errMsg = errCode && Object.hasOwn(errors, errCode) ? errors[errCode] : "音乐生成任务未成功完成。";
    throw new McpStructuredToolError(errMsg, {
      jobId,
      mediaKind: "music",
      model: spec.id,
      status,
      ...(errCode ? { errorCode: errCode } : {}),
    });
  }
  if (!waitForCompletion || waitSec === 0) {
    return {
      jobId,
      mediaKind: "music",
      model: spec.id,
      status: persisted.status,
      ...(chosenDur !== undefined ? { durationSec: chosenDur } : {}),
      resumable: true,
      message: "音乐生成任务已提交，可使用 keyline_get_media_job 查询原任务进度与取件。",
    };
  }
  return pollAndDeliverMusic(ctx, grant, jobId, account, persisted, true, waitSec, signal, runSignal, timeoutSignal);
}

async function handleSpeechGenerateTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  args: Record<string, unknown>,
): Promise<unknown> {
  const cloud = ctx.callbacks.mediaCloud;
  const account = grant.mediaAccountId;
  const assertActive = () => {
    ctx.assertActiveGrant(grant);
    if (!canUseMediaAudio(ctx, grant)) throw new Error("Keyline 登录已变更或当前任务无权使用 Keyline 语音合成服务。");
  };
  assertActive();
  if (!cloud || !account) throw new Error("Keyline 语音合成服务不可用。");

  const allowedKeys = new Set(["text", "model", "voice", "speed", "instructions", "outputFormat"]);
  const text = typeof args.text === "string" ? args.text.trim() : "";
  if (!text || text.length > 16000 || Object.keys(args).some(key => !allowedKeys.has(key))) {
    throw new Error("请提供 1 至 16000 字符的待朗读文本。");
  }
  const requestedModel = typeof args.model === "string" ? args.model.trim() : undefined;
  if (args.model !== undefined && (!requestedModel || !SAFE_LABEL.test(requestedModel))) {
    throw new Error("语音模型标识格式无效。");
  }
  const voice = typeof args.voice === "string" ? args.voice.trim() : undefined;
  if (args.voice !== undefined && (!voice || !SAFE_VOICE_ID.test(voice))) {
    throw new Error("音色标识格式无效。");
  }
  const speed = typeof args.speed === "number" ? args.speed : undefined;
  if (args.speed !== undefined && (!Number.isFinite(speed) || speed! < 0.25 || speed! > 4)) {
    throw new Error("语速必须在 0.25 至 4.0 之间。");
  }
  const instructions = typeof args.instructions === "string" ? args.instructions.trim() || undefined : undefined;
  if (args.instructions !== undefined && (typeof args.instructions !== "string" || (instructions && instructions.length > 1000))) {
    throw new Error("语音风格说明不能超过 1000 字符。");
  }
  const outputFormat = typeof args.outputFormat === "string" ? args.outputFormat.trim() : undefined;
  if (args.outputFormat !== undefined && (!outputFormat || !VALID_AUDIO_TYPES.has(outputFormat))) {
    throw new Error("语音输出格式仅支持 audio/mpeg、audio/wav、audio/ogg、audio/mp4 或 audio/flac。");
  }

  const runSignal = ctx.callbacks.getRunAbortSignal?.(grant.runId);
  const timeout = AbortSignal.timeout(240_000);
  const signal = runSignal ? AbortSignal.any([runSignal, timeout]) : timeout;

  const key = createHash("sha256").update(JSON.stringify([
    grant.runId, "speech", requestedModel, text, voice, speed, instructions, outputFormat,
  ])).digest("hex");
  let requests = speechCalls.get(grant);
  if (!requests) speechCalls.set(grant, requests = new Map());
  const call: SpeechCallState = requests.get(key) ?? {};
  if (call.result) {
    const result = await call.result;
    assertActive();
    return result;
  }

  const synthesize = async () => {
    if (!call.requestPayload) {
      const probe = await cloud.requestMedia(account, signal, { kind: "status" });
      const rawStatus = await probe.json().catch(() => null) as Record<string, unknown> | null;
      assertActive();
      const catalog = parseSpeechCatalogStatus(probe.ok ? rawStatus : null);
      if (!probe.ok || !catalog.enabled) throw new Error("Keyline 语音合成服务当前不可用。");

      const targetModelId = requestedModel ?? catalog.defaultModel;
      const spec = findModel(catalog.models, targetModelId);
      if (!spec) {
        const available = catalog.models.map(m => m.id).join("、");
        throw new Error(`当前未启用语音模型「${requestedModel}」。可用语音模型为：${available}，请先确认是否切换。`);
      }
      if (text.length > spec.maxTextLength) {
        throw new Error(`模型 ${spec.displayName} 单次文本长度不能超过 ${spec.maxTextLength} 字符。`);
      }

      const payload: Record<string, unknown> = { text, model: spec.id };
      if (spec.voices.length > 0) {
        const chosenVoice = voice ?? spec.defaultVoice;
        if (!chosenVoice || !spec.voices.includes(chosenVoice)) {
          throw new Error(`${spec.displayName} 当前支持的音色为 ${spec.voices.join("、")}。`);
        }
        payload.voice = chosenVoice;
      } else if (voice !== undefined) {
        payload.voice = voice;
      }
      if (spec.speedRange) {
        const chosenSpeed = speed ?? spec.speedRange.default;
        if (chosenSpeed < spec.speedRange.min || chosenSpeed > spec.speedRange.max) {
          throw new Error(`${spec.displayName} 当前支持的语速范围为 ${spec.speedRange.min}–${spec.speedRange.max}。`);
        }
        payload.speed = chosenSpeed;
      } else if (speed !== undefined) {
        throw new Error(`${spec.displayName} 暂不支持自定义语速参数。`);
      }
      if (instructions !== undefined) payload.instructions = instructions;
      const chosenFormat = outputFormat ?? spec.defaultOutputFormat;
      if (!spec.outputFormats.includes(chosenFormat)) {
        throw new Error(`${spec.displayName} 不支持格式「${chosenFormat}」（支持：${spec.outputFormats.join("、")}）。`);
      }
      payload.outputFormat = chosenFormat;

      call.resolvedModel = spec.id;
      call.resolvedDisplayName = spec.displayName;
      call.requestPayload = payload;
    }

    const response = await cloud.requestMedia(account, signal, {
      kind: "speech_create",
      key,
      body: JSON.stringify(call.requestPayload),
      source: grant.mediaSource,
    });
    const receipt = await response.json().catch(() => null) as Record<string, unknown> | null;
    assertActive();
    if (!response.ok) throw mediaError(response, receipt);
    const id = typeof receipt?.id === "string" ? receipt.id : "";
    const model = typeof receipt?.model === "string" ? receipt.model : (call.resolvedModel ?? "speech");
    const contentType = typeof receipt?.contentType === "string" ? receipt.contentType : "";
    if (!SAFE_ID.test(id) || !VALID_AUDIO_TYPES.has(contentType)) {
      throw new Error("Keyline 语音合成服务返回了无效的回执。");
    }

    const prefix = model.replace(/[^a-zA-Z0-9_-]/g, "-");
    const name = `${prefix}-${id}.${audioExtension(contentType)}`;
    const dir = await mkdtemp(join(tmpdir(), "keyline-speech-"));
    try {
      assertActive();
      const audioRes = await cloud.requestMedia(account, signal, { kind: "speech_content", id });
      if (!audioRes.ok) throw mediaError(audioRes, await audioRes.json().catch(() => null));
      if (audioRes.headers.get("content-type")?.split(";")[0]?.trim() !== contentType) {
        await audioRes.body?.cancel();
        throw new Error("语音格式与生成回执不符。");
      }
      const path = join(dir, name);
      const fileSize = await streamToFile(audioRes, path, MAX_AUDIO_BYTES, signal);
      await assertAudioFileHeader(path, fileSize, contentType);
      assertActive();
      signal.throwIfAborted();
      const rawArtifact = ctx.store.findMatchingRunOutputArtifactByFile(grant.runId, name, path, fileSize)
        ?? ctx.store.putArtifactFromFile(grant.runId, name, contentType, path);
      const artifact = attachOfficialMediaProvenance(ctx, grant, rawArtifact, {
        kind: "speech",
        model: call.resolvedModel ?? model,
        modelLabel: call.resolvedDisplayName,
        usage: receipt?.usage,
      });
      return {
        id,
        model,
        contentType,
        sizeBytes: fileSize,
        ...(typeof receipt?.charCount === "number" ? { charCount: receipt.charCount } : {}),
        ...(typeof receipt?.durationSec === "number" ? { durationSec: receipt.durationSec } : {}),
        ...(typeof receipt?.durationMs === "number" ? { durationMs: receipt.durationMs } : {}),
        usage: receipt?.usage ?? {},
        artifact,
        previewLink: `keyline://artifact/${artifact.id}`,
        autoRenderedAsCard: true,
      };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };

  requests.set(key, call);
  call.result = synthesize().catch((error: unknown) => {
    call.result = undefined;
    throw error;
  });
  return call.result;
}

async function handleGetMediaJobTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  args: Record<string, unknown>,
): Promise<unknown> {
  const cloud = ctx.callbacks.mediaCloud;
  const account = grant.mediaAccountId;
  ctx.assertActiveGrant(grant);

  const allowedKeys = new Set(["jobId", "mediaKind", "waitForCompletion", "waitSec"]);
  const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
  if (!jobId || !SAFE_ID.test(jobId) || Object.keys(args).some(key => !allowedKeys.has(key))) {
    throw new Error("请提供有效的媒体任务编号（jobId）。");
  }
  const requestedKind = args.mediaKind === undefined ? undefined : args.mediaKind;
  if (requestedKind !== undefined && requestedKind !== "video" && requestedKind !== "music") {
    throw new Error("媒体任务类型（mediaKind）仅支持 video 或 music。");
  }
  const waitForCompletion = args.waitForCompletion === undefined ? true : Boolean(args.waitForCompletion);
  const waitSec = typeof args.waitSec === "number" && Number.isInteger(args.waitSec) && args.waitSec >= 0 && args.waitSec <= 300
    ? args.waitSec
    : 180;

  if (!cloud || !account) throw new Error("Keyline 媒体服务不可用。");
  const accountScope = accountScopeOf(account);
  const persisted = loadPersistedJobs(ctx).find(job => job.jobId === jobId);
  if (persisted && persisted.accountScope !== accountScope) {
    throw new Error("该媒体任务不属于当前登录的 Keyline 账号。");
  }
  const persistedKind: "video" | "music" | undefined = persisted
    ? (persisted.mediaKind ?? "video")
    : undefined;
  const resolvedKindForAuth: "video" | "music" = persistedKind
    ?? requestedKind
    ?? (canUseMediaVideo(ctx, grant) ? "video" : "music");
  if (!canUseMediaJob(ctx, grant)) {
    const currentAccount = cloud.getMediaAccountId();
    if (!currentAccount || currentAccount !== account) {
      throw new McpStructuredToolError(
        "Keyline 登录会话已变更或已退出，请重新登录后再查询。",
        {
          jobId,
          mediaKind: resolvedKindForAuth,
          ...(persisted?.model ? { model: persisted.model } : {}),
          status: "auth_required",
          errorCode: "auth_required",
        },
      );
    }
    throw new Error("Keyline 登录已变更或当前任务无权查询媒体任务。");
  }
  if (persisted && persistedKind && requestedKind !== undefined && requestedKind !== persistedKind) {
    throw new McpStructuredToolError(
      `媒体任务 ${jobId} 属于 ${persistedKind} 类型，与请求的 mediaKind（${requestedKind}）不符，请省略 mediaKind 或传入正确类型查询。`,
      {
        jobId,
        mediaKind: persistedKind,
        ...(persisted.model ? { model: persisted.model } : {}),
        status: "poll_unavailable",
        retryable: true,
        errorCode: "media_kind_mismatch",
      },
    );
  }

  const resolvedKind: "video" | "music" = persistedKind
    ?? requestedKind
    ?? (canUseMediaVideo(ctx, grant) ? "video" : "music");

  const runSignal = ctx.callbacks.getRunAbortSignal?.(grant.runId);
  const timeoutSignal = AbortSignal.timeout(resolveMediaPollTimeoutMs(ctx, waitSec));
  const signal = runSignal ? AbortSignal.any([runSignal, timeoutSignal]) : timeoutSignal;
  if (resolvedKind === "music") {
    if (!canUseMediaAudio(ctx, grant)) throw new Error("当前云端暂不支持音乐任务查询。");
    return pollAndDeliverMusic(ctx, grant, jobId, account, persisted, waitForCompletion, waitSec, signal, runSignal, timeoutSignal);
  }
  if (!canUseMediaVideo(ctx, grant)) throw new Error("当前云端暂不支持视频任务查询。");
  return pollAndDeliverVideo(ctx, grant, jobId, account, persisted, waitForCompletion, waitSec, signal, runSignal, timeoutSignal);
}

export async function handleMediaMcpTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (name === IMAGE_TOOL_NAME) return handleImageTool(ctx, grant, args);
  if (name === VIDEO_TOOL_NAME) return handleVideoGenerateTool(ctx, grant, args);
  if (name === MUSIC_TOOL_NAME) return handleMusicGenerateTool(ctx, grant, args);
  if (name === SPEECH_TOOL_NAME) return handleSpeechGenerateTool(ctx, grant, args);
  if (name === JOB_TOOL_NAME) return handleGetMediaJobTool(ctx, grant, args);
  return UNHANDLED_MCP_TOOL;
}
