import { onboardingPlatform } from "../plugins/connector-model.ts";
import { connectorModel, connectorModels, parsePluginQr,
  type PluginQrCard, type PluginQrFlow, type PluginQrPlatform } from "../plugins/connector-model.ts";
import type {
  AgentProfile,
  MatterLedgerDeliverableStatus,
  MatterLedgerItemStatus,
  MatterLedgerPatchInput,
} from "../../packages/agent/protocol.ts";
import { agentExternalUrl, isSafeAgentHref } from "./agent-links.ts";
import { tr } from "../shared/i18n.ts";

export type SnippetMetricTone = "neutral" | "accent" | "ready" | "warn" | "danger" | "muted";

export interface SummaryMetricItem {
  label: string;
  value: string;
  tone?: SnippetMetricTone;
  note?: string;
}

export interface SummarySnippetCard {
  type: "summary";
  title?: string;
  subtitle?: string;
  metrics: SummaryMetricItem[];
}

export interface TriageGroupSpec {
  id: string;
  label: string;
  tone?: SnippetMetricTone;
  defaultSelected?: boolean;
  ledgerStatus?: MatterLedgerItemStatus;
  deliverableStatus?: MatterLedgerDeliverableStatus;
}

export interface TriageItemSpec {
  id: string;
  group: string;
  title: string;
  reason?: string;
  badge?: string;
  badgeTone?: SnippetMetricTone;
  scope?: string;
  href?: string;
  linkLabel?: string;
  ledgerItemId?: string;
  deliverableId?: string;
  selected?: boolean;
}

export interface TriageSnippetCard {
  type: "triage";
  title: string;
  subtitle?: string;
  groups: TriageGroupSpec[];
  items: TriageItemSpec[];
  actionLabel?: string;
  actionPrompt?: string;
  selectable?: boolean;
}

export interface TableColumnSpec {
  key: string;
  label: string;
  kind?: "text" | "badge" | "link" | "mono";
  align?: "left" | "center" | "right";
}

export interface TableCellValue {
  text: string;
  tone?: SnippetMetricTone;
  href?: string;
}

export interface TableSnippetCard {
  type: "table";
  title?: string;
  subtitle?: string;
  columns: TableColumnSpec[];
  rows: Array<Record<string, TableCellValue>>;
  searchable?: boolean;
  defaultVisibleRows?: number;
}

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

export interface PartnerCreationSnippetCard {
  type: "partner_creation";
  taskId: string;
  runId?: string;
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

export interface ConnectorQrSnippetCard extends PluginQrCard {
  type: "connector_qr";
  flow?: "onboarding" | PluginQrFlow;
  platform: NonNullable<ReturnType<typeof onboardingPlatform>>;
  sessionId: string;
  endpointId?: string;
  verificationUri: string;
  sessionImage?: boolean;
  agentId?: string;
  agentName?: string;
  title?: string;
  description?: string;
  userCode?: string;
  scopes?: string[];
  label?: string;
  expiresAt?: number;
}

export type AgentSnippetCardData =
  | { type: "proactive" }
  | PartnerSnippetCard
  | PartnerCreationSnippetCard
  | TaskSnippetCard
  | ScheduleSnippetCard
  | PlaybookSnippetCard
  | MicroToolSnippetCard
  | ConnectorQrSnippetCard
  | ActionSnippetCard
  | SummarySnippetCard
  | TriageSnippetCard
  | TableSnippetCard;

const VALID_SNIPPET_TONES = new Set<SnippetMetricTone>(["neutral", "accent", "ready", "warn", "danger", "muted"]);
const VALID_LEDGER_ITEM_STATUS = new Set<MatterLedgerItemStatus>(["todo", "in_progress", "partial", "done", "deferred", "blocked"]);
const VALID_LEDGER_DEL_STATUS = new Set<MatterLedgerDeliverableStatus>(["draft", "open", "merged", "closed", "ready", "unknown"]);

function normalizeSnippetTone(raw: unknown): SnippetMetricTone | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "ok" || v === "success" || v === "green") return "ready";
  if (v === "warning" || v === "amber" || v === "orange") return "warn";
  if (v === "error" || v === "red" || v === "destructive") return "danger";
  if (v === "info" || v === "blue" || v === "primary") return "accent";
  if (VALID_SNIPPET_TONES.has(v as SnippetMetricTone)) return v as SnippetMetricTone;
  return undefined;
}

function inferGroupTone(label: string): SnippetMetricTone {
  if (/关闭|删除|废弃|失败|阻塞|高危|danger|close|reject|error/i.test(label)) return "danger";
  if (/确认|待定|暂留|警告|风险|优先|warn|hold|pending|review/i.test(label)) return "warn";
  if (/保留|完成|通过|合入|安全|keep|done|ok|ready|approve/i.test(label)) return "ready";
  if (/暂缓|忽略|低|defer|skip|muted/i.test(label)) return "muted";
  return "accent";
}

function inferGroupLedgerStatus(label: string): MatterLedgerItemStatus {
  if (/已完成|已关闭|已合入|已解决|\bdone\b/i.test(label)) return "done";
  if (/暂缓|延后|跳过|先不做|\bdefer/i.test(label)) return "deferred";
  if (/确认|待定|暂留|阻塞|卡|\bblock|\bhold/i.test(label)) return "blocked";
  if (/保留|推进|跟进|进行中|keep|active/i.test(label)) return "in_progress";
  return "todo";
}

function parseCellValue(raw: unknown): TableCellValue {
  if (typeof raw === "string") {
    return { text: cleanString(raw, 280) ?? "" };
  }
  if (typeof raw === "number" || typeof raw === "boolean") {
    return { text: String(raw) };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const text = cleanString(obj.text ?? obj.label ?? obj.value, 280) ?? "";
    const tone = normalizeSnippetTone(obj.tone ?? obj.status);
    const rawHref = cleanString(obj.href ?? obj.url, 1500);
    const href = rawHref && isSafeAgentHref(rawHref) ? rawHref : undefined;
    return {
      text,
      ...(tone ? { tone } : {}),
      ...(href ? { href } : {}),
    };
  }
  return { text: "" };
}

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

function referenceId(value: unknown): string | undefined {
  const id = typeof value === "string" ? value.trim() : "";
  return /^[a-zA-Z0-9_:-]{1,120}$/.test(id) ? id : undefined;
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

  if (rawType === "proactive") return { type: "proactive" };
  if (rawType === "partner_creation") {
    // Markdown may reference a host task but cannot supply a draft, revision or action.
    if (Object.keys(rec).some((key) => key !== "type" && key !== "taskId" && key !== "runId")) return null;
    const taskId = referenceId(rec.taskId);
    const runId = referenceId(rec.runId);
    if (!taskId || ("runId" in rec && !runId)) return null;
    return { type: "partner_creation", taskId, ...(runId ? { runId } : {}) };
  }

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

  if (rawType === "connector_qr" || connectorModels.some(p => p.legacyQrAlias === rawType) || rawType === "qr" || rawType === "qrcode") {
    const rawFlow = cleanString(rec.flow, 32)?.toLowerCase();
    const rawPlatform = cleanString(rec.platform, 120);
    const selected = parsePluginQr(rawType, rawFlow, rawPlatform);
    if (selected === null) return null;
    const flow = selected?.flow ?? (rawFlow === "onboarding" ? "onboarding" : undefined);
    const platform = selected?.platform ?? connectorModel(rawPlatform)?.platform ??
      onboardingPlatform(rawPlatform);
    const verificationUri = cleanString(rec.verificationUri ?? rec.verification_uri ?? rec.qrUrl ?? rec.url, 2000);
    const sessionId = cleanString(rec.sessionId ?? rec.session_id, 160) ?? "";
    const sessionImage = rec.sessionImage === true && !!sessionId && !!platform?.startsWith("ext:");
    if (!platform || (!sessionImage && (!verificationUri || !agentExternalUrl(verificationUri)))) return null;
    const endpointId = cleanString(rec.endpointId ?? rec.endpoint_id, 160);
    const agentId = cleanString(rec.agentId ?? rec.targetAgentId, 160);
    const agentName = cleanString(rec.agentName, 120);
    const title = cleanString(rec.title, 160);
    const description = cleanString(rec.description ?? rec.summary, 360);
    const userCode = cleanString(rec.userCode ?? rec.user_code, 64);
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
      verificationUri: sessionImage ? "" : verificationUri!,
      ...(sessionImage ? {sessionImage:true} : {}),
      ...(agentId ? { agentId } : {}),
      ...(agentName ? { agentName } : {}),
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(userCode ? { userCode } : {}),
      ...connectorModel(platform)?.qrOptions(rec),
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
        ? [{ label: rec.actionLabel ?? rec.cta ?? tr("前往查看", "View"), href: rec.href, tone: "primary" }]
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
      title: title || tr("快捷入口", "Quick Links"),
      ...(description ? { description } : {}),
      ...(badge ? { badge } : {}),
      actions,
    };
  }

  if (rawType === "summary" || rawType === "metrics" || rawType === "kpi" || rawType === "stats") {
    const title = cleanString(rec.title ?? rec.name, 140);
    const subtitle = cleanString(rec.subtitle ?? rec.description ?? rec.summary, 240);
    const rawMetrics = Array.isArray(rec.metrics)
      ? rec.metrics
      : Array.isArray(rec.items)
        ? rec.items
        : Array.isArray(rec.stats)
          ? rec.stats
          : [];
    const metrics: SummaryMetricItem[] = [];
    for (const entry of rawMetrics.slice(0, 6)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      const label = cleanString(item.label ?? item.name ?? item.title, 40);
      const rawVal = item.value ?? item.count;
      const value = typeof rawVal === "number"
        ? String(rawVal)
        : cleanString(rawVal, 40);
      if (!label || !value) continue;
      const tone = normalizeSnippetTone(item.tone ?? item.status) ?? inferGroupTone(label);
      const note = cleanString(item.note ?? item.detail ?? item.description, 80);
      metrics.push({
        label,
        value,
        tone,
        ...(note ? { note } : {}),
      });
    }
    if (metrics.length === 0) return null;
    return {
      type: "summary",
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      metrics,
    };
  }

  if (
    rawType === "triage"
    || rawType === "verdict_list"
    || rawType === "review_list"
    || rawType === "decision_list"
    || rawType === "checklist"
  ) {
    const title = cleanString(rec.title ?? rec.name, 140) || tr("处置清单", "Triage Checklist");
    const subtitle = cleanString(rec.subtitle ?? rec.description ?? rec.summary, 240);
    const rawItems = Array.isArray(rec.items) ? rec.items : [];
    if (rawItems.length === 0) return null;

    const groups: TriageGroupSpec[] = [];
    const groupIdSet = new Set<string>();
    const rawGroups = Array.isArray(rec.groups) ? rec.groups : [];
    for (const entry of rawGroups.slice(0, 8)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const g = entry as Record<string, unknown>;
      const id = cleanString(g.id ?? g.key ?? g.label, 48);
      const label = cleanString(g.label ?? g.title ?? g.name ?? id, 36);
      if (!id || !label || groupIdSet.has(id)) continue;
      groupIdSet.add(id);
      const tone = normalizeSnippetTone(g.tone ?? g.status) ?? inferGroupTone(label);
      const rawLedgerStatus = cleanString(g.ledgerStatus, 24);
      const ledgerStatus = rawLedgerStatus && VALID_LEDGER_ITEM_STATUS.has(rawLedgerStatus as MatterLedgerItemStatus)
        ? (rawLedgerStatus as MatterLedgerItemStatus)
        : undefined;
      const rawDelStatus = cleanString(g.deliverableStatus, 24);
      const deliverableStatus = rawDelStatus && VALID_LEDGER_DEL_STATUS.has(rawDelStatus as MatterLedgerDeliverableStatus)
        ? (rawDelStatus as MatterLedgerDeliverableStatus)
        : undefined;
      groups.push({
        id,
        label,
        tone,
        ...(g.defaultSelected === true ? { defaultSelected: true } : {}),
        ...(ledgerStatus ? { ledgerStatus } : {}),
        ...(deliverableStatus ? { deliverableStatus } : {}),
      });
    }

    const items: TriageItemSpec[] = [];
    const seenItemIds = new Set<string>();
    for (let idx = 0; idx < rawItems.length && items.length < 40; idx += 1) {
      const entry = rawItems[idx];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const it = entry as Record<string, unknown>;
      const itemTitle = cleanString(it.title ?? it.label ?? it.name, 140);
      if (!itemTitle) continue;
      let id = cleanString(it.id, 64) || `item-${idx + 1}`;
      if (seenItemIds.has(id)) id = `${id}-${idx + 1}`;
      seenItemIds.add(id);

      let group = cleanString(it.group ?? it.bucket ?? it.category ?? it.status, 48);
      if (!group) {
        group = groups[0]?.id ?? "default";
      }
      if (!groupIdSet.has(group)) {
        groupIdSet.add(group);
        groups.push({
          id: group,
          label: group === "default" ? tr("全部", "All") : group,
          tone: inferGroupTone(group),
        });
      }

      const reason = cleanString(it.reason ?? it.detail ?? it.summary ?? it.description, 280);
      const badge = cleanString(it.badge ?? it.tag ?? it.priority, 28);
      const badgeTone = normalizeSnippetTone(it.badgeTone ?? (badge && /优先|高|urgent|p0|p1/i.test(badge) ? "warn" : undefined));
      const scope = cleanString(it.scope ?? it.repo, 36);
      const rawHref = cleanString(it.href ?? it.url, 1500);
      const href = rawHref && isSafeAgentHref(rawHref) ? rawHref : undefined;
      const linkLabel = cleanString(it.linkLabel ?? it.linkText, 40);
      const ledgerItemId = cleanString(it.ledgerItemId, 80);
      const deliverableId = cleanString(it.deliverableId, 80);
      const selected = typeof it.selected === "boolean" ? it.selected : undefined;

      items.push({
        id,
        group,
        title: itemTitle,
        ...(reason ? { reason } : {}),
        ...(badge ? { badge } : {}),
        ...(badgeTone ? { badgeTone } : {}),
        ...(scope ? { scope } : {}),
        ...(href ? { href } : {}),
        ...(linkLabel ? { linkLabel } : {}),
        ...(ledgerItemId ? { ledgerItemId } : {}),
        ...(deliverableId ? { deliverableId } : {}),
        ...(selected !== undefined ? { selected } : {}),
      });
    }

    if (items.length === 0) return null;
    const actionLabel = cleanString(rec.actionLabel ?? rec.cta, 48);
    const actionPrompt = cleanString(rec.actionPrompt ?? rec.prompt, 1200);
    const selectable = rec.selectable !== false;

    return {
      type: "triage",
      title,
      ...(subtitle ? { subtitle } : {}),
      groups,
      items,
      ...(actionLabel ? { actionLabel } : {}),
      ...(actionPrompt ? { actionPrompt } : {}),
      selectable,
    };
  }

  if (rawType === "table" || rawType === "comparison" || rawType === "matrix") {
    const title = cleanString(rec.title ?? rec.name, 140);
    const subtitle = cleanString(rec.subtitle ?? rec.description ?? rec.summary, 240);
    const rawCols = Array.isArray(rec.columns) ? rec.columns : [];
    const rawRows = Array.isArray(rec.rows) ? rec.rows : [];
    if (rawRows.length === 0) return null;

    const columns: TableColumnSpec[] = [];
    const colKeySet = new Set<string>();
    for (const entry of rawCols.slice(0, 8)) {
      if (typeof entry === "string") {
        const key = cleanString(entry, 48);
        if (!key || colKeySet.has(key)) continue;
        colKeySet.add(key);
        columns.push({ key, label: key });
        continue;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const c = entry as Record<string, unknown>;
      const key = cleanString(c.key ?? c.id ?? c.label, 48);
      const label = cleanString(c.label ?? c.title ?? c.name ?? key, 48);
      if (!key || !label || colKeySet.has(key)) continue;
      colKeySet.add(key);
      const rawKind = cleanString(c.kind, 16)?.toLowerCase();
      const kind = rawKind === "badge" || rawKind === "link" || rawKind === "mono" ? rawKind : "text";
      const rawAlign = cleanString(c.align, 16)?.toLowerCase();
      const align = rawAlign === "center" || rawAlign === "right" ? rawAlign : "left";
      columns.push({ key, label, kind, align });
    }

    // Auto-derive columns from first row object if omitted
    if (columns.length === 0 && rawRows[0] && typeof rawRows[0] === "object" && !Array.isArray(rawRows[0])) {
      for (const k of Object.keys(rawRows[0] as Record<string, unknown>).slice(0, 8)) {
        const cleanKey = cleanString(k, 48);
        if (!cleanKey || colKeySet.has(cleanKey)) continue;
        colKeySet.add(cleanKey);
        columns.push({ key: cleanKey, label: cleanKey });
      }
    }
    if (columns.length === 0) return null;

    const rows: Array<Record<string, TableCellValue>> = [];
    for (const rawRow of rawRows.slice(0, 60)) {
      if (Array.isArray(rawRow)) {
        const rowObj: Record<string, TableCellValue> = {};
        columns.forEach((col, i) => {
          rowObj[col.key] = parseCellValue(rawRow[i]);
        });
        rows.push(rowObj);
      } else if (rawRow && typeof rawRow === "object") {
        const src = rawRow as Record<string, unknown>;
        const rowObj: Record<string, TableCellValue> = {};
        for (const col of columns) {
          rowObj[col.key] = parseCellValue(src[col.key]);
        }
        rows.push(rowObj);
      }
    }
    if (rows.length === 0) return null;

    const rawVisible = typeof rec.defaultVisibleRows === "number" ? Math.floor(rec.defaultVisibleRows) : undefined;
    const defaultVisibleRows = rawVisible && rawVisible >= 2 && rawVisible <= 30 ? rawVisible : undefined;
    const searchable = typeof rec.searchable === "boolean" ? rec.searchable : rows.length >= 6;

    return {
      type: "table",
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      columns,
      rows,
      searchable,
      ...(defaultVisibleRows ? { defaultVisibleRows } : {}),
    };
  }

  return null;
}

export function isWideSnippetCard(card: AgentSnippetCardData): boolean {
  return card.type === "summary" || card.type === "triage" || card.type === "table" || card.type === "partner_creation";
}

/**
 * Convert a user's current Triage card state (bucket assignments & selections) into an
 * incremental MatterWorkingLedger patch so decisions flow straight into the shared ledger.
 */
export function buildTriageLedgerPatch(
  card: TriageSnippetCard,
  itemGroupMap: ReadonlyMap<string, string>,
  selectedIds?: ReadonlySet<string>,
): MatterLedgerPatchInput {
  const groupById = new Map(card.groups.map((g) => [g.id, g]));
  const upsertItems: NonNullable<MatterLedgerPatchInput["upsertItems"]> = [];
  const upsertDeliverables: NonNullable<MatterLedgerPatchInput["upsertDeliverables"]> = [];
  const addDecisions: NonNullable<MatterLedgerPatchInput["addDecisions"]> = [];
  const seenDeliverableIds = new Set<string>();
  const groupCounts = new Map<string, number>();

  for (const item of card.items) {
    const currentGroupId = itemGroupMap.get(item.id) ?? item.group;
    const groupMeta = groupById.get(currentGroupId);
    const groupLabel = groupMeta?.label ?? currentGroupId;
    groupCounts.set(groupLabel, (groupCounts.get(groupLabel) ?? 0) + 1);

    const status: MatterLedgerItemStatus = groupMeta?.ledgerStatus ?? inferGroupLedgerStatus(groupLabel);
    const isSelected = selectedIds?.has(item.id) ?? false;
    const summaryPrefix = `[${groupLabel}${isSelected ? tr(" · 已选", " · Selected") : ""}]`;
    const summary = item.reason ? `${summaryPrefix} ${item.reason}` : summaryPrefix;

    let deliverableId = item.deliverableId;
    const mrMatch = `${item.title} ${item.linkLabel ?? ""} ${item.href ?? ""}`.match(/\/(?:-\/merge_requests|pull)\/(\d+)|([!#])(\d{1,7})\b/i);
    if (!deliverableId && (mrMatch || item.href)) {
      if (item.href && /\/(?:-\/merge_requests|pull)\/\d+/i.test(item.href)) {
        const isMr = /merge_requests/i.test(item.href);
        deliverableId = `del-triage-${item.id}`;
        if (!seenDeliverableIds.has(deliverableId)) {
          seenDeliverableIds.add(deliverableId);
          upsertDeliverables.push({
            id: deliverableId,
            kind: isMr ? "mr" : "pr",
            label: item.linkLabel || item.title.slice(0, 60),
            ...(item.scope ? { scope: item.scope } : {}),
            status: groupMeta?.deliverableStatus ?? "open",
            href: item.href,
            note: item.reason
              ? tr("{label}：{reason}", "{label}: {reason}", { label: groupLabel, reason: item.reason.slice(0, 60) })
              : groupLabel,
            ...(item.ledgerItemId ? { itemIds: [item.ledgerItemId] } : {}),
          });
        }
      }
    }

    upsertItems.push({
      ...(item.ledgerItemId ? { id: item.ledgerItemId } : {}),
      title: item.title,
      status,
      summary,
      ...(item.scope ? { scopes: [item.scope] } : {}),
      ...(deliverableId ? { deliverableIds: [deliverableId] } : {}),
    });

    if (status === "deferred") {
      addDecisions.push({
        title: tr("暂缓「{title}」", 'Deferred "{title}"', { title: item.title.slice(0, 60) }),
        detail: item.reason || tr("用户在处置清单中归类为「{group}」", 'User categorized as "{group}" in triage checklist', { group: groupLabel }),
        kind: "deferred",
        ...(item.ledgerItemId ? { itemId: item.ledgerItemId } : {}),
      });
    }
  }

  const summaryParts = [...groupCounts.entries()].map(([label, count]) => `${label} ${count}`);
  return {
    ...(upsertItems.length > 0 ? { upsertItems } : {}),
    ...(upsertDeliverables.length > 0 ? { upsertDeliverables } : {}),
    ...(addDecisions.length > 0 ? { addDecisions } : {}),
    deltaSummary: tr("{title}（{summary}）", "{title} ({summary})", {
      title: card.title,
      summary: summaryParts.join(" · "),
    }),
  };
}

/**
 * Build a crisp, self-contained execution prompt from the user's selected and categorized
 * items in a Triage card so the partner executes exactly what the user confirmed.
 */
export function buildTriageExecutionPrompt(
  card: TriageSnippetCard,
  itemGroupMap: ReadonlyMap<string, string>,
  selectedIds: ReadonlySet<string>,
): string {
  const groupById = new Map(card.groups.map((g) => [g.id, g]));
  const targetItems = selectedIds.size > 0
    ? card.items.filter((it) => selectedIds.has(it.id))
    : card.items;

  const byGroup = new Map<string, TriageItemSpec[]>();
  for (const item of targetItems) {
    const gid = itemGroupMap.get(item.id) ?? item.group;
    const list = byGroup.get(gid) ?? [];
    list.push(item);
    byGroup.set(gid, list);
  }

  const header = card.actionPrompt?.trim()
    || tr(
      "请按我在「{title}」中确认的分类与勾选项执行后续处理，并在完成后同步更新任务概览：",
      'Please execute the follow-up actions according to my confirmed categories and selections in "{title}", and update the task overview when done:',
      { title: card.title },
    );
  const lines: string[] = [header];

  for (const [gid, list] of byGroup) {
    const label = groupById.get(gid)?.label ?? gid;
    lines.push(
      `\n${tr("【{label}（{count} 项）】", list.length === 1 ? "[{label} ({count} item)]" : "[{label} ({count} items)]", { label, count: list.length })}`,
    );
    for (const item of list) {
      const refSuffix = item.href
        ? ` (${item.linkLabel ? `${item.linkLabel}: ` : ""}${item.href})`
        : (item.linkLabel ? ` (${item.linkLabel})` : "");
      lines.push(`- ${item.title}${refSuffix}`);
    }
  }

  return lines.join("\n");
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
  } else if (typeof parsed === "object" && "items" in parsed && Array.isArray(parsed.items)) {
    // Never reinterpret an invalid partner reference as a wrapper for nested cards.
    if ("type" in parsed && typeof parsed.type === "string" && parsed.type.trim().toLowerCase() === "partner_creation") return null;
    candidates = parsed.items;
  } else {
    candidates = [parsed];
  }

  const cards = candidates
    .slice(0, MAX_CARDS_PER_BLOCK)
    .map(parseSingleCard)
    .filter((card): card is AgentSnippetCardData => card !== null);

  return cards.length > 0 ? cards : null;
}

function normalizeAgentIdCore(raw: string): string {
  return raw.trim().toLowerCase().replace(/^@/, "").replace(/^agent:/, "").trim();
}

export function resolveAgentRef<T extends Pick<AgentProfile, "id" | "slug" | "name" | "archived">>(
  agents: T[],
  ref: string | { agentId?: string; slug?: string; name?: string },
): T | undefined {
  const active = agents.filter((a) => !a.archived);
  const archived = agents.filter((a) => a.archived);
  const tiers = active.length > 0
    ? (archived.length > 0 ? [active, archived] : [active])
    : [agents];

  const queries = typeof ref === "string"
    ? [ref]
    : [ref.agentId, ref.slug, ref.name].filter((v): v is string => Boolean(v && v.trim()));

  for (const pool of tiers) {
    for (const raw of queries) {
      const q = raw.trim();
      if (!q) continue;
      const lower = q.toLowerCase();
      const stripped = normalizeAgentIdCore(q);
      const nameQuery = lower.replace(/^@/, "").trim();

      const byId = pool.find((a) => {
        if (a.id === q || a.id.toLowerCase() === lower) return true;
        return Boolean(stripped) && normalizeAgentIdCore(a.id) === stripped;
      });
      if (byId) return byId;

      const bySlug = pool.find((a) => {
        const slugLower = a.slug.trim().toLowerCase();
        return slugLower === lower || (Boolean(stripped) && slugLower === stripped);
      });
      if (bySlug) return bySlug;

      const byName = pool.find((a) => {
        const agentName = a.name.trim().toLowerCase();
        return agentName === lower || (Boolean(nameQuery) && agentName === nameQuery);
      });
      if (byName) return byName;

      // Safe unambiguous ID prefix fallback (e.g. truncated UUID prefix or full UUID for agent:<uuid12>)
      if (stripped.length >= 6) {
        const prefixMatches = pool.filter((a) => {
          const core = normalizeAgentIdCore(a.id);
          if (!core) return false;
          return core.startsWith(stripped) || (core.length >= 8 && stripped.startsWith(core));
        });
        if (prefixMatches.length === 1) return prefixMatches[0];
      }
    }
  }

  return undefined;
}
