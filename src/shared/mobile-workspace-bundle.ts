// Shared by the phone, the host and the Cloud adapter for legacy hosts.
// Keep this module independent of the local store, Node built-ins and browser APIs.
type Row = Record<string, unknown>;
type Version = { mobileVersion?: string };
const collections = ["organizations", "projects", "agents", "channels", "matters", "approvals", "liveRuns", "activeAsyncCommands"] as const;
type Collection = (typeof collections)[number];

const metadataKeys = [
  "activeOrgId",
  "secretaryAgentId",
  "activeRunCounts",
  "workspaceOffline",
  "lastRecordAt",
  "legacyMigratableChannelIds",
  "legacyChatCount",
  "providers",
];

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function pick(row: Row, keys: string[]): Row {
  const out: Row = {};
  for (const key of keys) if (row[key] !== undefined) out[key] = row[key];
  return out;
}
function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(isRow) : [];
}
function command(row: Row) {
  return pick(row, ["jobId", "label", "agentId", "channelId", "taskId", "rootTaskId", "startedAt", "wakeOnComplete"]);
}

function asyncSubagent(row: Row) {
  return pick(row, [
    "jobId", "engine", "providerId", "providerName", "providerPreset", "model",
    "title", "readOnly", "status", "agentId", "channelId", "runId", "taskId", "rootTaskId",
    "startedAt", "timeoutSec", "stepCount", "activeLabel", "detachedFromSync", "wakeOnComplete",
  ]);
}

function wakeupWatch(row: Row) {
  const out = pick(row, ["watchId", "label", "status", "kind", "convergenceMode", "expiresAt", "nextCheckAt"]);
  if (Array.isArray(row.triggers)) {
    out.triggers = rows(row.triggers).map(trigger => pick(trigger, ["triggerId", "role", "kind", "status", "label", "nextCheckAt"]));
  }
  return out;
}

function externalChannelLink(row: Row) {
  return pick(row, [
    "id", "channelId", "agentId", "endpointId", "platform",
    "externalChatId", "externalThreadId", "sourceKind", "trustScope", "externalTitle", "lastMessageAt",
  ]);
}

function compactProvider(row: Row) {
  return pick(row, ["id", "name", "available", "kind", "defaultModel"]);
}

function matter(row: Row) {
  const task = isRow(row.task) ? row.task : {};
  const summary = pick(row, [
    "matterRole", "sourceMatterId",
    "ownerAgentId", "collaboratorIds", "matterPhase", "disposition", "interactionState", "lastDeliveredAt",
    "lastViewedAt", "closedAt", "waitingMeta", "overviewCurating", "progressDone", "progressTotal", "bossSummary",
    "pendingDecisionCount", "pendingStagedActionCount", "subtaskCount", "artifactCount", "latestDeliverable",
    "hasActiveTaskWork", "userIntervened", "automationOrigin",
  ]);
  // Retain the host's existing task text preview for list search. Results, attempts,
  // ledgers, full turns and documents are fetched with matter_xray / doc_get.
  summary.task = pick(task, [
    "id", "orgId", "projectId", "matterRole", "sourceMatterId", "title", "text", "status", "createdAt", "updatedAt", "finishedAt",
    "channelId", "sourceRunId", "ownerAgentId", "assigneeAgentId", "partnerCreation", "cloudQueued",
    "scheduleId", "scheduleListMode", "scheduledAt", "automationSource", "executionSafetyMode",
  ]);
  if (Array.isArray(row.activeAsyncCommands)) summary.activeAsyncCommands = rows(row.activeAsyncCommands).map(command);
  if (Array.isArray(row.activeAsyncSubagents)) summary.activeAsyncSubagents = rows(row.activeAsyncSubagents).map(asyncSubagent);
  if (Array.isArray(row.activeWakeupWatches)) {
    summary.activeWakeupWatches = rows(row.activeWakeupWatches).map(wakeupWatch);
  }
  if (Array.isArray(row.subtasksPreview)) {
    summary.subtasksPreview = rows(row.subtasksPreview).map(item => pick(item, ["id", "status"]));
  }
  return summary;
}

export function compactMobileBundle(raw: object): Row {
  const data = raw as Row;
  const externalLinksByChannelId = new Map<string, Row>();
  for (const link of rows(data.externalChannelLinks)) {
    if (typeof link.channelId === "string" && link.channelId.trim() && !externalLinksByChannelId.has(link.channelId)) {
      externalLinksByChannelId.set(link.channelId, externalChannelLink(link));
    }
  }
  const out: Row = {
    ...pick(data, ["secretaryAgentId", "workspaceOffline", "lastRecordAt", "legacyChatCount"]),
    activeOrgId: data.activeOrgId ?? null,
    activeRunCounts: data.activeRunCounts ?? { total: 0, byAgent: {} },
    organizations: rows(data.organizations).map(org => pick(org, ["id", "name", "archived", "color"])),
    projects: rows(data.projects).map(project => pick(project, ["id", "name", "archived", "color", "icon", "contextScopeMode", "runtimeProviderId"])),
    agents: rows(data.agents).map(agent => {
      const compacted = pick(agent, [
        "id", "orgId", "canonicalId", "identityRevision", "isUnboundDefault",
        "name", "slug", "isSecretary", "avatar", "roleTitle", "description",
        "runtimeProviderId", "executionSafetyMode", "updatedAt", "archived",
      ]);
      // Only expose the display model id from runtimeOverride; never leak endpoints, headers, or keys.
      if (isRow(agent.runtimeOverride) && typeof agent.runtimeOverride.model === "string" && agent.runtimeOverride.model.trim()) {
        compacted.runtimeOverride = { model: agent.runtimeOverride.model.trim() };
      }
      return compacted;
    }),
    channels: rows(data.channels).map(channel => {
      const compacted = pick(channel, [
        "id", "orgId", "parentTaskId", "primaryAgentId", "title", "kind", "pinned", "archived",
        "lastActivityAt", "lastReplyAt", "lastViewedAt", "description", "hasUnmigratedRuns",
        "platform", "sourceKind", "trustScope", "externalPlatform", "externalChatId",
        "externalThreadId", "externalTitle", "externalSourceKind",
      ]);
      if (isRow(channel.externalLink)) {
        compacted.externalLink = externalChannelLink(channel.externalLink);
      } else if (typeof channel.id === "string" && channel.id.startsWith("ext:")) {
        const matchedLink = externalLinksByChannelId.get(channel.id);
        if (matchedLink) compacted.externalLink = matchedLink;
      }
      return compacted;
    }),
    matters: rows(data.matters).map(matter),
    // The approval prompt and its choices must be shown exactly as issued.
    approvals: rows(data.approvals),
    liveRuns: rows(data.liveRuns),
    activeAsyncCommands: rows(data.activeAsyncCommands).map(command),
  };
  if (Array.isArray(data.legacyMigratableChannelIds)) {
    out.legacyMigratableChannelIds = data.legacyMigratableChannelIds.filter(
      (id): id is string => typeof id === "string" && id.trim().length > 0,
    );
  }
  if (Array.isArray(data.providers)) {
    out.providers = rows(data.providers).map(compactProvider);
  }
  return out;
}

type Index = {
  scope: string;
  metadata: string;
  rows: Map<Collection, string[]>;
};

// Only fixed-size fingerprints are cached. A version is opaque, not an account,
// organization, device identifier, or content hash. Eviction just costs one full summary.
export class MobileWorkspaceBundleCache {
  private readonly versions = new Map<string, Index>();
  private readonly digest: (value: string) => string;

  constructor(digest: (value: string) => string) { this.digest = digest; }

  respond(raw: object, requested: unknown, source: string): Row {
    const bundle = compactMobileBundle(raw);
    const scope = this.digest(JSON.stringify([source, bundle.activeOrgId, bundle.workspaceOffline === true]));
    const base = typeof requested === "string" ? this.versions.get(requested) : undefined;
    const previous = base?.scope === scope ? base : undefined;
    const metadata = pick(bundle, metadataKeys);
    const current: Index = { scope, metadata: this.digest(JSON.stringify(metadata)), rows: new Map() };
    const mobileRows: Partial<Record<Collection, (number | Row)[]>> = {};
    let rowCount = 0;
    for (const field of collections) {
      const items = bundle[field] as Row[];
      const keys = items.map(item => this.digest(JSON.stringify(item)));
      rowCount += keys.length;
      current.rows.set(field, keys);
      const before = previous?.rows.get(field);
      if (!before || (before.length === keys.length && keys.every((key, i) => key === before[i]))) continue;
      // Each changed collection is the new ordered sequence. Unchanged rows are
      // positions in the requested base. Unreferenced old rows have been deleted.
      const positions = new Map(before.map((key, i) => [key, i]));
      mobileRows[field] = keys.map((key, i) => positions.get(key) ?? items[i]);
    }
    if (previous && current.metadata === previous.metadata && !Object.keys(mobileRows).length) {
      return { mobileBase: requested, mobileVersion: requested, ...pick(bundle, ["workspaceOffline", "lastRecordAt"]) };
    }
    const mobileVersion = crypto.randomUUID();
    if (rowCount <= 4096) {
      if (this.versions.size >= 16) this.versions.delete(this.versions.keys().next().value!);
      this.versions.set(mobileVersion, current);
    }
    return previous
      ? { ...metadata, mobileBase: requested, mobileVersion, mobileRows }
      : { ...bundle, mobileVersion };
  }
}

// A stale, missing or unusable base must be retried without mobileVersion.
// A legacy unversioned response always replaces the previous snapshot wholesale.
export function mergeMobileWorkspaceBundle<T extends object>(
  previous: (T & Version) | undefined,
  response: T & Version & { mobileBase?: string },
): (T & Version) | undefined {
  const { mobileBase, mobileVersion } = response;
  const wire = response as Row;
  if (mobileBase === undefined) return wire.mobileRows === undefined ? response : undefined;
  if (!previous || !mobileBase || !mobileVersion || previous.mobileVersion !== mobileBase) return;
  if (mobileBase === mobileVersion) return wire.mobileRows === undefined ? previous : undefined;
  const prior = previous as Row;
  if (!isRow(wire.mobileRows) || wire.activeOrgId !== prior.activeOrgId) return;
  const merged = pick(wire, ["mobileVersion", ...metadataKeys]);
  for (const field of collections) {
    const oldRows = prior[field];
    const patch = wire.mobileRows[field];
    if (!Array.isArray(oldRows)) return;
    if (patch === undefined) {
      merged[field] = oldRows;
      continue;
    }
    if (!Array.isArray(patch)) return;
    const items = [];
    for (const item of patch) {
      if (isRow(item)) items.push(item);
      else if (Number.isSafeInteger(item) && item >= 0 && item < oldRows.length) items.push(oldRows[item]);
      else return;
    }
    merged[field] = items;
  }
  return merged as T & Version;
}
