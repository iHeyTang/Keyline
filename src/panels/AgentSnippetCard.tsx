import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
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

      {card.reason && <p className="agent-snippet-summary">{card.reason}</p>}
      <p className={card.reason ? "agent-snippet-prefill" : "agent-snippet-summary"} title={card.text}>
        {card.text}
      </p>

      <div className="agent-snippet-actions">
        <button
          type="button"
          className="agent-snippet-btn"
          data-tone="primary"
          onClick={() => onOpenLink(`keyline://schedule/new?${params.toString()}`)}
        >
          <span>{card.actionLabel || "设为定时任务"}</span>
          <span aria-hidden="true">→</span>
        </button>
        <button
          type="button"
          className="agent-snippet-btn"
          data-tone="ghost"
          onClick={() => setDismissed(true)}
        >
          暂不需要
        </button>
      </div>
    </div>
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
    <div className="agent-snippet-card" data-snippet="playbook">
      <div className="agent-snippet-head">
        <div className="agent-snippet-title-col">
          <div className="agent-snippet-title-row">
            <span className="agent-snippet-title">{card.title}</span>
            <span className="agent-snippet-pill" data-tone={savedAction ? "ready" : "busy"}>
              {savedAction ? "已存为常用流程" : "建议固化流程"}
            </span>
          </div>
          <span className="agent-snippet-subtitle">
            {effectiveSlug ? `快捷指令 /${effectiveSlug}` : "可随时一键复用"}
            {target ? ` · ${target.name}` : ""}
          </span>
        </div>
      </div>

      {effectiveReason && <p className="agent-snippet-summary">{effectiveReason}</p>}
      <p className="agent-snippet-prefill" title={card.prompt}>
        模板：{card.prompt}
      </p>

      {saveError && <p className="agent-snippet-error">{saveError}</p>}

      {savedAction ? (
        <div className="agent-snippet-actions">
          <span className="agent-snippet-done-note">
            ✓ 已保存，以后在输入框敲 <code>/{savedAction.slashSlug || effectiveSlug}</code> 就能直接调用
          </span>
        </div>
      ) : (
        <div className="agent-snippet-actions">
          <button
            type="button"
            className="agent-snippet-btn"
            data-tone="primary"
            disabled={saving}
            onClick={() => { void handleQuickSave(); }}
          >
            <span>{saving ? "保存中…" : (card.actionLabel || "一键存为常用流程")}</span>
          </button>
          <button
            type="button"
            className="agent-snippet-btn"
            data-tone="secondary"
            disabled={saving}
            onClick={() => onOpenLink(`keyline://playbook/new?${editParams.toString()}`)}
          >
            调整后再存
          </button>
          <button
            type="button"
            className="agent-snippet-btn"
            data-tone="ghost"
            disabled={saving}
            onClick={() => setDismissed(true)}
          >
            暂不需要
          </button>
        </div>
      )}
    </div>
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
    <div className="agent-snippet-card" data-snippet="micro_tool">
      <div className="agent-snippet-head">
        <div className="agent-snippet-title-col">
          <div className="agent-snippet-title-row">
            <span className="agent-snippet-title">{card.title}</span>
            <span className="agent-snippet-pill" data-tone="busy">建议做成小工具</span>
          </div>
          {target && <span className="agent-snippet-subtitle">由 {target.name} 帮你封装</span>}
        </div>
      </div>

      {effectiveReason && <p className="agent-snippet-summary">{effectiveReason}</p>}
      {card.brief && card.brief !== effectiveReason && (
        <p className="agent-snippet-prefill" title={card.brief}>
          能力：{card.brief}
        </p>
      )}

      <div className="agent-snippet-actions">
        <button
          type="button"
          className="agent-snippet-btn"
          data-tone="primary"
          onClick={() => onOpenLink(`keyline://tool/new?${params.toString()}`)}
        >
          <span>{card.actionLabel || "帮我做成小工具"}</span>
          <span aria-hidden="true">→</span>
        </button>
        <button
          type="button"
          className="agent-snippet-btn"
          data-tone="ghost"
          onClick={() => setDismissed(true)}
        >
          暂不需要
        </button>
      </div>
    </div>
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
  record?: {
    endpoint?: {
      label?: string;
      externalActorName?: string;
    };
  };
}

interface QrCardBeginResponse {
  sessionId: string;
  platform: "feishu" | "dingtalk" | "wechat";
  verificationUri: string;
  userCode?: string;
  intervalSeconds: number;
  expiresInSeconds: number;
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
  const meta = QR_PLATFORM_META[card.platform];
  const platformName = card.platform === "feishu" && card.feishuRegion === "lark" ? "Lark" : meta.name;

  const [sessionId, setSessionId] = useState(card.sessionId);
  const [verificationUri, setVerificationUri] = useState(card.verificationUri);
  const [userCode, setUserCode] = useState(card.userCode);
  const [phase, setPhase] = useState<QrCardPhase>(card.sessionId ? "waiting" : "waiting");
  const [statusMessage, setStatusMessage] = useState<string>(meta.scanHint);
  const [connectedLabel, setConnectedLabel] = useState<string | undefined>(undefined);
  const [regenerating, setRegenerating] = useState(false);
  const pollRunRef = useRef(0);

  useEffect(() => {
    setSessionId(card.sessionId);
    setVerificationUri(card.verificationUri);
    setUserCode(card.userCode);
    setPhase("waiting");
    setStatusMessage(meta.scanHint);
    setConnectedLabel(undefined);
  }, [card.sessionId, card.verificationUri, card.userCode, meta.scanHint]);

  const qrImageUrl = useMemo(() => {
    try {
      return encodeQrDataUrl(verificationUri);
    } catch {
      return "";
    }
  }, [verificationUri]);

  useEffect(() => {
    if (!sessionId || !targetAgentId) return;
    const runToken = ++pollRunRef.current;
    let cancelled = false;

    const sleep = (ms: number) => new Promise<void>((resolve) => {
      window.setTimeout(resolve, ms);
    });

    const loop = async () => {
      let delayMs = card.platform === "wechat" ? 400 : 1800;
      while (!cancelled && pollRunRef.current === runToken) {
        try {
          const res = await invoke<QrCardPollResponse>("agent_workspace_rpc", {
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
            const epLabel = res.record?.endpoint?.externalActorName || res.record?.endpoint?.label;
            setConnectedLabel(epLabel);
            setStatusMessage(epLabel ? `已完成授权并启动连接（${epLabel}）` : "已完成扫码授权并启动连接");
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
            setStatusMessage(meta.scanHint);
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
  }, [sessionId, targetAgentId, card.platform, card.label, meta.scanHint, platformName]);

  const handleRegenerate = useCallback(async () => {
    setRegenerating(true);
    try {
      const res = await invoke<QrCardBeginResponse>("agent_workspace_rpc", {
        method: "connector_qr_begin",
        args: {
          platform: card.platform,
          ...(card.platform === "feishu" ? { feishuRegion: card.feishuRegion ?? "feishu" } : {}),
        },
      });
      setSessionId(res.sessionId);
      setVerificationUri(res.verificationUri);
      setUserCode(res.userCode);
      setPhase("waiting");
      setStatusMessage(meta.scanHint);
      setConnectedLabel(undefined);
    } catch (err) {
      setPhase("failed");
      setStatusMessage(err instanceof Error ? err.message : "重新生成二维码失败");
    } finally {
      setRegenerating(false);
    }
  }, [card.platform, card.feishuRegion, meta.scanHint]);

  const statusPill = phase === "success"
    ? { label: "已连接", tone: "ready" as const }
    : phase === "scanned"
      ? { label: "待确认", tone: "busy" as const }
      : phase === "expired" || phase === "denied" || phase === "failed"
        ? { label: phase === "expired" ? "已过期" : "未完成", tone: "warn" as const }
        : { label: "等待扫码", tone: "busy" as const };

  const isTerminalError = phase === "expired" || phase === "denied" || phase === "failed";

  return (
    <div className="agent-snippet-card agent-snippet-qr-card" data-snippet="connector_qr" data-platform={card.platform} data-phase={phase}>
      <div className="agent-snippet-head">
        <div className="agent-snippet-qr-logo">
          <img src={meta.logo} alt={platformName} />
        </div>
        <div className="agent-snippet-title-col">
          <div className="agent-snippet-title-row">
            <span className="agent-snippet-title">{card.title || `扫码接入${platformName}`}</span>
            <span className="agent-snippet-pill" data-tone={statusPill.tone}>
              {statusPill.label}
            </span>
          </div>
          {targetAgentName && (
            <span className="agent-snippet-subtitle">绑定伙伴：{targetAgentName}</span>
          )}
        </div>
      </div>

      {card.description && phase !== "success" && (
        <p className="agent-snippet-summary">{card.description}</p>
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
                <button
                  type="button"
                  className="agent-snippet-btn"
                  data-tone="primary"
                  disabled={regenerating}
                  onClick={() => void handleRegenerate()}
                >
                  {regenerating ? "生成中…" : "重新生成二维码"}
                </button>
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

      <div className="agent-snippet-actions">
        {phase === "success" && targetAgentId && (
          <button
            type="button"
            className="agent-snippet-btn"
            data-tone="primary"
            onClick={() => onOpenLink(buildPartnerHref(targetAgentId, "config"))}
          >
            <span>查看连接配置</span>
            <span aria-hidden="true">→</span>
          </button>
        )}
        {phase !== "success" && (
          <button
            type="button"
            className="agent-snippet-btn"
            data-tone={isTerminalError ? "primary" : "secondary"}
            disabled={regenerating}
            onClick={() => void handleRegenerate()}
          >
            {regenerating ? "生成中…" : "刷新二维码"}
          </button>
        )}
        {phase !== "success" && meta.showOpenBrowser && (
          <button
            type="button"
            className="agent-snippet-btn"
            data-tone="secondary"
            onClick={() => onOpenLink(verificationUri)}
          >
            <span>在浏览器中打开</span>
            <span aria-hidden="true">↗</span>
          </button>
        )}
        {targetAgentId && phase !== "success" && (
          <button
            type="button"
            className="agent-snippet-btn"
            data-tone="secondary"
            onClick={() => onOpenLink(buildPartnerHref(targetAgentId, "config"))}
          >
            伙伴配置
          </button>
        )}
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
}
