import { PetRegistry, type PetConfig, type Skin } from "@mofli/core";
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
  colorOptions,
  shapeOptions,
  type BodyMaterial,
} from "@mofli/grove/rigs/bloub";
import type { AgentMofliConfig } from "./protocol.ts";

/* --------------------------------------------------------------------------
   Shared Mofli Appearance Catalog & Compiler (Backend + Frontend Single Source)
   -------------------------------------------------------------------------- */

export type MofliEyeStyle = "solid" | "socket";
export type MofliTemperament = "mellow" | "spry" | "steady" | "classic";

export interface PartnerAppearanceSpec {
  preset?: string;
  skin?: string;
  shape?: string;
  color?: string;
  material?: BodyMaterial;
  eyes?: MofliEyeStyle;
  temperament?: MofliTemperament;
  accessories?: string[];
}

export interface PartnerPaletteUsage {
  name?: string;
  color?: string;
  colorHex?: string;
  colorLabel?: string;
  material?: string;
  materialLabel?: string;
}

export interface PartnerAppearanceSummary {
  colorId?: string;
  colorHex: string;
  colorLabel: string;
  material: BodyMaterial;
  materialLabel: string;
  skinId: string;
  accessories: string[];
  summary: string;
}

let sharedRegistry: PetRegistry | null = null;
export function getSharedMofliRegistry(): PetRegistry {
  if (!sharedRegistry) {
    sharedRegistry = new PetRegistry().registerPacks(grovePack);
  }
  return sharedRegistry;
}

export const MOFLI_COLOR_LABELS: Readonly<Record<string, string>> = {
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

export const MOFLI_MATERIAL_LABELS: Readonly<Record<BodyMaterial, string>> = {
  matte: "哑光",
  fluffy: "毛绒",
  felt: "毛毡",
  velvet: "丝绒",
  clay: "陶泥",
  vinyl: "乙烯",
  ceramic: "陶瓷",
  paper: "纸感",
};

export const MOFLI_SKIN_LIST: readonly { id: string; label: string; hint: string; skin: Skin }[] = [
  { id: doughSkin.id, label: "棉花糖", hint: "柔和圆润", skin: doughSkin },
  { id: beanSkin.id, label: "豆豆", hint: "轻盈灵动", skin: beanSkin },
  { id: stoneSkin.id, label: "鹅卵石", hint: "沉稳温厚", skin: stoneSkin },
  { id: bloubSkin.id, label: "经典团", hint: "俐落经典", skin: bloubSkin },
];

export const MOFLI_VALID_COLOR_IDS = colorOptions.map((c) => c.id);
export const MOFLI_VALID_MATERIALS: readonly BodyMaterial[] = [...BODY_MATERIALS];
export const MOFLI_VALID_SKIN_IDS = MOFLI_SKIN_LIST.map((s) => s.id);
export const MOFLI_VALID_SHAPE_IDS = shapeOptions.map((s) => s.id);
export const MOFLI_VALID_PRESET_IDS = monochromePresets.map((p) => p.id);
export const MOFLI_VALID_EYES: readonly MofliEyeStyle[] = ["solid", "socket"];
export const MOFLI_VALID_TEMPERAMENTS: readonly MofliTemperament[] = ["mellow", "spry", "steady", "classic"];

/** Expressive non-monochrome colors favored for newly designed partners */
export const VIBRANT_COLOR_IDS: readonly string[] = [
  "bleu",
  "turquoise",
  "vert",
  "violet",
  "orange",
  "ambre",
  "rouge",
  "rose",
  "brun",
];

/** Tactile non-matte materials favored for newly designed partners */
export const TACTILE_MATERIALS: readonly BodyMaterial[] = [
  "ceramic",
  "fluffy",
  "felt",
  "velvet",
  "clay",
  "vinyl",
  "paper",
];

const SKIN_BY_ID = new Map<string, Skin>(MOFLI_SKIN_LIST.map((s) => [s.id, s.skin]));
const SKIN_BY_LABEL = new Map<string, string>(MOFLI_SKIN_LIST.map((s) => [s.label, s.id]));

const COLOR_HEX_BY_ID = new Map<string, string>(colorOptions.map((c) => [c.id.toLowerCase(), c.hex.toLowerCase()]));
const COLOR_ID_BY_HEX = new Map<string, string>(colorOptions.map((c) => [c.hex.toLowerCase(), c.id]));
const COLOR_ID_BY_LABEL = new Map<string, string>(
  Object.entries(MOFLI_COLOR_LABELS).map(([id, label]) => [label, id]),
);

const MATERIAL_BY_ID = new Map<string, BodyMaterial>(BODY_MATERIALS.map((m) => [m.toLowerCase(), m]));
const MATERIAL_BY_LABEL = new Map<string, BodyMaterial>(
  Object.entries(MOFLI_MATERIAL_LABELS).map(([id, label]) => [label, id as BodyMaterial]),
);

const SHAPE_INDEX_BY_ID = new Map<string, number>(shapeOptions.map((s) => [s.id.toLowerCase(), s.index]));
const PRESET_BY_ID = new Map(monochromePresets.map((p) => [p.id.toLowerCase(), p]));

const ACCESSORY_MOUNT_BY_ID = new Map<string, string>();
for (const entry of groveParts) {
  ACCESSORY_MOUNT_BY_ID.set(entry.attachment.id, entry.attachment.mount);
}

export const MOFLI_VALID_ACCESSORY_IDS: readonly string[] = groveParts.map((entry) => entry.attachment.id);

const ACCESSORY_CHINESE_ALIASES: Readonly<Record<string, string>> = {
  "礼帽": "hat",
  "贝雷帽": "beret",
  "王冠": "crown",
  "光环": "halo",
  "发芽": "sprout",
  "巫师帽": "witch-hat",
  "毛线帽": "beanie",
  "鸭舌帽": "cap",
  "厨师帽": "chef-hat",
  "草帽": "straw-hat",
  "蝴蝶发带": "headband-bow",
  "天线": "antenna",
  "猫耳": "cat-ears",
  "兔耳": "bunny-ears",
  "熊耳": "bear-ears",
  "垂耳": "floppy-ears",
  "狐耳": "fox-ears",
  "小犄角": "devil-horns",
  "天使翼": "angel-wings",
  "头戴耳机": "headphones",
  "耳机": "headphones",
  "额间星": "forehead-star",
  "睡眠眼罩": "sleep-mask",
  "运动发带": "headband",
  "方框眼镜": "square-glasses",
  "圆框眼镜": "round-glasses",
  "墨镜": "sunglasses",
  "单片眼镜": "monocle",
  "星星眼镜": "star-glasses",
  "爱心眼镜": "heart-glasses",
  "单眼罩": "eye-patch",
  "腮红": "cheek-blush",
  "创可贴": "band-aid",
  "胡须": "whiskers",
  "八字胡": "mustache",
  "奶嘴": "pacifier",
  "叶笛": "leaf-whistle",
  "口罩": "face-mask",
  "领结": "bow",
  "领带": "necktie",
  "围巾": "scarf",
  "铃铛项圈": "bell-collar",
  "小披风": "cape-collar",
  "珍珠项链": "pearl-necklace",
  "星光环绕": "orbit-stars",
  "音符飘浮": "music-notes",
  "爱心环绕": "orbit-hearts",
};

function hexLuminance(hex: string): number {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return 0;
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function hashSeed(input: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1;
}

export function resolveMofliColorHex(raw?: string | null): { colorId?: string; hex: string } | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (/^#[0-9a-f]{6}$/i.test(lower)) {
    return { colorId: COLOR_ID_BY_HEX.get(lower), hex: lower };
  }
  const byId = COLOR_HEX_BY_ID.get(lower);
  if (byId) return { colorId: lower, hex: byId };
  const fromLabel = COLOR_ID_BY_LABEL.get(trimmed);
  if (fromLabel) {
    const hex = COLOR_HEX_BY_ID.get(fromLabel);
    if (hex) return { colorId: fromLabel, hex };
  }
  return null;
}

export function resolveMofliMaterial(raw?: string | null): BodyMaterial | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return MATERIAL_BY_ID.get(trimmed.toLowerCase()) ?? MATERIAL_BY_LABEL.get(trimmed);
}

export function resolveMofliSkinId(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (SKIN_BY_ID.has(lower)) return lower;
  return SKIN_BY_LABEL.get(trimmed);
}

function resolveAccessoryId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (ACCESSORY_MOUNT_BY_ID.has(lower)) return lower;
  return ACCESSORY_CHINESE_ALIASES[trimmed];
}

export function normalizePartnerAppearanceSpec(raw: unknown): PartnerAppearanceSpec | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const spec: PartnerAppearanceSpec = {};

  if (typeof obj.preset === "string") {
    const p = obj.preset.trim().toLowerCase();
    if (PRESET_BY_ID.has(p)) spec.preset = p;
  }
  const skin = resolveMofliSkinId(typeof obj.skin === "string" ? obj.skin : undefined);
  if (skin) spec.skin = skin;

  if (typeof obj.shape === "string") {
    const sh = obj.shape.trim().toLowerCase();
    if (SHAPE_INDEX_BY_ID.has(sh)) spec.shape = sh;
  }
  const resolvedColor = resolveMofliColorHex(typeof obj.color === "string" ? obj.color : undefined);
  if (resolvedColor) spec.color = resolvedColor.colorId ?? resolvedColor.hex;

  const material = resolveMofliMaterial(typeof obj.material === "string" ? obj.material : undefined);
  if (material) spec.material = material;

  if (obj.eyes === "solid" || obj.eyes === "socket") {
    spec.eyes = obj.eyes;
  }
  if (
    obj.temperament === "mellow"
    || obj.temperament === "spry"
    || obj.temperament === "steady"
    || obj.temperament === "classic"
  ) {
    spec.temperament = obj.temperament;
  }
  if (Array.isArray(obj.accessories)) {
    const usedMounts = new Set<string>();
    const valid: string[] = [];
    for (const entry of obj.accessories) {
      const id = resolveAccessoryId(entry);
      if (!id) continue;
      const mount = ACCESSORY_MOUNT_BY_ID.get(id);
      if (!mount || usedMounts.has(mount)) continue;
      usedMounts.add(mount);
      valid.push(id);
      if (valid.length >= 4) break;
    }
    if (valid.length > 0 || obj.accessories.length === 0) {
      spec.accessories = valid;
    }
  }

  return Object.keys(spec).length > 0 ? spec : undefined;
}

function finalizeMofliConfig(candidate: PetConfig): AgentMofliConfig {
  candidate.pose = { state: 0, expression: -1 };
  const resolved = getSharedMofliRegistry().resolve(candidate).config;
  resolved.pose = { state: 0, expression: -1 };
  return resolved as unknown as AgentMofliConfig;
}

/**
 * Compiles a concise semantic PartnerAppearanceSpec (designed by AI Architect,
 * Partner Admin MCP, or local rules) into a fully validated Mofli v1 PetConfig.
 */
export function compilePartnerAppearance(
  spec: PartnerAppearanceSpec,
  baseConfig?: AgentMofliConfig | PetConfig | null,
): AgentMofliConfig {
  let next: PetConfig;
  if (spec.preset && PRESET_BY_ID.has(spec.preset.toLowerCase())) {
    next = structuredClone(createMonochromePetConfig(PRESET_BY_ID.get(spec.preset.toLowerCase())!));
    if (baseConfig && !spec.color && baseConfig.skin?.colors?.body) {
      next.skin.colors = { ...next.skin.colors, ...baseConfig.skin.colors };
    }
    if (baseConfig && !spec.material && baseConfig.skin?.variants?.material) {
      next.skin.variants = {
        ...(next.skin.variants ?? {}),
        material: baseConfig.skin.variants.material,
      };
    }
  } else if (baseConfig) {
    next = structuredClone(baseConfig as PetConfig);
  } else {
    next = structuredClone(createMonochromePetConfig(monochromePresets[0]!));
  }

  if (spec.skin) {
    const resolvedSkinId = resolveMofliSkinId(spec.skin);
    const template = resolvedSkinId ? SKIN_BY_ID.get(resolvedSkinId) : undefined;
    if (template) {
      const prevColors = next.skin.colors;
      const prevVariants = next.skin.variants;
      next.skin = structuredClone(template);
      if (prevColors?.body) {
        next.skin.colors = {
          ...next.skin.colors,
          body: prevColors.body,
          paper: prevColors.paper ?? next.skin.colors.paper ?? "#f9f9f6",
        };
      }
      if (prevVariants) {
        next.skin.variants = { ...(next.skin.variants ?? {}), ...prevVariants };
      }
      next.rigConfig = { ...(template.rigConfig ?? {}) };
    }
  }

  if (spec.shape) {
    const shapeIndex = SHAPE_INDEX_BY_ID.get(spec.shape.trim().toLowerCase());
    if (shapeIndex !== undefined) {
      next.rigConfig = { ...next.rigConfig, shape: shapeIndex };
    }
  }

  if (spec.color) {
    const resolvedColor = resolveMofliColorHex(spec.color);
    if (resolvedColor) {
      const paper = hexLuminance(resolvedColor.hex) > 0.72 ? "#1a1b1f" : "#f9f9f6";
      next.skin = {
        ...next.skin,
        colors: { ...next.skin.colors, body: resolvedColor.hex, paper },
      };
    }
  }

  if (spec.material) {
    const resolvedMaterial = resolveMofliMaterial(spec.material);
    if (resolvedMaterial) {
      next.skin = {
        ...next.skin,
        variants: { ...(next.skin.variants ?? {}), material: resolvedMaterial },
      };
    }
  }

  if (spec.eyes === "solid" || spec.eyes === "socket") {
    next.skin = {
      ...next.skin,
      variants: { ...(next.skin.variants ?? {}), eyes: spec.eyes },
    };
  }

  if (
    spec.temperament === "mellow"
    || spec.temperament === "spry"
    || spec.temperament === "steady"
    || spec.temperament === "classic"
  ) {
    next.skin = {
      ...next.skin,
      variants: { ...(next.skin.variants ?? {}), temperament: spec.temperament },
    };
  }

  if (spec.accessories !== undefined) {
    const usedMounts = new Set<string>();
    const attachments: PetConfig["attachments"] = [];
    for (const rawId of spec.accessories) {
      const id = resolveAccessoryId(rawId);
      if (!id) continue;
      const mount = ACCESSORY_MOUNT_BY_ID.get(id);
      if (!mount || usedMounts.has(mount)) continue;
      usedMounts.add(mount);
      attachments.push({ id, type: id, version: 1 });
      if (attachments.length >= 4) break;
    }
    next.attachments = attachments;
  }

  return finalizeMofliConfig(next);
}

export function describePartnerAppearance(mofli?: AgentMofliConfig | PetConfig | null): PartnerAppearanceSummary | null {
  if (!mofli?.skin?.colors?.body) return null;
  const hex = String(mofli.skin.colors.body).toLowerCase();
  const colorId = COLOR_ID_BY_HEX.get(hex);
  const colorLabel = (colorId ? MOFLI_COLOR_LABELS[colorId] : undefined) ?? hex;
  const rawMaterial = mofli.skin.variants?.material;
  const material: BodyMaterial = (typeof rawMaterial === "string" && MATERIAL_BY_ID.get(rawMaterial.toLowerCase())) || "matte";
  const materialLabel = MOFLI_MATERIAL_LABELS[material];
  const accessories = Array.isArray(mofli.attachments) ? mofli.attachments.map((a) => a.type) : [];
  return {
    ...(colorId ? { colorId } : {}),
    colorHex: hex,
    colorLabel,
    material,
    materialLabel,
    skinId: mofli.skin.id,
    accessories,
    summary: `${colorLabel} · ${materialLabel}`,
  };
}

export function extractMofliPaletteUsage(
  mofli?: AgentMofliConfig | PetConfig | null,
  name?: string,
): PartnerPaletteUsage | null {
  const info = describePartnerAppearance(mofli);
  if (!info) return null;
  return {
    ...(name ? { name } : {}),
    ...(info.colorId ? { color: info.colorId } : {}),
    colorHex: info.colorHex,
    colorLabel: info.colorLabel,
    material: info.material,
    materialLabel: info.materialLabel,
  };
}

/* --------------------------------------------------------------------------
   Role-Matched & Team-Distinct Deterministic Designer
   -------------------------------------------------------------------------- */

interface RoleAppearanceArchetype {
  test: (haystack: string, isSecretary?: boolean) => boolean;
  preset?: string;
  skin: string;
  colors: readonly string[];
  materials: readonly BodyMaterial[];
  eyes: MofliEyeStyle;
  temperament: MofliTemperament;
  accessories?: readonly string[];
}

const ROLE_APPEARANCE_ARCHETYPES: readonly RoleAppearanceArchetype[] = [
  {
    test: (h, isSec) => Boolean(isSec) || /幕僚|chief of staff|统筹|总管|秘书|管家|助理|steward|operations/.test(h),
    preset: "gentleman",
    skin: "mofli-dough",
    colors: ["violet", "bleu", "brun", "ambre"],
    materials: ["velvet", "felt", "clay"],
    eyes: "solid",
    temperament: "mellow",
  },
  {
    test: (h) => /动效|视频|剪辑|宣传|短片|reel|视觉|设计|海报|ui|ux|美术|画|artist|motion|video|design/.test(h),
    preset: "artist",
    skin: "mofli-bean",
    colors: ["orange", "rose", "violet", "rouge"],
    materials: ["vinyl", "fluffy", "felt"],
    eyes: "solid",
    temperament: "spry",
  },
  {
    test: (h) => /音乐|音频|配乐|播客|dj|audio|music|sound/.test(h),
    preset: "dj",
    skin: "mofli-bean",
    colors: ["violet", "rouge", "orange", "bleu"],
    materials: ["vinyl", "fluffy"],
    eyes: "solid",
    temperament: "spry",
  },
  {
    test: (h) => /运维|sre|devops|部署|发布|集群|k8s|docker|服务器|监控|巡检|infra|ops/.test(h),
    skin: "mofli-stone",
    colors: ["vert", "turquoise", "orange", "bleu"],
    materials: ["vinyl", "ceramic", "clay"],
    eyes: "socket",
    temperament: "steady",
    accessories: ["antenna", "square-glasses"],
  },
  {
    test: (h) => /审查|review|mr|pr|代码检查|审计|漏洞|security|audit/.test(h),
    preset: "scholar",
    skin: "mofli-stone",
    colors: ["turquoise", "bleu", "vert", "gris"],
    materials: ["ceramic", "clay", "felt"],
    eyes: "socket",
    temperament: "steady",
    accessories: ["monocle", "necktie"],
  },
  {
    test: (h) => /测试|qa|质量|验收|用例|回归|压测/.test(h),
    skin: "mofli-bean",
    colors: ["vert", "ambre", "turquoise", "bleu"],
    materials: ["clay", "ceramic", "felt"],
    eyes: "socket",
    temperament: "steady",
    accessories: ["round-glasses", "sprout"],
  },
  {
    test: (h) => /代码|研发|工程|程序|架构|开发|前端|后端|全栈|debug|code|engineer|coder|dev|tech/.test(h),
    preset: "scholar",
    skin: "mofli-stone",
    colors: ["bleu", "turquoise", "violet", "vert"],
    materials: ["ceramic", "clay", "vinyl"],
    eyes: "socket",
    temperament: "steady",
  },
  {
    test: (h) => /数据|分析|图表|报表|指标|sql|统计|excel|csv|金融|财务|量化|data|bi|analyst/.test(h),
    skin: "mofli-stone",
    colors: ["turquoise", "ambre", "bleu", "vert"],
    materials: ["ceramic", "paper", "clay"],
    eyes: "socket",
    temperament: "steady",
    accessories: ["round-glasses", "forehead-star", "necktie"],
  },
  {
    test: (h) => /写作|文案|公众号|小红书|编辑|翻译|润色|周报|策略|策划|调研|研究|竞品|文献|情报|editorial|writer|research|strategy/.test(h),
    preset: "wizard",
    skin: "mofli-dough",
    colors: ["violet", "ambre", "brun", "rose"],
    materials: ["paper", "felt", "velvet"],
    eyes: "solid",
    temperament: "mellow",
  },
  {
    test: (h) => /厨|美食|生活|食谱|chef|cook/.test(h),
    preset: "chef",
    skin: "mofli-dough",
    colors: ["orange", "ambre", "rouge", "creme"],
    materials: ["fluffy", "clay", "felt"],
    eyes: "solid",
    temperament: "mellow",
  },
];

function pickDistinctFromPool<T extends string>(
  preferred: readonly T[],
  fallbackPool: readonly T[],
  usedSet: ReadonlySet<string>,
  seed: number,
  normalize: (v: T) => string = (v) => v,
): T {
  const rotatedPreferred = preferred.map((_, i) => preferred[(seed + i) % preferred.length]!);
  const unusedPreferred = rotatedPreferred.find((item) => !usedSet.has(normalize(item)));
  if (unusedPreferred !== undefined) return unusedPreferred;

  const rotatedFallback = fallbackPool.map((_, i) => fallbackPool[(seed + i) % fallbackPool.length]!);
  const unusedFallback = rotatedFallback.find((item) => !usedSet.has(normalize(item)));
  if (unusedFallback !== undefined) return unusedFallback;

  return rotatedPreferred[0]!;
}

export function designDistinctPartnerAppearance(input: {
  id?: string;
  name?: string;
  roleTitle?: string;
  description?: string;
  isSecretary?: boolean;
  existingPalette?: readonly PartnerPaletteUsage[];
}): { spec: PartnerAppearanceSpec; mofli: AgentMofliConfig } {
  const haystack = `${input.name ?? ""} ${input.roleTitle ?? ""} ${input.description ?? ""}`.toLowerCase();
  const key = input.id?.trim() || `${input.name ?? ""}:${input.roleTitle ?? ""}`.trim() || "keyline-partner";
  const seed = hashSeed(key);

  const usedHexes = new Set<string>();
  const usedMaterials = new Set<string>();
  for (const entry of input.existingPalette ?? []) {
    if (entry.colorHex) usedHexes.add(entry.colorHex.toLowerCase());
    if (entry.color) {
      const resolved = resolveMofliColorHex(entry.color);
      if (resolved) usedHexes.add(resolved.hex.toLowerCase());
    }
    if (entry.material && entry.material !== "matte") {
      usedMaterials.add(entry.material.toLowerCase());
    }
  }

  const archetype = ROLE_APPEARANCE_ARCHETYPES.find((rule) => rule.test(haystack, input.isSecretary));

  if (archetype) {
    const color = pickDistinctFromPool(
      archetype.colors,
      VIBRANT_COLOR_IDS,
      usedHexes,
      seed,
      (id) => COLOR_HEX_BY_ID.get(id) ?? id,
    );
    const material = pickDistinctFromPool(
      archetype.materials,
      TACTILE_MATERIALS,
      usedMaterials,
      seed >>> 3,
    );
    const spec: PartnerAppearanceSpec = {
      ...(archetype.preset ? { preset: archetype.preset } : {}),
      skin: archetype.skin,
      color,
      material,
      eyes: archetype.eyes,
      temperament: archetype.temperament,
      ...(archetype.accessories ? { accessories: [...archetype.accessories] } : {}),
    };
    return {
      spec,
      mofli: compilePartnerAppearance(spec),
    };
  }

  // Generic / bespoke partner: pick a distinct vivid color + tactile material + varied character base
  const color = pickDistinctFromPool(
    VIBRANT_COLOR_IDS,
    VIBRANT_COLOR_IDS,
    usedHexes,
    seed,
    (id) => COLOR_HEX_BY_ID.get(id) ?? id,
  );
  const material = pickDistinctFromPool(
    TACTILE_MATERIALS,
    TACTILE_MATERIALS,
    usedMaterials,
    seed >>> 4,
  );
  const baseGenerated = (seed & 1) === 0
    ? structuredClone(createMonochromePetConfig(monochromePresets[seed % monochromePresets.length]!))
    : generateMonochromePetConfig({ seed });
  const skinId = MOFLI_VALID_SKIN_IDS[(seed >>> 2) % 3] ?? baseGenerated.skin.id;
  const spec: PartnerAppearanceSpec = {
    skin: skinId,
    color,
    material,
    eyes: (seed & 4) === 0 ? "solid" : "socket",
    temperament: MOFLI_VALID_TEMPERAMENTS[(seed >>> 5) % MOFLI_VALID_TEMPERAMENTS.length],
  };
  return {
    spec,
    mofli: compilePartnerAppearance(spec, baseGenerated),
  };
}

/**
 * Generates concise visual design instructions for AI Partner Designers
 * (Partner Architect & Partner Admin) including existing teammates' palettes
 * so every new partner gets an intentionally designed, distinct color & material.
 */
export function formatMofliAppearanceGuidance(
  existingPalette: readonly PartnerPaletteUsage[] = [],
): string {
  const usedLines = existingPalette
    .filter((entry) => entry.colorLabel || entry.color || entry.materialLabel || entry.material)
    .slice(0, 12)
    .map((entry) => {
      const label = entry.name ? `${entry.name}：` : "";
      const c = entry.colorLabel || entry.color || "默认";
      const m = entry.materialLabel || entry.material || "哑光";
      return `- ${label}${c} / ${m}`;
    });

  return [
    "形象设计规范（必须根据角色职业、性格与审美主动设计，切勿默认全部留作墨黑/哑光）：",
    "- color（主色，优先选彩色与团队拉开辨识度）：bleu(钴蓝), turquoise(青黛), vert(森绿), violet(紫罗兰), orange(暖橙), ambre(琥珀), rouge(朱红), rose(柔粉), brun(栗棕), gris(雾灰), creme(奶白), encre(墨黑)",
    "- material（材质质感，必选贴合角色气质的材质）：ceramic(陶瓷/冷静科技), clay(陶泥/沉稳务实), vinyl(乙烯/潮玩先锋), fluffy(毛绒/亲和活泼), felt(毛毡/温暖手作), velvet(丝绒/沉稳礼宾), paper(纸感/编辑研究), matte(哑光/极简)",
    "- skin（角色基底）：mofli-dough(棉花糖/圆润), mofli-bean(豆豆/灵动), mofli-stone(鹅卵石/沉稳), bloub-reference(经典团)",
    "- eyes：solid(实心眼) | socket(眼眶瞳孔)；temperament：mellow(柔和) | spry(灵动) | steady(沉稳) | classic(经典)",
    "- accessories（选 1-3 件贴合职业的饰品，同部位不叠加）：square-glasses, round-glasses, sunglasses, monocle, hat, beret, crown, witch-hat, beanie, cap, chef-hat, sprout, antenna, headphones, cat-ears, bunny-ears, fox-ears, forehead-star, cheek-blush, necktie, bow, scarf, cape-collar, orbit-stars, music-notes",
    ...(usedLines.length > 0
      ? [
          "当前组织已有伙伴的配色与材质（请尽量避开撞色，做出视觉区分）：",
          ...usedLines,
        ]
      : []),
  ].join("\n");
}
