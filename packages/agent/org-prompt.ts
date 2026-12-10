export interface OrgPromptContext {
  name?: string | null;
  mission?: string | null;
}

const ORG_NAME_TOKEN_RE = /\{\{\s*(?:org_name|org)\s*\}\}/gi;
const ORG_MISSION_TOKEN_RE = /\{\{\s*org_mission\s*\}\}/gi;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Dynamically resolve `{{org_name}}` (and alias `{{org}}`) and `{{org_mission}}`
 * inside a partner's `systemPrompt` against its live Organization metadata.
 */
export function resolveOrgPromptVariables(
  template: string,
  org?: OrgPromptContext | null,
): string {
  if (!template) return "";
  const orgName = org?.name?.trim() || "本组织";
  const orgMission = org?.mission?.trim() || "";
  return template
    .replace(ORG_NAME_TOKEN_RE, orgName)
    .replace(ORG_MISSION_TOKEN_RE, orgMission);
}

/**
 * Safely convert hardcoded mentions of an organization's literal name in a partner's
 * `systemPrompt` into the dynamic `{{org_name}}` variable so renaming the organization
 * never leaves stale organization names behind.
 *
 * - Protects filesystem paths, URLs, code spans, and already-templated tokens.
 * - For short 2-char names (e.g. "研发"), only matches explicit org-framing phrases
 *   (e.g. "你是研发的", "「研发」") so generic words like "资深研发伙伴" stay untouched.
 */
export function normalizeOrgNameMentionsToVariable(
  prompt: string,
  orgName?: string | null,
  placeholder = "{{org_name}}",
): { text: string; changed: boolean } {
  const clean = orgName?.trim() ?? "";
  if (!prompt || clean.length < 2 || !prompt.includes(clean)) {
    return { text: prompt, changed: false };
  }

  const escaped = escapeRegExp(clean);
  let next = prompt;

  // 1. Always normalize explicit org-framing patterns (safe even for 2-char names)
  const quotedPattern = new RegExp(`([「『])${escaped}([」』])`, "g");
  next = next.replace(quotedPattern, `$1${placeholder}$2`);

  const introPattern = new RegExp(
    `(你是|作为|属于|服务于|代表|为|在|面向|本组织|所属组织[:：]?\\s*)(\\s*)${escaped}(?=[的之\\s，。；、,.:：!?！？「『]|$)`,
    "g",
  );
  next = next.replace(introPattern, `$1$2${placeholder}`);

  const lineStartPattern = new RegExp(`(^|\\n)${escaped}(?=的)`, "g");
  next = next.replace(lineStartPattern, `$1${placeholder}`);

  // 2. For distinctive names (>= 3 chars), also normalize other standalone occurrences
  // while skipping inline code spans, paths, URLs, and template variables.
  if (clean.length >= 3 && next.includes(clean)) {
    const standalone = new RegExp(
      `(?<![/\\\\.:=~\`{a-zA-Z0-9_])${escaped}(?![/\\\\.\`}a-zA-Z0-9_])`,
      "g",
    );
    // Split on inline code spans (`...`) so paths/identifiers inside backticks stay untouched
    const segments = next.split(/(`[^`]*`)/g);
    next = segments
      .map((seg, idx) => (idx % 2 === 1 ? seg : seg.replace(standalone, placeholder)))
      .join("");
  }

  return { text: next, changed: next !== prompt };
}

export function hasHardcodedOrgName(prompt: string, orgName?: string | null): boolean {
  return normalizeOrgNameMentionsToVariable(prompt, orgName).changed;
}
