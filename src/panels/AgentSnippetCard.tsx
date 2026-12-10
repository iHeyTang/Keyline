import { createContext, useContext, type ReactNode } from "react";
import type { AgentProfile, MatterSummary } from "../../packages/agent/protocol.ts";
import {
  resolveAgentRef,
  type ActionSnippetCard,
  type AgentSnippetCardData,
  type PartnerSnippetCard,
  type ScheduleSnippetCard,
  type TaskSnippetCard,
} from "./agent-snippets";
import { SCHEDULE_CADENCE_LABELS, WEEKDAY_LABELS } from "../shared/schedule-helpers";
import { PartnerAvatar } from "./PartnerAvatar";
import "./agent-snippet.css";

export interface KeylineMarkdownWorkspaceState {
  agents: AgentProfile[];
  matters: MatterSummary[];
  busyByAgent?: Record<string, number>;
}

const KeylineMarkdownWorkspaceContext = createContext<KeylineMarkdownWorkspaceState>({
  agents: [],
  matters: [],
  busyByAgent: {},
});

export function KeylineMarkdownWorkspaceProvider({
  agents,
  matters,
  busyByAgent,
  children,
}: KeylineMarkdownWorkspaceState & { children: ReactNode }) {
  return (
    <KeylineMarkdownWorkspaceContext.Provider value={{ agents, matters, busyByAgent }}>
      {children}
    </KeylineMarkdownWorkspaceContext.Provider>
  );
}

export function useKeylineMarkdownWorkspace() {
  return useContext(KeylineMarkdownWorkspaceContext);
}

const TONES = ["coordinator", "coder", "reviewer", "video", "ppt", "research"] as const;

export function partnerMonogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "伙";
  const first = Array.from(trimmed)[0] ?? "伙";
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

const PHASE_LABEL: Record<string, { label: string; tone: "ready" | "busy" | "warn" | "muted" }> = {
  completed: { label: "已完成", tone: "ready" },
  needs_boss: { label: "待拍板", tone: "warn" },
  recovering: { label: "排查中", tone: "warn" },
  running: { label: "推进中", tone: "busy" },
  planning: { label: "规划中", tone: "busy" },
  triaged: { label: "已接单", tone: "busy" },
  finalizing: { label: "汇总中", tone: "busy" },
  interrupted: { label: "已中断", tone: "warn" },
  cancelled: { label: "已终止", tone: "muted" },
};

function buildPartnerHref(id: string, view: "chat" | "config", prefill?: string): string {
  const base = `keyline://agent/${encodeURIComponent(id)}${view === "config" ? "/config" : ""}`;
  if (view === "chat" && prefill) {
    return `${base}?prefill=${encodeURIComponent(prefill)}`;
  }
  return base;
}

function PartnerCardView({
  card,
  onOpenLink,
}: {
  card: PartnerSnippetCard;
  onOpenLink(href: string): void;
}) {
  const { agents, busyByAgent } = useKeylineMarkdownWorkspace();
  const resolved = resolveAgentRef(agents, card);
  const displayName = resolved?.name || card.name || card.slug || card.agentId || "伙伴";
  const displayRole = card.role || resolved?.roleTitle || (resolved ? `@${resolved.slug}` : undefined);
  const displaySummary = card.summary || resolved?.description;
  const targetRef = resolved?.id || card.agentId || card.slug || card.name;
  const isBusy = resolved ? (busyByAgent?.[resolved.id] ?? 0) > 0 : false;
  const statusPill = resolved
    ? resolved.archived
      ? { label: "已归档", tone: "muted" as const }
      : isBusy
        ? { label: "忙碌", tone: "busy" as const }
        : { label: "就绪", tone: "ready" as const }
    : null;

  const autoTags: string[] = [];
  if (!card.tags?.length && resolved) {
    if (resolved.skillIds.length > 0) autoTags.push(`${resolved.skillIds.length} 项技能`);
    const mcpCount = resolved.mcpPolicy.serverIds?.length ?? 0;
    if (mcpCount > 0) autoTags.push(`${mcpCount} 个外部 MCP`);
    if (resolved.extensionIds.length > 0) {
      autoTags.push(resolved.extensionIds.includes("*") ? "全部 Keyline 工具" : `${resolved.extensionIds.length} 项工具`);
    }
  }
  const tags = card.tags?.length ? card.tags : autoTags;

  return (
    <div className="agent-snippet-card" data-snippet="partner">
      <div className="agent-snippet-head">
        <PartnerAvatar
          agent={resolved ?? { name: displayName, roleTitle: displayRole }}
          size="md"
        />
        <div className="agent-snippet-title-col">
          <div className="agent-snippet-title-row">
            <span className="agent-snippet-title">{displayName}</span>
            {statusPill && (
              <span className="agent-snippet-pill" data-tone={statusPill.tone}>
                {statusPill.label}
              </span>
            )}
          </div>
          {displayRole && <span className="agent-snippet-subtitle">{displayRole}</span>}
        </div>
      </div>

      {displaySummary && <p className="agent-snippet-summary">{displaySummary}</p>}

      {tags.length > 0 && (
        <div className="agent-snippet-tags">
          {tags.map((tag) => (
            <span key={tag} className="agent-snippet-tag">{tag}</span>
          ))}
        </div>
      )}

      {card.prefill && (
        <p className="agent-snippet-prefill" title={card.prefill}>
          预填对话：「{card.prefill}」
        </p>
      )}

      <div className="agent-snippet-actions">
        <button
          type="button"
          className="agent-snippet-btn"
          data-tone="primary"
          disabled={!targetRef || resolved?.archived}
          onClick={() => {
            if (targetRef) onOpenLink(buildPartnerHref(targetRef, "chat", card.prefill));
          }}
        >
          <span>{card.actionLabel || `与${displayName}对话`}</span>
          <span aria-hidden="true">→</span>
        </button>
        {card.showConfig !== false && targetRef && !resolved?.archived && (
          <button
            type="button"
            className="agent-snippet-btn"
            data-tone="secondary"
            onClick={() => onOpenLink(buildPartnerHref(targetRef, "config"))}
          >
            伙伴配置
          </button>
        )}
      </div>
    </div>
  );
}

function TaskCardView({
  card,
  onOpenLink,
}: {
  card: TaskSnippetCard;
  onOpenLink(href: string): void;
}) {
  const { matters, agents } = useKeylineMarkdownWorkspace();
  const matter = matters.find((m) => m.task.id === card.taskId);
  const owner = matter ? agents.find((a) => a.id === matter.ownerAgentId) : undefined;
  const title = matter?.task.title || card.title || "查看关联任务";
  const summary = card.summary || matter?.bossSummary;
  const phaseMeta = matter ? (PHASE_LABEL[matter.matterPhase] ?? { label: "任务", tone: "muted" as const }) : null;

  return (
    <div className="agent-snippet-card" data-snippet="task">
      <div className="agent-snippet-head">
        <div className="agent-snippet-title-col">
          <div className="agent-snippet-title-row">
            <span className="agent-snippet-title">{title}</span>
            {phaseMeta && (
              <span className="agent-snippet-pill" data-tone={phaseMeta.tone}>
                {phaseMeta.label}
              </span>
            )}
          </div>
          {owner && <span className="agent-snippet-subtitle">负责人：{owner.name}</span>}
        </div>
      </div>

      {summary && <p className="agent-snippet-summary">{summary}</p>}

      <div className="agent-snippet-actions">
        <button
          type="button"
          className="agent-snippet-btn"
          data-tone="primary"
          onClick={() => onOpenLink(`keyline://task/${encodeURIComponent(card.taskId)}`)}
        >
          <span>{card.actionLabel || "查看任务详情"}</span>
          <span aria-hidden="true">→</span>
        </button>
      </div>
    </div>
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
    <div className="agent-snippet-card" data-snippet="action">
      <div className="agent-snippet-head">
        <div className="agent-snippet-title-col">
          <div className="agent-snippet-title-row">
            <span className="agent-snippet-title">{card.title}</span>
            {card.badge && <span className="agent-snippet-pill">{card.badge}</span>}
          </div>
        </div>
      </div>

      {card.description && <p className="agent-snippet-summary">{card.description}</p>}

      {card.actions.length > 0 && (
        <div className="agent-snippet-actions">
          {card.actions.map((action, idx) => (
            <button
              key={`${action.href}-${idx}`}
              type="button"
              className="agent-snippet-btn"
              data-tone={action.tone ?? "secondary"}
              onClick={() => onOpenLink(action.href)}
            >
              <span>{action.label}</span>
              <span aria-hidden="true">→</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ScheduleCardView({
  card,
  onOpenLink,
}: {
  card: ScheduleSnippetCard;
  onOpenLink(href: string): void;
}) {
  const { agents } = useKeylineMarkdownWorkspace();
  const target = card.agentId ? resolveAgentRef(agents, card.agentId) : undefined;
  const cadenceLabel = card.cadence ? SCHEDULE_CADENCE_LABELS[card.cadence] : "每天";
  const timeBadge = card.cadence === "weekly" && card.weekday !== undefined
    ? `每${WEEKDAY_LABELS[card.weekday]} ${card.time || "09:00"}`
    : `${cadenceLabel}${card.time ? ` ${card.time}` : ""}`;

  const params = new URLSearchParams();
  params.set("title", card.title);
  params.set("text", card.text);
  if (card.cadence) params.set("cadence", card.cadence);
  if (card.time) params.set("time", card.time);
  if (card.weekday !== undefined) params.set("weekday", String(card.weekday));
  if (target?.id || card.agentId) params.set("agentId", target?.id || card.agentId!);

  return (
    <div className="agent-snippet-card" data-snippet="schedule">
      <div className="agent-snippet-head">
        <div className="agent-snippet-title-col">
          <div className="agent-snippet-title-row">
            <span className="agent-snippet-title">{card.title}</span>
            <span className="agent-snippet-pill" data-tone="busy">{timeBadge}</span>
          </div>
          {target && <span className="agent-snippet-subtitle">执行伙伴：{target.name}</span>}
        </div>
      </div>

      <p className="agent-snippet-summary">{card.text}</p>

      <div className="agent-snippet-actions">
        <button
          type="button"
          className="agent-snippet-btn"
          data-tone="primary"
          onClick={() => onOpenLink(`keyline://schedule/new?${params.toString()}`)}
        >
          <span>{card.actionLabel || "确认并创建定时任务"}</span>
          <span aria-hidden="true">→</span>
        </button>
      </div>
    </div>
  );
}

export function AgentSnippetBlock({
  cards,
  onOpenLink,
}: {
  cards: AgentSnippetCardData[];
  onOpenLink(href: string): void;
}) {
  return (
    <div className="agent-snippet-stack">
      {cards.map((card, idx) => {
        if (card.type === "partner") {
          return <PartnerCardView key={`partner-${card.agentId ?? card.slug ?? card.name ?? idx}`} card={card} onOpenLink={onOpenLink} />;
        }
        if (card.type === "task") {
          return <TaskCardView key={`task-${card.taskId}-${idx}`} card={card} onOpenLink={onOpenLink} />;
        }
        if (card.type === "schedule") {
          return <ScheduleCardView key={`schedule-${card.title}-${idx}`} card={card} onOpenLink={onOpenLink} />;
        }
        return <ActionCardView key={`action-${card.title}-${idx}`} card={card} onOpenLink={onOpenLink} />;
      })}
    </div>
  );
}
