import {
  PetRegistry,
  composeAttachments,
  type Activity,
  type Frame,
  type Mood,
  type PetConfig,
  type Skin,
} from "@mofli/core";
import {
  beanSkin,
  bloubSkin,
  characterPresets,
  createCharacterPetConfig,
  doughSkin,
  generateCharacterPetConfig,
  grovePack,
  stoneSkin,
} from "@mofli/grove";
import {
  BODY_MATERIALS,
  HAND_VARIANTS,
  bloubStates,
  colorOptions,
  shapeOptions,
  type BodyMaterial,
  type HandVariant,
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
  resolveMofliConfigWithRegistry,
  stripMofliCustomAttachments,
  type PartnerAppearanceSummary,
  type PartnerPaletteUsage,
} from "../../packages/agent/mofli-appearance.ts";
import type { CliLogEntry } from "./PaperclipViews";
import { tr } from "../shared/i18n.ts";

export {
  compilePartnerAppearance,
  describePartnerAppearance,
  designDistinctPartnerAppearance,
  extractMofliPaletteUsage,
  type PartnerAppearanceSummary,
  type PartnerPaletteUsage,
};

export type MofliConfigValue = PetConfig & {
  customAttachments?: Array<Record<string, unknown>>;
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
const RESOLVED_CONFIG_WEAK_CACHE = new WeakMap<object, MofliConfigValue>();
const RESOLVED_CONFIG_KEY_CACHE_LIMIT = 128;
const resolvedConfigKeyCache = new Map<string, MofliConfigValue>();
const FALLBACK_PARTNER_CONFIG_CACHE_LIMIT = 128;
const fallbackPartnerConfigCache = new Map<string, MofliConfigValue>();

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
  const raw = config as AgentMofliConfig;
  const key = JSON.stringify({
    skin: config.skin,
    rigConfig: config.rigConfig,
    attachments: config.attachments,
    ...(raw.customAttachments?.length ? { customAttachments: raw.customAttachments } : {}),
  });
  CONFIG_KEY_WEAK_CACHE.set(config as object, key);
  return key;
}

export function normalizeStaticMofliConfig(config: PetConfig | AgentMofliConfig): MofliConfigValue {
  const cloned = structuredClone(config) as MofliConfigValue;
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
  const resolved = resolveMofliConfigWithRegistry(getMofliRegistry(), normalized);
  const frame = composeAttachments(resolved.engine.sample(0, true), resolved.instances, 0);
  staticFrameCache.set(key, frame);
  if (staticFrameCache.size > STATIC_FRAME_CACHE_LIMIT) {
    const oldest = staticFrameCache.keys().next().value;
    if (oldest !== undefined) staticFrameCache.delete(oldest);
  }
  return frame;
}

/* --------------------------------------------------------------------------
   Catalog Metadata (Bilingual Display Labels for Keyline Partner Settings)
   -------------------------------------------------------------------------- */

export interface MofliSkinOption {
  id: string;
  label: string;
  hint: string;
  skin: Skin;
}

const SKIN_DEFS: readonly {
  id: string;
  zh: string;
  en: string;
  hintZh: string;
  hintEn: string;
  skin: Skin;
}[] = [
  { id: doughSkin.id, zh: "棉花糖", en: "Marshmallow", hintZh: "柔和圆润", hintEn: "Soft & rounded", skin: doughSkin },
  { id: beanSkin.id, zh: "豆豆", en: "Bean", hintZh: "轻盈灵动", hintEn: "Light & nimble", skin: beanSkin },
  { id: stoneSkin.id, zh: "鹅卵石", en: "Pebble", hintZh: "沉稳温厚", hintEn: "Calm & steady", skin: stoneSkin },
  { id: bloubSkin.id, zh: "经典团", en: "Classic", hintZh: "俐落经典", hintEn: "Clean & classic", skin: bloubSkin },
];

export const MOFLI_SKIN_OPTIONS: readonly MofliSkinOption[] = SKIN_DEFS.map((item) => ({
  id: item.id,
  get label() {
    return tr(item.zh, item.en);
  },
  get hint() {
    return tr(item.hintZh, item.hintEn);
  },
  skin: item.skin,
}));

const SKIN_BY_ID = new Map(MOFLI_SKIN_OPTIONS.map((item) => [item.id, item.skin]));

const SHAPE_LABELS: Record<string, { zh: string; en: string }> = {
  cercle: { zh: "圆形", en: "Circle" },
  galet: { zh: "鹅卵石", en: "Pebble" },
  squircle: { zh: "圆角方", en: "Squircle" },
  capsule: { zh: "胶囊", en: "Capsule" },
  triangle: { zh: "三角", en: "Triangle" },
  hexagone: { zh: "六边形", en: "Hexagon" },
  nuage: { zh: "云朵", en: "Cloud" },
  goutte: { zh: "水滴", en: "Droplet" },
  "mofli-dough": { zh: "棉花糖底", en: "Dough Base" },
  "mofli-bean": { zh: "豆豆底", en: "Bean Base" },
  "mofli-stone": { zh: "石子底", en: "Stone Base" },
};

export const MOFLI_SHAPE_OPTIONS = shapeOptions.map((item) => {
  const pair = SHAPE_LABELS[item.id];
  return {
    id: item.id,
    index: item.index,
    get label() {
      return pair ? tr(pair.zh, pair.en) : item.name;
    },
  };
});

const COLOR_LABELS: Record<string, { zh: string; en: string }> = {
  encre: { zh: "墨黑", en: "Ink Black" },
  brun: { zh: "栗棕", en: "Chestnut" },
  rouge: { zh: "朱红", en: "Vermilion" },
  orange: { zh: "暖橙", en: "Warm Orange" },
  ambre: { zh: "琥珀", en: "Amber" },
  vert: { zh: "森绿", en: "Forest Green" },
  turquoise: { zh: "青黛", en: "Teal" },
  bleu: { zh: "钴蓝", en: "Cobalt Blue" },
  violet: { zh: "紫罗兰", en: "Violet" },
  rose: { zh: "柔粉", en: "Soft Pink" },
  gris: { zh: "雾灰", en: "Mist Gray" },
  creme: { zh: "奶白", en: "Cream White" },
};

export const MOFLI_COLOR_OPTIONS = colorOptions.map((item) => {
  const pair = COLOR_LABELS[item.id];
  return {
    id: item.id,
    hex: item.hex,
    get label() {
      return pair ? tr(pair.zh, pair.en) : item.name;
    },
  };
});

const MATERIAL_LABELS: Record<BodyMaterial, { zh: string; en: string }> = {
  matte: { zh: "哑光", en: "Matte" },
  fluffy: { zh: "毛绒", en: "Fluffy" },
  felt: { zh: "毛毡", en: "Felt" },
  velvet: { zh: "丝绒", en: "Velvet" },
  clay: { zh: "陶泥", en: "Clay" },
  vinyl: { zh: "乙烯", en: "Vinyl" },
  ceramic: { zh: "陶瓷", en: "Ceramic" },
  paper: { zh: "纸感", en: "Paper" },
};

export const MOFLI_MATERIAL_OPTIONS: readonly { id: BodyMaterial; label: string }[] =
  BODY_MATERIALS.map((id) => ({
    id,
    get label() {
      const pair = MATERIAL_LABELS[id];
      return tr(pair.zh, pair.en);
    },
  }));

export const MOFLI_EYE_OPTIONS: readonly { readonly id: "solid" | "socket" | "none"; readonly label: string }[] = [
  { id: "solid", get label() { return tr("实心眼", "Solid"); } },
  { id: "socket", get label() { return tr("眼眶瞳孔", "Pupils"); } },
  { id: "none", get label() { return tr("无原生眼", "None"); } },
];

const HANDS_LABELS: Record<HandVariant, { zh: string; en: string }> = {
  none: { zh: "无小手", en: "None" },
  paws: { zh: "团团手", en: "Paws" },
};

export const MOFLI_HANDS_OPTIONS: readonly { readonly id: HandVariant; readonly label: string }[] =
  HAND_VARIANTS.map((id) => ({
    id,
    get label() {
      const pair = HANDS_LABELS[id];
      return tr(pair.zh, pair.en);
    },
  }));

export const MOFLI_TEMPERAMENT_OPTIONS: readonly {
  readonly id: "mellow" | "spry" | "steady" | "classic";
  readonly label: string;
}[] = [
  { id: "mellow", get label() { return tr("柔和", "Mellow"); } },
  { id: "spry", get label() { return tr("灵动", "Spry"); } },
  { id: "steady", get label() { return tr("沉稳", "Steady"); } },
  { id: "classic", get label() { return tr("经典", "Classic"); } },
];

const PRESET_LABELS: Record<string, { zh: string; en: string }> = {
  "cloud-boba": { zh: "云朵奶茶", en: "Cloud Boba" },
  onigiri: { zh: "饭团", en: "Onigiri" },
  "cozy-toast": { zh: "烤吐司", en: "Cozy Toast" },
  "little-ghost": { zh: "小幽灵", en: "Little Ghost" },
  "cat-mochi": { zh: "猫咪团子", en: "Cat Mochi" },
  "plush-star": { zh: "毛绒星星", en: "Plush Star" },
  gentleman: { zh: "绅士", en: "Gentleman" },
  scholar: { zh: "学者", en: "Scholar" },
  artist: { zh: "艺术家", en: "Artist" },
  cool: { zh: "酷客", en: "Cool" },
  royal: { zh: "皇冠", en: "Royal" },
  sprout: { zh: "小芽", en: "Sprout" },
  angel: { zh: "光环", en: "Halo" },
  "dapper-cat": { zh: "绅士猫", en: "Dapper Cat" },
  bunny: { zh: "兔耳", en: "Bunny" },
  puppy: { zh: "垂耳犬", en: "Puppy" },
  wizard: { zh: "魔法师", en: "Wizard" },
  dj: { zh: "音乐 DJ", en: "DJ" },
  imp: { zh: "小恶魔", en: "Imp" },
  cherub: { zh: "小天使", en: "Cherub" },
  pirate: { zh: "海盗", en: "Pirate" },
  chef: { zh: "主厨", en: "Chef" },
  baby: { zh: "奶团", en: "Baby" },
  kitsune: { zh: "灵狐", en: "Kitsune" },
};

export interface MofliPresetOption {
  id: string;
  label: string;
  config: MofliConfigValue;
}

export const MOFLI_PRESET_OPTIONS: readonly MofliPresetOption[] = characterPresets.map((preset) => {
  const pair = PRESET_LABELS[preset.id];
  return {
    id: preset.id,
    get label() {
      return pair ? tr(pair.zh, pair.en) : preset.name;
    },
    config: createCharacterPetConfig(preset),
  };
});

const PRESET_BY_ID = new Map(MOFLI_PRESET_OPTIONS.map((item) => [item.id, item]));

const MOUNT_GROUP_ORDER: readonly { mount: string; zh: string; en: string }[] = [
  { mount: "head.crown", zh: "帽子与头饰", en: "Hats & Headwear" },
  { mount: "head.sides", zh: "耳朵与羽翼", en: "Ears & Wings" },
  { mount: "head.eyes", zh: "眼镜与眼罩", en: "Glasses & Masks" },
  { mount: "face.eyes", zh: "自定义眼型", en: "Custom Eyes" },
  { mount: "body.pattern", zh: "毛色花纹", en: "Coat Patterns" },
  { mount: "head.lower.front", zh: "围巾与领饰", en: "Scarves & Collars" },
  { mount: "head.forehead", zh: "额头饰物", en: "Forehead" },
  { mount: "head.cheeks", zh: "脸颊贴饰", en: "Cheeks" },
  { mount: "head.mouth", zh: "嘴部饰品", en: "Mouth" },
  { mount: "character.orbit", zh: "环绕与尾饰", en: "Orbit & Tails" },
  { mount: "character.prop", zh: "互动道具", en: "Interactive Props" },
];

const ACCESSORY_LABELS: Record<string, { zh: string; en: string }> = {
  // Coat patterns (body.pattern)
  "belly-patch": { zh: "肚皮贴片", en: "Belly Patch" },
  "calico-coat": { zh: "三花花纹", en: "Calico Coat" },
  "panda-face": { zh: "熊猫斑纹", en: "Panda Face" },
  "tabby-stripes": { zh: "虎斑条纹", en: "Tabby Stripes" },
  "ombre-coat": { zh: "渐变披色", en: "Ombre Coat" },
  // Headwear (head.crown)
  hat: { zh: "礼帽", en: "Top Hat" },
  beret: { zh: "贝雷帽", en: "Beret" },
  crown: { zh: "王冠", en: "Crown" },
  halo: { zh: "光环", en: "Halo" },
  sprout: { zh: "发芽", en: "Sprout" },
  "witch-hat": { zh: "巫师帽", en: "Witch Hat" },
  beanie: { zh: "毛线帽", en: "Beanie" },
  cap: { zh: "鸭舌帽", en: "Cap" },
  "chef-hat": { zh: "厨师帽", en: "Chef Hat" },
  "straw-hat": { zh: "草帽", en: "Straw Hat" },
  "headband-bow": { zh: "蝴蝶发带", en: "Bow Headband" },
  antenna: { zh: "天线", en: "Antenna" },
  "star-halo": { zh: "星光环", en: "Star Halo" },
  "flowing-ribbon": { zh: "飘逸丝带", en: "Flowing Ribbon" },
  "signal-antenna": { zh: "信号天线", en: "Signal Antenna" },
  // Ears & wings (head.sides)
  "cat-ears": { zh: "猫耳", en: "Cat Ears" },
  "bunny-ears": { zh: "兔耳", en: "Bunny Ears" },
  "bear-ears": { zh: "熊耳", en: "Bear Ears" },
  "floppy-ears": { zh: "垂耳", en: "Floppy Ears" },
  "fox-ears": { zh: "狐耳", en: "Fox Ears" },
  "devil-horns": { zh: "小犄角", en: "Devil Horns" },
  "angel-wings": { zh: "天使翼", en: "Angel Wings" },
  headphones: { zh: "头戴耳机", en: "Headphones" },
  // Forehead (head.forehead)
  "forehead-star": { zh: "额间星", en: "Forehead Star" },
  "forehead-crescent": { zh: "额间月", en: "Forehead Crescent" },
  "sleep-mask": { zh: "睡眠眼罩", en: "Sleep Mask" },
  headband: { zh: "运动发带", en: "Headband" },
  // Eyewear (head.eyes)
  "square-glasses": { zh: "方框眼镜", en: "Square Glasses" },
  "round-glasses": { zh: "圆框眼镜", en: "Round Glasses" },
  sunglasses: { zh: "墨镜", en: "Sunglasses" },
  monocle: { zh: "单片眼镜", en: "Monocle" },
  "star-glasses": { zh: "星星眼镜", en: "Star Glasses" },
  "heart-glasses": { zh: "爱心眼镜", en: "Heart Glasses" },
  "eye-patch": { zh: "单眼罩", en: "Eye Patch" },
  // Custom eyes (face.eyes)
  "eyes-sparkle": { zh: "星眸", en: "Sparkle Eyes" },
  "eyes-cat": { zh: "猫眼", en: "Cat Slit Eyes" },
  "eyes-button": { zh: "纽扣眼", en: "Button Eyes" },
  "eyes-star": { zh: "星光眼", en: "Starlight Eyes" },
  "eyes-visor": { zh: "赛博目镜", en: "Cyber Visor" },
  "eyes-kaomoji": { zh: "颜文字眼", en: "Kaomoji Eyes" },
  // Cheeks (head.cheeks)
  "cheek-blush": { zh: "腮红", en: "Blush" },
  "soft-blush": { zh: "柔雾腮红", en: "Soft Blush" },
  "band-aid": { zh: "创可贴", en: "Band-Aid" },
  whiskers: { zh: "胡须", en: "Whiskers" },
  // Mouth (head.mouth)
  mustache: { zh: "八字胡", en: "Mustache" },
  pacifier: { zh: "奶嘴", en: "Pacifier" },
  "leaf-whistle": { zh: "叶笛", en: "Leaf Whistle" },
  "face-mask": { zh: "口罩", en: "Face Mask" },
  // Scarves & collars (head.lower.front)
  bow: { zh: "领结", en: "Bow Tie" },
  necktie: { zh: "领带", en: "Necktie" },
  scarf: { zh: "围巾", en: "Scarf" },
  "bell-collar": { zh: "铃铛项圈", en: "Bell Collar" },
  "cape-collar": { zh: "小披风", en: "Mini Cape" },
  "pearl-necklace": { zh: "珍珠项链", en: "Pearl Necklace" },
  // Orbit & tails (character.orbit)
  "orbit-stars": { zh: "星光环绕", en: "Orbiting Stars" },
  "music-notes": { zh: "音符飘浮", en: "Floating Notes" },
  "orbit-hearts": { zh: "爱心环绕", en: "Orbiting Hearts" },
  "kitsune-tail": { zh: "狐尾", en: "Kitsune Tail" },
  // Interactive props (character.prop)
  "desk-workstation": { zh: "机械键鼠", en: "Mechanical Desk" },
  "desk-laptop": { zh: "迷你笔记本", en: "Mini Laptop" },
  "desk-tablet": { zh: "数位板", en: "Drawing Tablet" },
  "prop-guitar": { zh: "木吉他", en: "Acoustic Guitar" },
  "prop-gamepad": { zh: "复古手柄", en: "Retro Gamepad" },
  "prop-synth": { zh: "迷你合成器", en: "Mini Synth" },
  "prop-book": { zh: "翻开的书", en: "Open Book" },
  "prop-mug": { zh: "热饮杯", en: "Warm Mug" },
  "prop-mic": { zh: "录音麦", en: "Studio Mic" },
  "prop-muyu": { zh: "电子木鱼", en: "Wooden Fish" },
  "prop-camera": { zh: "复古相机", en: "Retro Camera" },
  "prop-boba": { zh: "珍珠奶茶", en: "Bubble Tea" },
  "prop-magic-wand": { zh: "魔法棒", en: "Magic Wand" },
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
const ACCESSORY_NAME_BY_ID = new Map<string, string>();
for (const entry of grovePack.attachments) {
  ACCESSORY_MOUNT_BY_ID.set(entry.attachment.id, entry.attachment.mount);
  ACCESSORY_NAME_BY_ID.set(entry.attachment.id, entry.name);
}

export function getMofliAccessoryLabel(id: string): string {
  const pair = ACCESSORY_LABELS[id];
  if (pair) return tr(pair.zh, pair.en);
  return ACCESSORY_NAME_BY_ID.get(id) ?? id;
}

function resolveAttachmentMount(
  accessoryId: string,
  config?: MofliConfigValue | AgentMofliConfig | null,
): string | undefined {
  const builtin = ACCESSORY_MOUNT_BY_ID.get(accessoryId);
  if (builtin) return builtin;
  const fromRegistry = getMofliRegistry().getAttachment(accessoryId)?.mount;
  if (fromRegistry) return fromRegistry;
  const customList = (config as AgentMofliConfig | null | undefined)?.customAttachments;
  if (Array.isArray(customList)) {
    const custom = customList.find((item) => item && typeof item.id === "string" && item.id === accessoryId);
    if (custom && typeof custom.mount === "string") return custom.mount;
  }
  return undefined;
}

export const MOFLI_ACCESSORY_GROUPS: readonly MofliAccessoryGroup[] = MOUNT_GROUP_ORDER
  .map(({ mount, zh, en }) => ({
    mount,
    get label() {
      return tr(zh, en);
    },
    items: grovePack.attachments
      .filter((entry) => entry.attachment.mount === mount)
      .map((entry) => {
        const pair = ACCESSORY_LABELS[entry.attachment.id];
        return {
          id: entry.attachment.id,
          get label() {
            return pair ? tr(pair.zh, pair.en) : entry.name;
          },
          mount,
        };
      }),
  }))
  .filter((group) => group.items.length > 0);

/* --------------------------------------------------------------------------
   Deterministic Partner Default Resolution
   -------------------------------------------------------------------------- */

export type PartnerIdentityLike = Pick<
  AgentProfile,
  "id" | "name" | "description" | "avatar"
> & {
  roleTitle?: string;
  isSecretary?: boolean;
};

export function defaultMofliConfigForPartner(
  agent?: Partial<PartnerIdentityLike> | null,
  existingPalette?: readonly PartnerPaletteUsage[],
): MofliConfigValue {
  if (!agent) {
    return designDistinctPartnerAppearance({
      name: "Keyline",
      isSecretary: true,
      existingPalette,
    }).mofli as unknown as MofliConfigValue;
  }
  return designDistinctPartnerAppearance({
    id: agent.id,
    name: agent.name,
    roleTitle: agent.roleTitle,
    description: agent.description,
    isSecretary: agent.isSecretary,
    existingPalette,
  }).mofli as unknown as MofliConfigValue;
}

function resolveCachedMofliCandidate(candidate: AgentMofliConfig | PetConfig): MofliConfigValue | null {
  const byRef = RESOLVED_CONFIG_WEAK_CACHE.get(candidate as object);
  if (byRef) return byRef;
  const sig = mofliConfigKey(candidate);
  const byKey = resolvedConfigKeyCache.get(sig);
  if (byKey) {
    RESOLVED_CONFIG_WEAK_CACHE.set(candidate as object, byKey);
    return byKey;
  }
  try {
    const resolved = resolveMofliConfigWithRegistry(getMofliRegistry(), candidate).config as unknown as MofliConfigValue;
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
): MofliConfigValue {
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

export function defaultDesktopPetMofli(): MofliConfigValue {
  const sprout = PRESET_BY_ID.get("sprout") ?? MOFLI_PRESET_OPTIONS[0]!;
  return structuredClone(sprout.config);
}

let cachedDefaultDesktopPetMofli: MofliConfigValue | null = null;

export function resolveDesktopPetMofli(mofli?: AgentMofliConfig | null): MofliConfigValue {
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

/** Ink and custom near-black bodies can blend into a dark workspace. */
export function isInkBody(color: string): boolean {
  return hexLuminance(color) < 0.24;
}

function finalizeConfig(next: MofliConfigValue): MofliConfigValue {
  next.pose = { state: 0, expression: -1 };
  const resolved = resolveMofliConfigWithRegistry(getMofliRegistry(), next).config as unknown as MofliConfigValue;
  resolved.pose = { state: 0, expression: -1 };
  return resolved;
}

export function applyMofliSkin(config: MofliConfigValue, skinId: string): MofliConfigValue {
  const template = SKIN_BY_ID.get(skinId);
  if (!template) return config;
  const next = structuredClone(config);
  const prevColors = next.skin.colors;
  const prevMaterial = next.skin.variants?.material;
  const prevEyes = next.skin.variants?.eyes;
  const prevHands = next.skin.variants?.hands;
  const prevTemperament = next.skin.variants?.temperament;
  const prevSurface = next.skin.surface;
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
    ...(prevHands ? { hands: prevHands } : {}),
    ...(prevTemperament ? { temperament: prevTemperament } : {}),
  };
  if (prevSurface) {
    next.skin.surface = structuredClone(prevSurface);
  }
  next.rigConfig = { ...(template.rigConfig ?? {}) };
  return finalizeConfig(next);
}

export function applyMofliShape(config: MofliConfigValue, shapeIndex: number): MofliConfigValue {
  const next = structuredClone(config);
  next.rigConfig = { ...next.rigConfig, shape: shapeIndex };
  return finalizeConfig(next);
}

export function applyMofliColor(config: MofliConfigValue, bodyHex: string): MofliConfigValue {
  const next = structuredClone(config);
  const paper = hexLuminance(bodyHex) > 0.72 ? "#1a1b1f" : "#f9f9f6";
  next.skin = {
    ...next.skin,
    colors: { ...next.skin.colors, body: bodyHex, paper },
  };
  return finalizeConfig(next);
}

export function applyMofliMaterial(config: MofliConfigValue, material: BodyMaterial): MofliConfigValue {
  const next = structuredClone(config);
  next.skin = {
    ...next.skin,
    variants: { ...(next.skin.variants ?? {}), material },
  };
  return finalizeConfig(next);
}

export function applyMofliEyes(
  config: MofliConfigValue,
  eyes: "solid" | "socket" | "none",
): MofliConfigValue {
  const next = structuredClone(config);
  next.skin = {
    ...next.skin,
    variants: { ...(next.skin.variants ?? {}), eyes },
  };
  if (eyes !== "none") {
    next.attachments = next.attachments.filter(
      (item) => resolveAttachmentMount(item.type, next) !== "face.eyes",
    );
  }
  return finalizeConfig(next);
}

export function applyMofliHands(config: MofliConfigValue, hands: HandVariant): MofliConfigValue {
  const next = structuredClone(config);
  next.skin = {
    ...next.skin,
    variants: { ...(next.skin.variants ?? {}), hands },
  };
  return finalizeConfig(next);
}

export function applyMofliTemperament(
  config: MofliConfigValue,
  temperament: "mellow" | "spry" | "steady" | "classic",
): MofliConfigValue {
  const next = structuredClone(config);
  next.skin = {
    ...next.skin,
    variants: { ...(next.skin.variants ?? {}), temperament },
  };
  return finalizeConfig(next);
}

export function toggleMofliAccessory(config: MofliConfigValue, accessoryId: string): MofliConfigValue {
  const mount = resolveAttachmentMount(accessoryId, config);
  if (!mount) return config;
  const next = structuredClone(config);
  const alreadyWorn = next.attachments.some((item) => item.type === accessoryId);
  if (alreadyWorn) {
    next.attachments = next.attachments.filter((item) => item.type !== accessoryId);
    return finalizeConfig(next);
  }
  // Replace any existing accessory occupying the same exclusive mount slot
  next.attachments = next.attachments.filter(
    (item) => resolveAttachmentMount(item.type, next) !== mount,
  );
  next.attachments.push({ id: accessoryId, type: accessoryId, version: 1 });
  // Auto-enable 3D paws when equipping an interactive stage prop so hands interact immediately
  if (mount === "character.prop" && next.skin.variants?.hands !== "paws") {
    next.skin = {
      ...next.skin,
      variants: { ...(next.skin.variants ?? {}), hands: "paws" },
    };
  }
  return finalizeConfig(next);
}

export function clearMofliAccessorySlot(config: MofliConfigValue, mount: string): MofliConfigValue {
  const next = structuredClone(config);
  next.attachments = next.attachments.filter(
    (item) => resolveAttachmentMount(item.type, next) !== mount,
  );
  return finalizeConfig(next);
}

export function randomizePartnerMofli(current?: MofliConfigValue | null, seed?: number): MofliConfigValue {
  const currentSig = current ? mofliConfigKey(current) : "";
  const currentBody = current?.skin?.colors?.body?.toLowerCase() ?? "";
  const currentMaterial = current?.skin?.variants?.material ?? "";
  const colorPool = [...VIBRANT_COLOR_IDS, "gris", "creme"];
  const materialPool = [...TACTILE_MATERIALS, "matte"] as const;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const nextSeed = seed !== undefined
      ? ((seed + attempt * 2654435761) >>> 0)
      : (Math.floor(Math.random() * 0xffffffff) >>> 0);
    const base = generateCharacterPetConfig({ seed: nextSeed });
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
    ) as unknown as MofliConfigValue;
    if (!currentSig || mofliConfigKey(styled) !== currentSig) {
      return finalizeConfig(styled);
    }
  }
  return finalizeConfig(
    compilePartnerAppearance(
      { color: VIBRANT_COLOR_IDS[0], material: TACTILE_MATERIALS[0] },
      generateCharacterPetConfig(),
    ) as unknown as MofliConfigValue,
  );
}

export function parseMofliStudioJson(
  rawText: string,
): { ok: true; config: MofliConfigValue } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: tr(
        "请粘贴 Mofli Studio 导出的 pet.json 或 CreatureBundle JSON 配置。",
        "Paste the pet.json or CreatureBundle JSON exported from Mofli Studio.",
      ),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: tr("JSON 格式有误，请检查括号与引号。", "Invalid JSON format. Check brackets and quotes.") };
  }
  try {
    const registry = getMofliRegistry();
    // Support Mofli 0.6 pure-JSON CreatureBundle ({ version: 1, config, attachments? })
    if (
      parsed
      && typeof parsed === "object"
      && !Array.isArray(parsed)
      && "config" in parsed
    ) {
      const resolvedBundle = registry.resolveBundle(parsed);
      const merged: MofliConfigValue = {
        ...resolvedBundle.config,
        ...(resolvedBundle.bundle.attachments?.length
          ? {
              customAttachments: structuredClone(
                resolvedBundle.bundle.attachments,
              ) as unknown as Array<Record<string, unknown>>,
            }
          : {}),
      };
      return { ok: true, config: finalizeConfig(merged) };
    }
    const resolved = resolveMofliConfigWithRegistry(registry, parsed as AgentMofliConfig);
    return { ok: true, config: finalizeConfig(resolved.config as unknown as MofliConfigValue) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : tr("未知错误", "Unknown error");
    return { ok: false, error: tr("配置校验未通过：{msg}", "Configuration validation failed: {msg}", { msg }) };
  }
}

export function exportMofliStudioJson(config: MofliConfigValue): string {
  const finalized = finalizeConfig(config);
  const { petConfig, customAttachments } = stripMofliCustomAttachments(finalized);
  if (customAttachments && customAttachments.length > 0) {
    return JSON.stringify(
      {
        version: 1,
        config: petConfig,
        attachments: customAttachments,
      },
      null,
      2,
    );
  }
  return JSON.stringify(petConfig, null, 2);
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
    get label() { return tr("待机", "Idle"); },
    activity: "idle",
    mood: "calm",
    stateIndices: pickStateIndices(["soft-breath", "curious-tilt"]),
  },
  loading: {
    scene: "loading",
    get label() { return tr("准备中", "Preparing"); },
    activity: "working",
    mood: "curious",
    stateIndices: pickStateIndices(["boot-pulse", "radar-scan"]),
  },
  typing: {
    scene: "typing",
    get label() { return tr("聆听中", "Listening"); },
    activity: "idle",
    mood: "curious",
    stateIndices: pickStateIndices(["lean-listen", "follow-line", "eager-rock"]),
  },
  thinking: {
    scene: "thinking",
    get label() { return tr("思考中", "Thinking"); },
    activity: "working",
    mood: "curious",
    stateIndices: pickStateIndices(["focus-pulse", "idea-rise", "ponder-tilt", "weigh-options"]),
  },
  tooling: {
    scene: "tooling",
    get label() { return tr("执行中", "Working"); },
    activity: "working",
    mood: "curious",
    stateIndices: pickStateIndices(["work-pump", "inspect-sweep", "turn-crank", "carry-step"]),
  },
  responding: {
    scene: "responding",
    get label() { return tr("回复中", "Replying"); },
    activity: "working",
    mood: "happy",
    stateIndices: pickStateIndices(["idea-rise", "talk-nod", "explain-sway", "confident-bob"]),
  },
  waiting: {
    scene: "waiting",
    get label() { return tr("等你确认", "Waiting on you"); },
    activity: "waiting",
    mood: "curious",
    stateIndices: pickStateIndices(["question-peek", "attention-bob", "patient-tilt"]),
  },
  completed: {
    scene: "completed",
    get label() { return tr("已完成", "Completed"); },
    activity: "success",
    mood: "happy",
    stateIndices: pickStateIndices(["victory-hop", "happy-dance", "proud-bow"]),
  },
  failed: {
    scene: "failed",
    get label() { return tr("出错了", "Error"); },
    activity: "idle",
    mood: "calm",
    stateIndices: pickStateIndices(["startled-recoil", "sorry-bow", "puzzled-shake"]),
  },
  interrupted: {
    scene: "interrupted",
    get label() { return tr("已暂停", "Paused"); },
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
    || step.kind === "media_gen"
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
  { scene: "idle", get label() { return tr("待机", "Idle"); } },
  { scene: "typing", get label() { return tr("聆听", "Listen"); } },
  { scene: "thinking", get label() { return tr("思考", "Think"); } },
  { scene: "tooling", get label() { return tr("干活", "Work"); } },
  { scene: "responding", get label() { return tr("回复", "Reply"); } },
  { scene: "waiting", get label() { return tr("等待", "Wait"); } },
  { scene: "completed", get label() { return tr("庆祝", "Celebrate"); } },
  { scene: "failed", get label() { return tr("抱歉", "Sorry"); } },
];
