import { progressText } from "./run-progress.ts";
import { createHash } from "node:crypto";
import { isCustomDecisionOptionId } from "./protocol.ts";
import type {
  ApprovalRequest,
  Artifact,
  BackgroundTask,
  MatterDocument,
  MatterLedgerDecision,
  MatterLedgerDecisionKind,
  MatterLedgerDeliverable,
  MatterLedgerDeliverableKind,
  MatterLedgerDeliverableStatus,
  MatterLedgerItem,
  MatterLedgerItemStatus,
  MatterLedgerPatchInput,
  MatterLedgerTurnDelta,
  MatterWorkingLedger,
} from "./protocol.ts";

const LEDGER_FENCE_RE = /```[ \t]*keyline-ledger[ \t]*\r?\n([\s\S]*?)```/gi;
const CARD_FENCE_RE = /```[ \t]*(?:keyline-card|keyline-snippet|keyline)[ \t]*\r?\n([\s\S]*?)```/gi;
const SAFE_HREF_RE = /^(?:keyline:\/\/|https?:\/\/)/i;

const VALID_ITEM_STATUS = new Set<MatterLedgerItemStatus>([
  "todo",
  "in_progress",
  "partial",
  "done",
  "deferred",
  "blocked",
]);

const VALID_DELIVERABLE_KIND = new Set<MatterLedgerDeliverableKind>([
  "mr",
  "pr",
  "branch",
  "commit",
  "doc",
  "artifact",
  "link",
]);

const VALID_DELIVERABLE_STATUS = new Set<MatterLedgerDeliverableStatus>([
  "draft",
  "open",
  "merged",
  "closed",
  "ready",
  "unknown",
]);

const VALID_DECISION_KIND = new Set<MatterLedgerDecisionKind>([
  "decided",
  "deferred",
  "constraint",
]);

const MAX_ITEMS = 32;
const MAX_DELIVERABLES = 32;
const MAX_DECISIONS = 24;
const MAX_TURN_DELTAS = 24;

export interface MatterLedgerSummaryStats {
  totalItems: number;
  doneCount: number;
  partialCount: number;
  inProgressCount: number;
  todoCount: number;
  deferredCount: number;
  blockedCount: number;
  unfinishedCount: number;
  totalDeliverables: number;
  openDeliverableCount: number;
  draftDeliverableCount: number;
  mergedDeliverableCount: number;
  decisionCount: number;
  activeFocusItem?: MatterLedgerItem;
  hasContent: boolean;
}

export function clipLedgerText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

function sanitizeHref(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4_096) return undefined;
  if (!SAFE_HREF_RE.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeMatchTitle(raw: string): string {
  return raw
    .replace(/^\s*(?:\d+\s*[.、)\]]|[(（]\d+[)）]|[-*•])\s*/, "")
    .replace(/[`*_~「」『』【】[\]]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function makeStableId(prefix: string, seed: string): string {
  const cleanAscii = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  const hash = createHash("sha256").update(seed.trim().toLowerCase()).digest("hex").slice(0, 8);
  return cleanAscii ? `${prefix}-${cleanAscii}-${hash}` : `${prefix}-${hash}`;
}

function sanitizeScopes(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const clean = clipLedgerText(entry, 32);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 6) break;
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeIdList(raw: unknown, max = 12): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const clean = entry.trim().slice(0, 80);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out.length > 0 ? out : undefined;
}

function mergeStringLists(a?: readonly string[], b?: readonly string[], max = 12, caseInsensitive = false): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of [a, b]) {
    if (!list) continue;
    for (const val of list) {
      const clean = val.trim();
      if (!clean) continue;
      const key = caseInsensitive ? clean.toLowerCase() : clean;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
      if (out.length >= max) return out;
    }
  }
  return out.length > 0 ? out : undefined;
}

function deliverableCanonicalKey(d: Pick<MatterLedgerDeliverable, "kind" | "label" | "scope" | "href">): string | undefined {
  if (d.href) {
    const cleanHref = d.href.trim().replace(/\/+$/, "").toLowerCase();
    const mrUrl = cleanHref.match(/([^/]+)\/-\/merge_requests\/(\d+)/);
    if (mrUrl) return `mr:${mrUrl[1]}:!${mrUrl[2]}`;
    const prUrl = cleanHref.match(/([^/]+)\/pull\/(\d+)/);
    if (prUrl) return `pr:${prUrl[1]}:#${prUrl[2]}`;
    return `href:${cleanHref}`;
  }
  const refMatch = d.label.match(/([!#])(\d{1,7})\b/);
  if (refMatch && (d.kind === "mr" || d.kind === "pr")) {
    const scopeToken = (d.scope || d.label.slice(0, refMatch.index ?? 0))
      .replace(/(?:草稿|draft|wip|mr|pr|合并请求|拉取请求|仓库|repo)/gi, "")
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "")
      .toLowerCase();
    return `${d.kind}:${scopeToken || "default"}:${refMatch[1]}${refMatch[2]}`;
  }
  return undefined;
}

function scopesCompatible(a?: string, b?: string): boolean {
  if (!a || !b) return true;
  const na = a.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "");
  const nb = b.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "");
  if (!na || !nb) return true;
  return na === nb || na.includes(nb) || nb.includes(na);
}

function extractMrPrRef(d: Pick<MatterLedgerDeliverable, "kind" | "label" | "href">): { kind: "mr" | "pr"; num: string } | undefined {
  if (d.href) {
    const mrUrl = d.href.match(/\/-\/merge_requests\/(\d+)\b/i);
    if (mrUrl?.[1]) return { kind: "mr", num: mrUrl[1] };
    const prUrl = d.href.match(/\/pull\/(\d+)\b/i);
    if (prUrl?.[1]) return { kind: "pr", num: prUrl[1] };
  }
  const refMatch = d.label.match(/([!#])(\d{1,7})\b/);
  if (refMatch && (d.kind === "mr" || d.kind === "pr")) {
    return { kind: d.kind, num: refMatch[2]! };
  }
  return undefined;
}

function deliverablesMatch(
  a: Pick<MatterLedgerDeliverable, "kind" | "label" | "scope" | "href">,
  b: Pick<MatterLedgerDeliverable, "kind" | "label" | "scope" | "href">,
): boolean {
  const keyA = deliverableCanonicalKey(a);
  const keyB = deliverableCanonicalKey(b);
  if (keyA && keyB && keyA === keyB) return true;
  const refA = extractMrPrRef(a);
  const refB = extractMrPrRef(b);
  if (refA && refB && refA.kind === refB.kind && refA.num === refB.num) {
    return scopesCompatible(a.scope, b.scope);
  }
  return false;
}

export function stripLedgerBlocks(raw: string): string {
  if (!raw) return "";
  return raw.replace(LEDGER_FENCE_RE, "").replace(/\n{3,}/g, "\n\n").trim();
}

export function extractInlineLedgerPatch(raw: string): {
  patch: MatterLedgerPatchInput | null;
  cleanText: string;
} {
  if (!raw) return { patch: null, cleanText: "" };
  let lastMatch: string | null = null;
  LEDGER_FENCE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LEDGER_FENCE_RE.exec(raw)) !== null) {
    lastMatch = m[1] ?? null;
  }
  if (!lastMatch) return { patch: null, cleanText: raw };
  try {
    const parsed = JSON.parse(lastMatch.trim());
    const normalized = normalizeMatterLedgerPatch(parsed);
    return { patch: normalized, cleanText: stripLedgerBlocks(raw) };
  } catch {
    return { patch: null, cleanText: stripLedgerBlocks(raw) };
  }
}

export function normalizeMatterLedgerPatch(raw: unknown): MatterLedgerPatchInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const patch: MatterLedgerPatchInput = {};
  let hasAny = false;

  if (obj.activeFocusItemId === null) {
    patch.activeFocusItemId = null;
    hasAny = true;
  } else if (typeof obj.activeFocusItemId === "string" && obj.activeFocusItemId.trim()) {
    patch.activeFocusItemId = obj.activeFocusItemId.trim().slice(0, 80);
    hasAny = true;
  }

  if (obj.goalSummary === null) {
    patch.goalSummary = null;
    hasAny = true;
  } else if (typeof obj.goalSummary === "string" && obj.goalSummary.trim()) {
    patch.goalSummary = clipLedgerText(obj.goalSummary, 160);
    hasAny = true;
  }

  if (Array.isArray(obj.upsertItems)) {
    const items: NonNullable<MatterLedgerPatchInput["upsertItems"]> = [];
    for (const rawItem of obj.upsertItems.slice(0, MAX_ITEMS)) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const entry = rawItem as Record<string, unknown>;
      const title = typeof entry.title === "string" ? clipLedgerText(entry.title, 90) : "";
      const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim().slice(0, 80) : undefined;
      if (!title && !id) continue;
      const status = typeof entry.status === "string" && VALID_ITEM_STATUS.has(entry.status as MatterLedgerItemStatus)
        ? (entry.status as MatterLedgerItemStatus)
        : undefined;
      const summary = typeof entry.summary === "string" && entry.summary.trim()
        ? clipLedgerText(entry.summary, 220)
        : undefined;
      const scopes = sanitizeScopes(entry.scopes);
      const deliverableIds = sanitizeIdList(entry.deliverableIds);
      items.push({
        ...(id ? { id } : {}),
        title: title || id!,
        ...(status ? { status } : {}),
        ...(summary ? { summary } : {}),
        ...(scopes ? { scopes } : {}),
        ...(deliverableIds ? { deliverableIds } : {}),
      });
    }
    if (items.length > 0) {
      patch.upsertItems = items;
      hasAny = true;
    }
  }

  const removeItemIds = sanitizeIdList(obj.removeItemIds, MAX_ITEMS);
  if (removeItemIds?.length) {
    patch.removeItemIds = removeItemIds;
    hasAny = true;
  }

  if (Array.isArray(obj.upsertDeliverables)) {
    const deliverables: NonNullable<MatterLedgerPatchInput["upsertDeliverables"]> = [];
    for (const rawDel of obj.upsertDeliverables.slice(0, MAX_DELIVERABLES)) {
      if (!rawDel || typeof rawDel !== "object" || Array.isArray(rawDel)) continue;
      const entry = rawDel as Record<string, unknown>;
      const label = typeof entry.label === "string" ? clipLedgerText(entry.label, 80) : "";
      const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim().slice(0, 80) : undefined;
      if (!label && !id) continue;
      const kind = typeof entry.kind === "string" && VALID_DELIVERABLE_KIND.has(entry.kind as MatterLedgerDeliverableKind)
        ? (entry.kind as MatterLedgerDeliverableKind)
        : undefined;
      const status = typeof entry.status === "string" && VALID_DELIVERABLE_STATUS.has(entry.status as MatterLedgerDeliverableStatus)
        ? (entry.status as MatterLedgerDeliverableStatus)
        : undefined;
      const scope = typeof entry.scope === "string" && entry.scope.trim() ? clipLedgerText(entry.scope, 36) : undefined;
      const href = sanitizeHref(entry.href);
      const note = typeof entry.note === "string" && entry.note.trim() ? clipLedgerText(entry.note, 140) : undefined;
      const itemIds = sanitizeIdList(entry.itemIds);
      const verified = entry.verified === true ? true : undefined;
      deliverables.push({
        ...(id ? { id } : {}),
        ...(kind ? { kind } : {}),
        label: label || id!,
        ...(scope ? { scope } : {}),
        ...(status ? { status } : {}),
        ...(href ? { href } : {}),
        ...(note ? { note } : {}),
        ...(itemIds ? { itemIds } : {}),
        ...(verified ? { verified: true } : {}),
      });
    }
    if (deliverables.length > 0) {
      patch.upsertDeliverables = deliverables;
      hasAny = true;
    }
  }

  const removeDeliverableIds = sanitizeIdList(obj.removeDeliverableIds, MAX_DELIVERABLES);
  if (removeDeliverableIds?.length) {
    patch.removeDeliverableIds = removeDeliverableIds;
    hasAny = true;
  }

  if (Array.isArray(obj.addDecisions)) {
    const decisions: NonNullable<MatterLedgerPatchInput["addDecisions"]> = [];
    for (const rawDec of obj.addDecisions.slice(0, MAX_DECISIONS)) {
      if (!rawDec || typeof rawDec !== "object" || Array.isArray(rawDec)) continue;
      const entry = rawDec as Record<string, unknown>;
      const title = typeof entry.title === "string" ? clipLedgerText(entry.title, 100) : "";
      if (!title) continue;
      const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim().slice(0, 80) : undefined;
      const detail = typeof entry.detail === "string" && entry.detail.trim() ? clipLedgerText(entry.detail, 200) : undefined;
      const kind = typeof entry.kind === "string" && VALID_DECISION_KIND.has(entry.kind as MatterLedgerDecisionKind)
        ? (entry.kind as MatterLedgerDecisionKind)
        : "decided";
      const itemId = typeof entry.itemId === "string" && entry.itemId.trim() ? entry.itemId.trim().slice(0, 80) : undefined;
      const approvalId = typeof entry.approvalId === "string" && entry.approvalId.trim()
        ? entry.approvalId.trim().slice(0, 80)
        : undefined;
      decisions.push({
        ...(id ? { id } : {}),
        title,
        ...(detail ? { detail } : {}),
        kind,
        ...(itemId ? { itemId } : {}),
        ...(approvalId ? { approvalId } : {}),
      });
    }
    if (decisions.length > 0) {
      patch.addDecisions = decisions;
      hasAny = true;
    }
  }

  const removeDecisionIds = sanitizeIdList(obj.removeDecisionIds, MAX_DECISIONS);
  if (removeDecisionIds?.length) {
    patch.removeDecisionIds = removeDecisionIds;
    hasAny = true;
  }

  if (obj.dismissScopeDrift === true) {
    patch.dismissScopeDrift = true;
    hasAny = true;
  }

  if (obj.clearScopeDrift === true) {
    patch.clearScopeDrift = true;
    hasAny = true;
  }

  if (typeof obj.deltaSummary === "string" && obj.deltaSummary.trim()) {
    patch.deltaSummary = clipLedgerText(obj.deltaSummary, 140);
    hasAny = true;
  }

  return hasAny ? patch : null;
}

export function createEmptyMatterWorkingLedger(now = Date.now()): MatterWorkingLedger {
  return {
    version: 1,
    items: [],
    deliverables: [],
    decisions: [],
    turnDeltas: [],
    updatedAt: now,
  };
}

export function applyMatterLedgerPatch(
  existing: MatterWorkingLedger | undefined,
  patch: MatterLedgerPatchInput,
  ctx: {
    source: "agent" | "user" | "auto";
    sourceTaskId?: string;
    now?: number;
    preserveDerivedFlag?: boolean;
  },
): {
  ledger: MatterWorkingLedger;
  changed: boolean;
  touchedItemIds: string[];
  touchedDeliverableIds: string[];
} {
  const now = ctx.now ?? Date.now();
  const base = existing ?? createEmptyMatterWorkingLedger(now);
  const items: MatterLedgerItem[] = base.items.map((item) => ({
    ...item,
    ...(item.scopes ? { scopes: [...item.scopes] } : {}),
    ...(item.deliverableIds ? { deliverableIds: [...item.deliverableIds] } : {}),
  }));
  const deliverables: MatterLedgerDeliverable[] = base.deliverables.map((d) => ({
    ...d,
    ...(d.itemIds ? { itemIds: [...d.itemIds] } : {}),
  }));
  const decisions: MatterLedgerDecision[] = base.decisions.map((d) => ({ ...d }));
  const turnDeltas: MatterLedgerTurnDelta[] = base.turnDeltas.map((d) => ({
    ...d,
    touchedItemIds: [...d.touchedItemIds],
    touchedDeliverableIds: [...d.touchedDeliverableIds],
  }));

  let activeFocusItemId = base.activeFocusItemId;
  let goalSummary = base.goalSummary;
  let changed = false;

  const touchedItemIds: string[] = [];
  const touchedItemLabels: string[] = [];
  const touchedDeliverableIds: string[] = [];
  const touchedDeliverableLabels: string[] = [];

  // Map temporary or requested IDs to canonical IDs after deduplication
  const itemIdAlias = new Map<string, string>();
  const deliverableIdAlias = new Map<string, string>();

  if (patch.goalSummary !== undefined) {
    const nextGoal = patch.goalSummary === null ? undefined : clipLedgerText(patch.goalSummary, 160) || undefined;
    if (nextGoal !== goalSummary) {
      goalSummary = nextGoal;
      changed = true;
    }
  }

  // 1. Remove deliverables / items / decisions first
  if (patch.removeItemIds?.length) {
    const removeSet = new Set(patch.removeItemIds);
    const before = items.length;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (removeSet.has(items[i]!.id)) items.splice(i, 1);
    }
    if (items.length !== before) {
      changed = true;
      if (activeFocusItemId && removeSet.has(activeFocusItemId)) activeFocusItemId = undefined;
      for (const del of deliverables) {
        if (del.itemIds?.length) {
          del.itemIds = del.itemIds.filter((id) => !removeSet.has(id));
          if (del.itemIds.length === 0) delete del.itemIds;
        }
      }
    }
  }

  if (patch.removeDeliverableIds?.length) {
    const removeSet = new Set(patch.removeDeliverableIds);
    const before = deliverables.length;
    for (let i = deliverables.length - 1; i >= 0; i -= 1) {
      if (removeSet.has(deliverables[i]!.id)) deliverables.splice(i, 1);
    }
    if (deliverables.length !== before) {
      changed = true;
      for (const item of items) {
        if (item.deliverableIds?.length) {
          item.deliverableIds = item.deliverableIds.filter((id) => !removeSet.has(id));
          if (item.deliverableIds.length === 0) delete item.deliverableIds;
        }
      }
    }
  }

  if (patch.removeDecisionIds?.length) {
    const removeSet = new Set(patch.removeDecisionIds);
    const before = decisions.length;
    for (let i = decisions.length - 1; i >= 0; i -= 1) {
      if (removeSet.has(decisions[i]!.id)) decisions.splice(i, 1);
    }
    if (decisions.length !== before) changed = true;
  }

  // 2. Upsert deliverables first so items can link to canonical deliverable IDs
  for (const input of patch.upsertDeliverables ?? []) {
    const kind: MatterLedgerDeliverableKind = input.kind ?? inferDeliverableKind(input.label, input.href);
    const status: MatterLedgerDeliverableStatus = input.status ?? inferDeliverableStatus(input.label, input.note, kind);
    const scope = input.scope ? clipLedgerText(input.scope, 36) : inferDeliverableScope(input.label, input.href);
    const key = deliverableCanonicalKey({ kind, label: input.label, scope, href: input.href });

    let existingIdx = -1;
    if (input.id) {
      existingIdx = deliverables.findIndex((d) => d.id === input.id);
    }
    if (existingIdx === -1) {
      const candidate = { kind, label: input.label, scope, href: input.href };
      existingIdx = deliverables.findIndex((d) => deliverablesMatch(d, candidate));
    }
    if (existingIdx === -1) {
      const normLabel = normalizeMatchTitle(input.label);
      existingIdx = deliverables.findIndex((d) => normalizeMatchTitle(d.label) === normLabel);
    }

    if (existingIdx >= 0) {
      const prev = deliverables[existingIdx]!;
      if (input.id && input.id !== prev.id) deliverableIdAlias.set(input.id, prev.id);
      // Do not let automatic fallback downgrade an explicit user/agent status to unknown
      const nextStatus = (ctx.source === "auto" && prev.source !== "auto" && status === "unknown")
        ? prev.status
        : (input.status ?? (prev.status !== "unknown" && status === "unknown" ? prev.status : status));
      const nextLabel = (ctx.source === "auto" && prev.source === "user")
        ? prev.label
        : (input.label.length >= prev.label.length || ctx.source !== "auto" ? clipLedgerText(input.label, 80) : prev.label);
      const nextHref = input.href ?? prev.href;
      const nextScope = scope ?? prev.scope;
      const nextNote = input.note ?? prev.note;
      const nextItemIds = mergeStringLists(prev.itemIds, input.itemIds, 12);
      const nextVerifiedAt = input.verified ? now : prev.verifiedAt;
      const mutated = nextLabel !== prev.label
        || nextStatus !== prev.status
        || nextHref !== prev.href
        || nextScope !== prev.scope
        || nextNote !== prev.note
        || nextVerifiedAt !== prev.verifiedAt
        || JSON.stringify(nextItemIds ?? []) !== JSON.stringify(prev.itemIds ?? []);
      if (mutated) {
        deliverables[existingIdx] = {
          ...prev,
          kind: input.kind ?? prev.kind,
          label: nextLabel,
          ...(nextScope ? { scope: nextScope } : {}),
          status: nextStatus,
          ...(nextHref ? { href: nextHref } : {}),
          ...(nextNote ? { note: nextNote } : {}),
          ...(nextItemIds ? { itemIds: nextItemIds } : {}),
          ...(ctx.sourceTaskId ? { sourceTaskId: ctx.sourceTaskId } : prev.sourceTaskId ? { sourceTaskId: prev.sourceTaskId } : {}),
          ...(nextVerifiedAt !== undefined ? { verifiedAt: nextVerifiedAt } : {}),
          updatedAt: now,
          source: ctx.source === "user" ? "user" : (prev.source === "user" ? "user" : ctx.source),
        };
        changed = true;
        if (!touchedDeliverableIds.includes(prev.id)) {
          touchedDeliverableIds.push(prev.id);
          touchedDeliverableLabels.push(nextLabel);
        }
      }
    } else if (deliverables.length < MAX_DELIVERABLES) {
      const id = input.id?.trim() || makeStableId("del", key ?? `${kind}:${input.label}`);
      if (input.id && input.id !== id) deliverableIdAlias.set(input.id, id);
      const created: MatterLedgerDeliverable = {
        id,
        kind,
        label: clipLedgerText(input.label, 80),
        ...(scope ? { scope } : {}),
        status,
        ...(input.href ? { href: input.href } : {}),
        ...(input.note ? { note: clipLedgerText(input.note, 140) } : {}),
        ...(input.itemIds?.length ? { itemIds: [...new Set(input.itemIds)] } : {}),
        ...(ctx.sourceTaskId ? { sourceTaskId: ctx.sourceTaskId } : {}),
        ...(input.verified ? { verifiedAt: now } : {}),
        updatedAt: now,
        source: ctx.source,
      };
      deliverables.push(created);
      changed = true;
      touchedDeliverableIds.push(id);
      touchedDeliverableLabels.push(created.label);
    }
  }

  // 3. Upsert work items
  for (const input of patch.upsertItems ?? []) {
    const normTitle = normalizeMatchTitle(input.title);
    let existingIdx = -1;
    if (input.id) {
      existingIdx = items.findIndex((it) => it.id === input.id);
    }
    if (existingIdx === -1 && normTitle) {
      existingIdx = items.findIndex((it) => normalizeMatchTitle(it.title) === normTitle);
    }

    const mappedDelIds = input.deliverableIds?.map((id) => deliverableIdAlias.get(id) ?? id);

    if (existingIdx >= 0) {
      const prev = items[existingIdx]!;
      if (input.id && input.id !== prev.id) itemIdAlias.set(input.id, prev.id);
      // Respect user edits when auto-reconciler runs
      const nextStatus = (ctx.source === "auto" && prev.source === "user")
        ? prev.status
        : (input.status ?? prev.status);
      const nextTitle = (ctx.source === "auto" && prev.source === "user")
        ? prev.title
        : (input.title && input.title !== input.id ? clipLedgerText(input.title, 90) : prev.title);
      const nextSummary = input.summary !== undefined
        ? clipLedgerText(input.summary, 220)
        : prev.summary;
      const nextScopes = mergeStringLists(prev.scopes, input.scopes, 6, true);
      const nextDelIds = mergeStringLists(prev.deliverableIds, mappedDelIds, 12);
      const mutated = nextTitle !== prev.title
        || nextStatus !== prev.status
        || nextSummary !== prev.summary
        || JSON.stringify(nextScopes ?? []) !== JSON.stringify(prev.scopes ?? [])
        || JSON.stringify(nextDelIds ?? []) !== JSON.stringify(prev.deliverableIds ?? []);
      if (mutated) {
        items[existingIdx] = {
          ...prev,
          title: nextTitle,
          status: nextStatus,
          ...(nextSummary ? { summary: nextSummary } : {}),
          ...(nextScopes ? { scopes: nextScopes } : {}),
          ...(nextDelIds ? { deliverableIds: nextDelIds } : {}),
          ...(ctx.sourceTaskId ? { sourceTaskId: ctx.sourceTaskId } : prev.sourceTaskId ? { sourceTaskId: prev.sourceTaskId } : {}),
          updatedAt: now,
          source: ctx.source === "user" ? "user" : (prev.source === "user" ? "user" : ctx.source),
        };
        changed = true;
        if (!touchedItemIds.includes(prev.id)) {
          touchedItemIds.push(prev.id);
          touchedItemLabels.push(nextTitle);
        }
      }
    } else if (items.length < MAX_ITEMS) {
      const id = input.id?.trim() || makeStableId("item", normTitle || input.title);
      if (input.id && input.id !== id) itemIdAlias.set(input.id, id);
      const created: MatterLedgerItem = {
        id,
        title: clipLedgerText(input.title, 90),
        status: input.status ?? "in_progress",
        ...(input.summary ? { summary: clipLedgerText(input.summary, 220) } : {}),
        ...(input.scopes?.length ? { scopes: input.scopes } : {}),
        ...(mappedDelIds?.length ? { deliverableIds: [...new Set(mappedDelIds)] } : {}),
        ...(ctx.sourceTaskId ? { sourceTaskId: ctx.sourceTaskId } : {}),
        updatedAt: now,
        source: ctx.source,
      };
      items.push(created);
      changed = true;
      touchedItemIds.push(id);
      touchedItemLabels.push(created.title);
    }
  }

  // 4. Sync bidirectional deliverable <-> item references
  const itemById = new Map(items.map((it) => [it.id, it]));
  const delById = new Map(deliverables.map((d) => [d.id, d]));
  for (const del of deliverables) {
    if (!del.itemIds?.length) continue;
    const remapped = del.itemIds
      .map((id) => itemIdAlias.get(id) ?? id)
      .filter((id) => itemById.has(id));
    del.itemIds = remapped.length > 0 ? [...new Set(remapped)] : undefined;
    for (const itemId of del.itemIds ?? []) {
      const item = itemById.get(itemId);
      if (item && !(item.deliverableIds?.includes(del.id))) {
        item.deliverableIds = [...(item.deliverableIds ?? []), del.id];
      }
    }
  }
  for (const item of items) {
    if (!item.deliverableIds?.length) continue;
    const validDelIds = item.deliverableIds
      .map((id) => deliverableIdAlias.get(id) ?? id)
      .filter((id) => delById.has(id));
    item.deliverableIds = validDelIds.length > 0 ? [...new Set(validDelIds)] : undefined;
    for (const delId of item.deliverableIds ?? []) {
      const del = delById.get(delId);
      if (del && !(del.itemIds?.includes(item.id))) {
        del.itemIds = [...(del.itemIds ?? []), item.id];
      }
    }
  }

  // 5. Upsert decisions
  for (const input of patch.addDecisions ?? []) {
    const normTitle = normalizeMatchTitle(input.title);
    const resolvedItemId = input.itemId ? (itemIdAlias.get(input.itemId) ?? input.itemId) : undefined;
    let existingIdx = -1;
    if (input.approvalId) {
      existingIdx = decisions.findIndex((d) => d.approvalId === input.approvalId);
    }
    if (existingIdx === -1 && input.id) {
      existingIdx = decisions.findIndex((d) => d.id === input.id);
    }
    if (existingIdx === -1 && normTitle) {
      existingIdx = decisions.findIndex((d) => normalizeMatchTitle(d.title) === normTitle && d.kind === (input.kind ?? "decided"));
    }
    if (existingIdx >= 0) {
      const prev = decisions[existingIdx]!;
      const nextDetail = input.detail ?? prev.detail;
      const nextItemId = resolvedItemId ?? prev.itemId;
      if (nextDetail !== prev.detail || nextItemId !== prev.itemId) {
        decisions[existingIdx] = {
          ...prev,
          ...(nextDetail ? { detail: clipLedgerText(nextDetail, 200) } : {}),
          ...(nextItemId ? { itemId: nextItemId } : {}),
        };
        changed = true;
      }
    } else if (decisions.length < MAX_DECISIONS) {
      const id = input.id?.trim() || makeStableId("dec", `${input.kind ?? "decided"}:${normTitle || input.title}`);
      decisions.push({
        id,
        title: clipLedgerText(input.title, 100),
        ...(input.detail ? { detail: clipLedgerText(input.detail, 200) } : {}),
        kind: input.kind ?? "decided",
        ...(resolvedItemId ? { itemId: resolvedItemId } : {}),
        ...(input.approvalId ? { approvalId: input.approvalId } : {}),
        ...(ctx.sourceTaskId ? { sourceTaskId: ctx.sourceTaskId } : {}),
        recordedAt: now,
        source: ctx.source,
      });
      changed = true;
    }
  }

  // 6. Resolve active focus item
  if (patch.activeFocusItemId === null) {
    if (activeFocusItemId !== undefined) {
      activeFocusItemId = undefined;
      changed = true;
    }
  } else if (typeof patch.activeFocusItemId === "string" && patch.activeFocusItemId.trim()) {
    const rawFocus = patch.activeFocusItemId.trim();
    const mapped = itemIdAlias.get(rawFocus)
      ?? (itemById.has(rawFocus) ? rawFocus : items.find((it) => normalizeMatchTitle(it.title) === normalizeMatchTitle(rawFocus))?.id);
    if (mapped && mapped !== activeFocusItemId) {
      activeFocusItemId = mapped;
      changed = true;
    }
  } else if (!activeFocusItemId || !itemById.has(activeFocusItemId)) {
    // Auto-select most recent active/partial/in-progress item if no focus is set
    const activeCandidate = [...items]
      .reverse()
      .find((it) => it.status === "in_progress" || it.status === "partial" || it.status === "blocked");
    if (activeCandidate && activeCandidate.id !== activeFocusItemId) {
      activeFocusItemId = activeCandidate.id;
    } else if (activeFocusItemId && !itemById.has(activeFocusItemId)) {
      activeFocusItemId = undefined;
    }
  }

  // 7. Record per-turn delta when associated with a turn
  if (ctx.sourceTaskId && (touchedItemIds.length > 0 || touchedDeliverableIds.length > 0 || patch.deltaSummary)) {
    const autoSummaryParts: string[] = [];
    if (touchedItemLabels.length === 1) {
      autoSummaryParts.push(`更新「${clipLedgerText(touchedItemLabels[0]!, 32)}」`);
    } else if (touchedItemLabels.length > 1) {
      autoSummaryParts.push(`更新 ${touchedItemLabels.length} 项（${clipLedgerText(touchedItemLabels[0]!, 24)} 等）`);
    }
    if (touchedDeliverableLabels.length === 1) {
      autoSummaryParts.push(`关联 ${clipLedgerText(touchedDeliverableLabels[0]!, 32)}`);
    } else if (touchedDeliverableLabels.length > 1) {
      autoSummaryParts.push(`关联 ${touchedDeliverableLabels.length} 个产出`);
    }
    const deltaText = patch.deltaSummary || autoSummaryParts.join(" · ");
    if (deltaText) {
      const existingDeltaIdx = turnDeltas.findIndex((d) => d.taskId === ctx.sourceTaskId);
      if (existingDeltaIdx >= 0) {
        const prevDelta = turnDeltas[existingDeltaIdx]!;
        turnDeltas[existingDeltaIdx] = {
          taskId: ctx.sourceTaskId,
          at: now,
          summary: patch.deltaSummary || deltaText || prevDelta.summary,
          touchedItemIds: [...new Set([...prevDelta.touchedItemIds, ...touchedItemIds])],
          touchedDeliverableIds: [...new Set([...prevDelta.touchedDeliverableIds, ...touchedDeliverableIds])],
          ...(activeFocusItemId ? { focusItemId: activeFocusItemId } : {}),
        };
      } else {
        turnDeltas.push({
          taskId: ctx.sourceTaskId,
          at: now,
          summary: deltaText,
          touchedItemIds: [...touchedItemIds],
          touchedDeliverableIds: [...touchedDeliverableIds],
          ...(activeFocusItemId ? { focusItemId: activeFocusItemId } : {}),
        });
        if (turnDeltas.length > MAX_TURN_DELTAS) {
          turnDeltas.splice(0, turnDeltas.length - MAX_TURN_DELTAS);
        }
      }
      changed = true;
    }
  }

  let scopeDrift = base.scopeDrift
    ? {
        ...base.scopeDrift,
        ...(base.scopeDrift.itemIds ? { itemIds: [...base.scopeDrift.itemIds] } : {}),
      }
    : undefined;
  let dismissedDriftIds = base.dismissedDriftIds ? [...base.dismissedDriftIds] : [];

  if (patch.dismissScopeDrift) {
    if (scopeDrift) {
      if (!dismissedDriftIds.includes(scopeDrift.id)) {
        dismissedDriftIds = [...dismissedDriftIds, scopeDrift.id].slice(-12);
      }
      scopeDrift = undefined;
      changed = true;
    }
  } else if (patch.clearScopeDrift) {
    if (scopeDrift) {
      scopeDrift = undefined;
      changed = true;
    }
  } else if (scopeDrift?.itemIds?.length) {
    const remainingDriftItemIds = scopeDrift.itemIds
      .map((id) => itemIdAlias.get(id) ?? id)
      .filter((id) => itemById.has(id));
    if (remainingDriftItemIds.length === 0) {
      scopeDrift = undefined;
      changed = true;
    } else if (remainingDriftItemIds.length !== scopeDrift.itemIds.length) {
      scopeDrift = { ...scopeDrift, itemIds: remainingDriftItemIds };
      changed = true;
    }
  }

  const nextLedger: MatterWorkingLedger = {
    version: changed ? (base.version || 0) + 1 : (base.version || 1),
    ...(activeFocusItemId ? { activeFocusItemId } : {}),
    ...(goalSummary ? { goalSummary } : {}),
    items,
    deliverables,
    decisions,
    turnDeltas,
    ...(scopeDrift ? { scopeDrift } : {}),
    ...(dismissedDriftIds.length > 0 ? { dismissedDriftIds } : {}),
    ...(base.executionTrack ? { executionTrack: base.executionTrack } : {}),
    ...(ctx.preserveDerivedFlag && base.derived ? { derived: true } : {}),
    ...(base.curatedBy ? { curatedBy: base.curatedBy } : {}),
    updatedAt: changed ? now : base.updatedAt,
  };

  return { ledger: nextLedger, changed, touchedItemIds, touchedDeliverableIds };
}

function inferDeliverableKind(label: string, href?: string): MatterLedgerDeliverableKind {
  const hay = `${label} ${href ?? ""}`.toLowerCase();
  if (/merge_requests|\bmr\b|!\d{1,7}\b/.test(hay)) return "mr";
  if (/\/pull\/\d+|\bpr\b|#\d{1,7}\b/.test(hay)) return "pr";
  if (/keyline:\/\/artifact\//.test(hay)) return "artifact";
  if (/keyline:\/\/doc\/|\.md\b|文档|plan|spec|review/.test(hay)) return "doc";
  if (/\b(?:feat|fix|chore|release)\/|\bbranch\b|分支/.test(hay)) return "branch";
  if (/\bcommit\b|提交\s*[0-9a-f]{7,}/i.test(hay)) return "commit";
  return "link";
}

function inferDeliverableStatus(label: string, note?: string, kind?: MatterLedgerDeliverableKind): MatterLedgerDeliverableStatus {
  const hay = `${label} ${note ?? ""}`.toLowerCase();
  if (/已合入|已合并|\bmerged\b/.test(hay)) return "merged";
  if (/草稿|\bdraft\b|\bwip\b/.test(hay)) return "draft";
  if (/已关闭|\bclosed\b|已取消|已废弃/.test(hay)) return "closed";
  if (/未合入|待合入|还没合入|尚未合入|待审|待评审|已提交|open|pending/.test(hay)) return "open";
  if (kind === "mr" || kind === "pr") return "open";
  if (kind === "doc" || kind === "artifact") return "ready";
  return "unknown";
}

function inferDeliverableScope(label: string, href?: string): string | undefined {
  if (href) {
    const repoMatch = href.match(/\/([^/]+)\/(?:-\/merge_requests|pull)\/\d+/i);
    if (repoMatch?.[1]) return clipLedgerText(repoMatch[1], 36);
  }
  const prefixMatch = label.match(/^([A-Za-z][A-Za-z0-9._-]{1,28})\s*(?:草稿|draft|mr|pr)?\s*[!#]\d+/i);
  if (prefixMatch?.[1] && !/^(?:mr|pr|draft|wip)$/i.test(prefixMatch[1])) {
    return clipLedgerText(prefixMatch[1], 36);
  }
  return undefined;
}

function inferItemStatusFromRow(title: string, detailText: string, progressText: string, hasDeliverables: boolean): MatterLedgerItemStatus {
  const combined = `${detailText} ${progressText}`;
  if (/暂缓|推迟|延后|跳过|不做|暂不处理|先不做|deferred|postponed|skipped/i.test(combined)) {
    return "deferred";
  }
  if (/阻塞|受阻|卡住|失败|无法继续|blocked|failed/i.test(combined)) {
    return "blocked";
  }
  const hasRemainingCue = /待处理|待补充|待完成|待补|待修|待开发|待跟进|尚待|还差|未完成|部分|草稿|draft|wip|todo|remaining/i.test(combined);
  const hasUntouchedCue = /暂未改动|未改动|未开始|尚未开始|待开始|未处理|not started/i.test(combined);
  const hasProgressCue = hasDeliverables || /已改|已关闭|已修复|已完成|已提交|已支持|已上线|已合入|首次|在.*中.*关闭|征求同意|新增|覆盖/i.test(combined);

  if (hasUntouchedCue && !hasDeliverables) {
    return "todo";
  }
  if (hasRemainingCue) {
    return hasProgressCue ? "partial" : "in_progress";
  }
  if (/进行中|处理中|开发中|排查中|in[ _-]?progress/i.test(combined)) {
    return "in_progress";
  }
  if (hasDeliverables || /已完成|已关闭|已修复|已解决|已合入|通过|done|completed/i.test(combined)) {
    return "done";
  }
  if (title.trim()) {
    return "in_progress";
  }
  return "todo";
}

function extractScopesFromText(text: string): string[] | undefined {
  const scopes: string[] = [];
  const seen = new Set<string>();
  const add = (val: string) => {
    const clean = val.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    scopes.push(clean);
  };
  for (const m of text.matchAll(/\b(iOS|Android|Web|macOS|Windows|Glow|superun-[a-z0-9-]+)\b/gi)) {
    const token = m[1]!;
    if (/^ios$/i.test(token)) add("iOS");
    else if (/^macos$/i.test(token)) add("macOS");
    else if (/^glow$/i.test(token)) add("Glow");
    else add(token);
  }
  return scopes.length > 0 ? scopes.slice(0, 6) : undefined;
}

interface ExtractedDeliverableCandidate {
  id: string;
  kind: MatterLedgerDeliverableKind;
  label: string;
  scope?: string;
  status: MatterLedgerDeliverableStatus;
  href?: string;
  note?: string;
  verified?: boolean;
}

function extractDeliverablesFromSnippet(text: string): ExtractedDeliverableCandidate[] {
  const out: ExtractedDeliverableCandidate[] = [];
  const add = (cand: Omit<ExtractedDeliverableCandidate, "id">) => {
    const key = deliverableCanonicalKey(cand) ?? normalizeMatchTitle(cand.label);
    if (!key) return;
    if (out.some((existing) => deliverablesMatch(existing, cand))) return;
    out.push({
      id: makeStableId("del", key),
      ...cand,
    });
  };

  // 1. Markdown links referencing MR/PR or repo links (mask matched spans so plain-token pass never duplicates them)
  const mdLinkRe = /\[([^\]\r\n]{2,80})\]\((https?:\/\/[^\s)\r\n]+)\)/g;
  let residual = text.replace(mdLinkRe, (full, rawLabelRaw: string, rawHref: string) => {
    const rawLabel = rawLabelRaw.replace(/[`*_~]+/g, "").trim();
    const href = sanitizeHref(rawHref);
    if (!rawLabel || !href) return full;
    const isMrPrUrl = /\/(?:-\/merge_requests|pull)\/\d+/i.test(href);
    const isMrPrLabel = /(?:^|[\s（(])(?:[A-Za-z0-9._-]+\s*)?(?:草稿\s*)?(?:MR|PR)?\s*[!#]\d{1,7}\b/i.test(rawLabel);
    if (!isMrPrUrl && !isMrPrLabel) return full;
    const kind: MatterLedgerDeliverableKind = /merge_requests|!\d+|\bmr\b/i.test(`${rawLabel} ${href}`) ? "mr" : "pr";
    const status = inferDeliverableStatus(rawLabel, undefined, kind);
    const scope = inferDeliverableScope(rawLabel, href);
    add({ kind, label: clipLedgerText(rawLabel, 80), scope, status, href });
    return " ";
  });

  // 2. Bare MR/PR URLs not already captured
  const bareUrlRe = /https?:\/\/[^\s)<>\]"']+\/(?:-\/merge_requests|pull)\/(\d+)\b[^\s)<>\]"']*/gi;
  residual = residual.replace(bareUrlRe, (full, num: string) => {
    const href = sanitizeHref(full);
    if (!href) return full;
    const isMr = /merge_requests/i.test(href);
    const scope = inferDeliverableScope("", href);
    const label = `${scope ? `${scope} ` : ""}${isMr ? "!" : "#"}${num}`;
    add({ kind: isMr ? "mr" : "pr", label, scope, status: "open", href });
    return " ";
  });

  // 3. Plain MR/PR tokens with explicit repo/context prefix (e.g. "Glow !2613", "iOS 草稿 !30", "iOS 草稿 MR !30", "iOS !28")
  const tokenRe = /(?:^|[\s·•、，,。；;（([|])([A-Za-z][A-Za-z0-9._-]{1,28})\s+(?:(草稿|draft|wip)\s*)?(?:(MR|PR)\s*)?([!#])(\d{1,7})(?=$|[\s·•、，,。；;）)\]|])/gi;
  for (const m of residual.matchAll(tokenRe)) {
    const rawPrefix = m[1]!.trim();
    const draftWord = m[2]?.trim();
    const kindWord = m[3]?.trim();
    const sigil = m[4]!;
    const num = m[5]!;
    // Avoid matching generic prose words before `#1`
    if (sigil === "#" && !kindWord && /^(?:step|item|issue|no|num|line|part|section|phase)$/i.test(rawPrefix)) {
      continue;
    }
    const isMr = sigil === "!" || /^mr$/i.test(kindWord ?? "");
    const scope = /^(?:mr|pr|draft|wip)$/i.test(rawPrefix) ? undefined : rawPrefix;
    const label = [scope, draftWord ? "草稿" : undefined, `${sigil}${num}`].filter(Boolean).join(" ");
    const status: MatterLedgerDeliverableStatus = draftWord ? "draft" : "open";
    add({ kind: isMr ? "mr" : "pr", label, scope, status });
  }

  return out;
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isMarkdownSeparatorRow(line: string): boolean {
  const cells = splitMarkdownTableRow(line);
  return cells.length >= 2 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s+/g, "")));
}

const TABLE_ITEM_COL_RE = /^(?:审核项|工作项|任务项|待办项|事项|模块|功能|需求|问题|项目|子项|改动项|分类|名称|主题|item|task|topic|workstream|feature|issue)$/i;
const TABLE_CHANGE_COL_RE = /^(?:改了什么|改动|变更|内容|说明|方案|处理方式|做法|详情|结论|summary|changes?|details?|what)$/i;
const TABLE_PROGRESS_COL_RE = /^(?:进度|状态|进展|结果|当前状态|产出|关联|链接|mr|pr|status|progress|state|deliverables?)$/i;

/**
 * Conservatively extract work items, deliverables, and deferrals from a turn's text.
 * Only triggers on clear structural signals (Markdown status tables or explicit MR/PR references)
 * so ordinary conversational prose never pollutes the ledger.
 */
export function extractLedgerSignalsFromText(
  rawText: string,
  opts?: { sourceTaskId?: string },
): MatterLedgerPatchInput | null {
  if (!rawText || !rawText.trim()) return null;
  const cleanText = stripLedgerBlocks(rawText);
  const upsertItems: NonNullable<MatterLedgerPatchInput["upsertItems"]> = [];
  const upsertDeliverables: NonNullable<MatterLedgerPatchInput["upsertDeliverables"]> = [];
  const addDecisions: NonNullable<MatterLedgerPatchInput["addDecisions"]> = [];
  const seenDeliverableIds = new Set<string>();

  const pushDeliverable = (d: ExtractedDeliverableCandidate, itemId?: string) => {
    const existing = upsertDeliverables.find((x) => x.id === d.id);
    if (existing) {
      if (itemId) {
        existing.itemIds = [...new Set([...(existing.itemIds ?? []), itemId])];
      }
      if (!existing.href && d.href) existing.href = d.href;
      if (d.status === "merged" || d.status === "draft") existing.status = d.status;
      return;
    }
    seenDeliverableIds.add(d.id);
    upsertDeliverables.push({
      id: d.id,
      kind: d.kind,
      label: d.label,
      ...(d.scope ? { scope: d.scope } : {}),
      status: d.status,
      ...(d.href ? { href: d.href } : {}),
      ...(d.note ? { note: d.note } : {}),
      ...(itemId ? { itemIds: [itemId] } : {}),
      ...(d.verified ? { verified: true } : {}),
    });
  };

  // 1. Parse Markdown status tables (e.g. | 审核项 | 改了什么 | 进度 |)
  const lines = cleanText.split(/\r?\n/);
  for (let i = 0; i < lines.length - 2; i += 1) {
    const headerLine = lines[i]!;
    const sepLine = lines[i + 1]!;
    if (!headerLine.includes("|") || !sepLine.includes("|") || !isMarkdownSeparatorRow(sepLine)) {
      continue;
    }
    const headers = splitMarkdownTableRow(headerLine).map((h) => h.replace(/[`*_~]+/g, "").trim());
    const itemCol = headers.findIndex((h) => TABLE_ITEM_COL_RE.test(h));
    const changeCol = headers.findIndex((h) => TABLE_CHANGE_COL_RE.test(h));
    const progressCol = headers.findIndex((h) => TABLE_PROGRESS_COL_RE.test(h));
    if (itemCol === -1 || (changeCol === -1 && progressCol === -1)) {
      continue;
    }

    let j = i + 2;
    while (j < lines.length && lines[j]!.includes("|") && lines[j]!.trim().length > 0) {
      const cells = splitMarkdownTableRow(lines[j]!);
      j += 1;
      if (cells.length < 2) continue;
      const rawTitle = (cells[itemCol] ?? "").replace(/[`*_~]+/g, "").trim();
      if (!rawTitle || /^-{2,}$/.test(rawTitle)) continue;
      const changeText = changeCol >= 0 ? (cells[changeCol] ?? "").replace(/\[([^\]\r\n]+)\]\([^)]+\)/g, "$1").replace(/[`*_~]+/g, "").trim() : "";
      const rawProgressCell = progressCol >= 0 ? (cells[progressCol] ?? "") : "";
      const progressPlain = rawProgressCell.replace(/\[([^\]\r\n]+)\]\([^)]+\)/g, "$1").replace(/[`*_~]+/g, "").trim();

      const rowRaw = cells.join(" | ");
      const rowDeliverables = extractDeliverablesFromSnippet(rowRaw);
      const itemId = makeStableId("item", normalizeMatchTitle(rawTitle) || rawTitle);
      const status = inferItemStatusFromRow(rawTitle, changeText, progressPlain, rowDeliverables.length > 0);
      const scopes = extractScopesFromText(`${changeText} ${progressPlain} ${rowDeliverables.map((d) => d.scope ?? "").join(" ")}`);

      for (const del of rowDeliverables) {
        pushDeliverable(del, itemId);
      }

      // Build concise 1-2 sentence summary combining what changed + remaining note if distinct
      const remainingOnly = progressPlain
        .replace(/(?:[A-Za-z][A-Za-z0-9._-]*\s+)?(?:草稿\s*)?(?:MR|PR)?\s*[!#]\d+\s*[·•、，,。；;]*/gi, "")
        .trim();
      const summaryParts = [changeText, remainingOnly && remainingOnly !== changeText && !/^(?:暂未改动|未改动)$/.test(remainingOnly) ? remainingOnly : ""]
        .filter(Boolean);
      const summary = summaryParts.length > 0 ? clipLedgerText(summaryParts.join(" "), 200) : undefined;

      upsertItems.push({
        id: itemId,
        title: clipLedgerText(rawTitle, 90),
        status,
        ...(summary ? { summary } : {}),
        ...(scopes ? { scopes } : {}),
        ...(rowDeliverables.length > 0 ? { deliverableIds: rowDeliverables.map((d) => d.id) } : {}),
      });

      if (status === "deferred") {
        addDecisions.push({
          title: `暂缓「${clipLedgerText(rawTitle, 64)}」`,
          detail: summary || "按要求暂缓处理",
          kind: "deferred",
          itemId,
        });
      }
    }
    i = j - 1;
  }

  // 1b. Parse structured keyline-card triage blocks when present
  CARD_FENCE_RE.lastIndex = 0;
  let cardMatch: RegExpExecArray | null;
  while ((cardMatch = CARD_FENCE_RE.exec(cleanText)) !== null) {
    const rawJson = cardMatch[1]?.trim();
    if (!rawJson) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson.replace(/,\s*([}\]])/g, "$1"));
    } catch {
      continue;
    }
    const cards = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).items) && !("type" in (parsed as Record<string, unknown>)))
        ? ((parsed as Record<string, unknown>).items as unknown[])
        : [parsed];
    for (const card of cards) {
      if (!card || typeof card !== "object" || Array.isArray(card)) continue;
      const rec = card as Record<string, unknown>;
      const rawType = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
      if (!["triage", "verdict_list", "review_list", "decision_list", "checklist"].includes(rawType)) continue;
      const rawGroups = Array.isArray(rec.groups) ? rec.groups : [];
      const groupById = new Map<string, { label: string; ledgerStatus?: MatterLedgerItemStatus; deliverableStatus?: MatterLedgerDeliverableStatus }>();
      for (const g of rawGroups) {
        if (!g || typeof g !== "object" || Array.isArray(g)) continue;
        const gRec = g as Record<string, unknown>;
        const gid = typeof gRec.id === "string" ? gRec.id.trim() : "";
        const glabel = typeof gRec.label === "string" ? gRec.label.trim() : gid;
        if (!gid) continue;
        const ls = typeof gRec.ledgerStatus === "string" && VALID_ITEM_STATUS.has(gRec.ledgerStatus as MatterLedgerItemStatus)
          ? (gRec.ledgerStatus as MatterLedgerItemStatus)
          : undefined;
        const ds = typeof gRec.deliverableStatus === "string" && VALID_DELIVERABLE_STATUS.has(gRec.deliverableStatus as MatterLedgerDeliverableStatus)
          ? (gRec.deliverableStatus as MatterLedgerDeliverableStatus)
          : undefined;
        groupById.set(gid, { label: glabel, ledgerStatus: ls, deliverableStatus: ds });
      }
      const rawItems = Array.isArray(rec.items) ? rec.items : [];
      for (const entry of rawItems.slice(0, MAX_ITEMS)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const itemRec = entry as Record<string, unknown>;
        const title = typeof itemRec.title === "string" ? clipLedgerText(itemRec.title, 90) : "";
        if (!title) continue;
        const groupId = typeof itemRec.group === "string" ? itemRec.group.trim() : "";
        const groupMeta = groupId ? groupById.get(groupId) : undefined;
        const reason = typeof itemRec.reason === "string"
          ? clipLedgerText(itemRec.reason, 200)
          : (typeof itemRec.detail === "string" ? clipLedgerText(itemRec.detail, 200) : undefined);
        const href = sanitizeHref(itemRec.href);
        const linkLabel = typeof itemRec.linkLabel === "string" ? clipLedgerText(itemRec.linkLabel, 60) : undefined;
        const snippet = [title, linkLabel ?? "", href ?? ""].join(" ");
        const itemDeliverables = extractDeliverablesFromSnippet(snippet);
        if (href && itemDeliverables.length === 0 && /\/(?:-\/merge_requests|pull)\/\d+/i.test(href)) {
          const kind = inferDeliverableKind(linkLabel || title, href);
          const scope = inferDeliverableScope(linkLabel || title, href);
          const key = deliverableCanonicalKey({ kind, label: linkLabel || title, scope, href }) ?? href;
          itemDeliverables.push({
            id: makeStableId("del", key),
            kind,
            label: linkLabel || title,
            scope,
            status: groupMeta?.deliverableStatus ?? inferDeliverableStatus(linkLabel || title, reason, kind),
            href,
          });
        }
        const itemId = typeof itemRec.ledgerItemId === "string" && itemRec.ledgerItemId.trim()
          ? itemRec.ledgerItemId.trim().slice(0, 80)
          : makeStableId("item", normalizeMatchTitle(title) || title);
        for (const del of itemDeliverables) {
          pushDeliverable(del, itemId);
        }
        const inferredStatus: MatterLedgerItemStatus = groupMeta?.ledgerStatus
          ?? (groupMeta && /确认|待定|阻塞|卡/.test(groupMeta.label)
            ? "blocked"
            : groupMeta && /暂缓|延后|跳过/.test(groupMeta.label)
              ? "deferred"
              : groupMeta && /已完成|已关闭|已合入/.test(groupMeta.label)
                ? "done"
                : "todo");
        const scopes = extractScopesFromText(`${title} ${reason ?? ""} ${itemDeliverables.map((d) => d.scope ?? "").join(" ")}`);
        upsertItems.push({
          id: itemId,
          title,
          status: inferredStatus,
          ...(reason ? { summary: groupMeta?.label ? `[${groupMeta.label}] ${reason}` : reason } : {}),
          ...(scopes ? { scopes } : {}),
          ...(itemDeliverables.length > 0 ? { deliverableIds: itemDeliverables.map((d) => d.id) } : {}),
        });
      }
    }
  }

  // 2. Capture any MR/PR deliverables mentioned outside tables
  const textDeliverables = extractDeliverablesFromSnippet(cleanText);
  for (const del of textDeliverables) {
    if (!seenDeliverableIds.has(del.id)) {
      pushDeliverable(del);
    }
  }

  // 3. Apply turn-level remote verification cues (e.g. "刚核对了远端，三个 MR 都还没合入目标分支")
  const verifiedUnmerged = /(?:核对|检查|确认).*?(?:远端|分支|MR|PR).*?(?:都还没合入|均未合入|都未合入|尚未合入|还没合入)/i.test(cleanText)
    || /(?:MR|PR)\s*(?:都还没合入|均未合入|都未合入|尚未合入)/i.test(cleanText);
  const verifiedMergedAll = /(?:MR|PR)\s*(?:均已合入|都已合入|已全部合入|已全部合并)/i.test(cleanText);
  if (verifiedUnmerged || verifiedMergedAll) {
    for (const del of upsertDeliverables) {
      if (del.kind !== "mr" && del.kind !== "pr") continue;
      del.verified = true;
      if (verifiedMergedAll) {
        del.status = "merged";
        del.note = "已核对远端：已合入目标分支";
      } else {
        if (del.status !== "draft") del.status = "open";
        del.note = del.status === "draft" ? "草稿 · 尚未合入目标分支" : "尚未合入目标分支";
      }
    }
  }

  if (upsertItems.length === 0 && upsertDeliverables.length === 0 && addDecisions.length === 0) {
    return null;
  }

  return {
    ...(upsertItems.length > 0 ? { upsertItems } : {}),
    ...(upsertDeliverables.length > 0 ? { upsertDeliverables } : {}),
    ...(addDecisions.length > 0 ? { addDecisions } : {}),
    ...(opts?.sourceTaskId ? {} : {}),
  };
}

const TRANSIENT_APPROVAL_OPTION_RE = /^(?:retry|retry_.*|continue|resume|done|complete|completed|handback|skip|cancel|abort|approve_once|allow|allow_once)$/i;
const TRANSIENT_DECISION_TEXT_RE = /(?:执行受阻|跟进执行受阻|待你拍板|补充要求后重试|网页需要你接管|交还伙伴继续|扫码\s*\/\s*账号登录|权限申请|一键开通|批准运行)/;

export function isTransientProcessDecision(
  dec: Pick<MatterLedgerDecision, "title" | "detail">,
): boolean {
  return TRANSIENT_DECISION_TEXT_RE.test(`${dec.title} ${dec.detail ?? ""}`);
}

export function buildLedgerDecisionFromApproval(approval: ApprovalRequest): NonNullable<MatterLedgerPatchInput["addDecisions"]>[number] | null {
  // Only owner_escalation cards can carry durable business decisions;
  // browser_takeover, secret_input, runtime permission, capability, and one-shot approvals are process noise.
  if (approval.actionKind !== "owner_escalation") return null;
  if (approval.status !== "approved" && approval.status !== "rejected") return null;
  if (approval.chosenOptionId && TRANSIENT_APPROVAL_OPTION_RE.test(approval.chosenOptionId.trim())) {
    return null;
  }
  const isCustom = isCustomDecisionOptionId(approval.chosenOptionId);
  const chosen = !isCustom && approval.chosenOptionId
    ? approval.options?.find((o) => o.id === approval.chosenOptionId)
    : undefined;
  const verdict = isCustom
    ? "自定义拍板"
    : approval.status === "approved"
      ? (chosen?.label ? `已选「${chosen.label}」` : "已批准")
      : "已拒绝";
  if (TRANSIENT_DECISION_TEXT_RE.test(`${approval.title} ${verdict}`)) {
    return null;
  }
  const detailParts = isCustom && approval.decisionNote?.trim()
    ? [`自定义拍板：${approval.decisionNote.trim()}`]
    : [
        verdict,
        approval.decisionNote?.trim() ? `备注：${approval.decisionNote.trim()}` : "",
      ].filter(Boolean);
  return {
    id: `dec-ap-${approval.id}`,
    title: clipLedgerText(approval.title, 96),
    detail: clipLedgerText(detailParts.join(" · "), 180),
    kind: /暂缓|推迟|延后/.test(`${verdict} ${approval.decisionNote ?? ""}`) ? "deferred" : "decided",
    approvalId: approval.id,
  };
}

/**
 * Reconcile a Matter's working ledger at the end of a turn using ONLY explicit, authoritative sources:
 * 1. Explicit inline ```keyline-ledger JSON patch (if emitted)
 * 2. Authoritative Matter plan/spec/review documents (if the ledger already exists)
 *
 * Blind regex scraping of Markdown tables / prose MR mentions is intentionally disabled;
 * automatic semantic curation is performed asynchronously by Keyline's software-level Overview Curator.
 */
export function reconcileLedgerAfterTurn(params: {
  existing?: MatterWorkingLedger;
  resultText?: string;
  sourceTaskId: string;
  now?: number;
  agentPatchedInTurn?: boolean;
  documents?: readonly MatterDocument[];
}): { ledger: MatterWorkingLedger | undefined; changed: boolean } {
  const now = params.now ?? Date.now();
  let current = params.existing;
  let anyChanged = false;

  // 1. Explicit inline ```keyline-ledger block
  if (params.resultText) {
    const inline = extractInlineLedgerPatch(params.resultText);
    if (inline.patch) {
      const applied = applyMatterLedgerPatch(current, inline.patch, {
        source: "agent",
        sourceTaskId: params.sourceTaskId,
        now,
      });
      current = applied.ledger;
      if (applied.changed) anyChanged = true;
    }
  }

  // 2. Keep authoritative Matter docs synced if the ledger already exists with items or deliverables
  if (current && (current.items.length > 0 || current.deliverables.length > 0) && params.documents?.length) {
    const docDeliverables = params.documents
      .filter((doc) => doc.status !== "archived")
      .slice(0, 6)
      .map((doc) => ({
        id: `doc:${doc.id}`,
        kind: "doc" as const,
        label: clipLedgerText(doc.title, 72),
        status: (doc.status === "draft" ? "draft" : "ready") as MatterLedgerDeliverableStatus,
        href: `keyline://doc/${doc.id}`,
        note: `v${doc.currentRevision}`,
      }));
    if (docDeliverables.length > 0) {
      const applied = applyMatterLedgerPatch(current, { upsertDeliverables: docDeliverables }, {
        source: "auto",
        now,
      });
      current = applied.ledger;
      if (applied.changed) anyChanged = true;
    }
  }

  return { ledger: current, changed: anyChanged };
}

/**
 * Hydrate an initial working ledger from an existing Matter's historical turns, resolved decisions,
 * and documents when no persisted ledger exists yet. Returns undefined if no structured signals exist
 * (keeping simple single-turn tasks clean and uncluttered).
 */
export function hydrateMatterWorkingLedgerFromHistory(params: {
  rootTask: BackgroundTask;
  followups: readonly BackgroundTask[];
  decisions?: readonly ApprovalRequest[];
  documents?: readonly MatterDocument[];
  artifacts?: readonly Artifact[];
  markDerived?: boolean;
}): MatterWorkingLedger | undefined {
  let ledger: MatterWorkingLedger | undefined;

  const chronologicalTurns: Array<{ taskId: string; at: number; text: string }> = [];
  if (params.rootTask.result?.text?.trim()) {
    chronologicalTurns.push({
      taskId: params.rootTask.id,
      at: params.rootTask.finishedAt ?? params.rootTask.updatedAt,
      text: params.rootTask.result.text,
    });
  }
  const sortedFollowups = [...params.followups].sort((a, b) => a.createdAt - b.createdAt);
  for (const f of sortedFollowups) {
    if (f.result?.text?.trim()) {
      chronologicalTurns.push({
        taskId: f.id,
        at: f.finishedAt ?? f.updatedAt,
        text: f.result.text,
      });
    }
  }

  for (const turn of chronologicalTurns) {
    if (!progressText(turn.text)) continue;
    const rec = reconcileLedgerAfterTurn({
      existing: ledger,
      resultText: turn.text,
      sourceTaskId: turn.taskId,
      now: turn.at,
    });
    if (rec.ledger) ledger = rec.ledger;
  }

  // Capture resolved Matter Decision Cards
  const decisionPatches = (params.decisions ?? [])
    .map((ap) => buildLedgerDecisionFromApproval(ap))
    .filter((d): d is NonNullable<typeof d> => Boolean(d));
  if (decisionPatches.length > 0) {
    const applied = applyMatterLedgerPatch(ledger, { addDecisions: decisionPatches }, {
      source: "auto",
      now: params.rootTask.updatedAt,
    });
    ledger = applied.ledger;
  }

  if (!ledger || (ledger.items.length === 0 && ledger.deliverables.length === 0 && ledger.decisions.length === 0)) {
    return undefined;
  }

  // Include active matter docs once we know this task has meaningful ledger state
  if (params.documents?.length) {
    const docDeliverables = params.documents
      .filter((doc) => doc.status !== "archived")
      .slice(0, 6)
      .map((doc) => ({
        id: `doc:${doc.id}`,
        kind: "doc" as const,
        label: clipLedgerText(doc.title, 72),
        status: (doc.status === "draft" ? "draft" : "ready") as MatterLedgerDeliverableStatus,
        href: `keyline://doc/${doc.id}`,
        note: `v${doc.currentRevision}`,
      }));
    if (docDeliverables.length > 0) {
      ledger = applyMatterLedgerPatch(ledger, { upsertDeliverables: docDeliverables }, {
        source: "auto",
        now: params.rootTask.updatedAt,
      }).ledger;
    }
  }

  if (params.markDerived) {
    return { ...ledger, derived: true };
  }
  const { derived: _unused, ...persisted } = ledger;
  return persisted;
}

export function summarizeMatterWorkingLedger(ledger?: MatterWorkingLedger | null): MatterLedgerSummaryStats {
  if (!ledger) {
    return {
      totalItems: 0,
      doneCount: 0,
      partialCount: 0,
      inProgressCount: 0,
      todoCount: 0,
      deferredCount: 0,
      blockedCount: 0,
      unfinishedCount: 0,
      totalDeliverables: 0,
      openDeliverableCount: 0,
      draftDeliverableCount: 0,
      mergedDeliverableCount: 0,
      decisionCount: 0,
      hasContent: false,
    };
  }
  let doneCount = 0;
  let partialCount = 0;
  let inProgressCount = 0;
  let todoCount = 0;
  let deferredCount = 0;
  let blockedCount = 0;
  for (const item of ledger.items) {
    if (item.status === "done") doneCount += 1;
    else if (item.status === "partial") partialCount += 1;
    else if (item.status === "in_progress") inProgressCount += 1;
    else if (item.status === "todo") todoCount += 1;
    else if (item.status === "deferred") deferredCount += 1;
    else if (item.status === "blocked") blockedCount += 1;
  }
  let openDeliverableCount = 0;
  let draftDeliverableCount = 0;
  let mergedDeliverableCount = 0;
  for (const del of ledger.deliverables) {
    if (del.status === "draft") {
      draftDeliverableCount += 1;
      openDeliverableCount += 1;
    } else if (del.status === "open") {
      openDeliverableCount += 1;
    } else if (del.status === "merged") {
      mergedDeliverableCount += 1;
    }
  }
  const activeFocusItem = ledger.activeFocusItemId
    ? ledger.items.find((it) => it.id === ledger.activeFocusItemId)
    : undefined;
  const totalItems = ledger.items.length;
  const totalDeliverables = ledger.deliverables.length;
  const decisionCount = ledger.decisions.length;
  return {
    totalItems,
    doneCount,
    partialCount,
    inProgressCount,
    todoCount,
    deferredCount,
    blockedCount,
    unfinishedCount: partialCount + inProgressCount + todoCount + blockedCount,
    totalDeliverables,
    openDeliverableCount,
    draftDeliverableCount,
    mergedDeliverableCount,
    decisionCount,
    ...(activeFocusItem ? { activeFocusItem } : {}),
    hasContent: totalItems > 0 || totalDeliverables > 0,
  };
}

const PROMPT_ITEM_STATUS_TAG: Record<MatterLedgerItemStatus, string> = {
  done: "已完成",
  partial: "部分完成",
  in_progress: "进行中",
  todo: "待开始",
  deferred: "已暂缓",
  blocked: "阻塞",
};

const PROMPT_DEL_STATUS_TAG: Record<MatterLedgerDeliverableStatus, string> = {
  draft: "草稿/未合入",
  open: "未合入",
  merged: "已合入",
  closed: "已关闭",
  ready: "已生成",
  unknown: "状态待核对",
};

/**
 * Compact (~150-350 token) shared working memory block injected into every Matter/Followup turn
 * (including resumed multi-million-token sessions after compaction) so the agent and user always
 * share the exact same global mental map of A/B/C items, open MRs, and deferred decisions.
 */
export function formatWorkingLedgerPromptBlock(
  ledger: MatterWorkingLedger | undefined,
  matterTitle?: string,
): string | undefined {
  const stats = summarizeMatterWorkingLedger(ledger);
  if (!ledger || !stats.hasContent) return undefined;

  const delById = new Map(ledger.deliverables.map((d) => [d.id, d]));
  const lines: string[] = [
    `【当前任务概览（只读进度参考 · v${ledger.version}${matterTitle ? ` · ${clipLedgerText(matterTitle, 40)}` : ""}）】`,
  ];
  if (ledger.goalSummary) {
    lines.push(`总体目标：${ledger.goalSummary}`);
  }
  if (stats.activeFocusItem) {
    lines.push(`当前聚焦工作项：${stats.activeFocusItem.title} (id: ${stats.activeFocusItem.id})`);
  }

  if (ledger.items.length > 0) {
    const parts = [
      stats.doneCount ? `${stats.doneCount} 完成` : "",
      stats.partialCount ? `${stats.partialCount} 部分` : "",
      stats.inProgressCount ? `${stats.inProgressCount} 进行中` : "",
      stats.todoCount ? `${stats.todoCount} 待开始` : "",
      stats.deferredCount ? `${stats.deferredCount} 暂缓` : "",
      stats.blockedCount ? `${stats.blockedCount} 阻塞` : "",
    ].filter(Boolean);
    lines.push(`事项进度（共 ${stats.totalItems} 项：${parts.join(" · ")}）：`);
    for (const item of ledger.items.slice(0, 16)) {
      const delLabels = (item.deliverableIds ?? [])
        .map((id) => delById.get(id)?.label)
        .filter((x): x is string => Boolean(x));
      const scopeTag = item.scopes?.length ? ` (${item.scopes.join("/")})` : "";
      const delTag = delLabels.length > 0 ? ` [${delLabels.join(", ")}]` : "";
      const sumTag = item.summary ? ` — ${clipLedgerText(item.summary, 110)}` : "";
      lines.push(`- [${PROMPT_ITEM_STATUS_TAG[item.status]}] ${item.title}${scopeTag}${delTag}${sumTag}`);
    }
  }

  if (ledger.deliverables.length > 0) {
    lines.push(`关联产出（共 ${stats.totalDeliverables} 项${stats.openDeliverableCount > 0 ? `，其中 ${stats.openDeliverableCount} 个未合入` : ""}）：`);
    for (const del of ledger.deliverables.slice(0, 12)) {
      const scopeTag = del.scope ? ` (${del.scope})` : "";
      const noteTag = del.note ? ` — ${clipLedgerText(del.note, 72)}` : "";
      lines.push(`- [${PROMPT_DEL_STATUS_TAG[del.status]}] ${del.label}${scopeTag}${noteTag}`);
    }
  }

  const durableDecisions = ledger.decisions.filter((dec) => !isTransientProcessDecision(dec));
  if (durableDecisions.length > 0) {
    lines.push("已确认边界与暂缓约定：");
    for (const dec of durableDecisions.slice(-6)) {
      const kindTag = dec.kind === "deferred" ? "暂缓" : dec.kind === "constraint" ? "约定" : "确认";
      lines.push(`- [${kindTag}] ${dec.title}${dec.detail ? `：${clipLedgerText(dec.detail, 90)}` : ""}`);
    }
  }

  lines.push(
    "（以上任务概览由系统在后台自动整理维护，你只需专注完成本轮工作并清晰汇报进展与产出；若用户在对话中明确要求整理、清理、合并或调整任务概览，请先按需核实外部事实，再调用 `matter_overview_curate` 委托系统整理器全量重整。）",
  );

  return lines.join("\n");
}
