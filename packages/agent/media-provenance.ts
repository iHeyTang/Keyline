export type OfficialMediaKind = "image" | "video" | "music" | "speech";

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
  "gpt-image-2.6": "GPT Image 2.6",
  "nano-banana-3": "Nano Banana 3",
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
  trae: "TRAE",
  opencode: "OpenCode",
  hermes: "Hermes",
  openclaw: "OpenClaw",
  grok: "Grok Build",
  copilot: "Copilot",
  dsh: "DSH",
  kiro: "Kiro",
  goose: "Goose",
  cline: "Cline",
  auggie: "Auggie",
  droid: "Droid",
  amp: "Amp",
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
  const custom = displayName?.trim();
  if (custom) return custom;
  const clean = modelId.trim();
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
  tr: MediaTextTranslator = defaultMediaTranslator,
): string | undefined {
  if (!provenance || provenance.provider !== "keyline") return undefined;
  const modelText = formatMediaModelLabel(provenance.model, provenance.modelLabel);
  return modelText
    ? tr(`Keyline 官方 · ${modelText}`, `Keyline · ${modelText}`)
    : tr("Keyline 官方", "Keyline");
}

export function formatArtifactProvenanceTooltip(
  provenance: ArtifactMediaProvenance | undefined,
  tr: MediaTextTranslator = defaultMediaTranslator,
): string | undefined {
  if (!provenance || provenance.provider !== "keyline") return undefined;
  const parts: string[] = [
    tr("由 Keyline 官方媒体服务生成", "Generated by Keyline Official Media"),
  ];
  const modelText = formatMediaModelLabel(provenance.model, provenance.modelLabel);
  if (modelText) parts.push(tr(`模型：${modelText}`, `Model: ${modelText}`));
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
 * - Built-in Keyline AI: directly uses official Keyline media tools.
 * - External MCP-capable CLI / ACP engines (Codex, Claude Code, Antigravity, Kimi, etc.):
 *   preserve each engine's own native/default behavior unless the user explicitly names a
 *   model from Keyline's catalog (or requests Keyline official media), OR the engine itself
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
      "【Keyline 官方多媒体能力】",
      ...modelLines,
      "- 按用户需求直接调用对应工具（异步视频/音乐可用 `keyline_get_media_job` 查单）。保留用户点名的模型和规格；若点名模型未启用，告知可用清单由用户确认，不要静默替换。交付时用一句话说明所用模型。",
    ].join("\n");
  }

  if (opts.compact) {
    return [
      "【Keyline 官方多媒体目录（按需调用）】",
      ...modelLines,
      "- 默认优先使用当前引擎自身能力；仅在用户明确点名上述模型/Keyline 官方媒体，或当前引擎本身无对应品类生成能力时，才调用对应 `keyline_generate_*` 工具。点名未启用模型时告知清单勿静默替换；交付媒体成品时一句话标明实际来源与模型。",
    ].join("\n");
  }

  return [
    "【Keyline 官方多媒体能力（共享账号额度）】",
    ...modelLines,
    "- 默认尊重引擎自身能力：用户未指定模型时，优先按当前引擎自带或默认方式完成，不擅自改走 Keyline 付费媒体。",
    "- 点名即直达：当用户明确提到上述模型名称/别名（或要求使用 Keyline 官方生成）时，直接调用对应的 `keyline_generate_*` 工具并传入准确 `model`；若用户点名的模型不在上述已启用目录中，如实告知可用清单请用户确认，不要静默替换。",
    "- 无原生能力时补位：若当前引擎自身完全不具备该品类生成能力（例如无原生视频或音乐生成），可直接调用对应的 Keyline 官方工具补位。",
    "- 交付标明来源：返回图片、视频、音乐或语音成品时，在回复中用一句话写明实际使用的来源与模型（如「已通过 Keyline 官方豆包 TTS 3.0 生成」或「已通过引擎默认方式生成」），便于用户区分。",
  ].join("\n");
}

const OFFICIAL_MEDIA_TOOL_MAP: Record<string, { kind: OfficialMediaKind | "job"; zhAction: string; enAction: string }> = {
  keyline_generate_image: { kind: "image", zhAction: "Keyline 官方生图", enAction: "Keyline Image" },
  keyline_generate_video: { kind: "video", zhAction: "Keyline 官方视频", enAction: "Keyline Video" },
  keyline_generate_music: { kind: "music", zhAction: "Keyline 官方音乐", enAction: "Keyline Music" },
  keyline_generate_speech: { kind: "speech", zhAction: "Keyline 官方语音", enAction: "Keyline Speech" },
  keyline_get_media_job: { kind: "job", zhAction: "Keyline 媒体进度", enAction: "Keyline Media Job" },
};

export function canonicalOfficialMediaToolName(rawName: string): string | undefined {
  const lower = rawName.trim().toLowerCase();
  if (Object.hasOwn(OFFICIAL_MEDIA_TOOL_MAP, lower)) return lower;
  const mcpMatch = /^(?:mcp__keyline__|mcp_keyline_)([a-z0-9_]+)$/.exec(lower);
  if (mcpMatch && Object.hasOwn(OFFICIAL_MEDIA_TOOL_MAP, mcpMatch[1]!)) return mcpMatch[1]!;
  return undefined;
}

export interface MediaToolStepPresentation {
  title: string;
  subtitle?: string;
}

export function formatMediaToolStepLabel(
  rawName: string,
  input?: Record<string, unknown>,
  output?: Record<string, unknown>,
  status: "running" | "completed" | "failed" = "completed",
  tr: MediaTextTranslator = defaultMediaTranslator,
): MediaToolStepPresentation | undefined {
  const canonical = canonicalOfficialMediaToolName(rawName);
  if (!canonical) return undefined;
  const meta = OFFICIAL_MEDIA_TOOL_MAP[canonical]!;

  // Resolve model name from output (actual settled model) first, then input (requested model)
  const rawModel = typeof output?.model === "string" && output.model.trim()
    ? output.model.trim()
    : (typeof input?.model === "string" && input.model.trim() ? input.model.trim() : undefined);
  const modelLabel = rawModel ? formatMediaModelLabel(rawModel) : undefined;

  let baseLabel = tr(meta.zhAction, meta.enAction);
  if (canonical === "keyline_get_media_job") {
    const jobKind = output?.mediaKind ?? input?.mediaKind;
    if (jobKind === "music") baseLabel = tr("Keyline 官方音乐", "Keyline Music");
    else if (jobKind === "video") baseLabel = tr("Keyline 官方视频", "Keyline Video");
  }
  const core = modelLabel ? `${baseLabel} · ${modelLabel}` : baseLabel;

  let title = core;
  if (status === "running") {
    title = tr(`正在调用 ${core}`, `Running ${core}`);
  } else if (status === "failed") {
    title = tr(`${core} 失败`, `${core} failed`);
  }

  const subtitleParts: string[] = [];
  if (status === "completed") {
    const usage = output?.usage && typeof output.usage === "object" && !Array.isArray(output.usage)
      ? output.usage as Record<string, unknown>
      : undefined;
    const chargedTokens = typeof usage?.chargedTokens === "number" ? usage.chargedTokens : undefined;
    const costCny = typeof usage?.costCny === "number" ? usage.costCny : undefined;
    const costLabel = formatMediaCostCny(costCny, chargedTokens);
    if (costLabel) subtitleParts.push(costLabel);
    if (typeof output?.size === "string" && output.size.trim()) subtitleParts.push(output.size.trim());
    if (typeof output?.durationSec === "number" && output.durationSec > 0) subtitleParts.push(`${output.durationSec}s`);
  }
  return {
    title,
    ...(subtitleParts.length > 0 ? { subtitle: subtitleParts.join(" · ") } : {}),
  };
}
