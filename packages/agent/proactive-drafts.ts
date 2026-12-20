import { createHash, randomUUID } from "node:crypto";
import { lstatSync, opendirSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { applyPlaybookVariables, extractPlaybookVariables, parseLeadingSlashInput } from "./composer-commands.ts";
import { computeScheduleStartsAt } from "./automation-draft.ts";
import type { MicroToolHostApiBridge } from "./micro-tool-runner.ts";
import { editProactiveDraft } from "./proactive-draft-edit.ts";
import { matchesWatcherExtensions, shouldIgnoreWatchFileName } from "./folder-watcher.ts";
import { designDistinctPartnerAppearance } from "./mofli-appearance.ts";
import { draftSourceRule, draftSources, selectedDraftSource, tryDraftSource } from "./proactive-draft-source.ts";
import type { AgentStore } from "./store.ts";

type Args = Record<string, unknown>;
interface DraftEngine {
  handle(method: string, args: Args): unknown;
  microToolTestHostBridge: MicroToolHostApiBridge;
}
const value = (item: unknown) => typeof item === "string" ? item.trim() : "";
const normalized = (item: string) => item.normalize("NFKC").trim().toLowerCase();
const duplicates = (a: string, b: string) => normalized(a) === normalized(b);
const conflict = () => new Error("已有同名或相同用途的配置，请直接使用已有配置或修改草稿。");

function context(store: AgentStore, args: Args) {
  const orgId = value(args.orgId);
  const projectId = value(args.projectId) || undefined;
  const channelId = value(args.channelId) || undefined;
  const ws = store.workspace;
  if (!orgId || orgId !== ws.getActiveOrganizationId() || ws.getOrganization(orgId).archived) throw new Error("工作区已切换，请重新打开建议。");
  const project = projectId ? ws.getProject(projectId) : undefined;
  const channel = channelId ? ws.getChannel(channelId) : undefined;
  if (project && (project.orgId !== orgId || project.archived)) throw new Error("当前项目已不可用。");
  if (channel && (channel.orgId !== orgId || channel.archived)) throw new Error("当前对话已不可用。");
  const agents = ws.listAgents(false, orgId).filter(a => a.orgId === orgId && !a.archived);
  const providers = ws.listProviders().filter(p => p.available);
  return { orgId, projectId, channelId, project, agents, providers };
}

function editable(args: Args) {
  const title = value(args.title);
  const body = value(args.body);
  if (!title || title.length > 80 || /[\r\n]/.test(title)) throw new Error("请填写 80 个字以内的名称。");
  if (!body || body.length > 4000) throw new Error("请填写 4000 个字以内的工作内容。");
  return { title, body };
}

function partnerCard(title: string, body: string, roleTitle = title) {
  return {
    name: title, roleTitle, description: body.slice(0, 1024), systemPrompt: body,
    avatar: { icon: "sparkles", mofli: designDistinctPartnerAppearance({ name: roleTitle }).mofli },
  };
}

// The slash-command composer dispatches a slotless prompt immediately. Keep
// one fresh input slot so invoking the shortcut alone always opens the form.
function shortcutTemplate(body: string) {
  return extractPlaybookVariables(body).length ? body : body + "\n\n{{input}}";
}

function scheduleFields(args: Args) {
  const { cadence, weekday } = args;
  const time = value(args.time);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) || !(cadence === "daily" || cadence === "weekdays" || cadence === "weekly")) {
    throw new Error("请选择频率和时间。");
  }
  if (cadence === "weekly" && !(typeof weekday === "number" && Number.isInteger(weekday) && weekday >= 0 && weekday < 7)) {
    throw new Error("请选择星期几。");
  }
  const [hour, minute] = time.split(":").map(Number);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { startsAt } = computeScheduleStartsAt({
    nowMs: Date.now(), timeZone, cadence, hour, minute, weekdays: cadence === "weekly" ? [weekday as number] : undefined,
  });
  return { startsAt, cadence, timeZone };
}

function watcherFields(args: Args) {
  const path = value(args.folderPath);
  if (!isAbsolute(path) || !lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error("请重新选择可访问的本机文件夹。");
  const extensions = [...new Set(value(args.extensions).toLowerCase().split(/[,，、\s]+/).filter(Boolean).map(e => e.replace(/^\./, "")))];
  if (extensions.length > 24 || extensions.some(ext => !/^[\da-z_-]{1,20}$/.test(ext))) throw new Error("请填写逗号分隔的后缀，例如 pdf,docx。");
  return { folderPath: resolve(path), extensions };
}

// Keep only a short-lived receipt, never the material or the preview output.
const checkedSources = new WeakMap<AgentStore, Map<string, { key: string; expires: number }>>();
function sourceKey(args: Args) {
  return JSON.stringify([args.orgId, args.projectId, args.toolId, args.source, args.revision]);
}

export async function previewProactiveDraft(engine: DraftEngine, store: AgentStore, args: Args) {
  const { agents, providers, project, orgId } = context(store, args);
  const { kind } = args;
  const roleTitle = value(args.roleTitle).slice(0, 80);
  const toolId = value(args.toolId);
  if (args.action === "edit") return editProactiveDraft(value(kind), value(args.body), value(args.change));
  if (args.action === "context") {
    const dynamic = kind === "schedule" && toolId ? draftSources(store, orgId, toolId) : undefined;
    return {
      agents: agents.map(({ id, name, runtimeProviderId }) => ({ id, name, runtimeProviderId })),
      providers: providers.map(({ id, name }) => ({ id, name })),
      projectName: project?.name, orgName: store.workspace.getOrganization(orgId).name,
      ...(kind === "partner" ? { avatar: partnerCard(value(args.title), "", roleTitle || value(args.title)).avatar.mofli } : {}),
      ...(dynamic ? { toolName: dynamic.tool.title, sources: dynamic.sources.map(({ name, revision, record }) => ({ name, revision, rule: draftSourceRule(record) })) } : {}),
    };
  }
  if (args.action !== "trial") throw new Error("请选择具体的试用操作。");
  const { title, body } = editable(args);
  if (kind === "watcher") {
    const { folderPath, extensions } = watcherFields(args);
    const dir = opendirSync(folderPath);
    let scanned = 0;
    let matched = 0;
    const examples: string[] = [];
    try {
      while (scanned < 2000) {
        const file = dir.readSync();
        if (!file) break;
        scanned++;
        if (file.isFile() && !shouldIgnoreWatchFileName(file.name) && matchesWatcherExtensions(file.name, extensions)) {
          matched++;
          if (examples.length < 3) examples.push(file.name);
        }
      }
      return { matched, scanned, examples, limited: scanned === 2000 && !!dir.readSync() };
    } finally { dir.closeSync(); }
  }
  if (kind === "schedule") {
    const timing = scheduleFields(args);
    if (!toolId) return timing;
    const output = await tryDraftSource(engine, store, orgId, toolId, value(args.source), value(args.revision));
    const receipts = checkedSources.get(store) ?? new Map();
    const receipt = randomUUID();
    for (const [key, item] of receipts) if (item.expires <= Date.now() || receipts.size >= 32) receipts.delete(key);
    receipts.set(receipt, { key: sourceKey(args), expires: Date.now() + 600_000 });
    checkedSources.set(store, receipts);
    return { ...timing, output, receipt };
  }
  if (!["partner", "shortcut", "skill"].includes(value(kind))) throw new Error("请选择要试用的草稿。");
  const runtimeProviderId = value(args.runtimeProviderId);
  if (!providers.some(p => p.id === runtimeProviderId)) throw new Error("请先选择已就绪的执行引擎。");
  const sample = value(args.sample);
  if (!sample || sample.length > 3000) throw new Error("请输入试用材料。");
  const template = kind === "shortcut" || (kind === "skill" && args.scope === "project");
  const prompt = template ? applyPlaybookVariables(shortcutTemplate(body), {}, sample) : sample;
  const trial = await engine.handle("partner_sandbox_test", {
    name: title, roleTitle: roleTitle || title, systemPrompt: template ? "" : body, runtimeProviderId, prompt,
  }) as { output: string };
  context(store, args);
  return { output: trial.output };
}

export async function saveProactiveDraft(engine: DraftEngine, store: AgentStore, args: Args) {
  const { orgId, projectId, channelId, agents, providers } = context(store, args);
  const { title, body } = editable(args);
  const { kind } = args;
  const roleTitle = value(args.roleTitle).slice(0, 80);
  const save = async (method: string, data: Args, savedKind = kind) => {
    const result = await engine.handle(method, data) as { id?: string; conflict?: unknown };
    if (!result.id || result.conflict) throw conflict();
    return { id: result.id, kind: savedKind };
  };
  if (kind === "partner") {
    if (args.confirmed !== true) throw new Error("请先确认伙伴名片。");
    if (!agents.length) throw new Error("请先完成工作区初始化。");
    if (agents.some(agent => duplicates(agent.name, title))) throw conflict();
    const runtimeProviderId = value(args.runtimeProviderId);
    if (runtimeProviderId && !providers.some(provider => provider.id === runtimeProviderId)) throw new Error("执行引擎已不可用，请重新选择。");
    return save("agent_upsert", {
      ...partnerCard(title, body, roleTitle || title), orgId, runtimeProviderId, skillIds: [], extensionIds: [],
      workspacePolicy: "isolated_dir", memoryMode: "private_only", executionSafetyMode: "approve_high_risk",
      mcpPolicy: { partnerAdmin: false, extensions: false, team: false, serverIds: [] },
    });
  }
  if (kind === "skill" && args.scope === "library") {
    if (args.shareConfirmed !== true) throw new Error("请先确认这些内容可以在本机跨项目使用。");
    if (store.skills.list().some(item => duplicates(item.name || item.id, title))) throw conflict();
    const id = "rule-" + createHash("sha256").update(normalized(title)).digest("hex").slice(0, 16);
    return save("skill_upsert", { id, name: title, description: title, instructions: body, replace: false });
  }
  const targetAgentId = value(args.agentId);
  if (!agents.some(agent => agent.id === targetAgentId)) throw new Error("请选择本工作区的伙伴。");
  if (kind === "shortcut" || (kind === "skill" && projectId && args.scope === "project")) {
    const slashSlug = normalized(value(args.slug).replace(/^\/+/, ""));
    if (!/^[\w\u4e00-\u9fff-]{1,48}$/u.test(slashSlug) || /^-|-$/.test(slashSlug)) throw new Error("指令限 48 字，可使用中文、字母、数字、短横线和下划线。");
    if (parseLeadingSlashInput("/" + slashSlug, [])) throw new Error("这是系统保留指令，请更换斜杠指令。");
    if (store.workspace.listQuickActions().some(action => duplicates(slashSlug, action.slashSlug ?? "")
      || duplicates(slashSlug, action.title) || ((!projectId || !action.projectId || projectId === action.projectId)
      && duplicates(title, action.title)))) throw conflict();
    return save("quick_action_upsert", {
      projectId, title, kind: "agent_prompt", slashSlug, agentId: targetAgentId, defaultMode: "task",
      promptTemplate: shortcutTemplate(body), autoSend: false, pinned: false, showInContext: !projectId, showInLauncher: !projectId,
    }, "shortcut");
  }
  const common = { orgId, projectId, channelId, targetAgentId, title, startPaused: true };
  if (kind === "watcher") {
    const watcher = watcherFields(args);
    if (store.background.listWatchers(orgId).some(item => item.projectId === projectId && (duplicates(title, item.title) ||
      (item.folderPath === watcher.folderPath && duplicates(body, item.promptTemplate ?? ""))))) throw conflict();
    return save("watcher_create", { ...common, ...watcher, recursive: false, promptTemplate: body });
  }
  if (kind === "schedule") {
    const timing = scheduleFields(args);
    const toolId = value(args.toolId);
    const source = value(args.source);
    const tool = toolId ? selectedDraftSource(store, orgId, toolId, source, value(args.revision)).tool : undefined;
    if (tool) {
      const receipt = checkedSources.get(store)?.get(value(args.receipt));
      if (!receipt || receipt.expires <= Date.now() || receipt.key !== sourceKey(args)) throw new Error("请先用选定的来源成功试跑一次。");
    }
    const toolInputJson = tool ? JSON.stringify({ source }) : undefined;
    const alreadyLinked = (raw?: string) => {
      try { return raw && JSON.parse(raw)?.source === source; }
      catch { return false; }
    };
    if (store.listTaskSchedules(undefined, orgId).some(item => (tool && item.toolId === tool.id && alreadyLinked(item.toolInputJson))
      || (item.projectId === projectId && duplicates(item.title, title)))) throw conflict();
    return save("schedule_create", {
      ...common, ...timing, text: body, workflowMode: "single", requireApprovalOnWrite: true,
      ...(tool ? { toolId: tool.id, toolInputJson, toolGateMode: "on_change", onlyNotifyOnChange: true } : {}),
    });
  }
  throw new Error("请选择适用范围。");
}
