const internalLink = /^keyline:\/\/(message|task|artifact)\/([a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})$/u;

export function agentInternalLink(href: string) {
  const record = /^keyline:\/\/extension\/([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)\/record\/([^/?#\s]+)$/u.exec(href);
  if (record && record[0] === href && record[1].length <= 100 && record[2].length <= 3072) {
    try {
      const id = decodeURIComponent(record[2]);
      if (id.length && id.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(id)) return { kind: "record" as const, id, extensionId: record[1] };
    } catch { return undefined; }
  }
  const match = href.match(internalLink);
  return match?.[0] === href ? { kind: match[1] as "task" | "message" | "artifact", id: match[2].toLowerCase() } : undefined;
}

export function agentExternalUrl(href: string): URL | undefined {
  if (!/^https?:\/\//i.test(href)) return undefined;
  try {
    const url = new URL(href);
    if (url.hostname && !url.username && !url.password) return url;
  } catch { return undefined; }
}
