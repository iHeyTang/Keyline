import { randomUUID } from "node:crypto";
import { applyPlaybookVariables, extractPlaybookVariables } from "./composer-commands.ts";
import { scrubDiagnosticText } from "./diagnostics-updater.ts";
import { opaque } from "./proactive-policy.ts";
import type { AgentStore } from "./store.ts";
import { assertId, assertText } from "./workspace-store-mappers.ts";

type Kind = "partner" | "shortcut";
type Args = Record<string, unknown>;
interface RevisionEngine {
  handle(method: string, args: Args): unknown;
  cloudService?: { getStatusSnapshot(): { user?: { id: string } | null } };
}

interface RevisionEntry {
  id: string;
  /** Value immediately before the edit. No trial inputs, outputs or other configuration. */
  body: string;
  at: number;
  action: "manual" | "apply" | "restore";
}

export interface ProactiveRevisionDetail {
  id: string;
  kind: Kind;
  title: string;
  body: string;
  revision: string;
  orgName: string;
  projectId?: string;
  projectName?: string;
  agentName?: string;
  runtimeProviderId?: string;
  slashSlug?: string;
  autoSend?: boolean;
  providers: { id: string; name: string }[];
  history: RevisionEntry[];
}
export interface ProactiveRevisionTrial { before: string; after: string }

const HISTORY_LIMIT = 10;
class UnavailableTarget extends Error {}
const invalid = () => new UnavailableTarget("当前工作区或项目中找不到可编辑的原配置，请重新打开。");
const stale = () => new Error("原配置已变更，请刷新后重新确认。");
const hasSecret = (body: string) => scrubDiagnosticText(body) !== body
  || /-----BEGIN [A-Z0-9 ]*PRIVATE KEY|(?:密码|密钥|口令|验证码)\s*[:=：是]\s*[^\s{}]+/.test(body);

function safeToUse(body: string) {
  if (hasSecret(body)) throw new Error("内容中可能包含凭据。请先移除敏感内容，再试用或更新。");
}

function readTarget(store: AgentStore, account: string, args: Args) {
  const ws = store.workspace;
  const orgId = assertId(args.orgId, "工作区");
  const kind = args.kind;
  const id = assertId(args.id, "配置标识");
  const projectId = args.projectId == null || args.projectId === "" ? undefined : assertId(args.projectId, "项目");
  if (kind !== "partner" && kind !== "shortcut") throw invalid();
  if (ws.getActiveOrganizationId() !== orgId) throw invalid();
  const org = ws.findOrganization(orgId);
  if (!org || org.archived) throw invalid();
  const project = projectId ? ws.findProject(projectId) : undefined;
  if (projectId && (!project || project.archived || project.orgId !== orgId)) throw invalid();

  const shortcut = kind === "shortcut" ? ws.findQuickActionByActionId(id) : undefined;
  if (kind === "shortcut") {
    if (!shortcut || shortcut.id !== id || shortcut.isBuiltin
        || shortcut.kind !== "agent_prompt" || shortcut.projectId !== projectId) throw invalid();
    if (shortcut.channelId) {
      const channel = ws.getChannel(shortcut.channelId);
      if (channel.orgId !== orgId || channel.archived) throw invalid();
    }
  }
  const agent = kind === "partner" ? ws.findAgent(id)
    : shortcut?.agentId ? ws.findAgent(shortcut.agentId) : ws.resolveQuickActionAgent(id, { orgId });
  if (!agent && (kind === "partner" || shortcut?.agentId)) throw invalid();
  if (agent && (agent.archived || agent.orgId !== orgId)) throw invalid();
  const resource = shortcut ?? agent!;
  const body = shortcut ? shortcut.promptTemplate ?? "" : agent!.systemPrompt;
  // Keep the global partner's history global, even when opened from a project.
  // A deleted and recreated resource with the same ID gets a fresh history.
  const key = "local_revisions." + opaque(account, orgId, kind, id, shortcut?.projectId, resource.createdAt);
  const rawHistory = ws.getWorkspaceSettingJson<RevisionEntry[]>(key);
  const history = Array.isArray(rawHistory) ? rawHistory.filter(item =>
    item && typeof item.id === "string" && typeof item.body === "string" && Number.isFinite(item.at)
    && ["manual","apply","restore"].includes(item.action) && !hasSecret(item.body)).slice(0, HISTORY_LIMIT) : [];
  const detail: ProactiveRevisionDetail = {
    id, kind, body, title: shortcut?.title ?? agent!.name,
    // Includes non-editor fields such as provider, permissions, routing and
    // hidden launcher options. Do not accept an edit against a stale target.
    revision: opaque(key, resource, shortcut ? agent : undefined, org.name, shortcut && project?.name, history[0]?.id),
    orgName: org.name, projectId: shortcut?.projectId, projectName: shortcut ? project?.name : undefined,
    agentName: agent?.name, runtimeProviderId: agent?.runtimeProviderId || undefined,
    slashSlug: shortcut?.slashSlug, autoSend: shortcut?.autoSend,
    providers: ws.listProviders().filter(p => p.available).map(({ id, name }) => ({ id, name })),
    history: history.filter(entry => entry.body !== body),
  };
  return { detail, key, agent, updatedAt: resource.updatedAt, orgId };
}

type Target = ReturnType<typeof readTarget>;

function remember(
  store: AgentStore, target: Target, previous: string, action: RevisionEntry["action"], at: number, next = target.detail.body,
) {
  const old = target.detail.history.filter(v => v.body !== previous && v.body !== next);
  const entry: RevisionEntry = { id: randomUUID(), body: previous, action, at };
  store.workspace.setWorkspaceSettingJson(target.key, [entry, ...old].slice(0, HISTORY_LIMIT), at);
}

/** Called synchronously in the ordinary editor's save transaction. */
export function recordManualRevision(
  store: AgentStore, account: string, kind: Kind, id: string, previousBody: string,
) {
  if (typeof previousBody !== "string" || hasSecret(previousBody)) return;
  const orgId = store.workspace.getActiveOrganizationId();
  if (!orgId) return;
  const projectId = kind === "shortcut" ? store.workspace.findQuickActionByActionId(id)?.projectId : undefined;
  let target: Target;
  try { target = readTarget(store, account, { orgId, projectId, kind, id }); }
  catch (error) {
    // Archived / out-of-scope / non-prompt resources have no editor here.
    // Actual storage failures must roll back the ordinary edit as well.
    if (error instanceof UnavailableTarget) return;
    throw error;
  }
  if (target.detail.body === previousBody || hasSecret(target.detail.body)) return;
  remember(store, target, previousBody, "manual", target.updatedAt);
}

function editText(detail: ProactiveRevisionDetail, args: Args) {
  const partner = detail.kind === "partner";
  // A real historical version may predate input variables or use older names.
  // Compare that exact text, but never let a fresh edit discard current slots.
  if (args.action === "trial" && typeof args.body === "string"
      && detail.history.some(entry => entry.body === args.body)) return args.body;
  const body = assertText(args.body, partner ? "角色指令" : "提示词模板", partner ? 32_768 : 16_000);
  if (!partner) {
    const variables = new Set(extractPlaybookVariables(body));
    const missing = extractPlaybookVariables(detail.body).filter(v => !variables.has(v));
    if (missing.length) throw new Error("请保留原有输入变量 " + missing.map(v => "{{" + v + "}}").join("、"));
  }
  safeToUse(body);
  return body;
}

async function compare(
  engine: RevisionEngine, store: AgentStore, args: Args, account: string, target: Target,
): Promise<ProactiveRevisionTrial> {
  const { detail, agent } = target;
  const proposed = editText(detail, args);
  if (proposed === detail.body) throw new Error("新旧内容相同，请先调整。");
  const runtimeProviderId = assertId(args.runtimeProviderId, "试用引擎");
  const providerKey = () => {
    const provider = store.workspace.findProvider(runtimeProviderId);
    if (!provider?.available) throw new Error("请选择已就绪的执行引擎。");
    return opaque(provider.command, provider.kind, provider.preset, provider.config);
  };
  const engineKey = providerKey();
  if (agent?.systemPrompt) safeToUse(agent.systemPrompt);
  const names = detail.kind === "shortcut"
    ? [...new Set([...extractPlaybookVariables(detail.body), ...extractPlaybookVariables(proposed)])] : [];
  const values: Record<string, string> = Object.create(null);
  // With named variables use their individual values and never append the
  // concatenated sample a second time. Both templates share the same inputs.
  const named = names.length > 1 || (names.length === 1 && args.values != null);
  const sample = named ? "" : assertText(args.sample, "试用材料", 8_000);
  if (named) {
    const input = args.values;
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("请填写每个试用变量。");
    for (const name of names) {
      if (!Object.hasOwn(input, name)) throw new Error("请填写试用变量 " + name);
      values[name] = assertText((input as Args)[name], "试用变量 " + name, 8_000);
      safeToUse(values[name]);
    }
  }
  const combined = named ? names.map(name => values[name]).join("\n") : sample;
  const prompt = (body: string) => {
    const trailing = extractPlaybookVariables(body).length ? sample : combined;
    const rendered = detail.kind === "partner" ? sample : applyPlaybookVariables(body, values, trailing);
    const input = assertText(rendered, "试用内容", 8_000);
    safeToUse(input);
    return input;
  };
  // Prepare and validate both inputs before spending anything. No conversation,
  // document access, active memory, plugins or calls to the real shortcut.
  const oldInput = prompt(detail.body), newInput = prompt(proposed);
  const run = async (body: string, input: string) => {
    const result = await engine.handle("partner_sandbox_test", {
      agentId: agent?.id, name: agent?.name ?? detail.title, roleTitle: agent?.roleTitle,
      systemPrompt: detail.kind === "partner" ? body : (agent?.systemPrompt ?? ""),
      runtimeProviderId, prompt: input,
    }) as { output: string };
    if (engine.cloudService && (engine.cloudService.getStatusSnapshot().user?.id ?? "local") !== account) throw stale();
    if (readTarget(store, account, args).detail.revision !== detail.revision || providerKey() !== engineKey) throw stale();
    if (!result?.output?.trim()) throw new Error("试用没有返回内容，请重试。");
    return result.output;
  };
  const before = await run(detail.body, oldInput);
  const after = await run(proposed, newInput);
  return { before, after };
}

export async function handleProactiveRevision(
  engine: RevisionEngine, store: AgentStore, args: Args, account: string,
): Promise<ProactiveRevisionDetail | ProactiveRevisionTrial> {
  const load = () => {
    const target = readTarget(store, account, args);
    safeToUse(target.detail.body);
    if (args.action !== "get" && args.revision !== target.detail.revision) throw stale();
    return target;
  };
  if (args.action === "get") return load().detail;
  if (args.action === "trial") return compare(engine, store, args, account, load());
  const action = args.action;
  if (action !== "apply" && action !== "restore") throw invalid();
  if (args.confirmed !== true) throw new Error("请先确认更新或恢复。");
  return store.runAtomic(() => {
    const target = load();
    const { detail, orgId, updatedAt } = target;
    const body = action === "restore"
      ? detail.history.find(item => item.id === args.versionId)?.body
      : editText(detail, args);
    if (body === undefined) throw new Error("找不到该历史版本，请刷新。");
    if (body === detail.body) throw new Error("内容没有变化。");
    const at = Math.max(Date.now(), updatedAt + 1);
    store.workspace.replaceInstruction({ ...detail, orgId, updatedAt }, body, at);
    remember(store, target, detail.body, action, at, body);
    return readTarget(store, account, args).detail;
  });
}
