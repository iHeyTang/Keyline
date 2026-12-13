import type { AgentProfile } from "../../packages/agent/protocol.ts";
import { agentExternalUrl, isSafeAgentHref } from "./agent-links.ts";

export interface PartnerSnippetCard {
  type: "partner";
  agentId?: string;
  slug?: string;
  name?: string;
  role?: string;
  summary?: string;
  tags?: string[];
  actionLabel?: string;
  prefill?: string;
  showConfig?: boolean;
}

export interface TaskSnippetCard {
  type: "task";
  taskId: string;
  title?: string;
  summary?: string;
  actionLabel?: string;
}

export interface ActionSnippetButton {
  label: string;
  href: string;
  tone?: "primary" | "secondary";
}

export interface ActionSnippetCard {
  type: "action";
  title: string;
  description?: string;
  badge?: string;
  actions: ActionSnippetButton[];
}

export interface ScheduleSnippetCard {
  type: "schedule";
  title: string;
  text: string;
  reason?: string;
  cadence?: "once" | "hourly" | "daily" | "weekdays" | "weekly";
  time?: string;
  weekday?: number;
  agentId?: string;
  actionLabel?: string;
}

export interface PlaybookSnippetCard {
  type: "playbook";
  title: string;
  prompt: string;
  reason?: string;
  description?: string;
  slashSlug?: string;
  defaultMode?: "chat" | "task";
  taskId?: string;
  agentId?: string;
  actionLabel?: string;
}

export interface MicroToolSnippetCard {
  type: "micro_tool";
  title: string;
  brief: string;
  reason?: string;
  description?: string;
  sourceContext?: string;
  taskId?: string;
  agentId?: string;
  actionLabel?: string;
}

export interface ConnectorQrSnippetCard {
  type: "connector_qr";
  flow?: "onboarding" | "feishu_user_oauth";
  platform: "feishu" | "dingtalk" | "wechat";
  sessionId: string;
  endpointId?: string;
  verificationUri: string;
  agentId?: string;
  agentName?: string;
  title?: string;
  description?: string;
  userCode?: string;
  feishuRegion?: "feishu" | "lark";
  scopes?: string[];
  label?: string;
  expiresAt?: number;
}

export type AgentSnippetCardData =
  | PartnerSnippetCard
  | TaskSnippetCard
  | ScheduleSnippetCard
  | PlaybookSnippetCard
  | MicroToolSnippetCard
  | ConnectorQrSnippetCard
  | ActionSnippetCard;

const SNIPPET_LANGUAGES = new Set(["keyline-card", "keyline-snippet", "keyline"]);
const MAX_CARDS_PER_BLOCK = 8;

export function isSnippetFenceLanguage(language: string): boolean {
  return SNIPPET_LANGUAGES.has(language.trim().toLowerCase());
}

function cleanString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function cleanTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value
    .map((item) => cleanString(item, 32))
    .filter((item): item is string => Boolean(item))
    .slice(0, 6);
  return list.length > 0 ? list : undefined;
}

function parseSingleCard(raw: unknown): AgentSnippetCardData | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawType = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";

  if (rawType === "partner" || rawType === "agent") {
    const agentId = cleanString(rec.agentId ?? rec.id, 160);
    const slug = cleanString(rec.slug, 120);
    const name = cleanString(rec.name ?? rec.title, 120);
    if (!agentId && !slug && !name) return null;
    const role = cleanString(rec.role ?? rec.roleTitle ?? rec.subtitle, 120);
    const summary = cleanString(rec.summary ?? rec.description, 320);
    const tags = cleanTags(rec.tags);
    const actionLabel = cleanString(rec.actionLabel ?? rec.cta, 40);
    const prefill = cleanString(rec.prefill ?? rec.prompt ?? rec.message, 1200);
    const showConfig = rec.showConfig !== false;
    return {
      type: "partner",
      ...(agentId ? { agentId } : {}),
      ...(slug ? { slug } : {}),
      ...(name ? { name } : {}),
      ...(role ? { role } : {}),
      ...(summary ? { summary } : {}),
      ...(tags ? { tags } : {}),
      ...(actionLabel ? { actionLabel } : {}),
      ...(prefill ? { prefill } : {}),
      showConfig,
    };
  }

  if (rawType === "task" || rawType === "matter") {
    const taskId = cleanString(rec.taskId ?? rec.matterId ?? rec.id, 120);
    if (!taskId) return null;
    const title = cleanString(rec.title, 180);
    const summary = cleanString(rec.summary ?? rec.description, 320);
    const actionLabel = cleanString(rec.actionLabel ?? rec.cta, 40);
    return {
      type: "task",
      taskId,
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
      ...(actionLabel ? { actionLabel } : {}),
    };
  }

  if (rawType === "schedule" || rawType === "cron" || rawType === "reminder") {
    const title = cleanString(rec.title ?? rec.name, 160);
    const text = cleanString(rec.text ?? rec.prompt ?? rec.instruction ?? rec.description, 1200);
    if (!title && !text) return null;
    const reason = cleanString(rec.reason ?? rec.summary, 240);
    const rawCadence = cleanString(rec.cadence ?? rec.repeat, 24)?.toLowerCase();
    const cadence = rawCadence === "once" || rawCadence === "hourly" || rawCadence === "daily" || rawCadence === "weekdays" || rawCadence === "weekly"
      ? rawCadence
      : "daily";
    const rawTime = cleanString(rec.time ?? rec.timeOfDay, 12);
    const time = rawTime && /^\d{1,2}:\d{2}$/.test(rawTime)
      ? rawTime.padStart(5, "0")
      : undefined;
    const rawWeekday = typeof rec.weekday === "number" ? rec.weekday : Number(rec.weekday);
    const weekday = Number.isInteger(rawWeekday) && rawWeekday >= 0 && rawWeekday <= 6 ? rawWeekday : undefined;
    const agentId = cleanString(rec.agentId ?? rec.targetAgentId, 120);
    const actionLabel = cleanString(rec.actionLabel ?? rec.cta, 40);
    return {
      type: "schedule",
      title: title || text!.slice(0, 36),
      text: text || title!,
      ...(reason ? { reason } : {}),
      cadence,
      ...(time ? { time } : {}),
      ...(weekday !== undefined ? { weekday } : {}),
      ...(agentId ? { agentId } : {}),
      ...(actionLabel ? { actionLabel } : {}),
    };
  }

  if (rawType === "playbook" || rawType === "workflow" || rawType === "quick_action" || rawType === "routine") {
    const title = cleanString(rec.title ?? rec.name, 120);
    const prompt = cleanString(rec.prompt ?? rec.promptTemplate ?? rec.template ?? rec.text ?? rec.instruction, 2_400);
    if (!title && !prompt) return null;
    const reason = cleanString(rec.reason ?? rec.summary, 260);
    const description = cleanString(rec.description, 260);
    const rawSlug = cleanString(rec.slashSlug ?? rec.slug ?? rec.command, 64)?.replace(/^\/+/, "");
    const rawMode = cleanString(rec.defaultMode ?? rec.mode, 16)?.toLowerCase();
    const defaultMode: "chat" | "task" | undefined = rawMode === "task" ? "task" : rawMode === "chat" ? "chat" : undefined;
    const taskId = cleanString(rec.taskId ?? rec.matterId, 120);
    const agentId = cleanString(rec.agentId ?? rec.targetAgentId, 120);
    const actionLabel = cleanString(rec.actionLabel ?? rec.cta, 40);
    return {
      type: "playbook",
      title: title || prompt!.slice(0, 28),
      prompt: prompt || title!,
      ...(reason ? { reason } : {}),
      ...(description ? { description } : {}),
      ...(rawSlug ? { slashSlug: rawSlug } : {}),
      ...(defaultMode ? { defaultMode } : {}),
      ...(taskId ? { taskId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(actionLabel ? { actionLabel } : {}),
    };
  }

  if (rawType === "micro_tool" || rawType === "microtool" || rawType === "tool_suggestion" || rawType === "vibe_tool" || rawType === "create_tool") {
    const title = cleanString(rec.title ?? rec.name, 120);
    const brief = cleanString(rec.brief ?? rec.spec ?? rec.prompt ?? rec.description ?? rec.summary, 1_200);
    if (!title && !brief) return null;
    const reason = cleanString(rec.reason ?? rec.summary, 260);
    const description = cleanString(rec.description, 260);
    const sourceContext = cleanString(rec.sourceContext ?? rec.context, 3_600);
    const taskId = cleanString(rec.taskId ?? rec.matterId, 120);
    const agentId = cleanString(rec.agentId ?? rec.authorAgentId ?? rec.targetAgentId, 120);
    const actionLabel = cleanString(rec.actionLabel ?? rec.cta, 40);
    return {
      type: "micro_tool",
      title: title || brief!.slice(0, 28),
      brief: brief || title!,
      ...(reason ? { reason } : {}),
      ...(description ? { description } : {}),
      ...(sourceContext ? { sourceContext } : {}),
      ...(taskId ? { taskId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(actionLabel ? { actionLabel } : {}),
    };
  }

  if (rawType === "connector_qr" || rawType === "feishu_oauth" || rawType === "qr" || rawType === "qrcode") {
    const rawFlow = cleanString(rec.flow, 32)?.toLowerCase();
    const flow: "onboarding" | "feishu_user_oauth" | undefined =
      rawType === "feishu_oauth" || rawFlow === "feishu_user_oauth"
        ? "feishu_user_oauth"
        : rawFlow === "onboarding"
          ? "onboarding"
          : undefined;
    const rawPlatform = cleanString(rec.platform, 24)?.toLowerCase() ?? (flow === "feishu_user_oauth" ? "feishu" : undefined);
    const platform = rawPlatform === "feishu" || rawPlatform === "dingtalk" || rawPlatform === "wechat"
      ? rawPlatform
      : null;
    const verificationUri = cleanString(rec.verificationUri ?? rec.verification_uri ?? rec.qrUrl ?? rec.url, 2000);
    if (!platform || !verificationUri || !agentExternalUrl(verificationUri)) return null;
    const sessionId = cleanString(rec.sessionId ?? rec.session_id, 160) ?? "";
    const endpointId = cleanString(rec.endpointId ?? rec.endpoint_id, 160);
    const agentId = cleanString(rec.agentId ?? rec.targetAgentId, 160);
    const agentName = cleanString(rec.agentName, 120);
    const title = cleanString(rec.title, 160);
    const description = cleanString(rec.description ?? rec.summary, 360);
    const userCode = cleanString(rec.userCode ?? rec.user_code, 64);
    const rawRegion = cleanString(rec.feishuRegion ?? rec.region, 16)?.toLowerCase();
    const feishuRegion = rawRegion === "lark" ? "lark" : rawRegion === "feishu" ? "feishu" : undefined;
    const scopes = Array.isArray(rec.scopes)
      ? rec.scopes.map((s) => cleanString(s, 80)).filter((s): s is string => Boolean(s)).slice(0, 16)
      : undefined;
    const label = cleanString(rec.label, 80);
    const rawExpires = typeof rec.expiresAt === "number" ? rec.expiresAt : Number(rec.expiresAt);
    const expiresAt = Number.isFinite(rawExpires) && rawExpires > 0 ? Math.floor(rawExpires) : undefined;
    return {
      type: "connector_qr",
      ...(flow ? { flow } : {}),
      platform,
      sessionId,
      ...(endpointId ? { endpointId } : {}),
      verificationUri,
      ...(agentId ? { agentId } : {}),
      ...(agentName ? { agentName } : {}),
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(userCode ? { userCode } : {}),
      ...(feishuRegion ? { feishuRegion } : {}),
      ...(scopes?.length ? { scopes } : {}),
      ...(label ? { label } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  }

  if (rawType === "action" || rawType === "actions" || rawType === "link" || rawType === "links" || rawType === "callout") {
    const title = cleanString(rec.title ?? rec.name, 160);
    const description = cleanString(rec.description ?? rec.summary, 360);
    const badge = cleanString(rec.badge, 40);
    const rawActions = Array.isArray(rec.actions)
      ? rec.actions
      : rec.href
        ? [{ label: rec.actionLabel ?? rec.cta ?? "前往查看", href: rec.href, tone: "primary" }]
        : [];
    const actions: ActionSnippetButton[] = [];
    for (const entry of rawActions.slice(0, 6)) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const label = cleanString(item.label ?? item.title, 60);
      const href = cleanString(item.href ?? item.url, 1500);
      if (!label || !href || !isSafeAgentHref(href)) continue;
      const tone = item.tone === "primary" || item.style === "primary" ? "primary" : "secondary";
      actions.push({ label, href, tone });
    }
    if (!title && actions.length === 0) return null;
    if (actions.length > 0 && !actions.some((a) => a.tone === "primary")) {
      actions[0]!.tone = "primary";
    }
    return {
      type: "action",
      title: title || "快捷入口",
      ...(description ? { description } : {}),
      ...(badge ? { badge } : {}),
      actions,
    };
  }

  return null;
}

function parseJsonTolerant(source: string): unknown {
  const trimmed = source.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Tolerate trailing commas before `}` or `]` that LLMs occasionally emit
    const withoutTrailingCommas = trimmed.replace(/,\s*([}\]])/g, "$1");
    try {
      return JSON.parse(withoutTrailingCommas);
    } catch {
      return null;
    }
  }
}

export function parseAgentSnippetBlock(source: string): AgentSnippetCardData[] | null {
  const parsed = parseJsonTolerant(source);
  if (!parsed) return null;

  let candidates: unknown[];
  if (Array.isArray(parsed)) {
    candidates = parsed;
  } else if (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as Record<string, unknown>).items)) {
    candidates = (parsed as Record<string, unknown>).items as unknown[];
  } else {
    candidates = [parsed];
  }

  const cards = candidates
    .slice(0, MAX_CARDS_PER_BLOCK)
    .map(parseSingleCard)
    .filter((card): card is AgentSnippetCardData => card !== null);

  return cards.length > 0 ? cards : null;
}

export function resolveAgentRef<T extends Pick<AgentProfile, "id" | "slug" | "name" | "archived">>(
  agents: T[],
  ref: string | { agentId?: string; slug?: string; name?: string },
): T | undefined {
  const active = agents.filter((a) => !a.archived);
  const pool = active.length > 0 ? active : agents;

  const queries = typeof ref === "string"
    ? [ref]
    : [ref.agentId, ref.slug, ref.name].filter((v): v is string => Boolean(v && v.trim()));

  for (const raw of queries) {
    const q = raw.trim();
    if (!q) continue;
    const lower = q.toLowerCase();
    const stripped = lower.replace(/^@/, "").replace(/^agent:/, "");

    const byId = pool.find((a) => a.id === q || a.id.toLowerCase() === lower);
    if (byId) return byId;

    const bySlug = pool.find((a) => a.slug.toLowerCase() === lower || a.slug.toLowerCase() === stripped);
    if (bySlug) return bySlug;

    const byName = pool.find((a) => a.name.trim().toLowerCase() === lower);
    if (byName) return byName;
  }

  return undefined;
}
