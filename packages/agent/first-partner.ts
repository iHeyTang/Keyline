import { compilePartnerAppearance, type PartnerAppearanceSpec } from "./mofli-appearance.ts";

export interface FirstPartnerDraft {
  name: string;
  roleTitle: string;
  description: string;
  appearanceId: string;
}

export const FIRST_PARTNER_APPEARANCES: readonly {
  id: string;
  zh: string;
  en: string;
  spec: PartnerAppearanceSpec;
}[] = [
  {
    id: "gentleman", zh: "紫色礼帽", en: "Violet gentleman",
    spec: { preset: "gentleman", skin: "mofli-dough", color: "violet", material: "velvet", eyes: "solid", temperament: "mellow" },
  },
  { id: "sprout", zh: "青绿新芽", en: "Mint sprout", spec: { preset: "sprout", color: "turquoise" } },
  { id: "puppy", zh: "暖橙小狗", en: "Orange puppy", spec: { preset: "puppy", color: "orange" } },
  { id: "dj", zh: "蓝色耳机", en: "Blue DJ", spec: { preset: "dj", color: "bleu" } },
  { id: "bunny", zh: "粉色小兔", en: "Pink bunny", spec: { preset: "bunny", color: "rose" } },
];

export function defaultFirstPartner(locale: string): FirstPartnerDraft {
  const en = locale === "en-US";
  return {
    name: en ? "My partner" : "我的搭档",
    roleTitle: en ? "AI assistant" : "AI 助手",
    description: en ? "Organize ideas, make plans and get things done." : "整理想法、制定计划，帮你完成工作和生活中的任务。",
    appearanceId: FIRST_PARTNER_APPEARANCES[0].id,
  };
}

export function firstPartnerAvatar(appearanceId: string) {
  const appearance = FIRST_PARTNER_APPEARANCES.find(item => item.id === appearanceId);
  if (!appearance) throw new Error("请选择伙伴形象。");
  const mofli = compilePartnerAppearance(appearance.spec);
  return { icon: "sparkles", color: mofli.skin.colors.body, mofli };
}

// WorkspaceStore limits these fields by UTF-8 bytes, including for the direct conversation.
const fields = [
  ["name", 120, "伙伴名称", "Partner name"],
  ["roleTitle", 80, "角色", "Role"],
  ["description", 1024, "职责", "Responsibilities"],
] as const;

export function firstPartnerValidationError(draft: FirstPartnerDraft, locale: string): string {
  const en = locale === "en-US";
  for (const [key, limit, zhLabel, enLabel] of fields) {
    const value = draft?.[key];
    if (typeof value !== "string" || !value.trim()) {
      return en ? `${enLabel} is required.` : `请填写${zhLabel}。`;
    }
    if (new TextEncoder().encode(value.trim()).length > limit) {
      return en ? `${enLabel} must fit within ${limit} bytes.` : `${zhLabel}过长，请缩短至 ${limit} 字节以内。`;
    }
  }
  if (!FIRST_PARTNER_APPEARANCES.some(item => item.id === draft.appearanceId)) {
    return en ? "Choose a partner appearance." : "请选择伙伴形象。";
  }
  return "";
}
