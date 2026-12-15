import {
  extractMentionTokens,
  matchMentionTextInBody,
  resolveMentionToken,
  type MentionableAgent,
} from "../../packages/agent/agent-mention.ts";

export function buildCanonicalPartnerHref(
  agentId: string,
  view: "chat" | "config",
  prefill?: string,
): string {
  const base = `keyline://agent/${encodeURIComponent(agentId)}${view === "config" ? "/config" : ""}`;
  if (view === "chat" && prefill) {
    return `${base}?prefill=${encodeURIComponent(prefill)}`;
  }
  return base;
}

export function resolveMatterComposerTargetAgent<T extends MentionableAgent>(
  text: string,
  agents: readonly T[],
  ownerAgentId?: string | null,
): T | undefined {
  if (!text.trim() || agents.length === 0) return undefined;
  const activeAgents = agents.filter((a) => !a.archived);
  if (activeAgents.length === 0) return undefined;
  const tokens = extractMentionTokens(text, activeAgents);
  if (tokens.length === 0) return undefined;

  const matched: T[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const resolved = resolveMentionToken(activeAgents, token);
    if (resolved && !seen.has(resolved.id)) {
      seen.add(resolved.id);
      matched.push(resolved);
    }
  }
  if (matched.length !== 1) return undefined;
  const target = matched[0]!;
  if (ownerAgentId && target.id === ownerAgentId) return undefined;
  return target;
}

export function buildMatterPartnerSummonDraft(
  currentText: string,
  partner: MentionableAgent,
  agents: readonly MentionableAgent[],
  prefill?: string,
): string {
  const mention = `@${partner.name.trim()}`;
  const pool = agents.some((a) => a.id === partner.id) ? agents : [...agents, partner];

  const mentionsPartner = (text: string): boolean => {
    const tokens = extractMentionTokens(text, pool);
    return tokens.some((token) => resolveMentionToken(pool, token)?.id === partner.id);
  };

  const cleanPrefill = prefill?.trim();
  if (cleanPrefill) {
    return mentionsPartner(cleanPrefill) ? cleanPrefill : `${mention} ${cleanPrefill}`;
  }

  const trimmed = currentText.trim();
  if (!trimmed) {
    return `${mention} `;
  }

  if (mentionsPartner(currentText)) {
    return trimmed.toLowerCase() === mention.toLowerCase() ? `${mention} ` : currentText;
  }

  // If the draft only contains a single leading @OtherPartner with no task text yet, replace cleanly.
  const existingTokens = extractMentionTokens(trimmed, pool);
  if (
    existingTokens.length === 1
    && trimmed.toLowerCase() === `@${existingTokens[0]!.toLowerCase()}`
    && Boolean(resolveMentionToken(pool, existingTokens[0]!))
  ) {
    return `${mention} `;
  }

  return `${mention} ${currentText.trimStart()}`;
}

export function removeMatterPartnerMention(text: string, partner: MentionableAgent): string {
  const matched = matchMentionTextInBody(partner, text);
  if (!matched) return text;

  const escaped = matched.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = text
    .replace(new RegExp(`${escaped}[ \\t]*`, "gi"), "")
    .replace(/^[ \t]+/, "")
    .replace(/[ \t]{2,}/g, " ");
  return stripped.trim() ? stripped : "";
}
