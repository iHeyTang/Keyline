import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Tooltip } from "../../packages/ui/index.js";
import type { AgentProfile, MatterSummary, QuickAction } from "../../packages/agent/protocol.ts";
import {
  resolveAgentRef,
  type ActionSnippetCard,
  type AgentSnippetCardData,
  type ConnectorQrSnippetCard,
  type MicroToolSnippetCard,
  type PartnerSnippetCard,
  type PlaybookSnippetCard,
  type ScheduleSnippetCard,
  type TaskSnippetCard,
} from "./agent-snippets";
import { encodeQrDataUrl } from "../shared/qr-svg";
import { SCHEDULE_CADENCE_LABELS, WEEKDAY_LABELS } from "../shared/schedule-helpers";
import { PartnerAvatar } from "./PartnerAvatar";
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
import feishuLogoUrl from "./assets/connectors/feishu.svg";
import dingtalkLogoUrl from "./assets/connectors/dingtalk.png";
import wechatLogoUrl from "./assets/connectors/wechat.svg";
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
  const value = useMemo(
    () => ({ agents, matters, busyByAgent }),
    [agents, matters, busyByAgent],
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
  const { agents, busyByAgent } = useKeylineMarkdownWorkspace();
  const resolved = resolveAgentRef(agents, card);
  const displayName = resolved?.name || card.name || card.slug || card.agentId || "伙伴";
  const displayRole = card.role || resolved?.roleTitle || (resolved ? `@${resolved.slug}` : undefined);
  const displaySummary = card.summary || resolved?.description;
  const targetRef = resolved?.id || card.agentId || card.slug || card.name;
  const isBusy = resolved ? (busyByAgent?.[resolved.id] ?? 0) > 0 : false;
  // Keep default "ready" state silent; surface a pill only for non-default states.
  const statusPill = resolved
    ? resolved.archived
      ? { label: "已归档", tone: "muted" as const }
      : isBusy
        ? { label: "忙碌", tone: "busy" as const }
        : null
    : null;

  const capabilityMeta: string[] = [];
  if (card.tags?.length) {
    capabilityMeta.push(...card.tags);
  } else if (resolved) {
    if (resolved.skillIds.length > 0) capabilityMeta.push(`${resolved.skillIds.length} 项技能`);
    const mcpCount = resolved.mcpPolicy.serverIds?.length ?? 0;
    if (mcpCount > 0) capabilityMeta.push(`${mcpCount} 个外部连接`);
    if (resolved.extensionIds.length > 0) {
      capabilityMeta.push(resolved.extensionIds.includes("*") ? "全套工具" : `${resolved.extensionIds.length} 项工具`);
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
            content="伙伴配置"
            placement="down"
            renderAnchor={(anchorProps) => (
              <StreamCardAction
                {...anchorProps}
                tone="ghost"
                size="sm"
                iconOnly
                aria-label={`${displayName} 伙伴配置`}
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
        <StreamCardPreview label="将带入对话" title={card.prefill}>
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
          <span>{resolved?.archived ? "已归档" : (card.actionLabel || "发起对话")}</span>
          {!resolved?.archived && <span aria-hidden="true">→</span>}
        </StreamCardAction>
      </StreamCardFooter>
    </StreamCard>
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
        subtitle={owner ? `负责人：${owner.name}` : undefined}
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
          <span>{card.actionLabel || "查看任务详情"}</span>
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
  const { agents } = useKeylineMarkdownWorkspace();
  const [dismissed, setDismissed] = useState(false);
  const target = card.agentId ? resolveAgentRef(agents, card.agentId) : undefined;
  if (dismissed) return null;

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
        subtitle={target ? `执行伙伴：${target.name}` : "建议设为定时任务"}
      />

      {card.reason ? (
        <>
          <StreamCardBody><p>{card.reason}</p></StreamCardBody>
          <StreamCardPreview label="执行内容" title={card.text}>{card.text}</StreamCardPreview>
        </>
      ) : (
        <StreamCardBody><p>{card.text}</p></StreamCardBody>
      )}

      <StreamCardFooter>
        <StreamCardAction
          tone="primary"
          onClick={() => onOpenLink(`keyline://schedule/new?${params.toString()}`)}
        >
          <span>{card.actionLabel || "设为定时任务"}</span>
          <span aria-hidden="true">→</span>
        </StreamCardAction>
        <StreamCardAction tone="ghost" onClick={() => setDismissed(true)}>
          暂不需要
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
          description: effectiveReason || `通过 /${effectiveSlug} 快速复用的常用流程`,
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
      setSaveError(typeof failure === "string" ? failure : "保存失败，可点击「调整后再存」手动确认。");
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
            {savedAction ? "已存为常用流程" : "建议固化流程"}
          </StreamCardPill>
        }
        subtitle={`${effectiveSlug ? `快捷指令 /${effectiveSlug}` : "可随时一键复用"}${target ? ` · ${target.name}` : ""}`}
      />

      {effectiveReason && (
        <StreamCardBody>
          <p>{effectiveReason}</p>
        </StreamCardBody>
      )}
      <StreamCardPreview label="指令模板" title={card.prompt}>
        {card.prompt}
      </StreamCardPreview>

      {saveError && <p className="agent-snippet-error">{saveError}</p>}

      {savedAction ? (
        <StreamCardFooter>
          <span className="agent-snippet-done-note">
            ✓ 已保存，以后在输入框敲 <code>/{savedAction.slashSlug || effectiveSlug}</code> 就能直接调用
          </span>
        </StreamCardFooter>
      ) : (
        <StreamCardFooter>
          <StreamCardAction
            tone="primary"
            disabled={saving}
            onClick={() => { void handleQuickSave(); }}
          >
            <span>{saving ? "保存中…" : (card.actionLabel || "一键存为常用流程")}</span>
          </StreamCardAction>
          <StreamCardAction
            tone="secondary"
            disabled={saving}
            onClick={() => onOpenLink(`keyline://playbook/new?${editParams.toString()}`)}
          >
            调整后再存
          </StreamCardAction>
          <StreamCardAction
            tone="ghost"
            disabled={saving}
            onClick={() => setDismissed(true)}
          >
            暂不需要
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
        badge={<StreamCardPill tone="accent">建议做成小工具</StreamCardPill>}
        subtitle={target ? `由 ${target.name} 帮你封装` : "可沉淀为独立小工具"}
      />

      {effectiveReason && (
        <StreamCardBody>
          <p>{effectiveReason}</p>
        </StreamCardBody>
      )}
      {card.brief && card.brief !== effectiveReason && (
        <StreamCardPreview label="工具能力" title={card.brief}>
          {card.brief}
        </StreamCardPreview>
      )}

      <StreamCardFooter>
        <StreamCardAction
          tone="primary"
          onClick={() => onOpenLink(`keyline://tool/new?${params.toString()}`)}
        >
          <span>{card.actionLabel || "帮我做成小工具"}</span>
          <span aria-hidden="true">→</span>
        </StreamCardAction>
        <StreamCardAction tone="ghost" onClick={() => setDismissed(true)}>
          暂不需要
        </StreamCardAction>
      </StreamCardFooter>
    </StreamCard>
  );
}

const QR_PLATFORM_META: Record<
  ConnectorQrSnippetCard["platform"],
  { name: string; logo: string; scanHint: string; showOpenBrowser: boolean }
> = {
  wechat: {
    name: "微信",
    logo: wechatLogoUrl,
    scanHint: "请打开手机微信扫一扫并点击确认",
    showOpenBrowser: false,
  },
  feishu: {
    name: "飞书",
    logo: feishuLogoUrl,
    scanHint: "请打开手机飞书 / Lark 扫码确认",
    showOpenBrowser: true,
  },
  dingtalk: {
    name: "钉钉",
    logo: dingtalkLogoUrl,
    scanHint: "请打开手机钉钉扫码确认",
    showOpenBrowser: true,
  },
};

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
  platform?: "feishu" | "dingtalk" | "wechat";
  verificationUri?: string;
  userCode?: string;
  intervalSeconds?: number;
  expiresInSeconds?: number;
  guidance?: {
    message?: string;
    authConsoleUrl?: string;
  };
}

function ConnectorQrCardView({
  card,
  onOpenLink,
}: {
  card: ConnectorQrSnippetCard;
  onOpenLink(href: string): void;
}) {
  const { agents } = useKeylineMarkdownWorkspace();
  const resolvedAgent = card.agentId ? resolveAgentRef(agents, card.agentId) : undefined;
  const targetAgentId = resolvedAgent?.id ?? card.agentId;
  const targetAgentName = resolvedAgent?.name ?? card.agentName;
  const isFeishuUserOAuth = card.flow === "feishu_user_oauth";
  const meta = QR_PLATFORM_META[card.platform];
  const platformName = card.platform === "feishu" && card.feishuRegion === "lark" ? "Lark" : meta.name;
  const defaultHint = isFeishuUserOAuth
    ? `请使用手机${platformName}扫码确认个人文档权限`
    : meta.scanHint;

  const [sessionId, setSessionId] = useState(card.sessionId);
  const [verificationUri, setVerificationUri] = useState(card.verificationUri);
  const [userCode, setUserCode] = useState(card.userCode);
  const [phase, setPhase] = useState<QrCardPhase>(card.sessionId ? "waiting" : "waiting");
  const [statusMessage, setStatusMessage] = useState<string>(defaultHint);
  const [connectedLabel, setConnectedLabel] = useState<string | undefined>(undefined);
  const [fallbackConsoleUrl, setFallbackConsoleUrl] = useState<string | undefined>(undefined);
  const [regenerating, setRegenerating] = useState(false);
  const pollRunRef = useRef(0);

  useEffect(() => {
    setSessionId(card.sessionId);
    setVerificationUri(card.verificationUri);
    setUserCode(card.userCode);
    setPhase("waiting");
    setStatusMessage(defaultHint);
    setConnectedLabel(undefined);
    setFallbackConsoleUrl(undefined);
  }, [card.sessionId, card.verificationUri, card.userCode, defaultHint]);

  const qrImageUrl = useMemo(() => {
    try {
      return encodeQrDataUrl(verificationUri);
    } catch {
      return "";
    }
  }, [verificationUri]);

  useEffect(() => {
    if (!sessionId || (!isFeishuUserOAuth && !targetAgentId)) return;
    const runToken = ++pollRunRef.current;
    let cancelled = false;

    const sleep = (ms: number) => new Promise<void>((resolve) => {
      window.setTimeout(resolve, ms);
    });

    const loop = async () => {
      let delayMs = card.platform === "wechat" ? 400 : 1800;
      while (!cancelled && pollRunRef.current === runToken) {
        try {
          const res = await invoke<QrCardPollResponse>("agent_workspace_rpc", isFeishuUserOAuth
            ? {
                method: "feishu_oauth_poll",
                args: { sessionId },
              }
            : {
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
            if (isFeishuUserOAuth) {
              const scopeCount = Array.isArray(res.scopes) ? res.scopes.length : 0;
              setConnectedLabel(`${platformName}个人文档权限已授权`);
              setStatusMessage(
                scopeCount > 0
                  ? `已完成授权（${scopeCount} 项权限，复用现有机器人 ${res.appId ?? ""}），可回到对话继续读取飞书文档`
                  : "已完成个人身份授权，可回到对话继续读取飞书文档",
              );
            } else {
              const epLabel = res.record?.endpoint?.externalActorName || res.record?.endpoint?.label;
              setConnectedLabel(epLabel);
              setStatusMessage(epLabel ? `已完成授权并启动连接（${epLabel}）` : "已完成扫码授权并启动连接");
            }
            return;
          }
          if (res.status === "expired") {
            setPhase("expired");
            setStatusMessage(res.error || "二维码已过期，请重新生成");
            return;
          }
          if (res.status === "denied") {
            setPhase("denied");
            setStatusMessage(res.error || "已取消授权");
            return;
          }
          if (res.status === "failed") {
            setPhase("failed");
            setStatusMessage(res.error || "授权失败，请重试");
            return;
          }
          if (res.scanned) {
            setPhase("scanned");
            setStatusMessage(`已扫码，请在手机${platformName}上点击确认…`);
            delayMs = 800;
          } else {
            setPhase("waiting");
            setStatusMessage(defaultHint);
            delayMs = card.platform === "wechat"
              ? 1000
              : Math.max(2500, (res.intervalSeconds ?? 4) * 1000);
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
  }, [sessionId, targetAgentId, isFeishuUserOAuth, card.platform, card.label, defaultHint, platformName]);

  const handleRegenerate = useCallback(async () => {
    setRegenerating(true);
    try {
      const res = await invoke<QrCardBeginResponse>("agent_workspace_rpc", isFeishuUserOAuth
        ? {
            method: "feishu_oauth_begin",
            args: {
              ...(card.endpointId ? { endpointId: card.endpointId } : {}),
              ...(targetAgentId ? { agentId: targetAgentId } : {}),
              ...(card.scopes?.length ? { scopes: card.scopes } : {}),
            },
          }
        : {
            method: "connector_qr_begin",
            args: {
              platform: card.platform,
              ...(card.platform === "feishu" ? { feishuRegion: card.feishuRegion ?? "feishu" } : {}),
            },
          });
      if (res.ok === false || !res.sessionId || !res.verificationUri) {
        setPhase("failed");
        setStatusMessage(res.guidance?.message || "无法重新生成授权二维码，请检查飞书应用权限");
        setFallbackConsoleUrl(res.guidance?.authConsoleUrl);
        return;
      }
      setSessionId(res.sessionId);
      setVerificationUri(res.verificationUri);
      setUserCode(res.userCode);
      setPhase("waiting");
      setStatusMessage(defaultHint);
      setConnectedLabel(undefined);
      setFallbackConsoleUrl(undefined);
    } catch (err) {
      setPhase("failed");
      setStatusMessage(err instanceof Error ? err.message : "重新生成二维码失败");
    } finally {
      setRegenerating(false);
    }
  }, [isFeishuUserOAuth, card.endpointId, card.scopes, card.platform, card.feishuRegion, targetAgentId, defaultHint]);

  const statusPill = phase === "success"
    ? { label: isFeishuUserOAuth ? "已授权" : "已连接", tone: "ready" as const }
    : phase === "scanned"
      ? { label: "待确认", tone: "busy" as const }
      : phase === "expired" || phase === "denied" || phase === "failed"
        ? { label: phase === "expired" ? "已过期" : "未完成", tone: "warn" as const }
        : { label: "等待扫码", tone: "busy" as const };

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
            <img src={meta.logo} alt={platformName} />
          </div>
        )}
        title={card.title || `扫码接入${platformName}`}
        badge={<StreamCardPill tone={statusPill.tone}>{statusPill.label}</StreamCardPill>}
        subtitle={targetAgentName ? `绑定伙伴：${targetAgentName}` : undefined}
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
            <strong>{connectedLabel || `${platformName}已接入`}</strong>
            <span>{statusMessage}</span>
          </div>
        </div>
      ) : (
        <div className="agent-snippet-qr-body">
          <div className={`agent-snippet-qr-frame ${isTerminalError ? "is-dimmed" : ""}`}>
            {qrImageUrl ? (
              <img
                src={qrImageUrl}
                alt={`${platformName}授权二维码`}
                className="agent-snippet-qr-img"
              />
            ) : (
              <div className="agent-snippet-qr-fallback">二维码加载失败</div>
            )}
            {isTerminalError && (
              <div className="agent-snippet-qr-overlay">
                <StreamCardAction
                  tone="primary"
                  disabled={regenerating}
                  onClick={() => void handleRegenerate()}
                >
                  {regenerating ? "生成中…" : "重新生成二维码"}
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
                授权码：<code>{userCode}</code>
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
            <span>查看连接配置</span>
            <span aria-hidden="true">→</span>
          </StreamCardAction>
        )}
        {phase !== "success" && (
          <StreamCardAction
            tone={isTerminalError ? "primary" : "secondary"}
            disabled={regenerating}
            onClick={() => void handleRegenerate()}
          >
            {regenerating ? "生成中…" : "刷新二维码"}
          </StreamCardAction>
        )}
        {phase !== "success" && fallbackConsoleUrl && (
          <StreamCardAction
            tone="primary"
            onClick={() => onOpenLink(fallbackConsoleUrl)}
          >
            <span>前往飞书后台开通权限</span>
            <span aria-hidden="true">↗</span>
          </StreamCardAction>
        )}
        {phase !== "success" && meta.showOpenBrowser && (
          <StreamCardAction
            tone="secondary"
            onClick={() => onOpenLink(verificationUri)}
          >
            <span>在浏览器中打开</span>
            <span aria-hidden="true">↗</span>
          </StreamCardAction>
        )}
        {targetAgentId && phase !== "success" && (
          <StreamCardAction
            tone="secondary"
            onClick={() => onOpenLink(buildPartnerHref(targetAgentId, "config"))}
          >
            伙伴配置
          </StreamCardAction>
        )}
      </StreamCardFooter>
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
