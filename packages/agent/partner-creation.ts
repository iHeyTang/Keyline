import { randomUUID } from "node:crypto";
import {
  draftPartnerLocally, buildPartnerArchitectPrompt, finalizePartnerDraft, mergeArchitectAiOutput,
  type PartnerArchitectDraft,
} from "./partner-architect.ts";
import { partnerGoal, requestsKeylineGeneration, resolvePartnerRuntime } from "./partner-intent.ts";
import { designDistinctPartnerAppearance, extractMofliPaletteUsage, type PartnerPaletteUsage } from "./mofli-appearance.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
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

/** A host task has no process queue entry. Only an explicit, current-revision confirmation may upsert. */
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

  private async runtime(brief: string, state: PartnerCreationState) {
    const { store } = this.host;
    const chosen = { providerId: state.runtimeProviderId, model: state.model };
    let runtimeSource = state.runtimeSource;
    let runtimeProviderId = chosen.providerId;
    let model = chosen.model;
    let timer: ReturnType<typeof setTimeout> | undefined;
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
    }
  }

  private async prepare(initial: BackgroundTask, signal: AbortSignal, local: boolean): Promise<void> {
    const { store } = this.host;
    const current = initial.partnerCreation!;
    let task = this.transition(initial, { phase: "checking_engine" });
    const choice = await this.runtime(current.instruction ?? task.text, current);
    signal.throwIfAborted();
    if (choice.issue) {
      this.transition(task, { ...choice, phase: "blocked", finishedAt: Date.now() });
      return;
    }
    const partners = store.workspace.listAgents(false, task.orgId);
    const palette = partners.map(agent => extractMofliPaletteUsage(
      agent.avatar?.mofli ?? designDistinctPartnerAppearance(agent).mofli, agent.name,
    )).filter((item): item is PartnerPaletteUsage => Boolean(item));
    const skills = store.skills.list().filter(s => s.enabled).map(({ id, name, description }) => ({ id, name, description }));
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
    if (args.action === "use_local" && !state.canUseLocal) throw new Error("当前没有可用的基础草稿。");
    let draft = state.draft;
    const patch: Partial<PartnerCreationState> = { issue: undefined, canUseLocal: false };
    if (args.action === "update") {
      const provider = stringOption(args.runtimeProviderId);
      if (provider) {
        patch.runtimeProviderId = assertText(provider, "执行引擎", 96);
        patch.runtimeSource = "manual";
        patch.model = stringOption(args.model);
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
    if (draft && !next.instruction) {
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
        const result = store.workspace.upsertAgent({
          orgId, name: draft.name, roleTitle: draft.roleTitle, description: draft.description,
          runtimeProviderId, runtimeOverride: {
            ...(current.model ? { model: current.model } : {}),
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
          read.runtimeOverride?.model !== current.model || Boolean(read.runtimeOverride?.pinProviderSlot) !== Boolean(current.pinProviderSlot) ||
          read.description !== draft.description || read.systemPrompt !== draft.systemPrompt ||
          read.workspacePolicy !== draft.workspacePolicy ||
          (read.defaultCwd ?? "") !== (assertOptionalPath(draft.defaultCwd, "工作目录") ?? "")) {
          throw new Error("伙伴配置核对失败，未保存。");
        }
        saved = read;
        return {
          ...current, phase: "saved", savedAgentId: read.id,
          runtimeProviderId: read.runtimeProviderId, model: stringOption(read.runtimeOverride?.model),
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
