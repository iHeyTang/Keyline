const uuidLink = /^keyline:\/\/(message|artifact)\/([a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})$/u;
const taskNewLink = /^keyline:\/\/task\/new(?:\?([^#\s]*))?$/u;
const taskLink = /^keyline:\/\/task\/([a-zA-Z0-9._:-]{1,120})$/u;
const docLink = /^keyline:\/\/doc\/([a-zA-Z0-9._:-]{1,120})$/u;
const wikiLink = /^keyline:\/\/wiki\/([^/?#\s]+)\/([^?#\s]+?)(?:\?([^#\s]*))?(?:#[^\s]*)?$/u;
const inboxLink = /^keyline:\/\/inbox\/?$/u;
const toolsLink = /^keyline:\/\/tools\/?$/u;
const toolLink = /^keyline:\/\/tool\/([^/?#\s]+)$/u;
const toolNewLink = /^keyline:\/\/tool\/new(?:\?([^#\s]*))?$/u;
const playbookNewLink = /^keyline:\/\/playbook\/new(?:\?([^#\s]*))?$/u;
const agentLink = /^keyline:\/\/(?:agent|partner)\/([^/?#\s]+)(?:\/(chat|config))?(?:\?([^#\s]*))?(?:#(config))?$/u;
const scheduleNewLink = /^keyline:\/\/schedule\/new(?:\?([^#\s]*))?$/u;

export interface WikiLinkHighlightDiff {
  seqs?: number[];
  fromRevision?: number;
  toRevision?: number;
}

function parseWikiHighlightDiffParams(rawQuery?: string): WikiLinkHighlightDiff | undefined {
  if (!rawQuery) return undefined;
  const params = new URLSearchParams(rawQuery);
  const parsePosInt = (raw: string | null): number | undefined => {
    if (!raw || !/^\d{1,12}$/u.test(raw.trim())) return undefined;
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };
  const parseNonNegInt = (raw: string | null): number | undefined => {
    if (!raw || !/^\d{1,12}$/u.test(raw.trim())) return undefined;
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };

  const rawSeqs = params.get("seqs");
  let seqs: number[] | undefined;
  if (rawSeqs) {
    const parsed = [...new Set(
      rawSeqs
        .split(",")
        .slice(0, 32)
        .map((part) => parsePosInt(part))
        .filter((n): n is number => n !== undefined),
    )].sort((a, b) => a - b);
    if (parsed.length > 0) seqs = parsed;
  }
  if (!seqs) {
    const rev = parsePosInt(params.get("rev"));
    if (rev !== undefined) seqs = [rev];
  }

  const fromRevision = parseNonNegInt(params.get("from"));
  const toRevision = parsePosInt(params.get("to"));
  const hasRange = toRevision !== undefined && (fromRevision === undefined || fromRevision < toRevision);

  if (!seqs && !hasRange) return undefined;
  return {
    ...(seqs ? { seqs } : {}),
    ...(hasRange && fromRevision !== undefined ? { fromRevision } : {}),
    ...(hasRange && toRevision !== undefined ? { toRevision } : {}),
  };
}

export function buildWikiInternalUrl(
  projectId: string,
  relativePath: string,
  highlightDiff?: WikiLinkHighlightDiff | null,
): string {
  const encodedPath = relativePath
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
  const base = `keyline://wiki/${encodeURIComponent(projectId)}/${encodedPath}`;
  if (!highlightDiff) return base;

  const params = new URLSearchParams();
  const normalizedSeqs = highlightDiff.seqs
    ? [...new Set(highlightDiff.seqs.filter((s) => Number.isSafeInteger(s) && s > 0))].sort((a, b) => a - b).slice(0, 32)
    : [];
  if (normalizedSeqs.length === 1) {
    params.set("rev", String(normalizedSeqs[0]));
  } else if (normalizedSeqs.length > 1) {
    params.set("seqs", normalizedSeqs.join(","));
  } else if (
    typeof highlightDiff.toRevision === "number"
    && Number.isSafeInteger(highlightDiff.toRevision)
    && highlightDiff.toRevision > 0
  ) {
    if (
      typeof highlightDiff.fromRevision === "number"
      && Number.isSafeInteger(highlightDiff.fromRevision)
      && highlightDiff.fromRevision >= 0
      && highlightDiff.fromRevision < highlightDiff.toRevision
    ) {
      params.set("from", String(highlightDiff.fromRevision));
    }
    params.set("to", String(highlightDiff.toRevision));
  }

  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export type AgentInternalLink =
  | { kind: "browser"; tabId: string; url?: never }
  | { kind: "browser"; url: string; tabId?: never }
  | { kind: "message"; id: string }
  | { kind: "artifact"; id: string }
  | { kind: "task"; id: string }
  | { kind: "task_new"; text?: string; projectId?: string; agentId?: string }
  | { kind: "doc"; id: string }
  | { kind: "wiki"; projectId: string; relativePath: string; highlightDiff?: WikiLinkHighlightDiff }
  | { kind: "inbox" }
  | { kind: "tool"; id?: string }
  | {
      kind: "tool_new";
      title?: string;
      brief?: string;
      sourceContext?: string;
      taskId?: string;
      agentId?: string;
    }
  | {
      kind: "playbook_new";
      title?: string;
      prompt?: string;
      slashSlug?: string;
      description?: string;
      defaultMode?: "chat" | "task";
      taskId?: string;
      agentId?: string;
    }
  | { kind: "agent"; id: string; view: "chat" | "config"; prefill?: string }
  | {
      kind: "schedule_new";
      title?: string;
      text?: string;
      cadence?: "once" | "hourly" | "daily" | "weekdays" | "weekly";
      time?: string;
      weekday?: number;
      agentId?: string;
    }
  | { kind: "record"; id: string; extensionId: string };

export function agentInternalLink(href: string): AgentInternalLink | undefined {
  const trimmed = href.trim();
  if (!trimmed.startsWith("keyline://")) return undefined;

  const tab = /^keyline:\/\/browser\/tab\/([a-zA-Z0-9_-]{1,96})$/u.exec(trimmed);
  if (tab) return { kind: "browser", tabId: tab[1]! };
  const browser = /^keyline:\/\/browser\/open\?url=([^&#\s]+)$/u.exec(trimmed);
  if (browser) {
    try {
      const value = decodeURIComponent(browser[1]!);
      if (value.length > 2048 || /[\u0000-\u001f\u007f]/u.test(value)) return;
      const url = agentExternalUrl(value);
      if (url && url.href.length <= 2048) return { kind: "browser", url: url.href };
    } catch { /* Ignore malformed escapes. */ }
    return;
  }

  if (inboxLink.test(trimmed)) {
    return { kind: "inbox" };
  }

  if (toolsLink.test(trimmed)) {
    return { kind: "tool" };
  }

  const toolNewMatch = toolNewLink.exec(trimmed);
  if (toolNewMatch && toolNewMatch[0] === trimmed) {
    const params = new URLSearchParams(toolNewMatch[1] ?? "");
    const title = params.get("title")?.trim().slice(0, 120) || undefined;
    const brief = params.get("brief")?.trim().slice(0, 1_200) || undefined;
    const sourceContext = params.get("sourceContext")?.trim().slice(0, 4_000) || undefined;
    const taskId = params.get("taskId")?.trim().slice(0, 120) || undefined;
    const agentId = params.get("agentId")?.trim().slice(0, 120) || undefined;
    return {
      kind: "tool_new",
      ...(title ? { title } : {}),
      ...(brief ? { brief } : {}),
      ...(sourceContext ? { sourceContext } : {}),
      ...(taskId ? { taskId } : {}),
      ...(agentId ? { agentId } : {}),
    };
  }

  const playbookNewMatch = playbookNewLink.exec(trimmed);
  if (playbookNewMatch && playbookNewMatch[0] === trimmed) {
    const params = new URLSearchParams(playbookNewMatch[1] ?? "");
    const title = params.get("title")?.trim().slice(0, 120) || undefined;
    const prompt = (params.get("prompt") ?? params.get("promptTemplate"))?.trim().slice(0, 2_400) || undefined;
    const slashSlug = params.get("slashSlug")?.trim().replace(/^\/+/, "").slice(0, 64) || undefined;
    const description = params.get("description")?.trim().slice(0, 240) || undefined;
    const rawMode = params.get("mode")?.trim().toLowerCase();
    const defaultMode: "chat" | "task" | undefined = rawMode === "task" ? "task" : rawMode === "chat" ? "chat" : undefined;
    const taskId = params.get("taskId")?.trim().slice(0, 120) || undefined;
    const agentId = params.get("agentId")?.trim().slice(0, 120) || undefined;
    return {
      kind: "playbook_new",
      ...(title ? { title } : {}),
      ...(prompt ? { prompt } : {}),
      ...(slashSlug ? { slashSlug } : {}),
      ...(description ? { description } : {}),
      ...(defaultMode ? { defaultMode } : {}),
      ...(taskId ? { taskId } : {}),
      ...(agentId ? { agentId } : {}),
    };
  }

  const toolMatch = toolLink.exec(trimmed);
  if (toolMatch && toolMatch[0] === trimmed) {
    try {
      const id = decodeURIComponent(toolMatch[1]!).trim();
      if (!id || id.length > 160 || /[\u0000-\u001f\u007f/\\]/u.test(id) || id === "." || id === "..") {
        return undefined;
      }
      return { kind: "tool", id };
    } catch {
      return undefined;
    }
  }

  const schedMatch = scheduleNewLink.exec(trimmed);
  if (schedMatch && schedMatch[0] === trimmed) {
    const params = new URLSearchParams(schedMatch[1] ?? "");
    const title = params.get("title")?.trim().slice(0, 160) || undefined;
    const text = params.get("text")?.trim().slice(0, 1200) || undefined;
    const rawCadence = params.get("cadence")?.trim().toLowerCase();
    const cadence = rawCadence === "once" || rawCadence === "hourly" || rawCadence === "daily" || rawCadence === "weekdays" || rawCadence === "weekly"
      ? rawCadence
      : undefined;
    const rawTime = params.get("time")?.trim();
    const time = rawTime && /^\d{2}:\d{2}$/.test(rawTime) ? rawTime : undefined;
    const rawWeekday = params.get("weekday");
    const weekdayNum = rawWeekday !== null && rawWeekday !== "" ? Number(rawWeekday) : NaN;
    const weekday = Number.isInteger(weekdayNum) && weekdayNum >= 0 && weekdayNum <= 6 ? weekdayNum : undefined;
    const agentId = params.get("agentId")?.trim().slice(0, 120) || undefined;
    return {
      kind: "schedule_new",
      ...(title ? { title } : {}),
      ...(text ? { text } : {}),
      ...(cadence ? { cadence } : {}),
      ...(time ? { time } : {}),
      ...(weekday !== undefined ? { weekday } : {}),
      ...(agentId ? { agentId } : {}),
    };
  }

  const record = /^keyline:\/\/extension\/([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)\/record\/([^/?#\s]+)$/u.exec(trimmed);
  if (record && record[0] === trimmed && record[1].length <= 100 && record[2].length <= 3072) {
    try {
      const id = decodeURIComponent(record[2]);
      if (id.length && id.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(id)) {
        return { kind: "record", id, extensionId: record[1] };
      }
    } catch {
      return undefined;
    }
  }

  const agentMatch = agentLink.exec(trimmed);
  if (agentMatch && agentMatch[0] === trimmed) {
    try {
      const id = decodeURIComponent(agentMatch[1]!).trim();
      if (!id || id.length > 160 || /[\u0000-\u001f\u007f/\\]/u.test(id) || id === "." || id === "..") {
        return undefined;
      }
      const view: "chat" | "config" = agentMatch[2] === "config" || agentMatch[4] === "config" ? "config" : "chat";
      let prefill: string | undefined;
      if (agentMatch[3]) {
        const params = new URLSearchParams(agentMatch[3]);
        const rawPrefill = params.get("prefill") ?? params.get("prompt") ?? params.get("message");
        if (rawPrefill && rawPrefill.trim()) {
          prefill = rawPrefill.trim().slice(0, 1200);
        }
      }
      return { kind: "agent", id, view, ...(prefill ? { prefill } : {}) };
    } catch {
      return undefined;
    }
  }

  const taskNewMatch = taskNewLink.exec(trimmed);
  if (taskNewMatch && taskNewMatch[0] === trimmed) {
    const params = new URLSearchParams(taskNewMatch[1] ?? "");
    const title = params.get("title")?.trim().slice(0, 160) || undefined;
    const rawText = (params.get("text") ?? params.get("prompt") ?? params.get("description") ?? params.get("body"))
      ?.replace(/\r\n?/g, "\n").trim().slice(0, 4_000) || undefined;
    const text = title && rawText && !rawText.includes(title)
      ? `${title}\n${rawText}`.slice(0, 4_000)
      : (rawText || title);
    const projectId = (params.get("projectId") ?? params.get("project"))?.trim().slice(0, 120) || undefined;
    const agentId = (params.get("agentId") ?? params.get("assigneeId") ?? params.get("ownerAgentId"))
      ?.trim().slice(0, 120) || undefined;
    return {
      kind: "task_new",
      ...(text ? { text } : {}),
      ...(projectId ? { projectId } : {}),
      ...(agentId ? { agentId } : {}),
    };
  }

  const taskMatch = taskLink.exec(trimmed);
  if (taskMatch && taskMatch[0] === trimmed) {
    const rawId = taskMatch[1]!;
    const isUuid = /^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/u.test(rawId);
    return { kind: "task", id: isUuid ? rawId.toLowerCase() : rawId };
  }

  const docMatch = docLink.exec(trimmed);
  if (docMatch && docMatch[0] === trimmed) {
    const rawId = docMatch[1]!;
    const isUuid = /^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/u.test(rawId);
    return { kind: "doc", id: isUuid ? rawId.toLowerCase() : rawId };
  }

  const wikiMatch = wikiLink.exec(trimmed);
  if (wikiMatch && wikiMatch[0] === trimmed) {
    try {
      const projectId = decodeURIComponent(wikiMatch[1]!).trim();
      const rawSegs = wikiMatch[2]!.split("/").filter(Boolean);
      if (!projectId || projectId.length > 120 || /[\u0000-\u001f\u007f/\\]/u.test(projectId) || rawSegs.length === 0) {
        return undefined;
      }
      const decodedSegs = rawSegs.map((seg) => decodeURIComponent(seg));
      if (decodedSegs.some((seg) => !seg || seg === "." || seg === ".." || /[\u0000-\u001f\u007f\\]/u.test(seg))) {
        return undefined;
      }
      const relativePath = decodedSegs.join("/");
      if (relativePath.length > 1_024) return undefined;
      const highlightDiff = parseWikiHighlightDiffParams(wikiMatch[3]);
      return {
        kind: "wiki",
        projectId,
        relativePath,
        ...(highlightDiff ? { highlightDiff } : {}),
      };
    } catch {
      return undefined;
    }
  }

  const match = uuidLink.exec(trimmed);
  if (match && match[0] === trimmed) {
    return { kind: match[1] as "message" | "artifact", id: match[2]!.toLowerCase() };
  }

  return undefined;
}

export function agentExternalUrl(href: string): URL | undefined {
  if (!/^https?:\/\//i.test(href)) return undefined;
  try {
    const url = new URL(href);
    if (url.hostname && !url.username && !url.password) return url;
  } catch {
    return undefined;
  }
}

export function isSafeAgentHref(href: string): boolean {
  return Boolean(agentInternalLink(href) || agentExternalUrl(href));
}
