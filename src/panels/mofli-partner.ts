import {
  PetRegistry,
  type Activity,
  type Frame,
  type Mood,
  type PetConfig,
  type Skin,
} from "@mofli/core";
import {
  beanSkin,
  bloubSkin,
  createMonochromePetConfig,
  doughSkin,
  generateMonochromePetConfig,
  grovePack,
  monochromePresets,
  parts as groveParts,
  stoneSkin,
} from "@mofli/grove";
import {
  BODY_MATERIALS,
  bloubStates,
  colorOptions,
  shapeOptions,
  type BodyMaterial,
} from "@mofli/grove/rigs/bloub";
import type { AgentMofliConfig, AgentProfile, Run } from "../../packages/agent/protocol.ts";
import { buildRunExecutionTrace, type ExecutionStep } from "../../packages/agent/execution-trace.ts";
import {
  TACTILE_MATERIALS,
  VIBRANT_COLOR_IDS,
  compilePartnerAppearance,
  describePartnerAppearance,
  designDistinctPartnerAppearance,
  extractMofliPaletteUsage,
  type PartnerAppearanceSummary,
  type PartnerPaletteUsage,
} from "../../packages/agent/mofli-appearance.ts";
import type { CliLogEntry } from "./PaperclipViews";

export {
  compilePartnerAppearance,
  describePartnerAppearance,
  designDistinctPartnerAppearance,
  extractMofliPaletteUsage,
  type PartnerAppearanceSummary,
  type PartnerPaletteUsage,
};

/* --------------------------------------------------------------------------
   Singleton Mofli Registry & Static Frame Cache
   -------------------------------------------------------------------------- */

let cachedRegistry: PetRegistry | null = null;

export function getMofliRegistry(): PetRegistry {
  if (!cachedRegistry) {
    cachedRegistry = new PetRegistry().registerPacks(grovePack);
  }
  return cachedRegistry;
}

const STATIC_FRAME_CACHE_LIMIT = 128;
const staticFrameCache = new Map<string, Frame>();
const CONFIG_KEY_WEAK_CACHE = new WeakMap<object, string>();
const RESOLVED_CONFIG_WEAK_CACHE = new WeakMap<object, PetConfig>();
const RESOLVED_CONFIG_KEY_CACHE_LIMIT = 128;
const resolvedConfigKeyCache = new Map<string, PetConfig>();
const FALLBACK_PARTNER_CONFIG_CACHE_LIMIT = 128;
const fallbackPartnerConfigCache = new Map<string, PetConfig>();

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V, limit: number) {
  cache.set(key, value);
  if (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function mofliConfigKey(config: PetConfig | AgentMofliConfig): string {
  const cached = CONFIG_KEY_WEAK_CACHE.get(config as object);
  if (cached !== undefined) return cached;
  const key = JSON.stringify({
    skin: config.skin,
    rigConfig: config.rigConfig,
    attachments: config.attachments,
  });
  CONFIG_KEY_WEAK_CACHE.set(config as object, key);
  return key;
}

export function normalizeStaticMofliConfig(config: PetConfig | AgentMofliConfig): PetConfig {
  const cloned = structuredClone(config) as PetConfig;
  cloned.pose = { state: 0, expression: -1 };
  return cloned;
}

/**
 * Samples a single neutral static Frame (reducedMotion = true) and memoizes it
 * so dozens of small avatars across sidebar rows and chat messages do zero redundant work.
 */
export function sampleMofliStaticFrame(config: PetConfig | AgentMofliConfig): Frame {
  const key = mofliConfigKey(config);
  const existing = staticFrameCache.get(key);
  if (existing) {
    // Refresh LRU order
    staticFrameCache.delete(key);
    staticFrameCache.set(key, existing);
    return existing;
  }
  const normalized = normalizeStaticMofliConfig(config);
  const created = getMofliRegistry().create(normalized);
  const frame = created.sample(0, true);
  staticFrameCache.set(key, frame);
  if (staticFrameCache.size > STATIC_FRAME_CACHE_LIMIT) {
    const oldest = staticFrameCache.keys().next().value;
    if (oldest !== undefined) staticFrameCache.delete(oldest);
  }
  return frame;
}

/* --------------------------------------------------------------------------
   Catalog Metadata (Chinese Display Labels for Keyline Partner Settings)
   -------------------------------------------------------------------------- */

export interface MofliSkinOption {
  id: string;
  label: string;
  hint: string;
  skin: Skin;
}

export const MOFLI_SKIN_OPTIONS: readonly MofliSkinOption[] = [
  { id: doughSkin.id, label: "棉花糖", hint: "柔和圆润", skin: doughSkin },
  { id: beanSkin.id, label: "豆豆", hint: "轻盈灵动", skin: beanSkin },
  { id: stoneSkin.id, label: "鹅卵石", hint: "沉稳温厚", skin: stoneSkin },
  { id: bloubSkin.id, label: "经典团", hint: "俐落经典", skin: bloubSkin },
];

const SKIN_BY_ID = new Map(MOFLI_SKIN_OPTIONS.map((item) => [item.id, item.skin]));

const SHAPE_LABELS: Record<string, string> = {
  cercle: "圆形",
  galet: "鹅卵石",
  squircle: "圆角方",
  capsule: "胶囊",
  triangle: "三角",
  hexagone: "六边形",
  nuage: "云朵",
  goutte: "水滴",
  "mofli-dough": "棉花糖底",
  "mofli-bean": "豆豆底",
  "mofli-stone": "石子底",
};

export const MOFLI_SHAPE_OPTIONS = shapeOptions.map((item) => ({
  id: item.id,
  index: item.index,
  label: SHAPE_LABELS[item.id] ?? item.name,
}));

const COLOR_LABELS: Record<string, string> = {
  encre: "墨黑",
  brun: "栗棕",
  rouge: "朱红",
  orange: "暖橙",
  ambre: "琥珀",
  vert: "森绿",
  turquoise: "青黛",
  bleu: "钴蓝",
  violet: "紫罗兰",
  rose: "柔粉",
  gris: "雾灰",
  creme: "奶白",
};

export const MOFLI_COLOR_OPTIONS = colorOptions.map((item) => ({
  id: item.id,
  hex: item.hex,
  label: COLOR_LABELS[item.id] ?? item.name,
}));

const MATERIAL_LABELS: Record<BodyMaterial, string> = {
  matte: "哑光",
  fluffy: "毛绒",
  felt: "毛毡",
  velvet: "丝绒",
  clay: "陶泥",
  vinyl: "乙烯",
  ceramic: "陶瓷",
  paper: "纸感",
};

export const MOFLI_MATERIAL_OPTIONS: readonly { id: BodyMaterial; label: string }[] =
  BODY_MATERIALS.map((id) => ({ id, label: MATERIAL_LABELS[id] }));

export const MOFLI_EYE_OPTIONS = [
  { id: "solid", label: "实心眼" },
  { id: "socket", label: "眼眶瞳孔" },
] as const;

export const MOFLI_TEMPERAMENT_OPTIONS = [
  { id: "mellow", label: "柔和" },
  { id: "spry", label: "灵动" },
  { id: "steady", label: "沉稳" },
  { id: "classic", label: "经典" },
] as const;

const PRESET_LABELS: Record<string, string> = {
  gentleman: "绅士",
  scholar: "学者",
  artist: "艺术家",
  cool: "酷客",
  royal: "皇冠",
  sprout: "小芽",
  angel: "光环",
  "dapper-cat": "绅士猫",
  bunny: "兔耳",
  puppy: "垂耳犬",
  wizard: "魔法师",
  dj: "音乐 DJ",
  imp: "小恶魔",
  cherub: "小天使",
  pirate: "海盗",
  chef: "主厨",
  baby: "奶团",
  kitsune: "灵狐",
};

export interface MofliPresetOption {
  id: string;
  label: string;
  config: PetConfig;
}

export const MOFLI_PRESET_OPTIONS: readonly MofliPresetOption[] = monochromePresets.map((preset) => ({
  id: preset.id,
  label: PRESET_LABELS[preset.id] ?? preset.name,
  config: createMonochromePetConfig(preset),
}));

const PRESET_BY_ID = new Map(MOFLI_PRESET_OPTIONS.map((item) => [item.id, item]));

const MOUNT_GROUP_ORDER: readonly { mount: string; label: string }[] = [
  { mount: "head.crown", label: "帽子与头饰" },
  { mount: "head.sides", label: "耳朵与羽翼" },
  { mount: "head.eyes", label: "眼镜与眼罩" },
  { mount: "head.lower.front", label: "围巾与领饰" },
  { mount: "head.forehead", label: "额头饰物" },
  { mount: "head.cheeks", label: "脸颊贴饰" },
  { mount: "head.mouth", label: "嘴部饰品" },
  { mount: "character.orbit", label: "环绕特效" },
];

const ACCESSORY_LABELS: Record<string, string> = {
  hat: "礼帽",
  beret: "贝雷帽",
  crown: "王冠",
  halo: "光环",
  sprout: "发芽",
  "witch-hat": "巫师帽",
  beanie: "毛线帽",
  cap: "鸭舌帽",
  "chef-hat": "厨师帽",
  "straw-hat": "草帽",
  "headband-bow": "蝴蝶发带",
  antenna: "天线",
  "cat-ears": "猫耳",
  "bunny-ears": "兔耳",
  "bear-ears": "熊耳",
  "floppy-ears": "垂耳",
  "fox-ears": "狐耳",
  "devil-horns": "小犄角",
  "angel-wings": "天使翼",
  headphones: "头戴耳机",
  "forehead-star": "额间星",
  "sleep-mask": "睡眠眼罩",
  headband: "运动发带",
  "square-glasses": "方框眼镜",
  "round-glasses": "圆框眼镜",
  sunglasses: "墨镜",
  monocle: "单片眼镜",
  "star-glasses": "星星眼镜",
  "heart-glasses": "爱心眼镜",
  "eye-patch": "单眼罩",
  "cheek-blush": "腮红",
  "band-aid": "创可贴",
  whiskers: "胡须",
  mustache: "八字胡",
  pacifier: "奶嘴",
  "leaf-whistle": "叶笛",
  "face-mask": "口罩",
  bow: "领结",
  necktie: "领带",
  scarf: "围巾",
  "bell-collar": "铃铛项圈",
  "cape-collar": "小披风",
  "pearl-necklace": "珍珠项链",
  "orbit-stars": "星光环绕",
  "music-notes": "音符飘浮",
  "orbit-hearts": "爱心环绕",
};

export interface MofliAccessoryItem {
  id: string;
  label: string;
  mount: string;
}

export interface MofliAccessoryGroup {
  mount: string;
  label: string;
  items: readonly MofliAccessoryItem[];
}

const ACCESSORY_MOUNT_BY_ID = new Map<string, string>();
for (const entry of groveParts) {
  ACCESSORY_MOUNT_BY_ID.set(entry.attachment.id, entry.attachment.mount);
}

export const MOFLI_ACCESSORY_GROUPS: readonly MofliAccessoryGroup[] = MOUNT_GROUP_ORDER
  .map(({ mount, label }) => ({
    mount,
    label,
    items: groveParts
      .filter((entry) => entry.attachment.mount === mount)
      .map((entry) => ({
        id: entry.attachment.id,
        label: ACCESSORY_LABELS[entry.attachment.id] ?? entry.name,
        mount,
      })),
  }))
  .filter((group) => group.items.length > 0);

/* --------------------------------------------------------------------------
   Deterministic Partner Default Resolution
   -------------------------------------------------------------------------- */

export type PartnerIdentityLike = Pick<
  AgentProfile,
  "id" | "name" | "roleTitle" | "description" | "isSecretary" | "avatar"
>;

export function defaultMofliConfigForPartner(
  agent?: Partial<PartnerIdentityLike> | null,
  existingPalette?: readonly PartnerPaletteUsage[],
): PetConfig {
  if (!agent) {
    return designDistinctPartnerAppearance({
      name: "Keyline",
      isSecretary: true,
      existingPalette,
    }).mofli as unknown as PetConfig;
  }
  return designDistinctPartnerAppearance({
    id: agent.id,
    name: agent.name,
    roleTitle: agent.roleTitle,
    description: agent.description,
    isSecretary: agent.isSecretary,
    existingPalette,
  }).mofli as unknown as PetConfig;
}

function resolveCachedMofliCandidate(candidate: AgentMofliConfig | PetConfig): PetConfig | null {
  const byRef = RESOLVED_CONFIG_WEAK_CACHE.get(candidate as object);
  if (byRef) return byRef;
  const sig = mofliConfigKey(candidate);
  const byKey = resolvedConfigKeyCache.get(sig);
  if (byKey) {
    RESOLVED_CONFIG_WEAK_CACHE.set(candidate as object, byKey);
    return byKey;
  }
  try {
    const resolved = getMofliRegistry().resolve(candidate).config;
    RESOLVED_CONFIG_WEAK_CACHE.set(candidate as object, resolved);
    RESOLVED_CONFIG_WEAK_CACHE.set(resolved as object, resolved);
    setBoundedCache(resolvedConfigKeyCache, sig, resolved, RESOLVED_CONFIG_KEY_CACHE_LIMIT);
    return resolved;
  } catch {
    return null;
  }
}

export function resolvePartnerMofliConfig(
  agent?: Partial<PartnerIdentityLike> | null,
  override?: AgentMofliConfig | PetConfig | null,
): PetConfig {
  const candidate = override ?? agent?.avatar?.mofli;
  if (candidate) {
    const resolved = resolveCachedMofliCandidate(candidate);
    if (resolved) return resolved;
  }
  const fallbackKey = agent
    ? `${agent.id ?? ""}\0${agent.name ?? ""}\0${agent.roleTitle ?? ""}\0${agent.description ?? ""}\0${agent.isSecretary ? "1" : "0"}`
    : "__default_secretary__";
  const cachedFallback = fallbackPartnerConfigCache.get(fallbackKey);
  if (cachedFallback) return cachedFallback;
  const designed = defaultMofliConfigForPartner(agent);
  setBoundedCache(fallbackPartnerConfigCache, fallbackKey, designed, FALLBACK_PARTNER_CONFIG_CACHE_LIMIT);
  return designed;
}

export interface DesktopPetSettingsRecord {
  name: string;
  showOnStartup: boolean;
  bubbleNotifications?: boolean;
  size?: number;
  mofli?: AgentMofliConfig | null;
}

export function defaultDesktopPetMofli(): PetConfig {
  const sprout = PRESET_BY_ID.get("sprout") ?? MOFLI_PRESET_OPTIONS[0]!;
  return structuredClone(sprout.config);
}

let cachedDefaultDesktopPetMofli: PetConfig | null = null;

export function resolveDesktopPetMofli(mofli?: AgentMofliConfig | null): PetConfig {
  if (mofli) {
    const resolved = resolveCachedMofliCandidate(mofli);
    if (resolved) return resolved;
  }
  if (!cachedDefaultDesktopPetMofli) {
    cachedDefaultDesktopPetMofli = defaultDesktopPetMofli();
  }
  return cachedDefaultDesktopPetMofli;
}

/* --------------------------------------------------------------------------
   Immutable Customizer Mutators & Studio JSON Import / Export
   -------------------------------------------------------------------------- */

function hexLuminance(hex: string): number {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return 0;
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function finalizeConfig(next: PetConfig): PetConfig {
  next.pose = { state: 0, expression: -1 };
  return getMofliRegistry().resolve(next).config;
}

export function applyMofliSkin(config: PetConfig, skinId: string): PetConfig {
  const template = SKIN_BY_ID.get(skinId);
  if (!template) return config;
  const next = structuredClone(config);
  const prevColors = next.skin.colors;
  const prevMaterial = next.skin.variants?.material;
  const prevEyes = next.skin.variants?.eyes;
  const prevTemperament = next.skin.variants?.temperament;
  next.skin = structuredClone(template);
  if (prevColors?.body) {
    next.skin.colors = {
      ...next.skin.colors,
      body: prevColors.body,
      paper: prevColors.paper ?? next.skin.colors.paper ?? "#f9f9f6",
    };
  }
  next.skin.variants = {
    ...(next.skin.variants ?? {}),
    ...(prevMaterial ? { material: prevMaterial } : {}),
    ...(prevEyes ? { eyes: prevEyes } : {}),
    ...(prevTemperament ? { temperament: prevTemperament } : {}),
  };
  next.rigConfig = { ...(template.rigConfig ?? {}) };
  return finalizeConfig(next);
}

export function applyMofliShape(config: PetConfig, shapeIndex: number): PetConfig {
  const next = structuredClone(config);
  next.rigConfig = { ...next.rigConfig, shape: shapeIndex };
  return finalizeConfig(next);
}

export function applyMofliColor(config: PetConfig, bodyHex: string): PetConfig {
  const next = structuredClone(config);
  const paper = hexLuminance(bodyHex) > 0.72 ? "#1a1b1f" : "#f9f9f6";
  next.skin = {
    ...next.skin,
    colors: { ...next.skin.colors, body: bodyHex, paper },
  };
  return finalizeConfig(next);
}

export function applyMofliMaterial(config: PetConfig, material: BodyMaterial): PetConfig {
  const next = structuredClone(config);
  next.skin = {
    ...next.skin,
    variants: { ...(next.skin.variants ?? {}), material },
  };
  return finalizeConfig(next);
}

export function applyMofliEyes(config: PetConfig, eyes: "solid" | "socket"): PetConfig {
  const next = structuredClone(config);
  next.skin = {
    ...next.skin,
    variants: { ...(next.skin.variants ?? {}), eyes },
  };
  return finalizeConfig(next);
}

export function applyMofliTemperament(
  config: PetConfig,
  temperament: "mellow" | "spry" | "steady" | "classic",
): PetConfig {
  const next = structuredClone(config);
  next.skin = {
    ...next.skin,
    variants: { ...(next.skin.variants ?? {}), temperament },
  };
  return finalizeConfig(next);
}

export function toggleMofliAccessory(config: PetConfig, accessoryId: string): PetConfig {
  const mount = ACCESSORY_MOUNT_BY_ID.get(accessoryId);
  if (!mount) return config;
  const next = structuredClone(config);
  const alreadyWorn = next.attachments.some((item) => item.type === accessoryId);
  if (alreadyWorn) {
    next.attachments = next.attachments.filter((item) => item.type !== accessoryId);
    return finalizeConfig(next);
  }
  // Replace any existing accessory occupying the same exclusive mount slot
  next.attachments = next.attachments.filter(
    (item) => ACCESSORY_MOUNT_BY_ID.get(item.type) !== mount,
  );
  next.attachments.push({ id: accessoryId, type: accessoryId, version: 1 });
  return finalizeConfig(next);
}

export function clearMofliAccessorySlot(config: PetConfig, mount: string): PetConfig {
  const next = structuredClone(config);
  next.attachments = next.attachments.filter(
    (item) => ACCESSORY_MOUNT_BY_ID.get(item.type) !== mount,
  );
  return finalizeConfig(next);
}

export function randomizePartnerMofli(current?: PetConfig | null, seed?: number): PetConfig {
  const currentSig = current ? mofliConfigKey(current) : "";
  const currentBody = current?.skin?.colors?.body?.toLowerCase() ?? "";
  const currentMaterial = current?.skin?.variants?.material ?? "";
  const colorPool = [...VIBRANT_COLOR_IDS, "gris", "creme"];
  const materialPool = [...TACTILE_MATERIALS, "matte"] as const;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const nextSeed = seed !== undefined
      ? ((seed + attempt * 2654435761) >>> 0)
      : (Math.floor(Math.random() * 0xffffffff) >>> 0);
    const base = generateMonochromePetConfig({ seed: nextSeed });
    const colorChoices = colorPool.filter((id) => {
      const matched = MOFLI_COLOR_OPTIONS.find((opt) => opt.id === id);
      return !matched || matched.hex.toLowerCase() !== currentBody;
    });
    const pickedColor = (colorChoices.length > 0 ? colorChoices : colorPool)[
      (nextSeed >>> 3) % (colorChoices.length > 0 ? colorChoices.length : colorPool.length)
    ]!;
    const materialChoices = materialPool.filter((m) => m !== currentMaterial);
    const pickedMaterial = (materialChoices.length > 0 ? materialChoices : materialPool)[
      (nextSeed >>> 7) % (materialChoices.length > 0 ? materialChoices.length : materialPool.length)
    ]!;
    const styled = compilePartnerAppearance(
      { color: pickedColor, material: pickedMaterial },
      base,
    ) as unknown as PetConfig;
    if (!currentSig || mofliConfigKey(styled) !== currentSig) {
      return finalizeConfig(styled);
    }
  }
  return finalizeConfig(
    compilePartnerAppearance(
      { color: VIBRANT_COLOR_IDS[0], material: TACTILE_MATERIALS[0] },
      generateMonochromePetConfig(),
    ) as unknown as PetConfig,
  );
}

export function parseMofliStudioJson(
  rawText: string,
): { ok: true; config: PetConfig } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, error: "请粘贴 Mofli Studio 导出的 JSON 配置。" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "JSON 格式有误，请检查括号与引号。" };
  }
  try {
    const resolved = getMofliRegistry().resolve(parsed);
    return { ok: true, config: finalizeConfig(resolved.config) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "未知错误";
    return { ok: false, error: `配置校验未通过：${msg}` };
  }
}

export function exportMofliStudioJson(config: PetConfig): string {
  return JSON.stringify(finalizeConfig(config), null, 2);
}

/* --------------------------------------------------------------------------
   Live AI Companion Choreography (Maps Keyline Run State -> Mofli Actions)
   -------------------------------------------------------------------------- */

export type PartnerCompanionScene =
  | "idle"
  | "loading"
  | "typing"
  | "thinking"
  | "tooling"
  | "responding"
  | "waiting"
  | "completed"
  | "failed"
  | "interrupted";

export interface CompanionSceneSpec {
  scene: PartnerCompanionScene;
  label: string;
  activity: Activity;
  mood: Mood;
  stateIndices: readonly number[];
}

const STATE_INDEX_BY_ID = new Map<string, number>(
  bloubStates.map((s) => [s.id, s.index]),
);

function pickStateIndices(ids: readonly string[]): readonly number[] {
  const out = ids
    .map((id) => STATE_INDEX_BY_ID.get(id))
    .filter((idx): idx is number => typeof idx === "number");
  return out.length > 0 ? out : [0];
}

export const MOFLI_SCENE_CHOREOGRAPHY: Record<PartnerCompanionScene, CompanionSceneSpec> = {
  idle: {
    scene: "idle",
    label: "待机",
    activity: "idle",
    mood: "calm",
    stateIndices: pickStateIndices(["soft-breath", "curious-tilt"]),
  },
  loading: {
    scene: "loading",
    label: "准备中",
    activity: "working",
    mood: "curious",
    stateIndices: pickStateIndices(["boot-pulse", "radar-scan"]),
  },
  typing: {
    scene: "typing",
    label: "聆听中",
    activity: "idle",
    mood: "curious",
    stateIndices: pickStateIndices(["lean-listen", "follow-line", "eager-rock"]),
  },
  thinking: {
    scene: "thinking",
    label: "思考中",
    activity: "working",
    mood: "curious",
    stateIndices: pickStateIndices(["focus-pulse", "idea-rise", "ponder-tilt", "weigh-options"]),
  },
  tooling: {
    scene: "tooling",
    label: "执行中",
    activity: "working",
    mood: "curious",
    stateIndices: pickStateIndices(["work-pump", "inspect-sweep", "turn-crank", "carry-step"]),
  },
  responding: {
    scene: "responding",
    label: "回复中",
    activity: "working",
    mood: "happy",
    stateIndices: pickStateIndices(["idea-rise", "talk-nod", "explain-sway", "confident-bob"]),
  },
  waiting: {
    scene: "waiting",
    label: "等你确认",
    activity: "waiting",
    mood: "curious",
    stateIndices: pickStateIndices(["question-peek", "attention-bob", "patient-tilt"]),
  },
  completed: {
    scene: "completed",
    label: "已完成",
    activity: "success",
    mood: "happy",
    stateIndices: pickStateIndices(["victory-hop", "happy-dance", "proud-bow"]),
  },
  failed: {
    scene: "failed",
    label: "出错了",
    activity: "idle",
    mood: "calm",
    stateIndices: pickStateIndices(["startled-recoil", "sorry-bow", "puzzled-shake"]),
  },
  interrupted: {
    scene: "interrupted",
    label: "已暂停",
    activity: "idle",
    mood: "calm",
    stateIndices: pickStateIndices(["sorry-bow", "brake-rock", "settle-down"]),
  },
};

export function resolveSceneChoreography(
  scene: PartnerCompanionScene,
  variantStep = 0,
): { stateIndex: number; activity: Activity; mood: Mood; label: string } {
  const spec = MOFLI_SCENE_CHOREOGRAPHY[scene] ?? MOFLI_SCENE_CHOREOGRAPHY.idle;
  const idx = spec.stateIndices[Math.abs(variantStep) % spec.stateIndices.length] ?? 0;
  return {
    stateIndex: idx,
    activity: spec.activity,
    mood: spec.mood,
    label: spec.label,
  };
}

function isToolExecutionStep(step: ExecutionStep): boolean {
  return (
    step.kind === "command"
    || step.kind === "terminal"
    || step.kind === "file_change"
    || step.kind === "file_read"
    || step.kind === "image_view"
    || step.kind === "web_search"
    || step.kind === "mcp"
    || step.kind === "tool"
  );
}

export function derivePartnerCompanionScene(input: {
  run?: Run | null;
  cliLogs?: CliLogEntry[];
  finalReplyText?: string;
  hasVisibleReply?: boolean;
  pendingApprovalCount?: number;
  sending?: boolean;
  composerHasText?: boolean;
  justCompleted?: boolean;
}): PartnerCompanionScene {
  if ((input.pendingApprovalCount ?? 0) > 0) return "waiting";
  if (input.sending) return "loading";

  const run = input.run;
  if (run?.status === "running") {
    const trace = buildRunExecutionTrace(run, input.cliLogs, input.finalReplyText);
    const activeSteps = trace.steps.filter((step) => step.status === "running");
    if (activeSteps.some(isToolExecutionStep)) {
      return "tooling";
    }
    if (run.tools.some((tool) => tool.status === "running") || run.phase === "tool") {
      return "tooling";
    }
    const hasReply = input.hasVisibleReply ?? Boolean(input.finalReplyText?.trim());
    if (hasReply && activeSteps.length === 0) {
      return "responding";
    }
    return "thinking";
  }

  if (input.justCompleted) return "completed";
  if (run?.status === "failed") return "failed";
  if (run?.status === "stopped" || run?.status === "interrupted") return "interrupted";
  if (input.composerHasText) return "typing";
  return "idle";
}

export const MOFLI_PREVIEW_ACTIONS: readonly {
  scene: PartnerCompanionScene;
  label: string;
}[] = [
  { scene: "idle", label: "待机" },
  { scene: "typing", label: "聆听" },
  { scene: "thinking", label: "思考" },
  { scene: "tooling", label: "干活" },
  { scene: "responding", label: "回复" },
  { scene: "waiting", label: "等待" },
  { scene: "completed", label: "庆祝" },
  { scene: "failed", label: "抱歉" },
];
