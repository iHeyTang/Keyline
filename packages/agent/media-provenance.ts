export type OfficialMediaKind = "image" | "video" | "music" | "speech";
export type MediaStepCategory = OfficialMediaKind | "job";
export type MediaStepProvider = "keyline" | "native";
export type MediaStepOutcome = "running" | "queued" | "poll_unavailable" | "auth_required" | "download_expired" | "not_found" | "failed" | "delivered";

export interface MediaStepArtifactRef {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  mediaProvenance?: ArtifactMediaProvenance;
}

export interface MediaStepMetadata {
  provider: MediaStepProvider;
  kind: MediaStepCategory;
  /** Short verb label, e.g. "生成视频" / "Generate video". */
  actionLabel: string;
  /** Optional concise creative subject extracted from role / prompt / text. */
  subject?: string;
  /** Model ID when known (e.g. "seedance-2.6", "nano-banana"). */
  modelId?: string;
  /** Human-readable model name (e.g. "Seedance 2.6", "Nano Banana"). */
  modelLabel?: string;
  /** Pill text rendered in chat stream: "Keyline · Seedance 2.6", "Antigravity · Nano Banana", or "Codex · GPT Image". */
  modelBadge: string;
  /** Provider or engine prefix inside badge (e.g. "Keyline", "Antigravity", "Codex"). */
  badgeProvider?: string;
  /** Attribution line for hover tooltips & details drawer. */
  providerLabel: string;
  /** Ordered spec chips (e.g. ["16:9", "720p", "5s"] or ["2048×2048", "PNG"]). */
  specs: string[];
  /** Formatted CNY cost string when settled (e.g. "¥0.23"). */
  costLabel?: string;
  /** Full prompt / script text for readable details & one-click copy. */
  promptText?: string;
  /** Label for promptText ("提示词" / "朗读文本"). */
  promptLabel?: string;
  /** Optional secondary creative text (lyrics or voice instructions). */
  secondaryText?: string;
  secondaryLabel?: string;
  /** Async job identifier / status when applicable. */
  jobId?: string;
  jobStatus?: string;
  isJobPoll?: boolean;
  /** Optional non-fatal warning message returned by the media service (e.g. fallback notice). */
  warning?: string;
  /** Generated artifact metadata for direct open/play in details drawer. */
  artifact?: MediaStepArtifactRef;
}

export interface ArtifactMediaProvenance {
  provider: "keyline";
  kind: OfficialMediaKind;
  model: string;
  modelLabel?: string;
  costCny?: number;
  source?: string;
}

export interface MediaCatalogModelBrief {
  id: string;
  aliases: string[];
  displayName: string;
  async?: boolean;
  supportsLyrics?: boolean;
  supportsInstrumental?: boolean;
  voices?: string[];
  sizes?: string[];
  aspectRatios?: string[];
  resolutions?: string[];
  pricingMode?: string;
  estimatedCostTokens?: number;
}

export interface MediaCatalogCategorySnapshot {
  enabled: boolean;
  defaultModel: string | null;
  models: MediaCatalogModelBrief[];
}

export interface MediaCatalogSnapshot {
  available: boolean;
  capabilities: string[];
  images: MediaCatalogCategorySnapshot;
  videos: MediaCatalogCategorySnapshot;
  music: MediaCatalogCategorySnapshot;
  speech: MediaCatalogCategorySnapshot;
}

export type MediaTextTranslator = (zh: string, en: string) => string;
const defaultMediaTranslator: MediaTextTranslator = (zh) => zh;

const SAFE_MEDIA_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const KNOWN_MODEL_LABELS: Record<string, string> = {
  seedream: "Seedream",
  "seedream-5.5": "Seedream 5.5",
  "gpt-image": "GPT Image",
  "gpt-image-1": "GPT Image 1",
  "gpt-image-1.5": "GPT Image 1.5",
  "gpt-image-2.6": "GPT Image 2.6",
  "nano-banana": "Nano Banana",
  "nano-banana-3": "Nano Banana 3",
  "neon-banana": "Nano Banana",
  "seedance-2.6": "Seedance 2.6",
  "gemini-omni-1.2-flash": "Gemini Omni 1.2 Flash",
  "kling-4.5": "Kling 4.5",
  "seed-audio-1.5": "Seed-Audio 1.5",
  "seed-audio-1.5-tts": "Seed-Audio 1.5 旁白",
  "mureka-song": "Mureka",
  "doubao-tts-3.0": "豆包 TTS 3.0",
  "gpt-4o-mini-tts": "OpenAI TTS",
};

const KNOWN_SOURCE_LABELS: Record<string, string> = {
  "keyline-ai": "Keyline AI",
  codex: "Codex",
  claude: "Claude Code",
  agy: "Antigravity",
  gemini: "Gemini CLI",
  kimi: "Kimi",
  qwen: "Qwen",
  codebuddy: "WorkBuddy",
  doubao: "豆包",
  trae: "TRAE",
  opencode: "OpenCode",
  hermes: "Hermes",
  openclaw: "OpenClaw",
  grok: "Grok Build",
  cursor: "Cursor",
  copilot: "Copilot",
  dsh: "DSH",
  kiro: "Kiro",
  goose: "Goose",
  cline: "Cline",
  auggie: "Auggie",
  droid: "Droid",
  amp: "Amp",
  pi: "Pi",
  crush: "Crush",
  aider: "Aider",
  qoder: "Qoder",
  iflow: "iFlow",
  acp: "ACP",
  cli: "CLI",
};

export function emptyMediaCatalogSnapshot(): MediaCatalogSnapshot {
  return {
    available: false,
    capabilities: [],
    images: { enabled: false, defaultModel: null, models: [] },
    videos: { enabled: false, defaultModel: null, models: [] },
    music: { enabled: false, defaultModel: null, models: [] },
    speech: { enabled: false, defaultModel: null, models: [] },
  };
}

function parseModelBriefList(rawModels: unknown): MediaCatalogModelBrief[] {
  if (!Array.isArray(rawModels)) return [];
  const out: MediaCatalogModelBrief[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const m = item as Record<string, unknown>;
    if (typeof m.id !== "string" || !SAFE_MEDIA_ID_RE.test(m.id)) continue;
    const aliases = Array.isArray(m.aliases)
      ? m.aliases.filter((v): v is string => typeof v === "string" && SAFE_MEDIA_ID_RE.test(v)).slice(0, 8)
      : [];
    const displayName = typeof m.displayName === "string" && m.displayName.trim()
      ? m.displayName.trim().slice(0, 80)
      : formatMediaModelLabel(m.id);
    const pricing = m.pricing && typeof m.pricing === "object" && !Array.isArray(m.pricing)
      ? m.pricing as Record<string, unknown>
      : undefined;
    out.push({
      id: m.id,
      aliases,
      displayName,
      ...(typeof m.async === "boolean" ? { async: m.async } : {}),
      ...(typeof m.supportsLyrics === "boolean" ? { supportsLyrics: m.supportsLyrics } : {}),
      ...(typeof m.supportsInstrumental === "boolean" ? { supportsInstrumental: m.supportsInstrumental } : {}),
      ...(Array.isArray(m.voices)
        ? { voices: m.voices.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 16) }
        : {}),
      ...(Array.isArray(m.sizes)
        ? { sizes: m.sizes.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 16) }
        : {}),
      ...(Array.isArray(m.aspectRatios)
        ? { aspectRatios: m.aspectRatios.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 16) }
        : {}),
      ...(Array.isArray(m.resolutions)
        ? { resolutions: m.resolutions.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 16) }
        : {}),
      ...(typeof pricing?.mode === "string" ? { pricingMode: pricing.mode } : {}),
      ...(typeof pricing?.estimatedCostTokens === "number" && Number.isFinite(pricing.estimatedCostTokens)
        ? { estimatedCostTokens: Math.max(0, Math.round(pricing.estimatedCostTokens)) }
        : {}),
    });
  }
  return out;
}

function parseCategory(rawCategory: unknown): MediaCatalogCategorySnapshot {
  if (!rawCategory || typeof rawCategory !== "object" || Array.isArray(rawCategory)) {
    return { enabled: false, defaultModel: null, models: [] };
  }
  const cat = rawCategory as Record<string, unknown>;
  const models = parseModelBriefList(cat.models);
  const enabled = cat.enabled === true && models.length > 0;
  const defaultModel = typeof cat.defaultModel === "string" && SAFE_MEDIA_ID_RE.test(cat.defaultModel)
    ? cat.defaultModel
    : (models[0]?.id ?? null);
  return { enabled, defaultModel: enabled ? defaultModel : null, models: enabled ? models : [] };
}

export function parseMediaCatalogSnapshot(raw: unknown): MediaCatalogSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return emptyMediaCatalogSnapshot();
  }
  const obj = raw as Record<string, unknown>;
  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : (typeof obj.capability === "string" && obj.capability.trim() ? [obj.capability.trim()] : []);

  let images = parseCategory(obj.images);
  // Legacy Seedream-only server fallback
  if (!images.enabled && obj.enabled === true && obj.model === "seedream" && Array.isArray(obj.sizes)) {
    const sizes = obj.sizes.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    if (sizes.length > 0) {
      images = {
        enabled: true,
        defaultModel: "seedream",
        models: [{
          id: "seedream",
          aliases: [],
          displayName: "Seedream",
          sizes,
          ...(typeof obj.costTokens === "number" && Number.isFinite(obj.costTokens)
            ? { estimatedCostTokens: Math.max(0, Math.round(obj.costTokens)) }
            : {}),
        }],
      };
    }
  }

  const videos = parseCategory(obj.videos);
  const music = parseCategory(obj.music);
  const speech = parseCategory(obj.speech);
  const available = images.enabled || videos.enabled || music.enabled || speech.enabled;
  return { available, capabilities, images, videos, music, speech };
}

export function hasAnyEnabledMedia(catalog: MediaCatalogSnapshot | null | undefined): boolean {
  return Boolean(catalog?.available);
}

export function formatMediaModelLabel(modelId: string, displayName?: string): string {
  const custom = typeof displayName === "string" ? displayName.trim() : "";
  if (custom) return custom;
  const clean = typeof modelId === "string" ? modelId.trim() : "";
  if (!clean) return "";
  const lower = clean.toLowerCase();
  if (KNOWN_MODEL_LABELS[lower]) return KNOWN_MODEL_LABELS[lower]!;
  return clean;
}

export function formatMediaKindLabel(
  kind: OfficialMediaKind,
  tr: MediaTextTranslator = defaultMediaTranslator,
): string {
  switch (kind) {
    case "image": return tr("图片", "Image");
    case "video": return tr("视频", "Video");
    case "music": return tr("音乐", "Music");
    case "speech": return tr("语音", "Speech");
  }
}

export function formatMediaSourceEngineLabel(source?: string): string | undefined {
  if (!source) return undefined;
  const clean = source.trim().toLowerCase();
  if (!clean || clean === "unknown") return undefined;
  return KNOWN_SOURCE_LABELS[clean] ?? source.trim();
}

export function resolveNativeMediaEngineLabel(source?: {
  runtimeProviderId?: string;
  runtimeKind?: string;
  providerPreset?: string;
  providerName?: string;
}): string | undefined {
  if (!source) return undefined;
  if (source.runtimeKind === "builtin_api") return undefined;

  const normalizeKey = (raw?: string): string | undefined => {
    const clean = raw?.trim().toLowerCase() ?? "";
    if (!clean || clean === "unknown" || clean === "keyline" || clean === "keyline-ai" || clean === "builtin_api") {
      return undefined;
    }
    if (clean === "custom" || clean === "acp" || clean === "cli") return undefined;
    return KNOWN_SOURCE_LABELS[clean];
  };

  const fromPreset = normalizeKey(source.providerPreset);
  if (fromPreset) return fromPreset;

  const rawId = source.runtimeProviderId?.trim().toLowerCase() ?? "";
  if (rawId) {
    if (rawId === "rt:keyline" || rawId.startsWith("rt:keyline:")) return undefined;
    const stripped = rawId.startsWith("rt:") ? rawId.slice(3) : rawId;
    const baseKey = stripped.split(":")[0]?.trim();
    const fromId = normalizeKey(baseKey);
    if (fromId) return fromId;
  }

  const cleanName = source.providerName?.trim();
  if (cleanName) {
    const lowerName = cleanName.toLowerCase();
    if (lowerName === "keyline" || lowerName === "keyline ai") return undefined;
    if (lowerName.includes("antigravity")) return "Antigravity";
    if (lowerName.includes("claude")) return "Claude Code";
    if (lowerName.includes("codex")) return "Codex";
    if (lowerName.includes("gemini")) return "Gemini CLI";
    if (lowerName.includes("workbuddy") || lowerName.includes("codebuddy")) return "WorkBuddy";
    if (lowerName.includes("doubao") || lowerName.includes("豆包")) return "豆包";
    return cleanName.replace(/\s+CLI$/i, "").trim() || cleanName;
  }

  return undefined;
}

export function formatMediaCostCny(costCny?: number, chargedTokens?: number): string | undefined {
  const cny = typeof costCny === "number" && Number.isFinite(costCny) && costCny > 0
    ? costCny
    : (typeof chargedTokens === "number" && Number.isFinite(chargedTokens) && chargedTokens > 0
      ? chargedTokens / 1_000_000
      : undefined);
  if (cny === undefined) return undefined;
  if (cny < 0.01) return `¥${cny.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  if (cny < 1) return `¥${cny.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}`;
  return `¥${cny.toFixed(2)}`;
}

export function formatArtifactProvenanceTag(
  provenance: ArtifactMediaProvenance | undefined,
  _tr: MediaTextTranslator = defaultMediaTranslator,
): string | undefined {
  if (!provenance || provenance.provider !== "keyline") return undefined;
  const modelText = formatMediaModelLabel(provenance.model, provenance.modelLabel);
  return modelText ? `Keyline · ${modelText}` : "Keyline";
}

export function formatArtifactProvenanceTooltip(
  provenance: ArtifactMediaProvenance | undefined,
  tr: MediaTextTranslator = defaultMediaTranslator,
): string | undefined {
  if (!provenance || provenance.provider !== "keyline") return undefined;
  const modelText = formatMediaModelLabel(provenance.model, provenance.modelLabel);
  const parts: string[] = [
    modelText
      ? tr(`由 Keyline 提供的 ${modelText} 生成`, `Generated with ${modelText} via Keyline`)
      : tr("由 Keyline 媒体服务生成", "Generated via Keyline Media"),
  ];
  const engine = formatMediaSourceEngineLabel(provenance.source);
  if (engine) parts.push(tr(`触发引擎：${engine}`, `Engine: ${engine}`));
  const cost = formatMediaCostCny(provenance.costCny);
  if (cost) parts.push(tr(`计费：${cost}`, `Cost: ${cost}`));
  return parts.join(" · ");
}

function formatCatalogLine(label: string, category: MediaCatalogCategorySnapshot): string | null {
  if (!category.enabled || category.models.length === 0) return null;
  const entries = category.models.map((m) => {
    const idAndAliases = [m.id, ...m.aliases].filter(Boolean);
    const sameLabel = m.displayName.toLowerCase() === m.id.toLowerCase();
    const idTag = sameLabel && m.aliases.length === 0
      ? m.id
      : `${m.displayName} (${idAndAliases.join("/")})`;
    const isDefault = category.defaultModel === m.id && category.models.length > 1;
    return isDefault ? `${idTag} [默认]` : idTag;
  });
  return `- ${label}：${entries.join("、")}`;
}

/**
 * Builds concise media routing & catalog discovery guidance for the run's system prompt.
 * - Built-in Keyline AI: directly uses Keyline-provided media tools.
 * - External MCP-capable CLI / ACP engines (Codex, Claude Code, Antigravity, Kimi, etc.):
 *   preserve each engine's own native/default behavior unless the user explicitly names a
 *   model from Keyline's catalog (or requests Keyline media), OR the engine itself
 *   lacks native capability for that media category (e.g. video/music) and needs fallback.
 */
export function buildMediaRoutingPrompt(
  catalog: MediaCatalogSnapshot | null | undefined,
  opts: { builtin: boolean; compact?: boolean },
): string | undefined {
  if (!catalog?.available) return undefined;
  const modelLines = [
    formatCatalogLine("图片（`keyline_generate_image`）", catalog.images),
    formatCatalogLine("视频（`keyline_generate_video`）", catalog.videos),
    formatCatalogLine("音乐（`keyline_generate_music`）", catalog.music),
    formatCatalogLine("语音（`keyline_generate_speech`）", catalog.speech),
  ].filter((line): line is string => Boolean(line));
  if (modelLines.length === 0) return undefined;

  if (opts.builtin) {
    return [
      "【Keyline 多媒体能力】",
      ...modelLines,
      "- 按用户需求直接调用对应工具（异步视频/音乐可用 `keyline_get_media_job` 查单）。保留用户点名的模型和规格；若点名模型未启用，告知可用清单由用户确认，不要静默替换。交付时用一句话明确写清提供方与具体模型名称（如「已通过 Keyline 提供的 Seedance 2.6 生成」）。",
    ].join("\n");
  }

  if (opts.compact) {
    return [
      "【Keyline 多媒体目录（按需调用）】",
      ...modelLines,
      "- 默认优先使用当前引擎自身能力；仅在用户明确点名上述模型或要求通过 Keyline 生成，或当前引擎本身无对应品类生成能力时，才调用对应 `keyline_generate_*` 工具。点名未启用模型时告知清单勿静默替换；交付媒体成品时一句话明确写清提供方与具体模型名称（如「已通过 Keyline 提供的 Seedance 2.6 生成」）。",
    ].join("\n");
  }

  return [
    "【Keyline 多媒体能力（共享账号余额）】",
    ...modelLines,
    "- 默认尊重引擎自身能力：用户未指定模型时，优先按当前引擎自带或默认方式完成，不擅自改走 Keyline 付费媒体。",
    "- 点名即直达：当用户明确提到上述模型名称/别名（或要求通过 Keyline 生成）时，直接调用对应的 `keyline_generate_*` 工具并传入准确 `model`；若用户点名的模型不在上述已启用目录中，如实告知可用清单请用户确认，不要静默替换。",
    "- 无原生能力时补位：若当前引擎自身完全不具备该品类生成能力（例如无原生视频或音乐生成），可直接调用 Keyline 提供的对应媒体工具补位。",
    "- 交付标明模型：返回图片、视频、音乐或语音成品时，在回复中用一句话明确写清实际提供方与具体模型名称（如「已通过 Keyline 提供的豆包 TTS 3.0 生成」或「已通过引擎原生 Nano Banana 生成」），勿省略具体模型名。",
  ].join("\n");
}

interface KeylineMediaToolSpec {
  kind: MediaStepCategory;
  zhAction: string;
  enAction: string;
  zhRunning: string;
  enRunning: string;
}

const KEYLINE_MEDIA_TOOL_MAP: Record<string, KeylineMediaToolSpec> = {
  keyline_generate_image: {
    kind: "image",
    zhAction: "生成图片",
    enAction: "Generate image",
    zhRunning: "正在生成图片",
    enRunning: "Generating image",
  },
  keyline_generate_video: {
    kind: "video",
    zhAction: "生成视频",
    enAction: "Generate video",
    zhRunning: "正在生成视频",
    enRunning: "Generating video",
  },
  keyline_generate_music: {
    kind: "music",
    zhAction: "生成音乐",
    enAction: "Generate music",
    zhRunning: "正在生成音乐",
    enRunning: "Generating music",
  },
  keyline_generate_speech: {
    kind: "speech",
    zhAction: "合成语音",
    enAction: "Synthesize speech",
    zhRunning: "正在合成语音",
    enRunning: "Synthesizing speech",
  },
  keyline_get_media_job: {
    kind: "job",
    zhAction: "查询媒体进度",
    enAction: "Check media job",
    zhRunning: "正在查询媒体进度",
    enRunning: "Checking media job",
  },
};

const GENERIC_MODEL_PLACEHOLDERS = new Set(["image", "video", "music", "speech", "audio", "media", "inherit", "default", "auto"]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function tryParseJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{")) {
      try {
        return asRecord(JSON.parse(trimmed));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  return asRecord(value);
}

function unwrapMediaInput(input?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!input) return undefined;
  const agyArgs = tryParseJsonRecord(input.Arguments);
  if (agyArgs) return agyArgs;
  const mcpArgs = tryParseJsonRecord(input.arguments);
  if (mcpArgs && ("ServerName" in input || "ToolName" in input || "server" in input || "tool" in input)) {
    return mcpArgs;
  }
  return input;
}

function unwrapMediaOutput(output?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!output) return undefined;
  if (Array.isArray(output.content)) {
    for (const part of output.content) {
      const rec = asRecord(part);
      if (rec?.type === "text" && typeof rec.text === "string") {
        const parsed = tryParseJsonRecord(rec.text);
        if (parsed) return parsed;
      }
    }
  }
  return output;
}

function readString(rec: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  if (!rec) return undefined;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function cleanMediaSubject(raw: string | undefined, maxChars = 42): string | undefined {
  if (!raw) return undefined;
  const compact = raw
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^["'「『《【]+|["'」』》】]+$/g, "")
    .trim();
  if (!compact) return undefined;
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function formatMediaDurationSpec(durationSec?: number, durationMs?: number): string | undefined {
  let secs: number | undefined;
  if (typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0) {
    secs = durationSec;
  } else if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0) {
    secs = durationMs / 1000;
  }
  if (secs === undefined) return undefined;
  if (secs >= 60) {
    const mins = Math.floor(secs / 60);
    const rem = Math.round(secs % 60);
    return rem === 0 ? `${mins}m` : `${mins}m${rem}s`;
  }
  if (Math.abs(secs - Math.round(secs)) < 0.05) {
    return `${Math.round(secs)}s`;
  }
  return `${secs.toFixed(1).replace(/\.0$/, "")}s`;
}

function formatMediaSizeSpec(rawSize?: string): string | undefined {
  if (!rawSize?.trim()) return undefined;
  const trimmed = rawSize.trim();
  if (/^\d+\s*[x×]\s*\d+$/i.test(trimmed)) {
    return trimmed.replace(/\s*[x×]\s*/gi, "×");
  }
  return trimmed;
}

function formatMimeBadge(mimeType?: string): string | undefined {
  if (!mimeType?.trim()) return undefined;
  const lower = mimeType.trim().toLowerCase().split(";")[0]!;
  switch (lower) {
    case "image/png": return "PNG";
    case "image/jpeg": return "JPG";
    case "image/webp": return "WebP";
    case "image/gif": return "GIF";
    case "video/mp4": return "MP4";
    case "video/webm": return "WebM";
    case "audio/mpeg": return "MP3";
    case "audio/wav":
    case "audio/x-wav": return "WAV";
    case "audio/ogg": return "OGG";
    case "audio/flac": return "FLAC";
    case "audio/mp4": return "M4A";
    default: return undefined;
  }
}

function extractMediaArtifactRef(output?: Record<string, unknown>): MediaStepArtifactRef | undefined {
  const art = asRecord(output?.artifact);
  if (!art) return undefined;
  const id = typeof art.id === "string" && art.id.trim() ? art.id.trim() : undefined;
  const name = typeof art.name === "string" && art.name.trim() ? art.name.trim() : undefined;
  const mimeType = typeof art.mimeType === "string" && art.mimeType.trim() ? art.mimeType.trim() : undefined;
  const size = typeof art.size === "number" && Number.isFinite(art.size) ? Math.max(0, art.size) : 0;
  if (!id || !name || !mimeType) return undefined;
  const provRec = asRecord(art.mediaProvenance);
  let mediaProvenance: ArtifactMediaProvenance | undefined;
  if (provRec && provRec.provider === "keyline" && typeof provRec.model === "string" && provRec.model.trim()) {
    const rawKind = provRec.kind;
    const kind: OfficialMediaKind =
      rawKind === "image" || rawKind === "video" || rawKind === "music" || rawKind === "speech"
        ? rawKind
        : (mimeType.startsWith("video/") ? "video" : mimeType.startsWith("audio/") ? "speech" : "image");
    mediaProvenance = {
      provider: "keyline",
      kind,
      model: provRec.model.trim(),
      ...(typeof provRec.modelLabel === "string" && provRec.modelLabel.trim()
        ? { modelLabel: provRec.modelLabel.trim() }
        : {}),
      ...(typeof provRec.costCny === "number" && Number.isFinite(provRec.costCny)
        ? { costCny: provRec.costCny }
        : {}),
      ...(typeof provRec.source === "string" && provRec.source.trim()
        ? { source: provRec.source.trim() }
        : {}),
    };
  }
  return {
    id,
    name,
    mimeType,
    size,
    ...(mediaProvenance ? { mediaProvenance } : {}),
  };
}

function pushUniqueSpec(specs: string[], value: string | undefined): void {
  if (!value?.trim()) return;
  const clean = value.trim();
  if (!specs.includes(clean)) specs.push(clean);
}

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  if (maxBytes <= 3) return "…";
  const targetBytes = maxBytes - 3;
  let bytes = 0;
  let endIdx = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + charBytes > targetBytes) break;
    bytes += charBytes;
    i += step;
    endIdx = i;
  }
  return `${text.slice(0, endIdx)}…`;
}

export const MEDIA_TOOL_MAX_PAYLOAD_BYTES = 65_536;
export const MEDIA_TOOL_PAGE_PREVIEW_INPUT_BYTES = 1_200;
export const MEDIA_TOOL_PAGE_PREVIEW_OUTPUT_BYTES = 1_600;

export const MEDIA_TOOL_CANDIDATE_SQL_NAMES = [
  "keyline_generate_image",
  "keyline_generate_video",
  "keyline_generate_music",
  "keyline_generate_speech",
  "keyline_get_media_job",
  "mcp__keyline__keyline_generate_image",
  "mcp__keyline__keyline_generate_video",
  "mcp__keyline__keyline_generate_music",
  "mcp__keyline__keyline_generate_speech",
  "mcp__keyline__keyline_get_media_job",
  "mcp_keyline_keyline_generate_image",
  "mcp_keyline_keyline_generate_video",
  "mcp_keyline_keyline_generate_music",
  "mcp_keyline_keyline_generate_speech",
  "mcp_keyline_keyline_get_media_job",
  "image_generation",
  "image_generation_call",
  "image-generator",
  "image_generator",
  "generate_image",
  "create_image",
  "call_mcp_tool",
  "invoke_subagent",
  "subagent",
] as const;

const DIRECT_NATIVE_MEDIA_NAMES = new Set([
  "image_generation",
  "image_generation_call",
  "image-generator",
  "image_generator",
  "generate_image",
  "create_image",
]);

function decodeJsonStringLiteral(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\n/g, "\n").replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
  }
}

function salvageJsonFieldString(raw: string, key: string): string | undefined {
  const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
  const m = re.exec(raw);
  if (m?.[1] !== undefined) {
    const decoded = decodeJsonStringLiteral(m[1]).trim();
    if (decoded) return decoded;
  }
  return undefined;
}

function salvageTruncatedJsonFieldString(raw: string, key: string): string | undefined {
  const exact = salvageJsonFieldString(raw, key);
  if (exact) return exact;
  // Recover truncated long prompt/text field whose closing quote was sliced off.
  const openRe = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.){1,1600})`);
  const m = openRe.exec(raw);
  if (m?.[1]) {
    const decoded = decodeJsonStringLiteral(m[1].replace(/\\$/, "")).trim();
    if (decoded) return decoded;
  }
  return undefined;
}

function salvageJsonFieldNumber(raw: string, key: string): number | undefined {
  const re = new RegExp(`"${key}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`);
  const m = re.exec(raw);
  if (m?.[1]) {
    const num = Number(m[1]);
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function salvageJsonFieldBoolean(raw: string, key: string): boolean | undefined {
  const re = new RegExp(`"${key}"\\s*:\\s*(true|false)`);
  const m = re.exec(raw);
  if (m?.[1] === "true") return true;
  if (m?.[1] === "false") return false;
  return undefined;
}

/**
 * Recovers key metadata fields from historical tool payloads that were raw-sliced
 * mid-JSON by older fixed-byte truncation.
 */
export function salvageTruncatedMediaJson(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of [
    "ServerName", "server", "ToolName", "tool", "TypeName", "typeName", "Role", "role",
    "model", "Model", "aspectRatio", "aspect_ratio", "resolution", "size", "quality",
    "background", "outputFormat", "output_format", "contentType", "voice", "jobId",
    "mediaKind", "status", "warning", "saved_path", "savedPath", "path",
  ]) {
    const val = salvageJsonFieldString(trimmed, key);
    if (val !== undefined) out[key] = val;
  }
  for (const key of ["prompt", "Prompt", "text", "lyrics", "instructions", "revised_prompt", "revisedPrompt", "brief"]) {
    const val = salvageTruncatedJsonFieldString(trimmed, key);
    if (val !== undefined) out[key] = val;
  }
  for (const key of ["durationSec", "durationMs", "speed", "charCount"]) {
    const val = salvageJsonFieldNumber(trimmed, key);
    if (val !== undefined) out[key] = val;
  }
  const instrumental = salvageJsonFieldBoolean(trimmed, "instrumental");
  if (instrumental !== undefined) out.instrumental = instrumental;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseOrSalvageMediaRecord(value: Record<string, unknown> | string | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  if (typeof value === "string") {
    return tryParseJsonRecord(value) ?? salvageTruncatedMediaJson(value);
  }
  return asRecord(value);
}

export function isMediaToolName(
  rawName: string,
  rawInput?: Record<string, unknown> | string,
): boolean {
  const lower = rawName.trim().toLowerCase();
  if (!lower) return false;
  if (DIRECT_NATIVE_MEDIA_NAMES.has(lower)) return true;
  const parsedInput = parseOrSalvageMediaRecord(rawInput);
  if (canonicalOfficialMediaToolName(rawName, parsedInput)) return true;
  if (lower === "invoke_subagent" || lower === "subagent") {
    const subType = readString(parsedInput, "TypeName", "typeName")?.toLowerCase();
    if (subType === "image-generator" || subType === "image_generator") return true;
  }
  return false;
}

const LONG_MEDIA_TEXT_KEYS = new Set([
  "prompt", "Prompt", "text", "lyrics", "instructions",
  "revised_prompt", "revisedPrompt", "brief", "description",
]);

const HUGE_BINARY_MEDIA_KEYS = new Set([
  "result", "b64_json", "b64Json", "data", "imageBase64", "audioBase64",
]);

const PRESERVED_MEDIA_META_KEYS = new Set([
  "ServerName", "server", "ToolName", "tool", "TypeName", "typeName", "Role", "role",
  "model", "Model", "aspectRatio", "aspect_ratio", "resolution", "size", "quality",
  "background", "outputFormat", "output_format", "durationSec", "durationMs", "voice",
  "speed", "instrumental", "jobId", "mediaKind", "status", "usage", "artifact",
  "warning", "saved_path", "savedPath", "path", "paths", "charCount", "contentType", "error",
]);

function looksLikeShortLocalImagePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || trimmed.startsWith("data:")) return false;
  return /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i.test(trimmed);
}

function compactMediaValue(value: unknown, maxFieldChars: number, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 12).map((item) => {
      const rec = asRecord(item);
      if (rec?.type === "text" && typeof rec.text === "string") {
        const inner = tryParseJsonRecord(rec.text);
        if (inner) {
          return { ...rec, text: JSON.stringify(compactMediaValue(inner, maxFieldChars, depth + 1)) };
        }
        return {
          ...rec,
          text: rec.text.length > maxFieldChars ? `${rec.text.slice(0, Math.max(1, maxFieldChars - 1))}…` : rec.text,
        };
      }
      return compactMediaValue(item, maxFieldChars, depth + 1);
    });
  }
  const rec = asRecord(value);
  if (!rec) return value;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rec)) {
    if (HUGE_BINARY_MEDIA_KEYS.has(key) && typeof val === "string" && val.length > 512 && !looksLikeShortLocalImagePath(val)) {
      continue;
    }
    if ((key === "Arguments" || key === "arguments") && typeof val === "string") {
      const parsedArgs = tryParseJsonRecord(val);
      if (parsedArgs) {
        out[key] = compactMediaValue(parsedArgs, maxFieldChars, depth + 1);
        continue;
      }
    }
    if (LONG_MEDIA_TEXT_KEYS.has(key) && typeof val === "string") {
      out[key] = val.length > maxFieldChars
        ? `${val.slice(0, Math.max(1, maxFieldChars - 1))}…`
        : val;
      continue;
    }
    if (typeof val === "string" && val.length > Math.max(maxFieldChars, 512) && !PRESERVED_MEDIA_META_KEYS.has(key)) {
      out[key] = `${val.slice(0, Math.max(1, maxFieldChars - 1))}…`;
      continue;
    }
    if (val && typeof val === "object") {
      out[key] = compactMediaValue(val, maxFieldChars, depth + 1);
      continue;
    }
    out[key] = val;
  }
  return out;
}

function buildMinimalMediaJsonFallback(rec: Record<string, unknown>, maxPromptChars = 80): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rec)) {
    if (key === "Arguments" || key === "arguments") {
      const argsRec = tryParseJsonRecord(val);
      if (argsRec) out[key] = buildMinimalMediaJsonFallback(argsRec, maxPromptChars);
      continue;
    }
    if (PRESERVED_MEDIA_META_KEYS.has(key)) {
      out[key] = val;
      continue;
    }
    if (LONG_MEDIA_TEXT_KEYS.has(key) && typeof val === "string") {
      out[key] = val.length > maxPromptChars ? `${val.slice(0, Math.max(1, maxPromptChars - 1))}…` : val;
    }
  }
  return out;
}

/**
 * Bounds a tool's input or output string while keeping media-tool JSON valid and
 * preserving all model/spec/cost/artifact metadata keys intact.
 */
export function boundMediaAwareToolPayload(
  toolName: string,
  rawText: string,
  defaultMaxBytes: number,
  mediaMaxBytes = MEDIA_TOOL_MAX_PAYLOAD_BYTES,
): string {
  if (!rawText) return rawText;
  if (!isMediaToolName(toolName, rawText)) {
    return sliceUtf8Bytes(rawText, defaultMaxBytes);
  }
  if (utf8ByteLength(rawText) <= mediaMaxBytes) {
    return rawText;
  }
  const parsed = tryParseJsonRecord(rawText);
  if (parsed) {
    const budgets = [
      Math.min(12_000, Math.max(200, Math.floor(mediaMaxBytes / 4))),
      4_000,
      1_200,
      600,
      240,
      120,
      48,
    ];
    for (const maxFieldChars of budgets) {
      const compacted = compactMediaValue(parsed, maxFieldChars, 0);
      const serialized = JSON.stringify(compacted);
      if (utf8ByteLength(serialized) <= mediaMaxBytes) {
        return serialized;
      }
    }
    const minimal = JSON.stringify(buildMinimalMediaJsonFallback(parsed, 80));
    if (utf8ByteLength(minimal) <= mediaMaxBytes) {
      return minimal;
    }
    return JSON.stringify(buildMinimalMediaJsonFallback(parsed, 0));
  }
  return sliceUtf8Bytes(rawText, mediaMaxBytes);
}

/**
 * Produces a compact structured preview of a media tool execution for paged history
 * first paint, marking `outputDeferred: true` whenever full input/output was trimmed.
 */
export function compactMediaToolForPagePreview<T extends { name: string; input?: string; output?: string; outputDeferred?: true }>(
  tool: T,
): T {
  let trimmed = false;
  let input = tool.input;
  if (typeof input === "string" && input.length > 0) {
    const compacted = boundMediaAwareToolPayload(tool.name, input, MEDIA_TOOL_PAGE_PREVIEW_INPUT_BYTES, MEDIA_TOOL_PAGE_PREVIEW_INPUT_BYTES);
    if (compacted !== input) {
      trimmed = true;
      input = compacted;
    }
  }
  let output = tool.output;
  if (typeof output === "string" && output.length > 0) {
    const compacted = boundMediaAwareToolPayload(tool.name, output, MEDIA_TOOL_PAGE_PREVIEW_OUTPUT_BYTES, MEDIA_TOOL_PAGE_PREVIEW_OUTPUT_BYTES);
    if (compacted !== output) {
      trimmed = true;
      output = compacted;
    }
  }
  return {
    ...tool,
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(trimmed || tool.outputDeferred ? { outputDeferred: true as const } : {}),
  };
}

const TRANSIENT_POLL_ERROR_RE = /\b(?:HTTP\s*(?:408|429|500|502|503|504)|media_busy|media_unavailable|media_poll_network_error|Service Unavailable|Bad Gateway|Gateway Timeout|ECONNRESET|ETIMEDOUT|fetch failed|timed?\s*out)\b|正忙|暂时无法查询|服务当前不可用/i;

export function isTransientMediaPollErrorText(text?: string): boolean {
  return typeof text === "string" && TRANSIENT_POLL_ERROR_RE.test(text);
}

export function extractStructuredMediaErrorMessage(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return undefined;
  const parsed = tryParseJsonRecord(trimmed);
  if (!parsed) return undefined;
  const unwrapped = unwrapMediaOutput(parsed) ?? parsed;
  const err = readString(unwrapped, "error", "message");
  if (err && (unwrapped.ok === false || typeof unwrapped.status === "string" || typeof unwrapped.jobId === "string" || typeof unwrapped.errorCode === "string")) {
    return err;
  }
  return undefined;
}

export function classifyMediaStepOutcome(
  status: "running" | "completed" | "failed",
  meta?: Pick<MediaStepMetadata, "provider" | "kind" | "jobStatus" | "isJobPoll" | "artifact">,
  errorText?: string,
): MediaStepOutcome {
  const js = typeof meta?.jobStatus === "string" ? meta.jobStatus.trim().toLowerCase() : "";
  if (js === "poll_unavailable") return "poll_unavailable";
  if (js === "auth_required") return "auth_required";
  if (js === "download_expired") return "download_expired";
  if (js === "not_found") return "not_found";
  if (js === "failed" || js === "expired" || js === "cancelled" || js === "canceled" || js === "declined" || js === "error") {
    return "failed";
  }
  if (status === "failed") {
    if (meta?.isJobPoll && !js && isTransientMediaPollErrorText(errorText)) {
      return "poll_unavailable";
    }
    return "failed";
  }
  if (status === "running") return "running";
  if (js === "queued" || js === "pending" || js === "in_progress" || js === "processing" || js === "running") {
    return "queued";
  }
  if (meta?.isJobPoll && !meta?.artifact && js !== "completed" && js !== "succeeded") {
    return "queued";
  }
  // Async Keyline video/music submissions must never be counted as delivered without a completed receipt or artifact.
  if (
    meta?.provider === "keyline"
    && (meta.kind === "video" || meta.kind === "music")
    && !meta.artifact
    && js !== "completed"
    && js !== "succeeded"
  ) {
    return "queued";
  }
  return "delivered";
}

export function canonicalOfficialMediaToolName(
  rawName: string,
  rawInput?: Record<string, unknown>,
): string | undefined {
  const lower = rawName.trim().toLowerCase();
  if (Object.hasOwn(KEYLINE_MEDIA_TOOL_MAP, lower)) return lower;
  const mcpMatch = /^(?:mcp__keyline(?:-[0-9a-f]{8})?__|mcp_keyline_)([a-z0-9_]+)$/.exec(lower);
  if (mcpMatch && Object.hasOwn(KEYLINE_MEDIA_TOOL_MAP, mcpMatch[1]!)) return mcpMatch[1]!;
  if (lower === "call_mcp_tool" && rawInput) {
    const server = readString(rawInput, "ServerName", "server")?.toLowerCase();
    const tool = readString(rawInput, "ToolName", "tool")?.toLowerCase();
    if (server === "keyline" && tool && Object.hasOwn(KEYLINE_MEDIA_TOOL_MAP, tool)) {
      return tool;
    }
  }
  return undefined;
}

export interface MediaToolStepPresentation {
  title: string;
  subtitle?: string;
  meta: MediaStepMetadata;
}

function resolveJobActionLabel(
  kind: MediaStepCategory,
  status: "running" | "completed" | "failed",
  hasArtifact: boolean,
  tr: MediaTextTranslator,
): { actionLabel: string; runningLabel: string } {
  if (kind === "video") {
    return hasArtifact && status === "completed"
      ? { actionLabel: tr("获取视频成品", "Fetch video"), runningLabel: tr("正在生成视频", "Generating video") }
      : { actionLabel: tr("查询视频进度", "Check video job"), runningLabel: tr("正在查询视频进度", "Checking video job") };
  }
  if (kind === "music") {
    return hasArtifact && status === "completed"
      ? { actionLabel: tr("获取音乐成品", "Fetch music"), runningLabel: tr("正在生成音乐", "Generating music") }
      : { actionLabel: tr("查询音乐进度", "Check music job"), runningLabel: tr("正在查询音乐进度", "Checking music job") };
  }
  return { actionLabel: tr("查询媒体进度", "Check media job"), runningLabel: tr("正在查询媒体进度", "Checking media job") };
}

export function parseMediaToolStep(
  rawName: string,
  rawInput?: Record<string, unknown> | string,
  rawOutput?: Record<string, unknown> | string,
  status: "running" | "completed" | "failed" = "completed",
  tr: MediaTextTranslator = defaultMediaTranslator,
  fallbackLabel?: string,
  nativeEngineLabel?: string,
): MediaToolStepPresentation | undefined {
  const inputRecord = parseOrSalvageMediaRecord(rawInput);
  const outputRecord = parseOrSalvageMediaRecord(rawOutput);
  const input = unwrapMediaInput(inputRecord);
  const output = unwrapMediaOutput(outputRecord);
  const canonical = canonicalOfficialMediaToolName(rawName, inputRecord);

  if (canonical) {
    const spec = KEYLINE_MEDIA_TOOL_MAP[canonical]!;
    const artifact = extractMediaArtifactRef(output);
    const isJobPoll = canonical === "keyline_get_media_job";

    let kind: MediaStepCategory = spec.kind;
    if (isJobPoll) {
      const jobKind = readString(output, "mediaKind") ?? readString(input, "mediaKind") ?? artifact?.mediaProvenance?.kind;
      const mime = readString(output, "contentType") ?? artifact?.mimeType;
      if (jobKind === "music" || mime?.startsWith("audio/")) kind = "music";
      else if (jobKind === "video" || mime?.startsWith("video/")) kind = "video";
    }

    const rawArtifactModel = typeof artifact?.mediaProvenance?.model === "string"
      ? artifact.mediaProvenance.model.trim()
      : undefined;
    const rawOutputModel = readString(output, "model");
    const rawInputModel = readString(input, "model");
    const modelId = [rawArtifactModel, rawOutputModel, rawInputModel].find(
      (candidate) => candidate && !GENERIC_MODEL_PLACEHOLDERS.has(candidate.toLowerCase()),
    );
    const artifactModelLabel = typeof artifact?.mediaProvenance?.modelLabel === "string"
      ? artifact.mediaProvenance.modelLabel.trim()
      : "";
    const modelLabel = artifactModelLabel
      || (modelId ? formatMediaModelLabel(modelId) : undefined);
    const modelBadge = modelLabel ? `Keyline · ${modelLabel}` : "Keyline";
    const badgeProvider = modelLabel ? "Keyline" : undefined;
    const providerLabel = modelLabel
      ? tr(`由 Keyline 提供的 ${modelLabel}`, `${modelLabel} via Keyline`)
      : tr("由 Keyline 提供", "Provided by Keyline");

    const promptText = kind === "speech"
      ? readString(input, "text")
      : readString(input, "prompt");
    const promptLabel = kind === "speech"
      ? tr("朗读文本", "Script")
      : tr("提示词", "Prompt");

    const secondaryText = kind === "music"
      ? readString(input, "lyrics")
      : kind === "speech"
        ? readString(input, "instructions")
        : undefined;
    const secondaryLabel = kind === "music" && secondaryText
      ? tr("歌词", "Lyrics")
      : kind === "speech" && secondaryText
        ? tr("风格说明", "Style")
        : undefined;

    const subject = cleanMediaSubject(promptText, 42);

    const jobActions = isJobPoll ? resolveJobActionLabel(kind, status, Boolean(artifact), tr) : undefined;
    const actionLabel = jobActions ? jobActions.actionLabel : tr(spec.zhAction, spec.enAction);
    const title = subject ? `${actionLabel} · ${subject}` : actionLabel;

    const specs: string[] = [];
    const outputSize = formatMediaSizeSpec(readString(output, "size"));
    const inputSize = formatMediaSizeSpec(readString(input, "size"));
    const aspectRatio = readString(output, "aspectRatio") ?? readString(input, "aspectRatio");
    const resolution = readString(output, "resolution") ?? readString(input, "resolution");
    const quality = readString(input, "quality");
    const background = readString(input, "background");
    const voice = readString(input, "voice");
    const speed = typeof input?.speed === "number" && Number.isFinite(input.speed) && input.speed !== 1
      ? `${input.speed}x`
      : undefined;
    const duration = formatMediaDurationSpec(
      typeof output?.durationSec === "number" ? output.durationSec : (typeof input?.durationSec === "number" ? input.durationSec : undefined),
      typeof output?.durationMs === "number" ? output.durationMs : undefined,
    );
    const charCount = typeof output?.charCount === "number" && output.charCount > 0
      ? tr(`${output.charCount} 字`, `${output.charCount} chars`)
      : undefined;
    const mimeBadge = formatMimeBadge(readString(output, "contentType") ?? artifact?.mimeType ?? readString(input, "outputFormat"));

    if (kind === "image") {
      pushUniqueSpec(specs, outputSize ?? inputSize);
      if (!outputSize && !inputSize) {
        pushUniqueSpec(specs, aspectRatio);
        pushUniqueSpec(specs, resolution);
      }
      if (quality && quality !== "auto") pushUniqueSpec(specs, quality);
      if (background === "transparent") pushUniqueSpec(specs, tr("透明背景", "Transparent"));
      pushUniqueSpec(specs, mimeBadge);
    } else if (kind === "video") {
      pushUniqueSpec(specs, aspectRatio);
      pushUniqueSpec(specs, resolution);
      pushUniqueSpec(specs, duration);
    } else if (kind === "music") {
      if (input?.instrumental === true) pushUniqueSpec(specs, tr("纯音乐", "Instrumental"));
      else if (secondaryText) pushUniqueSpec(specs, tr("含人声", "Vocal"));
      pushUniqueSpec(specs, duration);
      pushUniqueSpec(specs, mimeBadge);
    } else if (kind === "speech") {
      pushUniqueSpec(specs, voice);
      pushUniqueSpec(specs, speed);
      pushUniqueSpec(specs, duration);
      if (!duration) pushUniqueSpec(specs, charCount);
      pushUniqueSpec(specs, mimeBadge);
    } else {
      pushUniqueSpec(specs, duration);
    }

    const usage = asRecord(output?.usage);
    const chargedTokens = typeof usage?.chargedTokens === "number" ? usage.chargedTokens : undefined;
    const costCny = typeof usage?.costCny === "number" ? usage.costCny : artifact?.mediaProvenance?.costCny;
    const costLabel = status === "completed" ? formatMediaCostCny(costCny, chargedTokens) : undefined;
    const jobId = readString(output, "jobId") ?? readString(input, "jobId");
    const jobStatus = readString(output, "status");
    const warning = readString(output, "warning");

    const subtitleParts: string[] = [];
    if (costLabel) subtitleParts.push(costLabel);
    for (const s of specs.slice(0, 3)) subtitleParts.push(s);

    const meta: MediaStepMetadata = {
      provider: "keyline",
      kind,
      actionLabel,
      ...(subject ? { subject } : {}),
      ...(modelId ? { modelId } : {}),
      ...(modelLabel ? { modelLabel } : {}),
      modelBadge,
      ...(badgeProvider ? { badgeProvider } : {}),
      providerLabel,
      specs,
      ...(costLabel ? { costLabel } : {}),
      ...(promptText ? { promptText, promptLabel } : {}),
      ...(secondaryText && secondaryLabel ? { secondaryText, secondaryLabel } : {}),
      ...(jobId ? { jobId } : {}),
      ...(jobStatus ? { jobStatus } : {}),
      ...(isJobPoll ? { isJobPoll: true } : {}),
      ...(warning ? { warning } : {}),
      ...(artifact ? { artifact } : {}),
    };

    return {
      title,
      ...(subtitleParts.length > 0 ? { subtitle: subtitleParts.join(" · ") } : {}),
      meta,
    };
  }

  // Native external engine media tools (Antigravity image-generator / Nano Banana, Codex image_generation, etc.)
  const lower = rawName.trim().toLowerCase();
  const subagentType = readString(input, "TypeName", "typeName")?.toLowerCase();
  const hasAgySubagentSchema = Boolean(readString(input, "TypeName", "Role", "Prompt"));
  const isAgyImageSubagent =
    lower === "image-generator"
    || ((lower === "invoke_subagent" || lower === "subagent")
      && (subagentType === "image-generator" || subagentType === "image_generator"))
    || (lower === "image_generator" && hasAgySubagentSchema);
  const isCodexImageGen = lower === "image_generation" || lower === "image_generation_call";
  const isGenericNativeImageGen = lower === "generate_image" || lower === "create_image" || lower === "image_generator";

  if (!isAgyImageSubagent && !isCodexImageGen && !isGenericNativeImageGen) {
    return undefined;
  }

  const promptText = readString(input, "Prompt", "prompt", "brief", "description")
    ?? readString(output, "revised_prompt", "revisedPrompt", "prompt");
  const cleanFallbackLabel = typeof fallbackLabel === "string" ? fallbackLabel.trim() : "";
  const roleTitle = isAgyImageSubagent
    ? (readString(input, "Role", "role") ?? (cleanFallbackLabel && !/^(?:invoke_subagent|image[-_]generator)$/i.test(cleanFallbackLabel) ? cleanFallbackLabel : undefined))
    : undefined;
  const subject = cleanMediaSubject(roleTitle ?? promptText, 46);

  const rawModel = readString(output, "model") ?? readString(input, "Model", "model");
  const usableModel = rawModel && !GENERIC_MODEL_PLACEHOLDERS.has(rawModel.toLowerCase()) ? rawModel : undefined;
  const defaultModel = isAgyImageSubagent
    ? "Nano Banana"
    : isCodexImageGen
      ? "GPT Image"
      : undefined;
  const modelLabel = usableModel ? formatMediaModelLabel(usableModel) : defaultModel;
  const cleanNativeEngine = typeof nativeEngineLabel === "string" && nativeEngineLabel.trim()
    && !/^keyline(?:\s+ai)?$/i.test(nativeEngineLabel.trim())
    ? nativeEngineLabel.trim()
    : undefined;
  const engineLabel = isAgyImageSubagent
    ? (cleanNativeEngine ?? "Antigravity")
    : isCodexImageGen
      ? (cleanNativeEngine ?? "Codex")
      : cleanNativeEngine;
  const badgeProvider = engineLabel;
  const nativeModelDisplay = modelLabel ?? tr("原生生图", "Native Image");
  const modelBadge = badgeProvider ? `${badgeProvider} · ${nativeModelDisplay}` : nativeModelDisplay;
  const providerLabel = badgeProvider
    ? (modelLabel
      ? tr(`由 ${badgeProvider} 原生 ${modelLabel} 生成`, `Generated natively with ${modelLabel} via ${badgeProvider}`)
      : tr(`由 ${badgeProvider} 原生能力生成`, `Generated natively by ${badgeProvider}`))
    : (modelLabel
      ? tr(`由引擎原生 ${modelLabel} 生成`, `Generated natively with ${modelLabel}`)
      : tr("由引擎原生能力生成", "Generated natively by engine"));

  const actionLabel = tr("生成图片", "Generate image");
  const title = subject ? `${actionLabel} · ${subject}` : actionLabel;

  const specs: string[] = [];
  pushUniqueSpec(specs, formatMediaSizeSpec(readString(output, "size") ?? readString(input, "size")));
  const aspectRatio = readString(input, "aspectRatio", "aspect_ratio");
  const resolution = readString(input, "resolution");
  const quality = readString(output, "quality") ?? readString(input, "quality");
  const background = readString(output, "background") ?? readString(input, "background");
  if (specs.length === 0) {
    pushUniqueSpec(specs, aspectRatio);
    pushUniqueSpec(specs, resolution);
  }
  if (quality && quality !== "auto") pushUniqueSpec(specs, quality);
  if (background === "transparent") pushUniqueSpec(specs, tr("透明背景", "Transparent"));
  pushUniqueSpec(specs, formatMimeBadge(
    readString(output, "output_format", "outputFormat", "contentType")
    ?? readString(input, "output_format", "outputFormat"),
  ));

  const warning = readString(output, "warning");
  const artifact = extractMediaArtifactRef(output);
  const meta: MediaStepMetadata = {
    provider: "native",
    kind: "image",
    actionLabel,
    ...(subject ? { subject } : {}),
    ...(usableModel ? { modelId: usableModel } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    modelBadge,
    ...(badgeProvider ? { badgeProvider } : {}),
    providerLabel,
    specs,
    ...(promptText ? { promptText, promptLabel: tr("提示词", "Prompt") } : {}),
    ...(warning ? { warning } : {}),
    ...(artifact ? { artifact } : {}),
  };

  return {
    title,
    ...(specs.length > 0 ? { subtitle: specs.slice(0, 3).join(" · ") } : {}),
    meta,
  };
}

export function formatMediaToolStepLabel(
  rawName: string,
  input?: Record<string, unknown>,
  output?: Record<string, unknown>,
  status: "running" | "completed" | "failed" = "completed",
  tr: MediaTextTranslator = defaultMediaTranslator,
  nativeEngineLabel?: string,
): MediaToolStepPresentation | undefined {
  return parseMediaToolStep(rawName, input, output, status, tr, undefined, nativeEngineLabel);
}
