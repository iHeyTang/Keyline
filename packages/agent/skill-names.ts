export function pluginSkillParts(id: string) {
  const match = /^plugin:([^:]+):([^:]+)$/.exec(id);
  return match ? { slug: match[1], key: match[2] } : undefined;
}

/** Derive aliases from the visible set, never from installed-but-ungranted plugins. */
export function skillAliases(skills: readonly { id: string }[]) {
  const ids = new Set(skills.map(s => s.id.toLowerCase()));
  const byAlias = new Map<string, string | null>();
  for (const { id } of skills) {
    const alias = pluginSkillParts(id)?.key.toLowerCase();
    if (alias && !ids.has(alias)) byAlias.set(alias, byAlias.has(alias) ? null : id);
  }
  const aliases = new Map<string, string>();
  for (const [alias, id] of byAlias) if (id) aliases.set(id, alias);
  return aliases;
}

export function matchComposerSkill<T extends { id: string; name: string }>(skills: readonly T[], token: string) {
  const key = token.trim().toLowerCase();
  const exact = skills.find(s => s.id.trim().toLowerCase() === key);
  if (exact) return exact;
  const aliases = skillAliases(skills);
  const byAlias = skills.find(s => aliases.get(s.id) === key);
  if (byAlias) return byAlias;
  const matches = skills.filter(s => s.name.trim().toLowerCase() === key);
  return matches.length === 1 ? matches[0] : undefined;
}
