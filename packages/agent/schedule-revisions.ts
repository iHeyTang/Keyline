import { randomUUID } from "node:crypto";
import { computeScheduleOccurrences, instantForLocalTime, scheduleClock, scheduleResetsBaseline } from "./background-store.ts";
import { inspectAutomationPush } from "./connectors/automation-push.ts";
import type { ConnectorManager } from "./connectors/connector-manager.ts";
import { scrubDiagnosticText } from "./diagnostics-updater.ts";
import { opaque } from "./proactive-policy.ts";
import {
  DEFAULT_CHANNEL_ID, MAX_TEXT_BYTES, type AutomationToolGateMode, type TaskSchedule, type TaskScheduleCadence,
} from "./protocol.ts";
import { assertScheduleReady } from "./schedule-config.ts";
import type { AgentStore } from "./store.ts";
import { canonicalJsonStringify } from "./sync-conflicts.ts";
import { assertId, assertText } from "./workspace-store-mappers.ts";

export interface ScheduleRevisionPatch {
  cadence?: TaskScheduleCadence;
  time?: string;
  weekday?: number;
  shiftMinutes?: number;
  title?: string;
  text?: string;
  onlyNotifyOnChange?: boolean;
  toolGateMode?: AutomationToolGateMode;
  targetAgentId?: string;
  enabled?: boolean;
  disableExternal?: boolean;
}

interface ScheduleVersion {
  id: string;
  at: number;
  action: "manual" | "apply" | "restore";
  config: TaskSchedule;
}

export interface ScheduleRevisionDetail {
  current: TaskSchedule;
  revision: string;
  history: ScheduleVersion[];
  agents: { id: string; name: string }[];
  projectName?: string;
  toolName?: string;
  destination?: string;
}

export interface ScheduleRevisionPreview {
  candidate: TaskSchedule;
  resetsBaseline: boolean;
  destination?: string;
}

type StoredVersion = ScheduleVersion & { destinationHash?: string };
type Args = Record<string, unknown>;
const invalid = () => new Error("此工作区或项目中找不到原定时任务，请重新打开。");
const stale = () => new Error("定时任务已变更，请刷新后重新确认。");
const unavailable = () => new Error("外部通知目标或授权已变更，请在定时设置中重新选择。");
const LIMIT = 10;

function sensitive(s: TaskSchedule) {
  const raw = [s.title, s.text, s.toolInputJson, s.notifyExternalChatId,
    ...Object.entries(s.variableValues ?? {}).map(([key, value]) => key + "=" + value)].join("\n");
  return scrubDiagnosticText(raw) !== raw || /-----BEGIN [A-Z0-9 ]*PRIVATE KEY|(?:密码|密钥|口令|验证码|password|passwd|access[_-]?token|token|secret|api[_-]?key|authorization|cookie)["']?\s*[:=：是]\s*["']?[^\s"'{}]+/i.test(raw);
}

// A job firing, an accepted delivery, or a recorded skip changes updatedAt,
// nextAt and the comparison baseline. None of these are edits to a rule.
function configOf(s: TaskSchedule) {
  const { updatedAt, nextAt, lastResultHash, lastToolOutputHash, lastSkippedUnchangedAt, ...config } = s;
  return config;
}

export function scheduleConfigKey(s: TaskSchedule): string {
  const { createdAt, ...config } = configOf(s);
  return opaque(canonicalJsonStringify(config));
}

function identity(s: TaskSchedule) {
  const { enabled, channelId, requireApprovalOnWrite, packRuleId, setupRequired, ...config } = configOf(s);
  return canonicalJsonStringify(config);
}

function historyKey(s: TaskSchedule, account: string) {
  return "local_schedule_revisions." + opaque(account, s.orgId, s.projectId, s.id, s.createdAt);
}

function history(store: AgentStore, key: string, current: TaskSchedule): StoredVersion[] {
  const saved = store.workspace.getWorkspaceSettingJson<StoredVersion[]>(key);
  if (!Array.isArray(saved)) return [];
  return saved.filter(v => v && typeof v.id === "string" && Number.isFinite(v.at) && v.config
    && v.config.id === current.id && v.config.createdAt === current.createdAt
    && v.config.orgId === current.orgId && v.config.projectId === current.projectId
    && typeof v.config.text === "string" && typeof v.config.title === "string"
    && !sensitive(v.config)).slice(0, LIMIT);
}

// Validate the real binding/account and recipient using dispatch's own checks.
// The fingerprint is local. No chat contents, credentials or execution state
// are persisted with a version. A broken route must still be removable.
function route(store: AgentStore, s: TaskSchedule, manager?: ConnectorManager) {
  if (!s.notifyConnectorBindingId || !manager) return;
  try {
    const info = inspectAutomationPush(manager, store.connectors, {
      bindingId: s.notifyConnectorBindingId, explicitChatId: s.notifyExternalChatId, header: "", body: "",
    });
    if (info.reason || !info.targetHash) return;
    if (info.agentId) {
      const agent = store.workspace.findAgent(info.agentId);
      if (!agent || agent.archived || agent.orgId !== s.orgId) return;
    }
    return { hash: info.targetHash, destination: info.destination };
  } catch { return; }
}

function remember(
  store: AgentStore, before: TaskSchedule, after: TaskSchedule, account: string,
  manager: ConnectorManager | undefined, action: ScheduleVersion["action"],
) {
  if (before.id !== after.id || before.createdAt !== after.createdAt || !before.orgId || before.orgId !== after.orgId
      || before.projectId !== after.projectId || before.setupRequired?.length || after.setupRequired?.length
      || before.orgId !== store.workspace.getActiveOrganizationId() || sensitive(before)) return;
  const oldKey = identity(before), newKey = identity(after);
  if (oldKey === newKey) return;
  const key = historyKey(before, account);
  const other = history(store, key, before).filter(item => {
    const id = identity(item.config);
    return id !== oldKey && id !== newKey;
  });
  const entry: StoredVersion = {
    id: randomUUID(), action, at: after.updatedAt,
    config: { ...configOf(before), updatedAt: before.updatedAt },
    destinationHash: route(store, before, manager)?.hash,
  };
  store.workspace.setWorkspaceSettingJson(key, [entry, ...other].slice(0, LIMIT), after.updatedAt);
}

/** Run in the same transaction as the existing editor's schedule_update. */
export function recordManualScheduleRevision(
  store: AgentStore, before: TaskSchedule, after: TaskSchedule, account: string, manager?: ConnectorManager,
) {
  remember(store, before, after, account, manager, "manual");
}

function read(store: AgentStore, args: Args, account: string, manager?: ConnectorManager) {
  const orgId = assertId(args.orgId, "工作区");
  const ws = store.workspace;
  if (ws.getActiveOrganizationId() !== orgId || ws.findOrganization(orgId)?.archived !== false) throw invalid();
  const current = store.background.schedule(assertId(args.id, "定时任务"));
  if (current.orgId !== orgId || (args.projectId !== undefined && (args.projectId || undefined) !== current.projectId)) throw invalid();
  const project = current.projectId ? ws.findProject(current.projectId) : undefined;
  if (current.projectId && (!project || project.orgId !== orgId || project.archived)) throw invalid();
  if (current.setupRequired?.length) throw new Error("请先在定时设置中补齐配置并保存。");
  if (sensitive(current)) throw new Error("定时配置中可能包含凭据，请先在定时设置中移除敏感内容。");
  const agents = ws.listAgents(false, orgId).filter(a => a.orgId === orgId && !a.archived)
    .map(({ id, name }) => ({ id, name }));
  const key = historyKey(current, account);
  const records = history(store, key, current);
  const currentKey = identity(current);
  const notify = route(store, current, manager);
  const tool = current.toolId ? ws.findTool(current.toolId) : undefined;
  const detail: ScheduleRevisionDetail = {
    current, agents, projectName: project?.name, toolName: tool?.title, destination: notify?.destination,
    revision: opaque(key, scheduleConfigKey(current), records[0]?.id, notify?.hash, project?.name,
      agents.find(a => a.id === current.targetAgentId), tool?.version, tool?.enabled),
    history: records.filter(v => identity(v.config) !== currentKey).map(({ destinationHash, ...item }) => item),
  };
  return { detail, records };
}

function adjustTime(s: TaskSchedule, patch: ScheduleRevisionPatch) {
  const { cadence = s.cadence, time, weekday, shiftMinutes } = patch;
  if (!["hourly", "daily", "weekdays", "weekly", "once"].includes(cadence)) throw new Error("请选择有效的重复方式。");
  if (cadence === "once" && s.cadence !== "once") throw new Error("请在定时设置中选择单次执行的具体日期。");
  if (weekday !== undefined && (cadence !== "weekly" || !Number.isInteger(weekday) || weekday < 0 || weekday > 6)) {
    throw new Error("按周执行时，请选择有效的星期。");
  }
  if (time !== undefined && (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
    throw new Error("请按 08:30 的格式填写执行时间。");
  }
  const clock = scheduleClock(s.timeZone);
  const anchor = new Date(clock(s.startsAt));
  const oldDate = anchor.getUTCDate();
  if (shiftMinutes !== undefined) {
    if (time !== undefined || weekday !== undefined || !Number.isSafeInteger(shiftMinutes) || Math.abs(shiftMinutes) >= 1440) {
      throw new Error("请单独指定一天内的时间调整。");
    }
    anchor.setUTCMinutes(anchor.getUTCMinutes() + shiftMinutes);
    if (cadence === "weekdays" && oldDate !== anchor.getUTCDate()) throw new Error("跨天调整将改变工作日，请直接指定执行时间。");
  }
  if (time !== undefined) {
    const [hh, mm] = time.split(":").map(Number);
    anchor.setUTCHours(hh, mm, 0, 0);
  }
  if (weekday !== undefined) anchor.setUTCDate(anchor.getUTCDate() + (weekday - anchor.getUTCDay() + 7) % 7);
  const local = anchor.getTime();
  const startsAt = local === clock(s.startsAt) ? s.startsAt : instantForLocalTime(clock, local);
  if (clock(startsAt) !== local) throw new Error("所选时间在此时区不存在，请调整执行时间。");
  return { cadence, startsAt };
}

const editable = new Set([
  "cadence", "time", "weekday", "shiftMinutes", "title", "text", "targetAgentId",
  "enabled", "onlyNotifyOnChange", "disableExternal", "toolGateMode",
]);

function patchSchedule(current: TaskSchedule, raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(key => !editable.has(key))) {
    throw new Error("不支持这项调整，请在定时设置中修改。");
  }
  const patch = raw as ScheduleRevisionPatch;
  const next = { ...current, ...adjustTime(current, patch) };
  for (const key of ["enabled", "onlyNotifyOnChange", "disableExternal"] as const) {
    if (patch[key] !== undefined && typeof patch[key] !== "boolean") throw new Error("调整选项无效。");
  }
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.onlyNotifyOnChange !== undefined) {
    if (patch.onlyNotifyOnChange) next.onlyNotifyOnChange = true;
    else delete next.onlyNotifyOnChange;
  }
  if (patch.disableExternal) {
    delete next.notifyConnectorBindingId;
    delete next.notifyExternalChatId;
  }
  if (patch.title !== undefined) next.title = assertText(patch.title, "定时任务名称", 320);
  if (patch.text !== undefined) next.text = assertText(patch.text, "执行要求", MAX_TEXT_BYTES, !!current.toolId);
  if (patch.targetAgentId !== undefined) next.targetAgentId = assertId(patch.targetAgentId, "执行伙伴");
  if (patch.toolGateMode !== undefined) {
    if (!current.toolId || !["always", "on_change", "on_non_empty"].includes(patch.toolGateMode)) {
      throw new Error("请先选择可用的小工具，再设置分析条件。");
    }
    next.toolGateMode = patch.toolGateMode;
  }
  return next;
}

function prepare(
  store: AgentStore, args: Args, target: ReturnType<typeof read>, now: number, manager?: ConnectorManager,
): ScheduleRevisionPreview {
  const { current, agents } = target.detail;
  if (args.revision !== target.detail.revision) throw stale();
  const old = args.versionId === undefined ? undefined : target.records.find(v => v.id === args.versionId);
  if ((args.versionId !== undefined || args.action === "restore") && !old) throw new Error("找不到该版本，请刷新。");
  if (old && (args.patch !== undefined || args.action === "apply")) throw new Error("恢复时不能同时修改其他设置。");
  // Recovery is configuration-only. Do not resurrect a previous enabled state,
  // pending job, dispatch cursor or superseded approval policy.
  const candidate: TaskSchedule = old ? {
    ...old.config, enabled: current.enabled, requireApprovalOnWrite: current.requireApprovalOnWrite,
    channelId: current.channelId, packRuleId: current.packRuleId,
  } : patchSchedule(current, args.patch);
  const changed = identity(candidate) !== identity(current);
  if (!changed && current.enabled === candidate.enabled) throw new Error("配置没有变化。");
  if (sensitive(candidate)) throw new Error("配置中可能包含凭据，请先移除敏感内容。");
  const notify = route(store, candidate, manager);
  if (changed || candidate.enabled) {
    if (candidate.targetAgentId && !agents.some(a => a.id === candidate.targetAgentId)) {
      throw new Error("原执行伙伴已不可用，请重新选择。");
    }
    if (candidate.channelId && candidate.channelId !== DEFAULT_CHANNEL_ID) {
      const ch = store.workspace.getChannel(candidate.channelId);
      if (ch.orgId !== candidate.orgId || ch.archived) throw new Error("原对话不可用，请检查定时设置。");
    }
    if (candidate.notifyConnectorBindingId && (!notify || (old && notify.hash !== old.destinationHash))) throw unavailable();
    if (candidate.toolId && !store.workspace.findTool(candidate.toolId)?.enabled) {
      throw new Error("原小工具不可用，请在定时设置中重新选择。");
    }
    if (candidate.playbookId && !candidate.useSavedPrompt) {
      const shortcut = store.workspace.findQuickActionByActionId(candidate.playbookId);
      if (!shortcut || (shortcut.projectId && shortcut.projectId !== current.projectId)) {
        throw new Error("原快捷指令不可用，请在定时设置中重新选择。");
      }
    }
    assertScheduleReady(candidate);
    if (candidate.enabled) store.background.assertDistinctSchedule(candidate);
  }
  const timingChanged = current.cadence !== candidate.cadence || current.startsAt !== candidate.startsAt
    || current.timeZone !== candidate.timeZone;
  const reschedule = timingChanged || !current.enabled;
  if (candidate.cadence === "once" && candidate.startsAt <= now && (timingChanged || candidate.enabled)) {
    throw new Error("该执行时间已过，请在定时设置中选择新的日期和时间。");
  }
  candidate.nextAt = !candidate.enabled ? undefined : reschedule
    ? computeScheduleOccurrences(candidate, now).nextAt : current.nextAt;
  const resetsBaseline = scheduleResetsBaseline(current, candidate);
  if (resetsBaseline) {
    delete candidate.lastToolOutputHash;
    delete candidate.lastResultHash;
    delete candidate.lastSkippedUnchangedAt;
  }
  return { candidate, resetsBaseline, destination: notify?.destination };
}

/** No run, scan, model, or delivery is started by any revision action. */
export function handleScheduleRevision(
  store: AgentStore, args: Args, account: string, manager?: ConnectorManager,
): ScheduleRevisionDetail | ScheduleRevisionPreview {
  const load = () => read(store, args, account, manager);
  if (args.action === "get") return load().detail;
  if (args.action === "preview") return prepare(store, args, load(), Date.now(), manager);
  const action = args.action;
  if (action !== "apply" && action !== "restore") throw new Error("请选择有效的调整。");
  if (args.confirmed !== true) throw new Error("请先确认调整。");
  return store.runAtomic(() => {
    const target = load();
    const { current } = target.detail;
    // Do not give a concurrent pre-edit tool run the new configuration's timestamp.
    const now = Date.now();
    const at = now === current.updatedAt ? now + 1 : now;
    const { candidate } = prepare(store, args, target, at, manager);
    if (current.enabled && !candidate.enabled) store.background.setScheduleEnabled(current.id, false, at);
    if (identity(current) !== identity(candidate)) {
      store.background.updateSchedule(current.id, candidate, at, { replaceConfig: true });
    }
    if (!current.enabled && candidate.enabled) store.background.setScheduleEnabled(current.id, true, at);
    const result = store.background.schedule(current.id);
    remember(store, current, result, account, manager, action);
    return load().detail;
  });
}
