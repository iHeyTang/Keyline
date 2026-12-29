export function normalizeMemoryName(value: string) {
  return value.normalize("NFKC").trim().toLowerCase();
}

export function isDeviceMemoryScope(scope: string): boolean {
  return normalizeMemoryName(scope).startsWith("device:");
}

export function isCurrentDeviceMemoryScope(scope: string, localDeviceId?: string | null): boolean {
  const cleanId = localDeviceId ? normalizeMemoryName(localDeviceId) : "";
  if (!cleanId) return false;
  return normalizeMemoryName(scope) === `device:${cleanId}`;
}

export function describeMemoryScope(scope: string) {
  const normalized = normalizeMemoryName(scope);
  if (normalized === "global") return { id: "global", name: "", priority: 0 };
  const match = /^(project|space|topic|task|channel|device):(.+)$/.exec(normalized);
  const rawKind = match?.[1] ?? "topic";
  const kind = rawKind === "space" ? "project" : rawKind;
  const name = (match?.[2] ?? normalized).trim();
  const priority = kind === "task" ? 3 : kind === "project" || kind === "channel" ? 2 : 1;
  return { id: `${kind}:${name}`, name, priority };
}

function mentions(text: string, name: string) {
  if (!name) return false;
  if (!/^[a-z0-9][a-z0-9 ._-]*$/.test(name)) return text.includes(name);
  const escaped = name.replace(/[.]/g, "\\.");
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(text);
}

export function memoryScopeMentions(request: string, scope: string, aliases: { scope: string; alias: string }[] = []) {
  const text = normalizeMemoryName(request);
  const { id, name } = describeMemoryScope(scope);
  if (id.startsWith("device:")) return false;
  return mentions(text, name) || aliases.some(({ scope: owner, alias }) => owner === id && mentions(text, alias));
}

export function memoryScopeMatcher(request: string, knownScopes: string[], recentScopes: string[],
  aliases: { scope: string; alias: string }[] = [],
) {
  const text = normalizeMemoryName(request);
  const scoped = knownScopes
    .map(describeMemoryScope)
    .filter(({ id, priority }) => priority > 0 && priority < 3 && !id.startsWith("device:"));
  const continuing = /^(?:继续[。.!！]?$|接着[做说看]?[。.!！]?$|(?:这个|该)(?:项目|主题)|(?:忘记|忘掉|更新|删除)(?:刚才|上一条|这条|那条)|continue[.!]?$|(?:this|same) (?:project|topic)\b|(?:forget|update|remove) (?:this|that|the last) (?:memory|preference)\b)/i.test(text);
  const recent = [...new Set(
    recentScopes
      .map((scope) => describeMemoryScope(scope).id)
      .filter((id) => id !== "global" && !id.startsWith("task:") && !id.startsWith("device:")),
  )];
  const inherited = continuing && !scoped.some(({ id }) => memoryScopeMentions(text, id, aliases)) && recent.length === 1 ? recent[0] : undefined;
  return (scope: string) => {
    const { id, priority } = describeMemoryScope(scope);
    if (id.startsWith("device:")) return false;
    return priority === 0 || id === inherited || memoryScopeMentions(text, scope, aliases);
  };
}
