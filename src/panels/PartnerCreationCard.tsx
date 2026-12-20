import { useEffect, useRef, useState } from "react";
import { Button, SegmentedCapsule, TextField } from "../../packages/ui/index.js";
import type {
  AgentMofliConfig,
  BackgroundTask,
  MatterSummary,
  PartnerCreationAction,
  PartnerCreationState,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import type { PartnerArchitectDraft } from "../../packages/agent/partner-architect.ts";
import { KEYLINE_RUNTIME_ID } from "../../packages/agent/runtime-catalog.ts";
import { StreamCard, StreamCardAction as Action, StreamCardFooter } from "../shared/StreamCard";
import { tr, useI18n } from "../shared/i18n";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { AgentGlyph } from "./AgentGlyph";
import { KeylineAiAccess, keylineAiDisclosure } from "./KeylineAiAccess";
import { PartnerAvatar } from "./PartnerAvatar";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { RuntimeEngineModelField } from "./RuntimeModelSelect";
import { randomizePartnerMofli, resolvePartnerMofliConfig } from "./mofli-partner";
import { providerDisplayLabel } from "./runtime-provider-picker";
import "./styles/partner-creation.css";

interface PartnerCreationCardProps {
  task: BackgroundTask;
  providers?: RuntimeProviderRecord[];
  compact?: boolean;
  onOpenTask?: (taskId: string) => void;
  onStartChat?: (agentId: string) => void;
  onOpenSettings?: () => void;
  onDiscoverRuntimes?: () => Promise<void>;
  onAction?: (args: PartnerCreationAction) => Promise<MatterSummary>;
}

const STAGES: PartnerCreationState["phase"][] = ["analyzing", "checking_engine", "generating", "checking_draft"];
type Change = Omit<PartnerCreationAction, "taskId" | "revision">;

function statusLabel(phase: PartnerCreationState["phase"]) {
  switch (phase) {
    case "analyzing": return tr("正在识别你的要求", "Reading your request");
    case "checking_engine": return tr("正在核对执行引擎", "Checking runtime access");
    case "generating": return tr("正在起名、编写职责和设计形象", "Designing the name, role and appearance");
    case "checking_draft": return tr("正在核对技能、目录和权限", "Checking skills, folder and permissions");
    case "blocked": return tr("需要处理", "Action required");
    case "failed": return tr("生成未完成", "Generation incomplete");
    case "draft": return tr("待确认", "Review draft");
    case "saving": return tr("正在保存并核对", "Saving and verifying");
    case "saved": return tr("已创建", "Created");
    case "cancelled": return tr("已取消", "Cancelled");
  }
}

function folderName(draft: PartnerArchitectDraft) {
  const policy = draft.workspacePolicy === "shared" ? tr("直接修改原目录", "Edit original folder directly")
    : draft.workspacePolicy === "git_worktree" ? tr("独立 Git 工作树", "Git worktree")
    : tr("独立工作区", "Private workspace");
  return [policy, draft.defaultCwd].filter(Boolean).join(" · ");
}

function runtimeName(state: PartnerCreationState, provider?: RuntimeProviderRecord) {
  if (provider) return providerDisplayLabel(provider);
  if (state.runtimeProviderId === KEYLINE_RUNTIME_ID) return "Keyline AI";
  return state.runtimeProviderId || tr("待选择", "Not selected");
}

function elapsed(start: number, end: number) {
  const ms = Math.max(0, end - start);
  return ms < 1000 ? tr("不到 1 秒", "under 1s") : tr("{n} 秒", "{n}s", { n: Math.floor(ms / 1000) });
}

// Only the elapsed time ticks. The host advances the step and records completed results.
function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="pc-clock">{tr("已用 {time}", "Elapsed {time}", { time: elapsed(startedAt, now) })}</span>;
}

function CreationSteps({ state, engine }: { state: PartnerCreationState; engine: string }) {
  const { phase, draft } = state;
  const names = [
    tr("识别要求", "Read your request"),
    tr("核对执行引擎", "Check runtime access"),
    draft && !draft.usedAi ? tr("使用基础草稿", "Local draft") : tr("起名、编写职责和设计形象", "Design the name, role and appearance"),
    tr("核对技能、目录和权限", "Check skills, folder and permissions"),
  ];
  const details = [
    state.goal,
    state.runtimeProviderId && tr("伙伴使用 {runtime}", "Partner uses {runtime}", {
      runtime: [engine, state.model].filter(Boolean).join(" · "),
    }),
    draft && !draft.usedAi && phase !== "generating" ? tr("本地生成", "Generated locally")
      : state.generatorName && tr("草稿由 {generator} 生成", "Draft by {generator}", { generator: state.generatorName }),
    draft && [draft.matchedSkillNames.join("、") || tr("无需额外技能", "No extra skills"), folderName(draft)].join(" · "),
  ];
  const current = STAGES.indexOf(phase);
  return (
    <ol className="pc-steps">
      {names.map((name, i) => {
        const active = i === current;
        const done = current < 0 || i < current;
        return (
          <li key={name} data-done={done || undefined} aria-current={active ? "step" : undefined}>
            <span className="pc-step-dot" aria-hidden="true">{done && "✓"}</span>
            <div>
              {active ? statusLabel(phase) : name}
              {(done || active) && details[i] && <small>{details[i]}</small>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function DraftEditor({ draft, busy, onEdit }: {
  draft: PartnerArchitectDraft;
  busy: boolean;
  onEdit: (change: Partial<PartnerArchitectDraft>) => void;
}) {
  const { tr } = useI18n();
  return (
    <fieldset disabled={busy} className="pc-editor">
      <Action size="sm" onClick={() => onEdit({
        avatarMofli: randomizePartnerMofli(resolvePartnerMofliConfig(draft, draft.avatarMofli)) as unknown as AgentMofliConfig,
      })}>
        <AgentGlyph size={14} /> {tr("换个造型", "Change look")}
      </Action>
      <label>{tr("伙伴名称", "Name")}
        <TextField autoFocus maxLength={120} value={draft.name} onChange={(e) => onEdit({ name: e.target.value })} />
      </label>
      <label>{tr("角色", "Role")}
        <TextField maxLength={80} value={draft.roleTitle} onChange={(e) => onEdit({ roleTitle: e.target.value })} />
      </label>
      <label>{tr("职责", "Responsibilities")}
        <textarea className="keyline-input" rows={2} maxLength={1024} value={draft.description}
          onChange={(e) => onEdit({ description: e.target.value })} />
      </label>
      <details>
        <summary>{tr("工作目录与完整提示词", "Working folder and system prompt")}</summary>
        <SegmentedCapsule className="pc-policy" aria-label={tr("工作区隔离", "Workspace isolation")}>
          <Button aria-pressed={draft.workspacePolicy !== "shared"} onClick={() => onEdit({ workspacePolicy: "isolated_dir" })}>
            {tr("独立工作区", "Isolated")}
          </Button>
          <Button aria-pressed={draft.workspacePolicy === "shared"} onClick={() => onEdit({ workspacePolicy: "shared" })}>
            {tr("直接修改原目录", "Edit original folder")}
          </Button>
        </SegmentedCapsule>
        <label>{tr("默认工作目录", "Default working folder")}
          <TextField maxLength={1024} value={draft.defaultCwd} placeholder={tr("沿用工作区设置", "Use workspace settings")}
            onChange={(e) => onEdit({ defaultCwd: e.target.value })} />
        </label>
        <label>{tr("系统提示词", "System prompt")}
          <textarea className="keyline-input" rows={5} maxLength={32768} value={draft.systemPrompt}
            onChange={(e) => onEdit({ systemPrompt: e.target.value })} />
        </label>
      </details>
    </fieldset>
  );
}

function RefineInput({ busy, onSend }: { busy: boolean; onSend: (instruction: string) => void }) {
  const { tr } = useI18n();
  const ime = useImeCompositionGuard();
  const [instruction, setInstruction] = useState("");
  const send = () => { if (instruction.trim() && !busy) onSend(instruction.trim()); };
  return (
    <div className="pc-refine keyline-input">
      <textarea
        value={instruction}
        aria-label={tr("继续调整草稿", "Refine the draft")}
        placeholder={tr("继续调整，例如「换个名字，其他不动」", "Refine the draft, e.g. “Only change the name”")}
        rows={1}
        maxLength={1000}
        disabled={busy}
        onChange={(e) => setInstruction(e.target.value)}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onBlur={ime.onBlur}
        onKeyDown={(e) => {
          if (ime.shouldIgnoreKeyDown(e)) return;
          if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
            e.preventDefault();
            if (!e.repeat) send();
          }
        }}
      />
      <Action iconOnly tone="primary" aria-label={tr("发送修改要求", "Send edits")} disabled={busy || !instruction.trim()} onClick={send}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 13V3m-5 5 5-5 5 5" />
        </svg>
      </Action>
    </div>
  );
}

export function PartnerCreationCard(props: PartnerCreationCardProps) {
  const state = props.task.partnerCreation;
  if (!state) return null;
  // An incoming revision supersedes both the visible action and any unsubmitted edits.
  return <CreationRevision key={props.task.id + ":" + state.revision} {...props} state={state} />;
}

function CreationRevision({
  task, state, providers = [], compact = false, onAction, onOpenTask, onStartChat, onOpenSettings, onDiscoverRuntimes,
}: PartnerCreationCardProps & { state: PartnerCreationState }) {
  const { tr } = useI18n();
  const { phase, runtimeProviderId, savedAgentId } = state;
  const [edits, setEdits] = useState<Partial<PartnerArchitectDraft> | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [staleModel, setStaleModel] = useState<string | null>(null);
  const [pending, setPending] = useState<Change["action"]>();
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const busy = Boolean(pending) || phase === "saving";
  const running = STAGES.includes(phase);
  const blocked = phase === "blocked";
  const failed = phase === "failed";
  const saved = phase === "saved";
  const canAct = !compact && !!onAction;
  const canEdit = canAct && phase === "draft" && Boolean(state.draft);
  const draft = state.draft && { ...state.draft, ...edits };
  const showProfile = draft && (phase === "draft" || phase === "saving" || saved);
  const provider = providers.find((p) => p.id === runtimeProviderId);
  const engine = runtimeName(state, provider);
  const builtin = runtimeProviderId === KEYLINE_RUNTIME_ID;
  const model = state.model || tr("默认模型", "Default model");
  const origin = state.runtimeSource === "explicit" ? tr("按你的要求", "As requested")
    : state.runtimeSource === "manual" ? tr("手动选择", "Your selection") : tr("推荐", "Suggested");
  const saving = phase === "saving" || pending === "confirm";
  const status = statusLabel(saving ? "saving" : phase);
  const canChoose = canAct && !busy && !edits && (blocked || canEdit);
  const canCancel = canAct && !busy && !edits && (running || blocked || failed || canEdit);

  async function send(change: Change) {
    if (!onAction || inFlight.current || busy) return;
    inFlight.current = true;
    setPending(change.action);
    setError("");
    try {
      await onAction({ taskId: task.id, revision: state.revision, ...change });
      setEdits(null);
    } catch (failure) {
      setError((typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "")
        || tr("未能更新任务，请重试。", "Could not update this task. Please try again."));
    } finally {
      inFlight.current = false;
      setPending(undefined);
    }
  }

  return (
    <div className="pc-flow" data-compact={compact || undefined} data-phase={phase}>
      <div className="pc-byline">
        <AgentGlyph size={18} /> Keyline
        {compact && <span className="pc-note">· {tr("创建伙伴", "Partner creation")}</span>}
        {running && <Elapsed startedAt={state.startedAt} />}
        {showProfile && !compact && (
          <details className="pc-history">
            <summary>
              {draft?.usedAi && state.finishedAt
                ? tr("生成用时 {time}", "Generated in {time}", { time: elapsed(state.startedAt, state.finishedAt) })
                : draft?.usedAi ? tr("生成过程", "Generation details") : tr("基础草稿", "Local draft")}
            </summary>
            <CreationSteps state={state} engine={engine} />
          </details>
        )}
      </div>
      {state.instruction && !compact && <p className="pc-note">{tr("本次调整 · {text}", "Requested edits · {text}", { text: state.instruction })}</p>}
      <StreamCard as="section" category="entity" tone="neutral" size="fill" compact={compact}
        className="pc-card" aria-label={tr("伙伴创建任务", "Partner creation task")}>
        <div className="pc-heading">
          {showProfile && draft ? (
            <>
              <PartnerAvatar agent={draft} mofliConfig={draft.avatarMofli} size={compact ? "md" : "lg"} />
              <div className="pc-identity">
                {canEdit && !edits ? (
                  <button type="button" className="pc-name" disabled={busy} onClick={() => setEdits({})}
                    aria-label={tr("编辑伙伴名称 · {name}", "Edit partner name · {name}", { name: draft.name })}>
                    <strong>{draft.name}</strong>
                    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round">
                      <path d="M10 3.5 13 6.5M2 11.5 11.5 2a2.1 2.1 0 0 1 3 3L5 14.5l-3.5.5z" />
                    </svg>
                  </button>
                ) : <strong>{draft.name || tr("未命名", "Unnamed")}</strong>}
                <span>{draft.roleTitle}</span>
              </div>
            </>
          ) : <strong>{compact ? task.title : tr("创建伙伴", "Create partner")}</strong>}
          <span role="status" className="pc-state">{running && !compact ? tr("生成中", "In progress") : status}</span>
        </div>
        {!compact && running && (
          <>
            <CreationSteps state={state} engine={engine} />
            <p className="pc-note">{tr("可以先离开，准备好后在任务里确认。", "You can leave and review the draft in Tasks when it’s ready.")}</p>
          </>
        )}
        {phase === "cancelled" && <p className="pc-note">{tr("没有新增伙伴。", "No partner was created.")}</p>}
        {state.issue && <p className="pc-error" role="alert">{state.issue}</p>}
        {showProfile && draft && (edits
          ? <DraftEditor draft={draft} busy={busy} onEdit={(change) => setEdits({ ...edits, ...change })} />
          : <p className="pc-description">{draft.description}</p>
        )}
        {(showProfile || blocked || (failed && runtimeProviderId)) && (
          <div className="pc-row">
            <span>{tr("执行引擎", "Runtime")}</span>
            <div className="pc-runtime">
              {canChoose ? (
                <RuntimeEngineModelField
                  providers={providers}
                  providerId={runtimeProviderId ?? ""}
                  modelId={state.model ?? ""}
                  pinProviderSlot={state.pinProviderSlot}
                  onDiscoverCli={onDiscoverRuntimes}
                  onStaleModel={setStaleModel}
                  onChange={(runtimeProviderId, model, pinProviderSlot) => void send({ action: "update", runtimeProviderId, model, pinProviderSlot })}
                />
              ) : (
                <span className="pc-readonly">
                  {provider && <RuntimeEngineIcon provider={provider} size={15} />}
                  {engine}
                </span>
              )}
              {runtimeProviderId && <span className="pc-note">{saved || compact ? model : origin + " · " + model}</span>}
            </div>
          </div>
        )}
        {canChoose && builtin && provider && !provider.available && (
          <KeylineAiAccess compact provider={provider} onRefresh={onDiscoverRuntimes ?? (() => void send({ action: "retry" }))} />
        )}
        {canChoose && staleModel !== null && <p className="pc-error" role="alert">{tr("原模型已不可用，请重新选择。", "Model unavailable. Choose another.")}</p>}
        {!compact && showProfile && draft && (
          <>
            <div className="pc-row"><span>{tr("工作目录", "Workspace")}</span><span>{folderName(draft)}</span></div>
            {draft.matchedSkillNames.length > 0 && (
              <div className="pc-row"><span>{tr("技能", "Skills")}</span><span>{draft.matchedSkillNames.join("、")}</span></div>
            )}
            {state.isFirstPartner && (
              <p className="pc-note">{tr("这是首位伙伴，拥有管理其他伙伴的权限。", "The first partner can manage other partners.")}</p>
            )}
            {/(每天|每日|每周|定时|daily|weekly|scheduled)/i.test(task.text) && (
              <p className="pc-note">{tr("创建伙伴不会开启定时任务，执行时间和发送渠道需另行设置。", "Schedules and delivery channels require separate setup.")}</p>
            )}
            {!draft.usedAi && !saved && (
              <p className="pc-note">{tr("这是本地基础草稿，请先核对名字和职责。", "This is a local draft. Review the name and role before confirming.")}</p>
            )}
            {showDetails && (
              <div className="pc-details">
                <div className="pc-row"><span>{tr("快捷操作", "Shortcut")}</span><span>{draft.ruleActionLabel || "—"}</span></div>
                <div className="pc-row"><span>{tr("提示词", "Prompt")}</span><span>{draft.systemPrompt}</span></div>
              </div>
            )}
            {builtin && !saved && <p className="pc-note">{keylineAiDisclosure()}</p>}
          </>
        )}
        {error && <p className="pc-error" role="alert">{error}</p>}
        {(compact || canAct || saved) && (
          <StreamCardFooter className="pc-actions">
            {compact && onOpenTask && (
              <Action tone={saved ? "ghost" : "primary"} onClick={() => onOpenTask(task.id)}>
                {phase === "draft" ? tr("查看并确认", "Review and confirm") : tr("查看任务", "View task")}
              </Action>
            )}
            {canCancel && <Action tone="ghost" onClick={() => void send({ action: "cancel" })}>{tr("取消任务", "Cancel task")}</Action>}
            {canAct && (blocked || failed) && (
              <>
                {blocked && onOpenSettings && <Action disabled={busy} onClick={onOpenSettings}>{tr("引擎设置", "Runtime settings")}</Action>}
                {failed && state.canUseLocal && <Action disabled={busy} onClick={() => void send({ action: "use_local" })}>{tr("使用基础草稿", "Use local draft")}</Action>}
                <Action tone="primary" disabled={busy} onClick={() => void send({ action: "retry" })}>
                  {blocked ? tr("重新检查", "Check again") : tr("重新生成", "Regenerate")}
                </Action>
              </>
            )}
            {canEdit && draft && (edits ? (
              <>
                <Action tone="ghost" disabled={busy} onClick={() => { setEdits(null); setError(""); }}>{tr("放弃修改", "Discard edits")}</Action>
                <Action tone="primary" disabled={busy || !draft.name.trim() || !draft.description.trim() || !draft.systemPrompt.trim()}
                  onClick={() => void send({ action: "update", draft: edits })}>
                  {tr("完成编辑", "Apply edits")}
                </Action>
              </>
            ) : (
              <>
                <Action tone="ghost" disabled={busy} onClick={() => setEdits({})}>{tr("调整设定", "Edit details")}</Action>
                <Action tone="primary" disabled={busy || staleModel !== null} onClick={() => void send({ action: "confirm" })}>
                  {saving ? tr("正在保存…", "Saving…") : tr("确认创建", "Confirm creation")}
                </Action>
              </>
            ))}
            {saved && !compact && (
              <Action tone="ghost" aria-expanded={showDetails} onClick={() => setShowDetails(!showDetails)}>
                {showDetails ? tr("收起配置", "Hide settings") : tr("查看配置", "View settings")}
              </Action>
            )}
            {saved && savedAgentId && onStartChat && (
              <Action tone="primary" onClick={() => onStartChat(savedAgentId)}>{tr("开始对话", "Start chat")}</Action>
            )}
          </StreamCardFooter>
        )}
      </StreamCard>
      {canEdit && !edits && <RefineInput busy={busy} onSend={(instruction) => void send({ action: "refine", instruction })} />}
    </div>
  );
}
