import { useProviderUis } from "../plugins/provider-ui";
import { onboardingPlatform, qrPresentation } from "../plugins/connector-model";
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Tooltip } from "../../packages/ui/index.js";
import { browserLinkHref } from "./browser-links";
import type { A2UISurfaceState } from "../../packages/agent/a2ui.ts";
import type { SharedInlineToolSnapshot } from "../shared/share-view";
import type {
  AgentProfile,
  Artifact,
  BackgroundTask,
  MatterLedgerPatchInput,
  MatterSummary,
  MatterWorkingLedger,
  PartnerCreationAction,
  QuickAction,
  RuntimeProviderRecord,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import {
  buildTriageExecutionPrompt,
  buildTriageLedgerPatch,
  isWideSnippetCard,
  resolveAgentRef,
  type ActionSnippetCard,
  type AgentSnippetCardData,
  type ConnectorQrSnippetCard,
  type MicroToolSnippetCard,
  type PartnerCreationSnippetCard,
  type PartnerSnippetCard,
  type PlaybookSnippetCard,
  type ScheduleSnippetCard,
  type SummarySnippetCard,
  type TableSnippetCard,
  type TaskSnippetCard,
  type TriageSnippetCard,
} from "./agent-snippets";
import { encodeQrDataUrl } from "../shared/qr-svg";
import { tr, useI18n } from "../shared/i18n";
import { PartnerAvatar } from "./PartnerAvatar";
import { PartnerCreationCard } from "./PartnerCreationCard";
import {
  StreamCard,
  StreamCardAction,
  StreamCardBody,
  StreamCardFooter,
  StreamCardHeader,
  StreamCardIcon,
  StreamCardPill,
  StreamCardPreview,
} from "../shared/StreamCard";
import { formatStreamCardMeta } from "../shared/stream-card-model";
import { connectorPlugin } from "../plugins/connectors";
import { PLATFORM_LOGOS, getPlatformShortLabels } from "../plugins/connector-catalog";
import { agentExternalUrl } from "./agent-links";
import "./agent-snippet.css";

export interface InlineToolSidebarRequest {
  returnScope?: string;
  returnOrgId?: string;
  toolId: string;
  initialInput?: Record<string, unknown>;
}

export interface KeylineMarkdownWorkspaceState {
  agents: AgentProfile[];
  matters: MatterSummary[];
  partnerCreation?: {
    providers: RuntimeProviderRecord[];
    referenceTasks?: BackgroundTask[];
    onAction: (action: PartnerCreationAction) => Promise<MatterSummary>;
    onStartChat: (agentId: string) => void;
    onOpenTask: (taskId: string) => void;
    onOpenSettings: () => void;
    onDiscoverRuntimes: () => Promise<void>;
  };
  tools?: ToolRegistryRecord[];
  busyByAgent?: Record<string, number>;
  onOpenToolInSidebar?: (request: InlineToolSidebarRequest) => void;
  /** Optional resolver mapping a browser tab link in the current conversation to its real URL. */
  resolveBrowserLinkUrl?: (href: string) => string | undefined;
  /** True when rendering inside a cloud-hosted read-only shared view snapshot (`share.html`). */
  readOnlySnapshot?: boolean;
  /** Frozen inline tool snapshots keyed by deterministic embedKey inside a shared conversation. */
  sharedInlineTools?: ReadonlyMap<string, SharedInlineToolSnapshot>;
  /** Desktop hook: share a live inline tool mini-window snapshot from chat. */
  onShareInlineTool?: (request: {
    toolId: string;
    toolSlug?: string;
    toolTitle: string;
    surface: A2UISurfaceState;
  }) => void;
}

const KeylineMarkdownWorkspaceContext = createContext<KeylineMarkdownWorkspaceState>({
  agents: [],
  matters: [],
  tools: [],
  busyByAgent: {},
});

export function KeylineMarkdownWorkspaceProvider({
  agents,
  matters,
  partnerCreation,
  tools,
  busyByAgent,
  onOpenToolInSidebar,
  resolveBrowserLinkUrl,
  readOnlySnapshot,
  sharedInlineTools,
  onShareInlineTool,
  children,
}: KeylineMarkdownWorkspaceState & { children: ReactNode }) {
  const value = useMemo(
    () => ({
      agents,
      matters,
      partnerCreation,
      tools,
      busyByAgent,
      onOpenToolInSidebar,
      resolveBrowserLinkUrl,
      readOnlySnapshot,
      sharedInlineTools,
      onShareInlineTool,
    }),
    [agents, matters, partnerCreation, tools, busyByAgent, onOpenToolInSidebar, resolveBrowserLinkUrl, readOnlySnapshot, sharedInlineTools, onShareInlineTool],
  );
  return (
    <KeylineMarkdownWorkspaceContext.Provider value={value}>
      {children}
    </KeylineMarkdownWorkspaceContext.Provider>
  );
}

export function useKeylineMarkdownWorkspace() {
  return useContext(KeylineMarkdownWorkspaceContext);
}

export interface MatterNewTaskPrefill {
  text?: string;
  title?: string;
  projectId?: string;
  agentId?: string;
  attachments?: readonly Artifact[];
  sourceMatterId?: string;
  sourceMatterTitle?: string;
  /** Optional scope drift suggestion ID to clear once the user submits the spun-off task. */
  sourceDriftId?: string;
}

export interface MatterReplyInteractionState {
  matterId?: string;
  projectId?: string;
  matterClosed?: boolean;
  matterWaiting?: boolean;
  workingLedger?: MatterWorkingLedger;
  busy?: boolean;
  onPatchLedger?: (patch: MatterLedgerPatchInput) => Promise<void>;
  onSendPrompt?: (prompt: string) => Promise<void> | void;
  onPrefillPrompt?: (prompt: string) => "replaced" | "appended" | "already_present" | void;
  onSummonPartner?: (agent: AgentProfile, prefill?: string, options?: { inferred?: boolean }) => void;
  onOpenLedger?: () => void;
  onCloseMatter?: () => Promise<void> | void;
  onWaitMatter?: (preset?: { reason?: string }) => Promise<void> | void;
  onOpenNewTask?: (prefill: MatterNewTaskPrefill) => void;
}

const MatterReplyInteractionContext = createContext<MatterReplyInteractionState>({});

export function MatterReplyInteractionProvider({
  matterId,
  projectId,
  matterClosed,
  matterWaiting,
  workingLedger,
  busy,
  onPatchLedger,
  onSendPrompt,
  onPrefillPrompt,
  onSummonPartner,
  onOpenLedger,
  onCloseMatter,
  onWaitMatter,
  onOpenNewTask,
  children,
}: MatterReplyInteractionState & { children: ReactNode }) {
  const value = useMemo(
    () => ({
      matterId,
      projectId,
      matterClosed,
      matterWaiting,
      workingLedger,
      busy,
      onPatchLedger,
      onSendPrompt,
      onPrefillPrompt,
      onSummonPartner,
      onOpenLedger,
      onCloseMatter,
      onWaitMatter,
      onOpenNewTask,
    }),
    [matterId, projectId, matterClosed, matterWaiting, workingLedger, busy, onPatchLedger, onSendPrompt, onPrefillPrompt, onSummonPartner, onOpenLedger, onCloseMatter, onWaitMatter, onOpenNewTask],
  );
  return (
    <MatterReplyInteractionContext.Provider value={value}>
      {children}
    </MatterReplyInteractionContext.Provider>
  );
}

export function useMatterReplyInteraction() {
  return useContext(MatterReplyInteractionContext);
}

const TONES = ["coordinator", "coder", "reviewer", "video", "ppt", "research"] as const;

export function partnerMonogram(name: string): string {
  const trimmed = name.trim();
  const fallback = tr("伙", "P");
  if (!trimmed) return fallback;
  const first = Array.from(trimmed)[0] ?? fallback;
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

export function partnerTone(slugOrId: string): string {
  const lower = slugOrId.toLowerCase();
  for (const t of TONES) {
    if (lower.includes(t)) return t;
  }
  let hash = 0;
  for (let i = 0; i < lower.length; i += 1) {
    hash = (hash * 31 + lower.charCodeAt(i)) | 0;
  }
  return TONES[Math.abs(hash) % TONES.length]!;
}

function getPhaseMeta(
  phase: string,
  trFn: typeof tr = tr,
): { label: string; tone: "ready" | "busy" | "warn" | "muted" } {
  switch (phase) {
    case "completed":
      return { label: trFn("已完成", "Completed"), tone: "ready" };
    case "needs_boss":
      return { label: trFn("待拍板", "Needs Decision"), tone: "warn" };
    case "recovering":
      return { label: trFn("排查中", "Recovering"), tone: "warn" };
    case "running":
      return { label: trFn("推进中", "In Progress"), tone: "busy" };
    case "planning":
      return { label: trFn("规划中", "Planning"), tone: "busy" };
    case "triaged":
      return { label: trFn("已接单", "Triaged"), tone: "busy" };
    case "finalizing":
      return { label: trFn("汇总中", "Finalizing"), tone: "busy" };
    case "stopped":
      return { label: trFn("已停止", "Stopped"), tone: "muted" };
    case "interrupted":
      return { label: trFn("已中断", "Interrupted"), tone: "warn" };
    case "cancelled":
      return { label: trFn("已终止", "Cancelled"), tone: "muted" };
    default:
      return { label: trFn("任务", "Task"), tone: "muted" };
  }
}

function getScheduleCadenceLabel(
  cadence: ScheduleSnippetCard["cadence"],
  trFn: typeof tr = tr,
): string {
  switch (cadence) {
    case "once":
      return trFn("单次", "Once");
    case "hourly":
      return trFn("每小时", "Hourly");
    case "weekdays":
      return trFn("工作日", "Weekdays");
    case "weekly":
      return trFn("每周", "Weekly");
    case "daily":
    default:
      return trFn("每天", "Daily");
  }
}

function getWeekdayLabel(weekday: number, trFn: typeof tr = tr): string {
  switch (weekday) {
    case 0:
      return trFn("周日", "Sun");
    case 1:
      return trFn("周一", "Mon");
    case 2:
      return trFn("周二", "Tue");
    case 3:
      return trFn("周三", "Wed");
    case 4:
      return trFn("周四", "Thu");
    case 5:
      return trFn("周五", "Fri");
    case 6:
      return trFn("周六", "Sat");
    default:
      return trFn("周一", "Mon");
  }
}

function buildPartnerHref(id: string, view: "chat" | "config", prefill?: string): string {
  const base = `keyline://agent/${encodeURIComponent(id)}${view === "config" ? "/config" : ""}`;
  if (view === "chat" && prefill) {
    return `${base}?prefill=${encodeURIComponent(prefill)}`;
  }
  return base;
}

function SnippetCategoryGlyph({ kind }: { kind: "task" | "schedule" | "playbook" | "micro_tool" | "action" }) {
  if (kind === "schedule") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="8" cy="8.4" r="5.3" />
        <path d="M8 5.4v3.2l2.1 1.2M6 2h4" />
      </svg>
    );
  }
  if (kind === "playbook") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <path d="M8.8 2.2 4.3 8.6h3.5l-.6 5.2 4.5-6.4H8.2l.6-5.2Z" />
      </svg>
    );
  }
  if (kind === "micro_tool") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <path d="M8 2.2 13 5v6l-5 2.8L3 11V5l5-2.8Z" />
        <path d="M3 5l5 2.8L13 5M8 7.8v6" />
      </svg>
    );
  }
  if (kind === "task") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.6" y="2.6" width="10.8" height="10.8" rx="2.5" />
        <path d="m5.6 8.2 1.7 1.7 3.2-3.5" />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 8h8M8.8 4.5 12.3 8l-3.5 3.5" />
    </svg>
  );
}

function PartnerSettingsGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.9.9M11.2 11.2l.9.9M12.1 3.9l-.9.9M4.8 11.2l-.9.9" />
    </svg>
  );
}

function PartnerCardView({
  card,
  onOpenLink,
}: {
  card: PartnerSnippetCard;
  onOpenLink(href: string): void;
}) {
  const { tr } = useI18n();
  const { agents, busyByAgent } = useKeylineMarkdownWorkspace();
  const resolved = resolveAgentRef(agents, card);
  const displayName = resolved?.name || card.name || card.slug || card.agentId || tr("伙伴", "Partner");
  const displayRole = card.role || resolved?.roleTitle || (resolved ? `@${resolved.slug}` : undefined);
  const displaySummary = card.summary || resolved?.description;
  const targetRef = resolved?.id || card.agentId || card.slug || card.name;
  const isBusy = resolved ? (busyByAgent?.[resolved.id] ?? 0) > 0 : false;
  // Keep default "ready" state silent; surface a pill only for non-default states.
  const statusPill = resolved
    ? resolved.archived
      ? { label: tr("已归档", "Archived"), tone: "muted" as const }
      : isBusy
        ? { label: tr("忙碌", "Busy"), tone: "busy" as const }
        : null
    : null;

  const capabilityMeta: string[] = [];
  if (card.tags?.length) {
    capabilityMeta.push(...card.tags);
  } else if (resolved) {
    if (resolved.skillIds.length > 0) {
      capabilityMeta.push(
        resolved.skillIds.length === 1
          ? tr("{count} 项技能", "{count} skill", { count: 1 })
          : tr("{count} 项技能", "{count} skills", { count: resolved.skillIds.length }),
      );
    }
    const mcpCount = resolved.mcpPolicy.serverIds?.length ?? 0;
    if (mcpCount > 0) {
      capabilityMeta.push(
        mcpCount === 1
          ? tr("{count} 个外部连接", "{count} connection", { count: 1 })
          : tr("{count} 个外部连接", "{count} connections", { count: mcpCount }),
      );
    }
    if (resolved.extensionIds.length > 0) {
      capabilityMeta.push(
        resolved.extensionIds.includes("*")
          ? tr("全套工具", "All tools")
          : resolved.extensionIds.length === 1
            ? tr("{count} 项工具", "{count} tool", { count: 1 })
            : tr("{count} 项工具", "{count} tools", { count: resolved.extensionIds.length }),
      );
    }
  }
  const subtitleText = formatStreamCardMeta([displayRole, ...capabilityMeta], 3);
  const canOpenConfig = card.showConfig !== false && Boolean(targetRef) && !resolved?.archived;

  return (
    <StreamCard category="entity" tone="neutral" size="compact">
      <StreamCardHeader
        leading={(
          <PartnerAvatar
            agent={resolved ?? { name: displayName, roleTitle: displayRole }}
            size="md"
          />
        )}
        title={displayName}
        titleAttr={displayName}
        badge={statusPill ? <StreamCardPill tone={statusPill.tone}>{statusPill.label}</StreamCardPill> : undefined}
        subtitle={subtitleText}
        subtitleTitle={subtitleText}
        trailing={canOpenConfig ? (
          <Tooltip
            content={tr("伙伴配置", "Partner Settings")}
            placement="down"
            renderAnchor={(anchorProps) => (
              <StreamCardAction
                {...anchorProps}
                tone="ghost"
                size="sm"
                iconOnly
                aria-label={tr("{name} 伙伴配置", "{name} Partner Settings", { name: displayName })}
                onClick={() => {
                  if (targetRef) onOpenLink(buildPartnerHref(targetRef, "config"));
                }}
              >
                <PartnerSettingsGlyph />
              </StreamCardAction>
            )}
          />
        ) : undefined}
      />

      {displaySummary && (
        <StreamCardBody>
          <p className="agent-snippet-summary-clamp" title={displaySummary}>{displaySummary}</p>
        </StreamCardBody>
      )}

      {card.prefill && (
        <StreamCardPreview label={tr("将带入对话", "Will prefill chat")} title={card.prefill}>
          {card.prefill}
        </StreamCardPreview>
      )}

      <StreamCardFooter>
        <StreamCardAction
          tone="primary"
          disabled={!targetRef || resolved?.archived}
          onClick={() => {
            if (targetRef) onOpenLink(buildPartnerHref(targetRef, "chat", card.prefill));
          }}
        >
          <span>{resolved?.archived ? tr("已归档", "Archived") : (card.actionLabel || tr("发起对话", "Start Chat"))}</span>
          {!resolved?.archived && <span aria-hidden="true">→</span>}
        </StreamCardAction>
      </StreamCardFooter>
    </StreamCard>
  );
}

function PartnerCreationCardView({ card }: { card: PartnerCreationSnippetCard }) {
  const { tr } = useI18n();
  const { matters, partnerCreation } = useKeylineMarkdownWorkspace();
  const { matterId } = useMatterReplyInteraction();
  const matter = matters.find((item) => item.task.id === card.taskId);
  // Older chat pages can refer to tasks outside the current matter list.
  const task = matter?.task ?? partnerCreation?.referenceTasks?.find((item) => item.id === card.taskId);
  if (!task?.partnerCreation) return null;
  if (task.partnerCreation.replyRunId && card.runId !== task.partnerCreation.replyRunId) {
    return <span className="agent-snippet-done-note">{tr("伙伴名片已更新", "Partner card updated")}</span>;
  }
  // A reference copied into another task or a chat is only a link back to the original.
  if (!matter || matterId !== task.id || !partnerCreation) {
    return (
      <PartnerCreationCard
        key="reference"
        compact
        task={task}
        providers={partnerCreation?.providers}
        onOpenTask={partnerCreation?.onOpenTask}
        onStartChat={matter ? partnerCreation?.onStartChat : undefined}
      />
    );
  }
  return <PartnerCreationCard task={task} {...partnerCreation} />;
}

function TaskCardView({
  card,
  onOpenLink,
}: {
  card: TaskSnippetCard;
  onOpenLink(href: string): void;
}) {
  const { tr } = useI18n();
  const { matters, agents } = useKeylineMarkdownWorkspace();
  const matter = matters.find((m) => m.task.id === card.taskId);
  const owner = matter ? agents.find((a) => a.id === matter.ownerAgentId) : undefined;
  const title = matter?.task.title || card.title || tr("查看关联任务", "View Related Task");
  const summary = card.summary || matter?.bossSummary;
  const phaseMeta = matter ? getPhaseMeta(matter.matterPhase, tr) : null;

  return (
    <StreamCard
      category="entity"
      tone={matter?.matterPhase === "needs_boss" ? "attention" : matter?.matterPhase === "completed" ? "success" : "progress"}
      size="compact"
    >
      <StreamCardHeader
        leading={(
          <StreamCardIcon tone={phaseMeta?.tone === "ready" ? "ready" : phaseMeta?.tone === "warn" ? "warn" : "accent"}>
            <SnippetCategoryGlyph kind="task" />
          </StreamCardIcon>
        )}
        title={title}
        titleAttr={title}
        badge={phaseMeta ? <StreamCardPill tone={phaseMeta.tone}>{phaseMeta.label}</StreamCardPill> : undefined}
        subtitle={owner ? tr("负责人：{name}", "Owner: {name}", { name: owner.name }) : undefined}
      />

      {summary && (
        <StreamCardBody>
          <p>{summary}</p>
        </StreamCardBody>
      )}

      <StreamCardFooter>
        <StreamCardAction
          tone="primary"
          onClick={() => onOpenLink(`keyline://task/${encodeURIComponent(card.taskId)}`)}
        >
          <span>{card.actionLabel || tr("查看任务详情", "View Task Details")}</span>
          <span aria-hidden="true">→</span>
        </StreamCardAction>
      </StreamCardFooter>
    </StreamCard>
  );
}

function ActionCardView({
  card,
  onOpenLink,
}: {
  card: ActionSnippetCard;
  onOpenLink(href: string): void;
}) {
  return (
    <StreamCard category="suggestion" tone="neutral" size="compact">
      <StreamCardHeader
        leading={(
          <StreamCardIcon tone="neutral">
            <SnippetCategoryGlyph kind="action" />
          </StreamCardIcon>
        )}
        title={card.title}
        titleAttr={card.title}
        badge={card.badge ? <StreamCardPill>{card.badge}</StreamCardPill> : undefined}
      />

      {card.description && (
        <StreamCardBody>
          <p>{card.description}</p>
        </StreamCardBody>
      )}

      {card.actions.length > 0 && (
        <StreamCardFooter>
          {card.actions.map((action, idx) => (
            <StreamCardAction
              key={`${action.href}-${idx}`}
              tone={action.tone === "primary" ? "primary" : "secondary"}
              data-browser-link-href={browserLinkHref(action.href)}
              onClick={() => onOpenLink(action.href)}
            >
              <span>{action.label}</span>
              <span aria-hidden="true">→</span>
            </StreamCardAction>
          ))}
        </StreamCardFooter>
      )}
    </StreamCard>
  );
}

function suggestPlaybookSlug(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return ascii || "flow";
}

function ScheduleCardView({
  card,
  onOpenLink,
}: {
  card: ScheduleSnippetCard;
  onOpenLink(href: string): void;
}) {
  const { tr } = useI18n();
  const { agents } = useKeylineMarkdownWorkspace();
  const [dismissed, setDismissed] = useState(false);
  const target = card.agentId ? resolveAgentRef(agents, card.agentId) : undefined;
  if (dismissed) return null;

  const cadenceLabel = getScheduleCadenceLabel(card.cadence, tr);
  const timeBadge = card.cadence === "weekly" && card.weekday !== undefined
    ? tr("每{weekday} {time}", "Every {weekday} {time}", {
        weekday: getWeekdayLabel(card.weekday, tr),
        time: card.time || "09:00",
      })
    : `${cadenceLabel}${card.time ? ` ${card.time}` : ""}`;

  const params = new URLSearchParams();
  params.set("title", card.title);
  params.set("text", card.text);
  if (card.cadence) params.set("cadence", card.cadence);
  if (card.time) params.set("time", card.time);
  if (card.weekday !== undefined) params.set("weekday", String(card.weekday));
  if (target?.id || card.agentId) params.set("agentId", target?.id || card.agentId!);

  return (
    <StreamCard category="suggestion" tone="info" size="compact">
      <StreamCardHeader
        leading={(
          <StreamCardIcon tone="accent">
            <SnippetCategoryGlyph kind="schedule" />
          </StreamCardIcon>
        )}
        title={card.title}
        titleAttr={card.title}
        badge={<StreamCardPill tone="accent">{timeBadge}</StreamCardPill>}
        subtitle={target ? tr("执行伙伴：{name}", "Partner: {name}", { name: target.name }) : tr("建议设为定时任务", "Suggested scheduled task")}
      />

      {card.reason ? (
        <>
          <StreamCardBody><p>{card.reason}</p></StreamCardBody>
          <StreamCardPreview label={tr("执行内容", "Task Prompt")} title={card.text}>{card.text}</StreamCardPreview>
        </>
      ) : (
        <StreamCardBody><p>{card.text}</p></StreamCardBody>
      )}

      <StreamCardFooter>
        <StreamCardAction
          tone="primary"
          onClick={() => onOpenLink(`keyline://schedule/new?${params.toString()}`)}
        >
          <span>{card.actionLabel || tr("设为定时任务", "Schedule Task")}</span>
          <span aria-hidden="true">→</span>
        </StreamCardAction>
        <StreamCardAction tone="ghost" onClick={() => setDismissed(true)}>
          {tr("暂不需要", "Not Now")}
        </StreamCardAction>
      </StreamCardFooter>
    </StreamCard>
  );
}

function PlaybookCardView({
  card,
  onOpenLink,
}: {
  card: PlaybookSnippetCard;
  onOpenLink(href: string): void;
}) {
  const { tr, isEn } = useI18n();
  const { agents } = useKeylineMarkdownWorkspace();
  const [dismissed, setDismissed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedAction, setSavedAction] = useState<QuickAction | null>(null);
  const [saveError, setSaveError] = useState("");
  const target = card.agentId ? resolveAgentRef(agents, card.agentId) : undefined;
  if (dismissed) return null;

  const effectiveSlug = (card.slashSlug || suggestPlaybookSlug(card.title)).replace(/^\/+/, "");
  const effectiveReason = card.reason || card.description;
  const editParams = new URLSearchParams();
  editParams.set("title", card.title);
  editParams.set("prompt", card.prompt);
  if (effectiveSlug) editParams.set("slashSlug", effectiveSlug);
  if (effectiveReason) editParams.set("description", effectiveReason);
  if (card.defaultMode) editParams.set("mode", card.defaultMode);
  if (card.taskId) editParams.set("taskId", card.taskId);
  if (target?.id || card.agentId) editParams.set("agentId", target?.id || card.agentId!);

  const handleQuickSave = async () => {
    if (saving || savedAction) return;
    setSaving(true);
    setSaveError("");
    try {
      const saved = await invoke<QuickAction>("agent_workspace_rpc", {
        method: "quick_action_upsert",
        args: {
          title: card.title,
          description: effectiveReason || tr("通过 /{slug} 快速复用的常用流程", "Reusable workflow via /{slug}", { slug: effectiveSlug }),
          kind: "agent_prompt",
          slashSlug: effectiveSlug,
          defaultMode: card.defaultMode ?? "chat",
          ...(target?.id ? { agentId: target.id } : {}),
          promptTemplate: card.prompt,
          autoSend: true,
          showInLauncher: true,
          showInContext: false,
          acceptsInput: "any",
          pinned: true,
        },
      });
      setSavedAction(saved);
      window.dispatchEvent(new CustomEvent("keyline:workspace-refresh"));
    } catch (failure) {
      setSaveError(
        typeof failure === "string"
          ? failure
          : tr("保存失败，可点击「调整后再存」手动确认。", "Failed to save. Click \"Edit & Save\" to confirm manually."),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <StreamCard category="suggestion" tone={savedAction ? "success" : "info"} size="compact">
      <StreamCardHeader
        leading={(
          <StreamCardIcon tone={savedAction ? "ready" : "accent"}>
            <SnippetCategoryGlyph kind="playbook" />
          </StreamCardIcon>
        )}
        title={card.title}
        titleAttr={card.title}
        badge={
          <StreamCardPill tone={savedAction ? "ready" : "accent"}>
            {savedAction ? tr("已存为常用流程", "Saved as Quick Action") : tr("建议固化流程", "Suggested Quick Action")}
          </StreamCardPill>
        }
        subtitle={`${effectiveSlug ? tr("快捷指令 /{slug}", "Quick Action /{slug}", { slug: effectiveSlug }) : tr("可随时一键复用", "Ready to reuse in one click")}${target ? ` · ${target.name}` : ""}`}
      />

      {effectiveReason && (
        <StreamCardBody>
          <p>{effectiveReason}</p>
        </StreamCardBody>
      )}
      <StreamCardPreview label={tr("指令模板", "Prompt Template")} title={card.prompt}>
        {card.prompt}
      </StreamCardPreview>

      {saveError && <p className="agent-snippet-error">{saveError}</p>}

      {savedAction ? (
        <StreamCardFooter>
          <span className="agent-snippet-done-note">
            {isEn ? (
              <>✓ Saved. Type <code>/{savedAction.slashSlug || effectiveSlug}</code> in the input to invoke it anytime</>
            ) : (
              <>✓ 已保存，以后在输入框敲 <code>/{savedAction.slashSlug || effectiveSlug}</code> 就能直接调用</>
            )}
          </span>
        </StreamCardFooter>
      ) : (
        <StreamCardFooter>
          <StreamCardAction
            tone="primary"
            disabled={saving}
            onClick={() => { void handleQuickSave(); }}
          >
            <span>{saving ? tr("保存中…", "Saving…") : (card.actionLabel || tr("一键存为常用流程", "Save as Quick Action"))}</span>
          </StreamCardAction>
          <StreamCardAction
            tone="secondary"
            disabled={saving}
            onClick={() => onOpenLink(`keyline://playbook/new?${editParams.toString()}`)}
          >
            {tr("调整后再存", "Edit & Save")}
          </StreamCardAction>
          <StreamCardAction
            tone="ghost"
            disabled={saving}
            onClick={() => setDismissed(true)}
          >
            {tr("暂不需要", "Not Now")}
          </StreamCardAction>
        </StreamCardFooter>
      )}
    </StreamCard>
  );
}

function MicroToolSuggestionCardView({
  card,
  onOpenLink,
}: {
  card: MicroToolSnippetCard;
  onOpenLink(href: string): void;
}) {
  const { tr } = useI18n();
  const { agents } = useKeylineMarkdownWorkspace();
  const [dismissed, setDismissed] = useState(false);
  const target = card.agentId ? resolveAgentRef(agents, card.agentId) : undefined;
  if (dismissed) return null;

  const effectiveReason = card.reason || card.description;
  const params = new URLSearchParams();
  params.set("title", card.title);
  params.set("brief", card.brief);
  if (card.sourceContext) params.set("sourceContext", card.sourceContext);
  if (card.taskId) params.set("taskId", card.taskId);
  if (target?.id || card.agentId) params.set("agentId", target?.id || card.agentId!);

  return (
    <StreamCard category="suggestion" tone="info" size="compact">
      <StreamCardHeader
        leading={(
          <StreamCardIcon tone="accent">
            <SnippetCategoryGlyph kind="micro_tool" />
          </StreamCardIcon>
        )}
        title={card.title}
        titleAttr={card.title}
        badge={<StreamCardPill tone="accent">{tr("建议做成小工具", "Suggest Micro-Tool")}</StreamCardPill>}
        subtitle={target ? tr("由 {name} 帮你封装", "Built for you by {name}", { name: target.name }) : tr("可沉淀为独立小工具", "Can be saved as a standalone Micro-Tool")}
      />

      {effectiveReason && (
        <StreamCardBody>
          <p>{effectiveReason}</p>
        </StreamCardBody>
      )}
      {card.brief && card.brief !== effectiveReason && (
        <StreamCardPreview label={tr("工具能力", "Tool Capability")} title={card.brief}>
          {card.brief}
        </StreamCardPreview>
      )}

      <StreamCardFooter>
        <StreamCardAction
          tone="primary"
          onClick={() => onOpenLink(`keyline://tool/new?${params.toString()}`)}
        >
          <span>{card.actionLabel || tr("帮我做成小工具", "Create Micro-Tool")}</span>
          <span aria-hidden="true">→</span>
        </StreamCardAction>
        <StreamCardAction tone="ghost" onClick={() => setDismissed(true)}>
          {tr("暂不需要", "Not Now")}
        </StreamCardAction>
      </StreamCardFooter>
    </StreamCard>
  );
}

function getQrPlatformMeta(
  platform: ConnectorQrSnippetCard["platform"],
  trFn: typeof tr = tr,
): { name: string; logo: string; scanHint: string; showOpenBrowser: boolean } {
  const plugin = connectorPlugin(platform);
  if (plugin) return { name: plugin.shortLabel(trFn), logo: plugin.logo, scanHint: plugin.scanHint(), showOpenBrowser: true };
  return {
    name: getPlatformShortLabels(trFn)[platform] ?? trFn("外部连接", "Connector"),
    logo: PLATFORM_LOGOS[platform] ?? "",
    scanHint: trFn("请使用对应客户端扫码并确认", "Scan with the corresponding app and confirm"),
    showOpenBrowser: qrPresentation(platform).browser,
  };

}

type QrCardPhase = "waiting" | "scanned" | "success" | "expired" | "denied" | "failed";

interface QrCardPollResponse {
  status: "pending" | "success" | "expired" | "denied" | "failed";
  scanned?: boolean;
  intervalSeconds?: number;
  error?: string;
  appId?: string;
  scopes?: string[];
  record?: {
    endpoint?: {
      label?: string;
      externalActorName?: string;
    };
  };
}

interface QrCardBeginResponse {
  ok?: boolean;
  sessionId?: string;
  platform?: ConnectorQrSnippetCard["platform"];
  verificationUri?: string;
  qrImageDataUrl?: string;
  userCode?: string;
  intervalSeconds?: number;
  expiresInSeconds?: number;
  guidance?: {
    message?: string;
    authConsoleUrl?: string;
  };
}

export function ConnectorQrCardView({
  card,
  onOpenLink,
  onAuthorized,
}: {
  card: ConnectorQrSnippetCard;
  onOpenLink(href: string): void;
  onAuthorized?: () => void;
}) {
  const onAuthorizedRef = useRef(onAuthorized);
  onAuthorizedRef.current = onAuthorized;
  const { tr } = useI18n();
  const { agents } = useKeylineMarkdownWorkspace();
  const resolvedAgent = card.agentId ? resolveAgentRef(agents, card.agentId) : undefined;
  const targetAgentId = resolvedAgent?.id ?? card.agentId;
  const targetAgentName = resolvedAgent?.name ?? card.agentName;
  useProviderUis();
  const plugin = connectorPlugin(card.platform);
  const authorization = plugin && card.flow === plugin.qrFlow ? plugin.authorization : undefined;
  // A suspended account authorization must never fall back to onboarding.
  const unavailable = card.flow && card.flow !== "onboarding" ? !authorization : !onboardingPlatform(card.platform);
  const meta = getQrPlatformMeta(card.platform, tr);
  const platformName = plugin?.cardName(card) ?? meta.name;
  const defaultHint = authorization?.hint(platformName) ?? meta.scanHint;

  const [sessionId, setSessionId] = useState(card.sessionId);
  const [sessionImage, setSessionImage] = useState<string>();
  const [verificationUri, setVerificationUri] = useState(card.verificationUri);
  const [userCode, setUserCode] = useState(card.userCode);
  const [phase, setPhase] = useState<QrCardPhase>("waiting");
  const [customStatusMessage, setCustomStatusMessage] = useState<string | null>(null);
  const [regenerateErrorKind, setRegenerateErrorKind] = useState<"permissions" | "regen_failed" | null>(null);
  const [successInfo, setSuccessInfo] = useState<{
    scopeCount?: number;
    appId?: string;
    epLabel?: string;
  } | null>(null);
  const [fallbackConsoleUrl, setFallbackConsoleUrl] = useState<string | undefined>(undefined);
  const [regenerating, setRegenerating] = useState(false);
  const pollRunRef = useRef(0);

  useEffect(() => {
    setSessionId(card.sessionId);
    setSessionImage(undefined);
    setVerificationUri(card.verificationUri);
    setUserCode(card.userCode);
    setPhase("waiting");
    setCustomStatusMessage(null);
    setRegenerateErrorKind(null);
    setSuccessInfo(null);
    setFallbackConsoleUrl(undefined);
  }, [card.sessionId, card.verificationUri, card.userCode]);

  useEffect(() => {
    if (unavailable || !card.sessionImage || sessionId !== card.sessionId) return;
    let cancelled = false;
    void invoke<{qrImageDataUrl?:string}>("agent_workspace_rpc", {
      method:"connector_qr_image", args:{sessionId,platform:card.platform,agentId:targetAgentId},
    }).then(res => { if (!cancelled) setSessionImage(res.qrImageDataUrl); })
      .catch(() => { if (!cancelled) setPhase("failed"); });
    return () => { cancelled = true; };
  }, [unavailable, card.sessionImage, card.sessionId, card.platform, sessionId, targetAgentId]);

  const qrImageUrl = useMemo(() => {
    try {
      return sessionImage || (verificationUri ? encodeQrDataUrl(verificationUri) : "");
    } catch {
      return "";
    }
  }, [verificationUri, sessionImage]);

  useEffect(() => {
    if (unavailable || !sessionId || (!authorization && !targetAgentId)) return;
    const runToken = ++pollRunRef.current;
    let cancelled = false;

    const sleep = (ms: number) => new Promise<void>((resolve) => {
      window.setTimeout(resolve, ms);
    });

    const loop = async () => {
      let delayMs = qrPresentation(card.platform).initialDelay;
      while (!cancelled && pollRunRef.current === runToken) {
        try {
          const res = await invoke<QrCardPollResponse>("agent_workspace_rpc",
            authorization?.poll(sessionId) ?? {
                method: "connector_qr_poll",
                args: {
                  sessionId,
                  agentId: targetAgentId,
                  ...(card.label ? { label: card.label } : {}),
                },
              });
          if (cancelled || pollRunRef.current !== runToken) return;
          if (res.status === "success") {
            setPhase("success");
            onAuthorizedRef.current?.();
            setCustomStatusMessage(null);
            setRegenerateErrorKind(null);
            if (authorization) {
              const scopeCount = Array.isArray(res.scopes) ? res.scopes.length : 0;
              setSuccessInfo({ scopeCount, appId: res.appId ?? "" });
            } else {
              const epLabel = res.record?.endpoint?.externalActorName || res.record?.endpoint?.label;
              setSuccessInfo({ epLabel });
            }
            return;
          }
          if (res.status === "expired") {
            setPhase("expired");
            setCustomStatusMessage(res.error || null);
            setRegenerateErrorKind(null);
            return;
          }
          if (res.status === "denied") {
            setPhase("denied");
            setCustomStatusMessage(res.error || null);
            setRegenerateErrorKind(null);
            return;
          }
          if (res.status === "failed") {
            setPhase("failed");
            setCustomStatusMessage(res.error || null);
            setRegenerateErrorKind(null);
            return;
          }
          if (res.scanned) {
            setPhase("scanned");
            setCustomStatusMessage(null);
            setRegenerateErrorKind(null);
            delayMs = 800;
          } else {
            setPhase("waiting");
            setCustomStatusMessage(null);
            setRegenerateErrorKind(null);
            delayMs = qrPresentation(card.platform).pollDelay ?? Math.max(2500, (res.intervalSeconds ?? 4) * 1000);
          }
        } catch (err) {
          if (cancelled || pollRunRef.current !== runToken) return;
          const msg = err instanceof Error ? err.message : String(err);
          // Stop polling if Tauri IPC is unavailable (e.g. non-desktop preview)
          if (msg.includes("__TAURI_INTERNALS__") || msg.includes("invoke")) {
            return;
          }
          delayMs = 3500;
        }
        await sleep(delayMs);
      }
    };

    void loop();
    return () => {
      cancelled = true;
    };
  }, [unavailable, sessionId, targetAgentId, authorization, card.platform, card.label]);

  const handleRegenerate = useCallback(async () => {
    setRegenerating(true);
    try {
      const res = await invoke<QrCardBeginResponse>("agent_workspace_rpc",
        authorization?.begin(card, targetAgentId) ?? {
          method: "connector_qr_begin",
          args: {platform: card.platform, agentId:targetAgentId, ...plugin?.cardArgs(card)},
        });
      const uri = res.verificationUri && agentExternalUrl(res.verificationUri) ? res.verificationUri : "";
      if (res.ok === false || !res.sessionId || (!uri && !res.qrImageDataUrl)) {
        setPhase("failed");
        setCustomStatusMessage(res.guidance?.message || null);
        setRegenerateErrorKind(res.guidance?.message ? null : "permissions");
        setFallbackConsoleUrl(res.guidance?.authConsoleUrl);
        return;
      }
      setSessionId(res.sessionId);
      setVerificationUri(uri);
      setSessionImage(res.qrImageDataUrl);
      setUserCode(res.userCode);
      setPhase("waiting");
      setCustomStatusMessage(null);
      setRegenerateErrorKind(null);
      setSuccessInfo(null);
      setFallbackConsoleUrl(undefined);
    } catch (err) {
      setPhase("failed");
      setCustomStatusMessage(err instanceof Error ? err.message : null);
      setRegenerateErrorKind(err instanceof Error ? null : "regen_failed");
    } finally {
      setRegenerating(false);
    }
  }, [authorization, card, plugin, targetAgentId]);

  if (unavailable) {
    return <span className="pp-set-hint">{tr("请安装并启用对应插件后重新扫码。", "Install and enable this plugin to scan again.")}</span>;
  }

  const connectedLabel = phase === "success"
    ? authorization?.connectedLabel(platformName) ?? successInfo?.epLabel
    : undefined;

  const statusMessage = (() => {
    if (customStatusMessage) return customStatusMessage;
    if (phase === "success") {
      if (authorization) return authorization.success(successInfo?.scopeCount ?? 0, successInfo?.appId ?? "");
      return successInfo?.epLabel
        ? tr("已完成授权并启动连接（{label}）", "Authorized and connected ({label})", { label: successInfo.epLabel })
        : tr("已完成扫码授权并启动连接", "QR authorization complete and connected");
    }
    if (phase === "scanned") {
      return tr("已扫码，请在手机{platform}上点击确认…", "Scanned. Please tap Confirm in {platform} on your phone…", { platform: platformName });
    }
    if (phase === "expired") {
      return tr("二维码已过期，请重新生成", "QR code expired. Please regenerate");
    }
    if (phase === "denied") {
      return tr("已取消授权", "Authorization cancelled");
    }
    if (phase === "failed") {
      if (regenerateErrorKind === "permissions" && authorization) return authorization.permissionError();
      if (regenerateErrorKind === "regen_failed") {
        return tr("重新生成二维码失败", "Failed to regenerate QR code");
      }
      return tr("授权失败，请重试", "Authorization failed. Please retry");
    }
    return defaultHint;
  })();

  const statusPill = phase === "success"
    ? { label: authorization ? tr("已授权", "Authorized") : tr("已连接", "Connected"), tone: "ready" as const }
    : phase === "scanned"
      ? { label: tr("待确认", "Confirming"), tone: "busy" as const }
      : phase === "expired" || phase === "denied" || phase === "failed"
        ? { label: phase === "expired" ? tr("已过期", "Expired") : tr("未完成", "Incomplete"), tone: "warn" as const }
        : { label: tr("等待扫码", "Scan QR"), tone: "busy" as const };

  const isTerminalError = phase === "expired" || phase === "denied" || phase === "failed";

  return (
    <StreamCard
      category="suggestion"
      tone={phase === "success" ? "success" : "info"}
      size="wide"
      className="agent-snippet-qr-card"
    >
      <StreamCardHeader
        leading={(
          <div className="agent-snippet-qr-logo">
            {meta.logo ? <img src={meta.logo} alt={platformName} /> : platformName.slice(0, 1)}
          </div>
        )}
        title={card.title || tr("扫码接入{platform}", "Connect {platform} via QR", { platform: platformName })}
        badge={<StreamCardPill tone={statusPill.tone}>{statusPill.label}</StreamCardPill>}
        subtitle={targetAgentName ? tr("绑定伙伴：{name}", "Partner: {name}", { name: targetAgentName }) : undefined}
      />

      {card.description && phase !== "success" && (
        <StreamCardBody>
          <p>{card.description}</p>
        </StreamCardBody>
      )}

      {phase === "success" ? (
        <div className="agent-snippet-qr-done">
          <span className="agent-snippet-qr-done-icon" aria-hidden="true">✓</span>
          <div className="agent-snippet-qr-done-text">
            <strong>{connectedLabel || tr("{platform}已接入", "{platform} Connected", { platform: platformName })}</strong>
            <span>{statusMessage}</span>
          </div>
        </div>
      ) : (
        <div className="agent-snippet-qr-body">
          <div className={`agent-snippet-qr-frame ${isTerminalError ? "is-dimmed" : ""}`}>
            {qrImageUrl ? (
              <img
                src={qrImageUrl}
                alt={tr("{platform}授权二维码", "{platform} authorization QR code", { platform: platformName })}
                className="agent-snippet-qr-img"
              />
            ) : (
              <div className="agent-snippet-qr-fallback">{tr("二维码加载失败", "Failed to load QR code")}</div>
            )}
            {isTerminalError && (
              <div className="agent-snippet-qr-overlay">
                <StreamCardAction
                  tone="primary"
                  disabled={regenerating}
                  onClick={() => void handleRegenerate()}
                >
                  {regenerating ? tr("生成中…", "Generating…") : tr("重新生成二维码", "Regenerate QR Code")}
                </StreamCardAction>
              </div>
            )}
          </div>
          <div className="agent-snippet-qr-meta">
            <div className="agent-snippet-qr-status" data-phase={phase}>
              {phase === "waiting" || phase === "scanned" ? (
                <span className="agent-snippet-qr-dot" aria-hidden="true" />
              ) : null}
              <span>{statusMessage}</span>
            </div>
            {userCode && (
              <div className="agent-snippet-qr-code">
                {tr("授权码：", "Code: ")}<code>{userCode}</code>
              </div>
            )}
          </div>
        </div>
      )}

      <StreamCardFooter>
        {phase === "success" && targetAgentId && (
          <StreamCardAction
            tone="primary"
            onClick={() => onOpenLink(buildPartnerHref(targetAgentId, "config"))}
          >
            <span>{tr("查看连接配置", "View Connection Settings")}</span>
            <span aria-hidden="true">→</span>
          </StreamCardAction>
        )}
        {phase !== "success" && (
          <StreamCardAction
            tone={isTerminalError ? "primary" : "secondary"}
            disabled={regenerating}
            onClick={() => void handleRegenerate()}
          >
            {regenerating ? tr("生成中…", "Generating…") : tr("刷新二维码", "Refresh QR Code")}
          </StreamCardAction>
        )}
        {phase !== "success" && fallbackConsoleUrl && (
          <StreamCardAction
            tone="primary"
            data-browser-link-href={browserLinkHref(fallbackConsoleUrl)}
            onClick={() => onOpenLink(fallbackConsoleUrl)}
          >
            <span>{authorization?.adminLink() ?? tr("前往后台开通权限", "Open Admin Console")}</span>
            <span aria-hidden="true">↗</span>
          </StreamCardAction>
        )}
        {phase !== "success" && meta.showOpenBrowser && verificationUri && (
          <StreamCardAction
            tone="secondary"
            data-browser-link-href={browserLinkHref(verificationUri)}
            onClick={() => onOpenLink(verificationUri)}
          >
            <span>{tr("在浏览器中打开", "Open in Browser")}</span>
            <span aria-hidden="true">↗</span>
          </StreamCardAction>
        )}
        {targetAgentId && phase !== "success" && (
          <StreamCardAction
            tone="secondary"
            onClick={() => onOpenLink(buildPartnerHref(targetAgentId, "config"))}
          >
            {tr("伙伴配置", "Partner Settings")}
          </StreamCardAction>
        )}
      </StreamCardFooter>
    </StreamCard>
  );
}

function SummaryCardView({ card }: { card: SummarySnippetCard }) {
  return (
    <StreamCard category="entity" tone="neutral" size="fill" className="agent-rich-card agent-summary-card">
      {(card.title || card.subtitle) && (
        <div className="agent-rich-head">
          <div className="agent-rich-head-copy">
            {card.title && <h4 className="agent-rich-title">{card.title}</h4>}
            {card.subtitle && <p className="agent-rich-subtitle">{card.subtitle}</p>}
          </div>
        </div>
      )}
      <div className="agent-summary-grid" style={{ ["--metric-cols" as string]: Math.min(card.metrics.length, 4) }}>
        {card.metrics.map((metric, idx) => {
          const tone = metric.tone ?? "neutral";
          return (
            <div key={`${metric.label}-${idx}`} className="agent-summary-tile" data-tone={tone}>
              <div className="agent-summary-tile-label">
                <span className="agent-rich-dot" data-tone={tone} aria-hidden="true" />
                <span>{metric.label}</span>
              </div>
              <div className="agent-summary-tile-value">{metric.value}</div>
              {metric.note && <div className="agent-summary-tile-note">{metric.note}</div>}
            </div>
          );
        })}
      </div>
    </StreamCard>
  );
}

function TriageCardView({
  card,
  onOpenLink,
}: {
  card: TriageSnippetCard;
  onOpenLink(href: string): void;
}) {
  const { tr } = useI18n();
  const interaction = useMatterReplyInteraction();
  const groupById = useMemo(
    () => new Map(card.groups.map((g) => [g.id, g])),
    [card.groups],
  );

  const [itemGroups, setItemGroups] = useState<Map<string, string>>(() => {
    const map = new Map<string, string>();
    for (const item of card.items) map.set(item.id, item.group);
    return map;
  });

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => {
    const set = new Set<string>();
    const defaultSelectedGroups = new Set(
      card.groups.filter((g) => g.defaultSelected).map((g) => g.id),
    );
    for (const item of card.items) {
      if (item.selected === true || (item.selected !== false && defaultSelectedGroups.has(item.group))) {
        set.add(item.id);
      }
    }
    return set;
  });

  const [activeGroupId, setActiveGroupId] = useState<string>("all");
  const [expanded, setExpanded] = useState(false);
  const [syncState, setSyncState] = useState<"idle" | "syncing" | "synced" | "error">("idle");
  const [execBusy, setExecBusy] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const hasUserGroupEdits = useMemo(
    () => card.items.some((it) => (itemGroups.get(it.id) ?? it.group) !== it.group),
    [card.items, itemGroups],
  );

  const groupCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const g of card.groups) counts.set(g.id, 0);
    for (const it of card.items) {
      const gid = itemGroups.get(it.id) ?? it.group;
      counts.set(gid, (counts.get(gid) ?? 0) + 1);
    }
    return counts;
  }, [card.groups, card.items, itemGroups]);

  const filteredItems = useMemo(() => {
    if (activeGroupId === "all") return card.items;
    return card.items.filter((it) => (itemGroups.get(it.id) ?? it.group) === activeGroupId);
  }, [activeGroupId, card.items, itemGroups]);

  const collapseLimit = activeGroupId === "all" ? 6 : 8;
  const visibleItems = expanded || filteredItems.length <= collapseLimit
    ? filteredItems
    : filteredItems.slice(0, collapseLimit);
  const hiddenCount = Math.max(0, filteredItems.length - visibleItems.length);

  const selectable = card.selectable !== false;
  const allVisibleSelected = selectable
    && filteredItems.length > 0
    && filteredItems.every((it) => selectedIds.has(it.id));

  const toggleSelectItem = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const it of filteredItems) next.delete(it.id);
      } else {
        for (const it of filteredItems) next.add(it.id);
      }
      return next;
    });
  };

  const handleChangeItemGroup = (itemId: string, nextGroupId: string) => {
    setItemGroups((prev) => {
      const next = new Map(prev);
      next.set(itemId, nextGroupId);
      return next;
    });
    if (syncState === "synced") setSyncState("idle");
  };

  const effectiveSelectedSet = useMemo(() => {
    if (selectedIds.size > 0) return selectedIds;
    if (activeGroupId !== "all") {
      return new Set(filteredItems.map((it) => it.id));
    }
    return new Set<string>();
  }, [activeGroupId, filteredItems, selectedIds]);

  const effectiveTargetCount = effectiveSelectedSet.size > 0
    ? effectiveSelectedSet.size
    : card.items.length;

  const activeGroupMeta = activeGroupId !== "all" ? groupById.get(activeGroupId) : undefined;
  const primaryActionText = selectedIds.size > 0
    ? tr("{label}（{count} 项）", "{label} ({count})", {
        label: card.actionLabel || tr("按已选执行", "Run Selected"),
        count: selectedIds.size,
      })
    : activeGroupMeta
      ? tr("执行「{label}」（{count} 项）", "Run \"{label}\" ({count})", {
          label: activeGroupMeta.label,
          count: filteredItems.length,
        })
      : tr("{label}（{count} 项）", "{label} ({count})", {
          label: card.actionLabel || tr("按当前分类执行", "Run Current Group"),
          count: card.items.length,
        });

  const handleSyncToLedger = async () => {
    if (!interaction.onPatchLedger || syncState === "syncing") return;
    setSyncState("syncing");
    try {
      const patch = buildTriageLedgerPatch(card, itemGroups, selectedIds);
      await interaction.onPatchLedger(patch);
      setSyncState("synced");
    } catch {
      setSyncState("error");
    }
  };

  const handleExecute = async () => {
    const prompt = buildTriageExecutionPrompt(card, itemGroups, effectiveSelectedSet);
    if (interaction.onSendPrompt) {
      if (execBusy || interaction.busy) return;
      setExecBusy(true);
      try {
        if (interaction.onPatchLedger && (hasUserGroupEdits || syncState !== "synced")) {
          const patch = buildTriageLedgerPatch(card, itemGroups, selectedIds);
          await interaction.onPatchLedger(patch).catch(() => {});
          setSyncState("synced");
        }
        await interaction.onSendPrompt(prompt);
      } finally {
        setExecBusy(false);
      }
      return;
    }
    if (interaction.onPrefillPrompt) {
      interaction.onPrefillPrompt(prompt);
      return;
    }
    try {
      await navigator.clipboard.writeText(prompt);
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 1600);
    } catch { /* ignore */ }
  };

  const handlePrefill = () => {
    if (!interaction.onPrefillPrompt) return;
    const prompt = buildTriageExecutionPrompt(card, itemGroups, effectiveSelectedSet);
    interaction.onPrefillPrompt(prompt);
  };

  return (
    <StreamCard category="entity" tone="neutral" size="fill" className="agent-rich-card agent-triage-card">
      <div className="agent-rich-head">
        <div className="agent-rich-head-copy">
          <div className="agent-rich-title-row">
            <h4 className="agent-rich-title">{card.title}</h4>
            <StreamCardPill tone="muted">
              {card.items.length === 1
                ? tr("{count} 项", "{count} item", { count: 1 })
                : tr("{count} 项", "{count} items", { count: card.items.length })}
            </StreamCardPill>
            {hasUserGroupEdits && (
              <StreamCardPill tone="accent">{tr("已调整分类", "Regrouped")}</StreamCardPill>
            )}
          </div>
          {card.subtitle && <p className="agent-rich-subtitle">{card.subtitle}</p>}
        </div>
      </div>

      {card.groups.length > 1 && (
        <div className="agent-triage-tabs" role="tablist" aria-label={tr("按处置分组筛选", "Filter by triage group")}>
          <button
            type="button"
            role="tab"
            aria-selected={activeGroupId === "all"}
            className="agent-triage-tab"
            data-active={activeGroupId === "all" || undefined}
            onClick={() => setActiveGroupId("all")}
          >
            <span>{tr("全部", "All")}</span>
            <span className="agent-triage-tab-count">{card.items.length}</span>
          </button>
          {card.groups.map((g) => {
            const count = groupCounts.get(g.id) ?? 0;
            const isActive = activeGroupId === g.id;
            return (
              <button
                key={g.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                className="agent-triage-tab"
                data-active={isActive || undefined}
                data-tone={g.tone ?? "neutral"}
                onClick={() => setActiveGroupId(g.id)}
              >
                <span className="agent-rich-dot" data-tone={g.tone ?? "neutral"} aria-hidden="true" />
                <span>{g.label}</span>
                <span className="agent-triage-tab-count">{count}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="agent-triage-list" role="list">
        {visibleItems.map((item) => {
          const curGroupId = itemGroups.get(item.id) ?? item.group;
          const groupMeta = groupById.get(curGroupId);
          const groupTone = groupMeta?.tone ?? "neutral";
          const isChecked = selectedIds.has(item.id);
          return (
            <div
              key={item.id}
              role="listitem"
              className="agent-triage-row"
              data-selected={isChecked || undefined}
              data-tone={groupTone}
            >
              {selectable && (
                <label className="agent-triage-check-wrap">
                  <input
                    type="checkbox"
                    className="agent-triage-checkbox"
                    checked={isChecked}
                    aria-label={tr("选择 {title}", "Select {title}", { title: item.title })}
                    onChange={() => toggleSelectItem(item.id)}
                  />
                </label>
              )}
              <div className="agent-triage-row-main">
                <div className="agent-triage-row-head">
                  {!selectable && (
                    <span className="agent-rich-dot" data-tone={groupTone} aria-hidden="true" />
                  )}
                  <span className="agent-triage-row-title">{item.title}</span>
                  {item.scope && <span className="agent-rich-tag">{item.scope}</span>}
                  {item.badge && (
                    <span className="agent-rich-badge" data-tone={item.badgeTone ?? "muted"}>
                      {item.badge}
                    </span>
                  )}
                </div>
                {item.reason && (
                  <p className="agent-triage-row-reason">{item.reason}</p>
                )}
              </div>
              <div className="agent-triage-row-controls">
                {item.href && (
                  <button
                    type="button"
                    className="agent-rich-link-pill"
                    title={item.href}
                    data-browser-link-href={browserLinkHref(item.href)}
                    onClick={() => onOpenLink(item.href!)}
                  >
                    <span>{item.linkLabel || tr("查看", "View")}</span>
                    <span aria-hidden="true">↗</span>
                  </button>
                )}
                {card.groups.length > 1 && (
                  <select
                    className="agent-triage-group-select"
                    data-tone={groupTone}
                    aria-label={tr("调整「{title}」的分类", "Change group for \"{title}\"", { title: item.title })}
                    value={curGroupId}
                    onChange={(e) => handleChangeItemGroup(item.id, e.target.value)}
                  >
                    {card.groups.map((g) => (
                      <option key={g.id} value={g.id}>{g.label}</option>
                    ))}
                  </select>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {hiddenCount > 0 ? (
        <button
          type="button"
          className="agent-rich-expand-btn"
          onClick={() => setExpanded(true)}
        >
          {hiddenCount === 1
            ? tr("展开其余 {count} 项", "Show 1 more item", { count: 1 })
            : tr("展开其余 {count} 项", "Show {count} more items", { count: hiddenCount })}
        </button>
      ) : (expanded && filteredItems.length > collapseLimit) ? (
        <button
          type="button"
          className="agent-rich-expand-btn"
          onClick={() => setExpanded(false)}
        >
          {tr("收起列表", "Collapse list")}
        </button>
      ) : null}

      <StreamCardFooter className="agent-triage-footer">
        <div className="agent-triage-footer-left">
          {selectable && filteredItems.length > 1 && (
            <StreamCardAction
              tone="ghost"
              size="sm"
              onClick={toggleSelectVisible}
            >
              {allVisibleSelected ? tr("取消全选", "Deselect All") : tr("全选当前 ({count})", "Select Visible ({count})", { count: filteredItems.length })}
            </StreamCardAction>
          )}
          <StreamCardAction
            tone="primary"
            size="sm"
            disabled={execBusy || Boolean(interaction.busy) || effectiveTargetCount === 0}
            onClick={() => { void handleExecute(); }}
          >
            <span>
              {execBusy
                ? tr("派发中…", "Dispatching…")
                : copiedPrompt
                  ? tr("已复制执行指令", "Prompt Copied")
                  : primaryActionText}
            </span>
          </StreamCardAction>
          {interaction.onPrefillPrompt && (
            <StreamCardAction
              tone="secondary"
              size="sm"
              disabled={execBusy || Boolean(interaction.busy)}
              onClick={handlePrefill}
            >
              {tr("填入输入框", "Insert into Input")}
            </StreamCardAction>
          )}
        </div>
        {interaction.onPatchLedger && (
          <div className="agent-triage-footer-right">
            {syncState === "synced" ? (
              <button
                type="button"
                className="agent-triage-synced-pill"
                onClick={() => interaction.onOpenLedger?.()}
              >
                {tr("✓ 已同步概览", "✓ Synced to Overview")}
              </button>
            ) : (
              <StreamCardAction
                tone="ghost"
                size="sm"
                disabled={syncState === "syncing" || Boolean(interaction.busy)}
                onClick={() => { void handleSyncToLedger(); }}
              >
                {syncState === "syncing"
                  ? tr("同步中…", "Syncing…")
                  : syncState === "error"
                    ? tr("重试同步概览", "Retry Overview Sync")
                    : tr("同步到概览", "Sync to Overview")}
              </StreamCardAction>
            )}
          </div>
        )}
      </StreamCardFooter>
    </StreamCard>
  );
}

function TableCardView({
  card,
  onOpenLink,
}: {
  card: TableSnippetCard;
  onOpenLink(href: string): void;
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const limit = card.defaultVisibleRows ?? 6;

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return card.rows;
    return card.rows.filter((row) =>
      card.columns.some((col) => (row[col.key]?.text ?? "").toLowerCase().includes(q)),
    );
  }, [card.columns, card.rows, query]);

  const visibleRows = query.trim() || expanded || filteredRows.length <= limit
    ? filteredRows
    : filteredRows.slice(0, limit);
  const hiddenCount = Math.max(0, filteredRows.length - visibleRows.length);

  return (
    <StreamCard category="entity" tone="neutral" size="fill" className="agent-rich-card agent-table-card">
      {(card.title || card.subtitle || card.searchable) && (
        <div className="agent-rich-head agent-rich-head--table">
          <div className="agent-rich-head-copy">
            {(card.title || card.rows.length > 0) && (
              <div className="agent-rich-title-row">
                {card.title && <h4 className="agent-rich-title">{card.title}</h4>}
                <StreamCardPill tone="muted">
                  {query.trim()
                    ? `${filteredRows.length}/${card.rows.length}`
                    : card.rows.length === 1
                      ? tr("{count} 行", "{count} row", { count: 1 })
                      : tr("{count} 行", "{count} rows", { count: card.rows.length })}
                </StreamCardPill>
              </div>
            )}
            {card.subtitle && <p className="agent-rich-subtitle">{card.subtitle}</p>}
          </div>
          {card.searchable && (
            <input
              type="search"
              className="agent-table-search"
              placeholder={tr("筛选关键词…", "Filter keywords…")}
              aria-label={tr("筛选表格内容", "Filter table rows")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          )}
        </div>
      )}
      <div className="agent-rich-table-wrap" role="region" aria-label={card.title || tr("结构化表格", "Structured table")} tabIndex={0}>
        <table className="agent-rich-table">
          <thead>
            <tr>
              {card.columns.map((col) => (
                <th key={col.key} style={col.align && col.align !== "left" ? { textAlign: col.align } : undefined}>
                  {col.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.length === 0 ? (
              <tr>
                <td colSpan={card.columns.length} className="agent-rich-table-empty">
                  {tr("没有匹配「{query}」的条目", "No rows matching \"{query}\"", { query: query.trim() })}
                </td>
              </tr>
            ) : (
              visibleRows.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  {card.columns.map((col) => {
                    const cell = row[col.key] ?? { text: "" };
                    const alignStyle = col.align && col.align !== "left" ? { textAlign: col.align } : undefined;
                    if (cell.href) {
                      return (
                        <td key={col.key} style={alignStyle}>
                          <button
                            type="button"
                            className="agent-rich-link-pill"
                            title={cell.href}
                            data-browser-link-href={browserLinkHref(cell.href)}
                            onClick={() => onOpenLink(cell.href!)}
                          >
                            <span>{cell.text || tr("查看", "View")}</span>
                            <span aria-hidden="true">↗</span>
                          </button>
                        </td>
                      );
                    }
                    if (col.kind === "badge" || cell.tone) {
                      return (
                        <td key={col.key} style={alignStyle}>
                          {cell.text ? (
                            <span className="agent-rich-badge" data-tone={cell.tone ?? "neutral"}>
                              {cell.text}
                            </span>
                          ) : "—"}
                        </td>
                      );
                    }
                    return (
                      <td key={col.key} className={col.kind === "mono" ? "agent-rich-mono" : undefined} style={alignStyle}>
                        {cell.text || "—"}
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {hiddenCount > 0 ? (
        <button
          type="button"
          className="agent-rich-expand-btn"
          onClick={() => setExpanded(true)}
        >
          {tr("展开全部 {total} 行（还有 {hidden} 行）", "Show all {total} rows ({hidden} more)", { total: filteredRows.length, hidden: hiddenCount })}
        </button>
      ) : (!query.trim() && expanded && filteredRows.length > limit) ? (
        <button
          type="button"
          className="agent-rich-expand-btn"
          onClick={() => setExpanded(false)}
        >
          {tr("收起表格", "Collapse table")}
        </button>
      ) : null}
    </StreamCard>
  );
}

export const AgentSnippetBlock = memo(function AgentSnippetBlock({
  cards,
  onOpenLink,
}: {
  cards: AgentSnippetCardData[];
  onOpenLink(href: string): void;
}) {
  if (cards.every(card => card.type === "proactive")) return null;
  const hasWideCard = cards.some(isWideSnippetCard);
  return (
    <div className="agent-snippet-stack" data-wide={hasWideCard || undefined}>
      {cards.map((card, idx) => {
        if (card.type === "proactive") return null;
        if (card.type === "summary") {
          return <SummaryCardView key={`summary-${card.title ?? idx}-${idx}`} card={card} />;
        }
        if (card.type === "triage") {
          return <TriageCardView key={`triage-${card.title}-${idx}`} card={card} onOpenLink={onOpenLink} />;
        }
        if (card.type === "table") {
          return <TableCardView key={`table-${card.title ?? idx}-${idx}`} card={card} onOpenLink={onOpenLink} />;
        }
        if (card.type === "partner") {
          return <PartnerCardView key={`partner-${card.agentId ?? card.slug ?? card.name ?? idx}`} card={card} onOpenLink={onOpenLink} />;
        }
        if (card.type === "partner_creation") {
          return <PartnerCreationCardView key={`partner_creation-${card.taskId}-${card.runId ?? idx}-${idx}`} card={card} />;
        }
        if (card.type === "task") {
          return <TaskCardView key={`task-${card.taskId}-${idx}`} card={card} onOpenLink={onOpenLink} />;
        }
        if (card.type === "schedule") {
          return <ScheduleCardView key={`schedule-${card.title}-${idx}`} card={card} onOpenLink={onOpenLink} />;
        }
        if (card.type === "playbook") {
          return <PlaybookCardView key={`playbook-${card.title}-${idx}`} card={card} onOpenLink={onOpenLink} />;
        }
        if (card.type === "micro_tool") {
          return <MicroToolSuggestionCardView key={`micro_tool-${card.title}-${idx}`} card={card} onOpenLink={onOpenLink} />;
        }
        if (card.type === "connector_qr") {
          return <ConnectorQrCardView key={`qr-${card.platform}-${card.sessionId || idx}`} card={card} onOpenLink={onOpenLink} />;
        }
        return <ActionCardView key={`action-${card.title}-${idx}`} card={card} onOpenLink={onOpenLink} />;
      })}
    </div>
  );
});
