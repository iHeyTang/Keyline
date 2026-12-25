import { randomUUID } from "node:crypto";
import {
  draftPartnerLocally, buildPartnerArchitectPrompt, finalizePartnerDraft, mergeArchitectAiOutput,
  type PartnerArchitectDraft,
} from "./partner-architect.ts";
import { partnerGoal, requestsKeylineGeneration, resolvePartnerRuntime } from "./partner-intent.ts";
import { partnerCreationReply } from "./partner-creation-reply.ts";
import { designDistinctPartnerAppearance, extractMofliPaletteUsage, type PartnerPaletteUsage } from "./mofli-appearance.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import { normalizeRuntimeModelMode } from "./auto-router.ts";
import { assertText, assertOptionalPath, normalizeMofliConfig } from "./workspace-store-mappers.ts";
import type {
  AgentProfile, BackgroundTask, MatterSummary, PartnerCreationAction, PartnerCreationState, RuntimeModelCatalog,
} from "./protocol.ts";
import type { AgentStore } from "./store.ts";

interface PartnerCreationHost {
  store: AgentStore;
  publish: (task: BackgroundTask) => void;
  saved: (agent: AgentProfile) => void;
  checkRuntime: (id: string, model?: string) => Promise<{ catalog?: RuntimeModelCatalog; issue?: string }>;
  generate: (prompt: string, signal: AbortSignal, keylineOnly: boolean, timeoutMs: number) =>
    Promise<{ text: string | null; providerName?: string; allInCooldown?: boolean }>;
  timeoutMs?: number;
}

const IN_FLIGHT = new Set<PartnerCreationState["phase"]>(["analyzing", "checking_engine", "generating", "checking_draft", "saving"]);
const stringOption = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;
const STALE = "伙伴名片已更新，请查看最新版本。";
const INVALID_CARD = "没有收到完整的伙伴名片，未保存任何伙伴。请在对话中要求重新生成名片。";

/** A reply may include prose and unrelated cards. Only a single complete draft can be accepted. */
function readReplyCard(text: string, first: boolean) {
  let card: { json: string; start: number; end: number } | undefined;
  const consume = (json: string, start: number, end: number, requireType: boolean) => {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(json);
    } catch {
      if (requireType && !json.includes("partner_creation")) return;
      throw new Error(INVALID_CARD);
    }
    if (requireType && data?.type !== "partner_creation") return;
    if (card || !data || typeof data !== "object" || Array.isArray(data)
      || (data.type !== undefined && data.type !== "partner_creation")
      || ["taskId", "runId", "replyRunId", "revision", "phase", "savedAgentId", "action"].some(key => key in data)) {
      throw new Error(INVALID_CARD);
    }
    card = { json, start, end };
  };
  // Read the outer fences so a documented example nested in Markdown cannot become a live card.
  const blocks = /^ {0,3}(`{3,}(?!`)|~{3,}(?!~))([^\r\n]*)\r?\n([\s\S]*?)^ {0,3}\1[ \t]*(?=\r?$)/gm;
  for (const match of text.matchAll(blocks)) {
    const language = match[2].trim().toLowerCase();
    const bareJson = first && language === "json" && match[0].trim() === text.trim();
    if (language !== "keyline-card" && !bareJson) continue;
    consume(match[3].trim(), match.index, match.index + match[0].length, !bareJson);
  }
  // Some adapters strip the requested fence. Never infer a draft from JSON in later conversation.
  if (first && !card && text.trim().startsWith("{")) consume(text.trim(), 0, text.length, false);
  return card;
}

function applyEdits(current: PartnerArchitectDraft, patch: Partial<PartnerArchitectDraft>): PartnerArchitectDraft {
  const draft = { ...current };
  if (patch.name !== undefined) draft.name = assertText(patch.name, "伙伴名称", 120);
  if (patch.roleTitle !== undefined) draft.roleTitle = assertText(patch.roleTitle, "职位头衔", 80, true);
  if (patch.description !== undefined) draft.description = assertText(patch.description, "职责", 1_024);
  if (patch.defaultCwd !== undefined) draft.defaultCwd = assertOptionalPath(patch.defaultCwd, "工作目录") ?? "";
  if (patch.workspacePolicy !== undefined) {
    if (!["shared", "isolated_dir", "git_worktree"].includes(patch.workspacePolicy)) throw new Error("工作目录策略无效。");
    draft.workspacePolicy = patch.workspacePolicy;
  }
  if (patch.avatarMofli !== undefined) draft.avatarMofli = normalizeMofliConfig(patch.avatarMofli);
  if (draft.name !== current.name) {
    draft.ruleActionLabel = current.ruleActionLabel.replaceAll(current.name, () => draft.name);
  }
  if (patch.systemPrompt !== undefined && patch.systemPrompt !== current.systemPrompt) {
    draft.systemPrompt = assertText(patch.systemPrompt, "角色指令", 32_768);
  } else {
    if (draft.name !== current.name) draft.systemPrompt = draft.systemPrompt.replaceAll(current.name, () => draft.name);
    if (draft.description !== current.description) {
      draft.systemPrompt = draft.systemPrompt.includes(current.description)
        ? draft.systemPrompt.replaceAll(current.description, () => draft.description)
        : draft.systemPrompt.replace(/\n\n用户最新确认的职责：[^]*$/, "") + "\n\n用户最新确认的职责：" + draft.description;
    }
    if (current.defaultCwd && draft.defaultCwd !== current.defaultCwd) {
      draft.systemPrompt = draft.systemPrompt.replaceAll(current.defaultCwd, () => draft.defaultCwd || "当前工作目录");
    }
    draft.systemPrompt = assertText(draft.systemPrompt, "角色指令", 32_768);
  }
  return draft;
}

function nameOnly(instruction: string): boolean {
  return /名字|取名|起名|改名|名称|叫做?|rename|name/i.test(instruction)
    && !/职责|工作|引擎|模型|目录|技能|头像|造型|形象|prompt|role|model/i.test(instruction);
}

function changesProfile(instruction: string): boolean {
  return /名字|名称|改名|取名|起名|叫做?|职责|工作|擅长|头像|外观|造型|形象|目录|技能|提示词|语气|口吻|风格|回复|回答|负责|处理|帮我做|权限|角色|title|name|role|prompt|avatar|workspace|skills?/i.test(instruction);
}

/** A model returns a full profile even for a small edit. Only accept the fields the user asked to change. */
function reviseDraft(prior: PartnerArchitectDraft, generated: PartnerArchitectDraft, edit: string, names: string[]) {
  edit = edit.split(/[，,。；;\n]/).filter(part =>
    !/(?:不变|保持原样|照旧|保留|不用改|不要动|不调整|别改|不动)/.test(part),
  ).join("，");
  const rename = /名字|名称|昵称|名叫|叫做?|命名|起名|取名|改名|rename|name/i.test(edit);
  const revised = finalizePartnerDraft(edit, generated, rename ? [...names, prior.name] : names);
  const name = rename ? revised.name : prior.name;
  const keepName = (value: string) => value.replaceAll(revised.name, () => name);
  const changeLook = /形象|造型|头像|外观|配色|avatar|appearance/i.test(edit);
  const changeSkills = /技能|skills?/i.test(edit);
  const draft = applyEdits(prior, {
    name,
    ...(/角色|头衔|职位|职称|title|role/i.test(edit) ? { roleTitle: revised.roleTitle } : {}),
    ...(revised.defaultCwd || /(?:清空|移除|重置|取消)(?:工作)?目录/.test(edit) ? { defaultCwd: revised.defaultCwd } : {}),
    ...(/(?:独立|单独|隔离)(?:的)?(?:工作)?(?:目录|工作区)/.test(edit) ? { workspacePolicy: "isolated_dir" as const } : {}),
    ...(changeLook ? { avatarMofli: revised.avatarMofli } : {}),
    ...(/职责|简介|描述|工作内容|擅长|负责|处理|帮我做|description/i.test(edit) ? { description: keepName(revised.description) } : {}),
    ...(/提示词|指令|语气|口吻|风格|回复|回答|prompt/i.test(edit) ? { systemPrompt: keepName(revised.systemPrompt) } : {}),
  });
  if (changeLook) draft.appearance = revised.appearance;
  if (changeSkills) {
    draft.skillIds = revised.skillIds;
    draft.matchedSkillNames = revised.matchedSkillNames;
  }
  return draft;
}

/** Only an explicit, current-revision confirmation may upsert, including on legacy host tasks. */
export class PartnerCreationService {
  private readonly host: PartnerCreationHost;
  private readonly jobs = new Map<string, AbortController>();
  private closed = false;

  constructor(host: PartnerCreationHost) {
    this.host = host;
  }

  private summary(id: string): MatterSummary {
    return this.host.store.getMatterXray(id).matter;
  }

  private designContext(task: BackgroundTask) {
    const { store } = this.host;
    const partners = store.workspace.listAgents(false, task.orgId);
    const palette = partners.map(agent => extractMofliPaletteUsage(
      agent.avatar?.mofli ?? designDistinctPartnerAppearance(agent).mofli, agent.name,
    )).filter((item): item is PartnerPaletteUsage => Boolean(item));
    const skills = store.skills.list().filter(s => s.enabled).map(({ id, name, description }) => ({ id, name, description }));
    return { partners, palette, skills };
  }

  /** Supply turn-specific output instructions without changing the owner's identity. */
  replyPrompt(task: BackgroundTask): string {
    const { skills, palette } = this.designContext(task);
    const state = task.partnerCreation;
    const draft = state?.draft;
    const schema = buildPartnerArchitectPrompt(task.text, skills, palette, "keyline-card");
    return [
      draft
        ? "当前已有待确认的伙伴名片。普通问题直接回答，不要输出卡片。仅当用户本轮明确要求修改草稿时，给出完整新名片，未提及的字段保留现有值。"
        : "请根据用户原话设计一位新伙伴，输出一张可供用户确认的名片。",
      "可以附简短正文。名片必须使用以下 ```keyline-card 围栏和完整 JSON 字段，type 固定为 partner_creation。不要添加任务标识、状态、引擎或权限字段。",
      "设计或调整名片时只能提议设定，不调用工具，不创建或保存伙伴，也不要声称已保存。只有用户点击「确认创建」后才会保存。",
      schema,
      ...(draft ? ["当前草稿与执行引擎", JSON.stringify({
        name: draft.name, roleTitle: draft.roleTitle, description: draft.description, systemPrompt: draft.systemPrompt,
        appearance: draft.appearance, defaultCwd: draft.defaultCwd, workspacePolicy: draft.workspacePolicy,
        skillIds: draft.skillIds, ruleResources: draft.ruleResources, ruleKeywords: draft.ruleKeywords,
        ruleActionLabel: draft.ruleActionLabel, runtimeProviderId: state.runtimeProviderId, model: state.model,
      })] : []),
    ].join("\n");
  }

  /** Consume the final answer of the real run, never its streaming partials or model-supplied IDs. */
  async acceptReply(
    task: BackgroundTask, runId: string, text: string, instruction?: string, signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted || this.closed) return "";
    const { store } = this.host;
    const prior = task.partnerCreation;
    const edit = instruction?.trim();
    if (prior && (!prior.replyRunId || !["draft", "blocked"].includes(prior.phase))) return text;
    try {
      const card = readReplyCard(text, !prior);
      if (!card) return prior ? text : INVALID_CARD;
      if (!task.orgId || !runId || store.workspace.getOrganization(task.orgId).archived) return INVALID_CARD;
      const { partners, skills, palette } = this.designContext(task);
      const names = partners.map(a => a.name);
      const base = prior?.draft ?? draftPartnerLocally(task.text, skills, palette);
      const generated = mergeArchitectAiOutput(card.json, base, skills, palette);
      if (!generated.usedAi || generated === base) return INVALID_CARD;
      const run = Object.values(store.getMatterXray(task.id).runsByTask ?? {}).find(row => row.runId === runId);
      const state: PartnerCreationState = {
        phase: "draft", replyRunId: runId, revision: (prior?.revision ?? 0) + 1,
        startedAt: run?.startedAt ?? task.createdAt, goal: prior?.goal ?? partnerGoal(task.text),
        isFirstPartner: !partners.length,
        generatorName: run?.runtimeProviderId ? store.workspace.findProvider(run.runtimeProviderId)?.name : undefined,
      };
      if (prior) {
        if (!edit || !prior.draft) return INVALID_CARD;
        const selected = resolvePartnerRuntime(edit, store.workspace.listProviders(), { preferredProviderId: prior.runtimeProviderId });
        if (selected.explicit && !selected.providerId) return selected.error ?? INVALID_CARD;
        const resetModel = /默认模型|模型.{0,6}默认|default model/i.test(edit);
        state.runtimeProviderId = selected.explicit ? selected.providerId : prior.runtimeProviderId;
        state.runtimeSource = selected.explicit || resetModel ? "explicit" : prior.runtimeSource;
        state.model = resetModel ? undefined : selected.explicit ? selected.model : prior.model;
        state.pinProviderSlot = state.runtimeProviderId === prior.runtimeProviderId && prior.pinProviderSlot;
        state.draft = selected.explicit && !changesProfile(edit) ? prior.draft : reviseDraft(prior.draft, generated, edit, names);
      } else {
        state.draft = finalizePartnerDraft(task.text, generated, names);
      }
      const choice = await this.runtime(prior && edit ? edit : task.text, state, signal);
      if (signal?.aborted || this.closed) return "";
      const attached = store.attachPartnerDraft(task.id, {
        ...state, ...choice, phase: choice.issue ? "blocked" : "draft", finishedAt: Date.now(),
      }, prior?.revision);
      if (!attached) return STALE;
      return text.slice(0, card.start) + partnerCreationReply(task.id, runId) + text.slice(card.end);
    } catch {
      return INVALID_CARD;
    }
  }

  start(args: Record<string, unknown>): MatterSummary {
    const text = assertText(args.brief, "伙伴描述", 8_000);
    if (text.length > 2_000) throw new Error("伙伴描述不能超过 2000 字。");
    const { store } = this.host;
    const orgId = stringOption(args.orgId) ?? store.workspace.getActiveOrganizationId();
    if (!orgId || store.workspace.getOrganization(orgId).archived) throw new Error("请先选择一个可用组织。");
    const requestId = assertText(args.requestId ?? randomUUID(), "发送标识", 128);
    const goal = partnerGoal(text);
    const { task, created } = store.startPartnerCreation({
      text, title: "创建伙伴 · " + goal.slice(0, 45), requestId, orgId,
      channelId: stringOption(args.channelId), sourceRunId: stringOption(args.sourceRunId),
    }, {
      phase: "analyzing", revision: 1, startedAt: Date.now(), goal,
      isFirstPartner: store.workspace.listAgents(false, orgId).length === 0,
    });
    if (created) {
      this.host.publish(task);
      this.schedule(task);
    }
    return this.summary(task.id);
  }

  private transition(task: BackgroundTask, patch: Partial<PartnerCreationState>): BackgroundTask {
    const changed = this.host.store.transitionPartnerCreation(task.id, task.partnerCreation!.revision, current => ({
      ...current, ...patch,
    }));
    this.host.publish(changed);
    return changed;
  }

  abort(id: string): void {
    this.jobs.get(id)?.abort();
    this.jobs.delete(id);
  }

  close(): void {
    this.closed = true;
    for (const controller of this.jobs.values()) controller.abort();
    this.jobs.clear();
  }

  private schedule(task: BackgroundTask, local = false): void {
    this.abort(task.id);
    const controller = new AbortController();
    this.jobs.set(task.id, controller);
    setImmediate(() => {
      if (controller.signal.aborted) return;
      void this.prepare(task, controller.signal, local).catch(() => {
        // Cancellation, replacement and deletion invalidate a job's write token.
        if (this.closed || controller.signal.aborted) return;
        const fresh = this.host.store.background.findTask(task.id);
        if (fresh?.partnerCreation && IN_FLIGHT.has(fresh.partnerCreation.phase)) {
          this.transition(fresh, {
            phase: fresh.partnerCreation.draft ? "draft" : "failed", finishedAt: Date.now(),
            issue: "未能生成完整的伙伴设定，请重试或手动调整。", canUseLocal: !fresh.partnerCreation.draft,
          });
        }
      }).finally(() => {
        if (this.jobs.get(task.id) === controller) this.jobs.delete(task.id);
      });
    });
  }

  private async runtime(brief: string, state: PartnerCreationState, signal?: AbortSignal) {
    const { store } = this.host;
    const chosen = { providerId: state.runtimeProviderId, model: state.model };
    let runtimeSource = state.runtimeSource;
    let runtimeProviderId = chosen.providerId;
    let model = chosen.model;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let interrupt: (() => void) | undefined;
    try {
      let match = resolvePartnerRuntime(brief, store.workspace.listProviders(), chosen);
      runtimeSource ??= match.explicit ? "explicit" : "recommended";
      runtimeProviderId = match.providerId;
      model = match.model;
      let issue = match.error;
      if (match.providerId && (!match.error || match.providerId === KEYLINE_RUNTIME_ID)) {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("runtime timeout")), this.host.timeoutMs ?? 25_000);
          timer.unref();
          if (signal) {
            interrupt = () => reject(signal.reason);
            signal.addEventListener("abort", interrupt, { once: true });
          }
        });
        const check = await Promise.race([this.host.checkRuntime(match.providerId, match.model), deadline]);
        match = resolvePartnerRuntime(brief, store.workspace.listProviders(), {
          ...chosen, catalog: check.catalog,
        });
        issue = check.issue ?? match.error;
      }
      return { runtimeSource, runtimeProviderId: match.providerId, model: match.model, issue };
    } catch {
      // Keep the requested pair even when a provider refresh fails during confirmation.
      return { runtimeSource, runtimeProviderId, model, issue: "暂时无法检查所选引擎和模型，请重试。" };
    } finally {
      clearTimeout(timer);
      if (interrupt) signal?.removeEventListener("abort", interrupt);
    }
  }

  private async prepare(initial: BackgroundTask, signal: AbortSignal, local: boolean): Promise<void> {
    const current = initial.partnerCreation!;
    let task = this.transition(initial, { phase: "checking_engine" });
    const choice = await this.runtime(current.instruction ?? task.text, current);
    signal.throwIfAborted();
    if (choice.issue) {
      this.transition(task, { ...choice, phase: "blocked", finishedAt: Date.now() });
      return;
    }
    const { partners, palette, skills } = this.designContext(task);
    const fallback = draftPartnerLocally(task.text, skills, palette);
    let draft = fallback;
    let generatorName: string | undefined;
    const instruction = current.instruction;
    if (!local) {
      task = this.transition(task, { ...choice, phase: "generating", generatorName: undefined });
      const timeoutMs = this.host.timeoutMs ?? 75_000;
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = AbortSignal.any([signal, timeout]);
      let prompt = buildPartnerArchitectPrompt(task.text, skills, palette);
      if (instruction && current.draft) {
        const { name, roleTitle, description, systemPrompt, defaultCwd, skillIds } = current.draft;
        prompt += "\n基于当前草稿，仅修改最新要求涉及的属性，未提及的内容原样保留。\n当前草稿：" +
          JSON.stringify({ name, roleTitle, description, systemPrompt, defaultCwd, skillIds }) + "\n最新要求：" + instruction;
      }
      const onlyKeyline = requestsKeylineGeneration(task.text) || requestsKeylineGeneration(instruction ?? "");
      let issue: string | undefined;
      let interrupt!: () => void;
      try {
        const aborted = new Promise<never>((_, reject) => {
          interrupt = () => reject(combined.reason);
          combined.addEventListener("abort", interrupt, { once: true });
        });
        const generated = await Promise.race([this.host.generate(prompt, combined, onlyKeyline, timeoutMs), aborted]);
        generatorName = generated.providerName;
        if (!generated.text) {
          issue = generated.allInCooldown ? "生成引擎暂时繁忙，请稍后重试。"
            : onlyKeyline ? "本次指定由 Keyline AI 生成，暂未收到回复。请检查登录状态和额度。"
            : "没有可用的生成引擎或未收到回复，请检查系统辅助设置。";
        } else {
          draft = mergeArchitectAiOutput(generated.text, fallback, skills, palette);
          if (!draft.usedAi) issue = "生成结果不完整，请重试或使用本地基础草稿。";
        }
      } catch {
        issue = "生成伙伴设定失败，请重试。";
      } finally {
        combined.removeEventListener("abort", interrupt);
      }
      signal.throwIfAborted();
      if (timeout.aborted) issue = "生成超时，已保留你的要求与引擎选择。";
      if (issue) {
        this.transition(task, {
          phase: current.draft ? "draft" : "failed", issue, finishedAt: Date.now(),
          canUseLocal: !current.draft, instruction: undefined,
        });
        return;
      }
    }
    task = this.transition(task, { ...choice, phase: "checking_draft", generatorName });
    const prior = current.draft;
    if (prior && instruction) {
      // A new name may not reset the manually chosen directory, appearance or engine.
      if (nameOnly(instruction)) {
        const revised = finalizePartnerDraft(instruction, draft, [...partners.map(a => a.name), prior.name]);
        draft = applyEdits(prior, { name: revised.name });
      } else {
        const revised = finalizePartnerDraft(instruction, draft, partners.map(a => a.name));
        const name = /名字|名称|名叫|改名|取名|rename/i.test(instruction) ? revised.name : prior.name;
        const keepName = (value: string) => revised.name ? value.replaceAll(revised.name, () => name) : value;
        draft = applyEdits(prior, {
          name,
          ...(/目录|工作区|workspace/i.test(instruction) ? { defaultCwd: revised.defaultCwd } : {}),
          ...(/形象|造型|头像|avatar/i.test(instruction) ? { avatarMofli: revised.avatarMofli } : {}),
          description: keepName(revised.description), systemPrompt: keepName(revised.systemPrompt), roleTitle: revised.roleTitle,
        });
      }
      draft.usedAi = true;
    } else {
      draft = finalizePartnerDraft(task.text, draft, partners.map(a => a.name));
    }
    this.transition(task, {
      phase: "draft", draft, isFirstPartner: partners.length === 0,
      finishedAt: Date.now(), issue: undefined, canUseLocal: false, instruction: undefined,
    });
  }

  async action(args: PartnerCreationAction): Promise<MatterSummary> {
    const id = assertText(args.taskId, "任务标识", 64);
    const { store } = this.host;
    const task = store.background.task(id);
    const state = task.partnerCreation;
    if (!state || !task.orgId || store.workspace.getOrganization(task.orgId).archived) throw new Error("找不到伙伴创建任务。");
    if (state.phase === "saved" || state.phase === "cancelled") return this.summary(id);
    if (state.revision !== args.revision) throw new Error(STALE);
    if (args.action === "cancel") {
      if (state.phase === "saving") throw new Error("正在核对保存结果，请稍候。");
      this.abort(id);
      this.transition(task, { phase: "cancelled", issue: undefined, finishedAt: Date.now() });
      return this.summary(id);
    }
    if (IN_FLIGHT.has(state.phase)) {
      if (args.action === "confirm" && state.phase === "saving") return this.summary(id);
      throw new Error("任务仍在处理中，请稍候。");
    }
    if (args.action === "confirm") {
      if (state.phase !== "draft" || !state.draft) throw new Error("请先检查伙伴名片。");
      await this.confirm(task);
      return this.summary(id);
    }
    if (!["retry", "use_local", "update", "refine"].includes(args.action)) throw new Error("无法识别的伙伴操作。");
    if (state.replyRunId && (args.action === "use_local" || args.action === "refine" || !state.draft)) {
      throw new Error("请在当前任务对话中提出修改要求。");
    }
    if (args.action === "use_local" && !state.canUseLocal) throw new Error("当前没有可用的基础草稿。");
    let draft = state.draft;
    const patch: Partial<PartnerCreationState> = { issue: undefined, canUseLocal: false };
    if (args.action === "update") {
      const provider = stringOption(args.runtimeProviderId);
      if (provider) {
        patch.runtimeProviderId = assertText(provider, "执行引擎", 96);
        patch.runtimeSource = "manual";
        const rawModel = stringOption(args.model);
        const explicitMode = normalizeRuntimeModelMode(args.modelMode);
        if (rawModel === "__auto__") {
          patch.model = undefined;
          patch.modelMode = "auto";
        } else {
          patch.model = rawModel;
          patch.modelMode = rawModel ? "fixed" : explicitMode;
        }
        patch.pinProviderSlot = args.pinProviderSlot === true;
      }
      if (args.draft && draft) {
        draft = applyEdits(draft, args.draft);
        patch.draft = draft;
      }
      if (draft && !provider && state.phase === "draft") {
        this.transition(task, patch);
        return this.summary(id);
      }
    }
    if (args.action === "refine") {
      if (state.phase !== "draft" || !draft) throw new Error("请等待伙伴名片生成。");
      const instruction = assertText(args.instruction, "修改要求", 2_000);
      patch.instruction = instruction;
      const selected = resolvePartnerRuntime(instruction, store.workspace.listProviders(), {
        preferredProviderId: state.runtimeProviderId,
      });
      if (selected.explicit) {
        if (!selected.providerId) throw new Error(selected.error ?? "请明确选择执行引擎。");
        patch.runtimeProviderId = selected.providerId;
        patch.runtimeSource = "explicit";
        patch.model = selected.model;
        patch.pinProviderSlot = false;
        if (!changesProfile(instruction)) patch.instruction = undefined;
      }
      patch.instructions = [...(state.instructions ?? []), { id: randomUUID(), text: instruction, at: Date.now() }];
    }
    // A runtime-only edit checks availability but does not restart generation,
    // reset its measured duration or rewrite any of the approved profile fields.
    const next = { ...state, ...patch };
    if (draft && (!next.instruction || state.replyRunId)) {
      const choice = await this.runtime(task.text, next);
      if (this.closed) throw new Error("工作台已关闭。");
      this.transition(task, { ...patch, ...choice, phase: choice.issue ? "blocked" : "draft" });
      return this.summary(id);
    }
    const pending = this.transition(task, { ...patch, phase: "analyzing", startedAt: Date.now(), finishedAt: undefined });
    this.schedule(pending, args.action === "use_local");
    return this.summary(id);
  }

  private async confirm(task: BackgroundTask): Promise<void> {
    const { store } = this.host;
    const pending = this.transition(task, { phase: "saving", issue: undefined });
    const state = pending.partnerCreation!;
    const choice = await this.runtime(task.text, state);
    if (this.closed || !store.background.findTask(task.id)) return;
    if (choice.issue) {
      this.transition(pending, { ...choice, phase: "blocked" });
      return;
    }
    let saved: AgentProfile | undefined;
    let completed: BackgroundTask;
    try {
      completed = store.transitionPartnerCreation(task.id, state.revision, current => {
        const draft = current.draft!;
        const orgId = task.orgId!;
        const partners = store.workspace.listAgents(false, orgId);
        if (current.isFirstPartner !== (partners.length === 0)) {
          return { ...current, phase: "draft", isFirstPartner: !partners.length, issue: "组织伙伴已变更，请重新核对管理权限。" };
        }
        if (partners.some(p => p.name === draft.name)) throw new Error("组织内已有同名伙伴，请修改名称。");
        if (store.workspace.getOrganization(orgId).archived) throw new Error("该组织已归档。");
        const enabled = new Map(store.skills.list().filter(s => s.enabled).map(s => [s.id, s.name]));
        const skillIds = draft.skillIds.filter(id => enabled.has(id));
        if (skillIds.length !== draft.skillIds.length) {
          return {
            ...current, phase: "draft", issue: "已移除不可用的技能，请重新核对设定。",
            draft: { ...draft, skillIds, matchedSkillNames: skillIds.map(id => enabled.get(id)!) },
          };
        }
        const runtimeProviderId = current.runtimeProviderId!;
        if (!store.workspace.findProvider(runtimeProviderId)?.available) throw new Error("执行引擎当前不可用。");
        const cleanModel = current.model && current.model !== "__auto__" ? current.model : undefined;
        const cleanMode = cleanModel
          ? undefined
          : (current.model === "__auto__" ? "auto" : normalizeRuntimeModelMode(current.modelMode));
        const result = store.workspace.upsertAgent({
          orgId, name: draft.name, roleTitle: draft.roleTitle, description: draft.description,
          runtimeProviderId, runtimeOverride: {
            ...(cleanModel ? { model: cleanModel } : {}),
            ...(cleanMode ? { modelMode: cleanMode } : {}),
            ...(current.pinProviderSlot ? { pinProviderSlot: true } : {}),
          },
          systemPrompt: draft.systemPrompt, defaultCwd: draft.defaultCwd || undefined,
          workspacePolicy: draft.workspacePolicy, skillIds: draft.skillIds, memoryMode: "read_global_write_private",
          avatar: { icon: "sparkles", mofli: draft.avatarMofli, color: draft.avatarMofli.skin.colors.body },
          extensionIds: ["*"], mcpPolicy: { team: true, extensions: true, partnerAdmin: current.isFirstPartner, serverIds: [] },
          contextRules: { enabled: true, resources: draft.ruleResources, keywords: draft.ruleKeywords, actionLabel: draft.ruleActionLabel },
        });
        const read = store.workspace.getAgent(result.id);
        if (read.orgId !== orgId || read.name !== draft.name || read.runtimeProviderId !== runtimeProviderId ||
          read.runtimeOverride?.model !== cleanModel ||
          read.runtimeOverride?.modelMode !== cleanMode ||
          Boolean(read.runtimeOverride?.pinProviderSlot) !== Boolean(current.pinProviderSlot) ||
          read.description !== draft.description || read.systemPrompt !== draft.systemPrompt ||
          read.workspacePolicy !== draft.workspacePolicy ||
          (read.defaultCwd ?? "") !== (assertOptionalPath(draft.defaultCwd, "工作目录") ?? "")) {
          throw new Error("伙伴配置核对失败，未保存。");
        }
        saved = read;
        return {
          ...current, phase: "saved", savedAgentId: read.id,
          runtimeProviderId: read.runtimeProviderId, model: stringOption(read.runtimeOverride?.model),
          modelMode: normalizeRuntimeModelMode(read.runtimeOverride?.modelMode),
          pinProviderSlot: read.runtimeOverride?.pinProviderSlot === true,
          draft: {
            ...draft, name: read.name, roleTitle: read.roleTitle ?? "", description: read.description,
            systemPrompt: read.systemPrompt, defaultCwd: read.defaultCwd ?? "",
          },
        };
      });
    } catch (err) {
      this.transition(pending, { phase: "draft", issue: err instanceof Error ? err.message : "无法保存伙伴，请重试。" });
      return;
    }
    if (saved) this.host.saved(saved);
    this.host.publish(completed);
  }
}
