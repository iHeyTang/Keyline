import { compilePartnerAppearance, type PartnerAppearanceSpec } from "./mofli-appearance.ts";

export interface FirstPartnerDraft {
  name: string;
  /** Older clients included a title on the first partner card. */
  roleTitle?: string;
  description: string;
  appearanceId: string;
}

export const FIRST_PARTNER_APPEARANCES: readonly {
  id: string;
  zh: string;
  en: string;
}[] = [
  { id: "cat-mochi", zh: "猫咪团子", en: "Cat Mochi" },
  { id: "plush-star", zh: "毛绒星星", en: "Plush Star" },
  { id: "dapper-cat", zh: "绅士猫", en: "Dapper Cat" },
  { id: "wizard", zh: "魔法师", en: "Wizard" },
  { id: "imp", zh: "小恶魔", en: "Imp" },
  { id: "cherub", zh: "小天使", en: "Cherub" },
];

const appearanceSpecs = new Map<string, PartnerAppearanceSpec>([
  ...FIRST_PARTNER_APPEARANCES.map(({ id }) => [id, { preset: id }] as const),
  // Keep the original colors for cards submitted by older clients, outside the new picker.
  ["gentleman", { preset: "gentleman", skin: "mofli-dough", color: "violet", material: "velvet", eyes: "solid", temperament: "mellow" }],
  ["sprout", { preset: "sprout", color: "turquoise" }],
  ["puppy", { preset: "puppy", color: "orange" }],
  ["dj", { preset: "dj", color: "bleu" }],
  ["bunny", { preset: "bunny", color: "rose" }],
]);

export function defaultFirstPartner(locale: string): FirstPartnerDraft {
  const en = locale === "en-US";
  return {
    name: en ? "My partner" : "我的搭档",
    description: en ? "Help me organize information, plan my day and handle everyday tasks." : "帮我整理资料、安排日程，处理工作和生活中的琐事。",
    appearanceId: FIRST_PARTNER_APPEARANCES[0].id,
  };
}

export function firstPartnerAvatar(appearanceId: string) {
  const spec = appearanceSpecs.get(appearanceId);
  if (!spec) throw new Error("请选择伙伴形象。");
  const mofli = compilePartnerAppearance(spec);
  return { icon: "sparkles", color: mofli.skin.colors.body, mofli };
}

// WorkspaceStore limits these fields by UTF-8 bytes, including for the direct conversation.
const fields = [
  ["name", 120, "伙伴名称", "Partner name"],
  ["roleTitle", 80, "称谓", "Title"],
  ["description", 1024, "描述", "Description"],
] as const;

export function firstPartnerValidationError(draft: FirstPartnerDraft, locale: string): string {
  const en = locale === "en-US";
  for (const [key, limit, zhLabel, enLabel] of fields) {
    const value = draft?.[key];
    if (key === "roleTitle" && value === undefined) continue;
    if (typeof value !== "string" || !value.trim()) {
      if (key === "description") {
        return en ? "Describe what you’d like your partner to help with, or choose a preset." : "请写下你希望伙伴帮你做的事，或选择一个预设。";
      }
      return en ? `${enLabel} is required.` : `请填写${zhLabel}。`;
    }
    if (new TextEncoder().encode(value.trim()).length > limit) {
      return en ? `${enLabel} is too long. Please shorten it.` : `${zhLabel}过长，请精简一些。`;
    }
  }
  if (!appearanceSpecs.has(draft.appearanceId)) {
    return en ? "Choose a partner appearance." : "请选择伙伴形象。";
  }
  return "";
}
