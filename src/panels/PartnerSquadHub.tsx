import { useMemo, useState } from "react";
import type {
  AgentProfile,
  Channel,
  LiveRunSummary,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import { ExternalPlatformIcon } from "./workspace-window-helpers";
import { PartnerAvatar } from "./PartnerAvatar";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { readAgentReasoningEffort } from "../../packages/agent/reasoning-effort.ts";
import { formatExternalChannelBadge } from "../shared/external-message-origin";
import { resolvePartnerRowLiveStatus } from "./partner-sidebar-status";

export function isChiefPartner(agent: AgentProfile, allActive: readonly AgentProfile[]): boolean {
  if (agent.isSecretary) return true;
  if (allActive.some((a) => a.isSecretary)) return false;
  if (agent.id === "agent:coordinator" || agent.id === "agent:general") return true;
  return allActive[0]?.id === agent.id;
}

function safetyBadgeLabel(mode: AgentProfile["executionSafetyMode"], tr: (zh: string, en: string) => string): string {
  switch (mode) {
    case "readonly": return tr("只读顾问", "Read-only");
    case "workspace_write": return tr("工作区可写", "Workspace write");
    case "approve_high_risk": return tr("高风险确认", "Approve high-risk");
    case "full_auto": return tr("全权工程", "Full auto");
    default: return tr("日常主力", "Auto-approve");
  }
}

export function PartnerSquadHub({
  agents,
  providersById,
  externalChannels,
  liveRuns,
  activeRunCountByAgent,
  pendingApprovalsByChannel,
  legacyChatCount,
  onStartTaskWithAgent,
  onEditPartner,
  onOpenPartnerMemory,
  onCreatePartner,
  onDiscoverMarketplace,
  onOpenExternalChannel,
  onPromoteExternalToTask,
  onMigrateLegacyChats,
}: {
  agents: readonly AgentProfile[];
  providersById: ReadonlyMap<string, RuntimeProviderRecord>;
  externalChannels: readonly Channel[];
  liveRuns: readonly LiveRunSummary[];
  activeRunCountByAgent: Record<string, number>;
  pendingApprovalsByChannel: ReadonlyMap<string, number>;
  legacyChatCount: number;
  onStartTaskWithAgent: (agent: AgentProfile) => void;
  onEditPartner: (agent: AgentProfile) => void;
  onOpenPartnerMemory: (agent: AgentProfile) => void;
  onCreatePartner: () => void;
  onDiscoverMarketplace: () => void;
  onOpenExternalChannel: (ch: Channel) => void;
  onPromoteExternalToTask: (ch: Channel) => void;
  onMigrateLegacyChats: () => Promise<{ migratedCount: number; archivedEmptyCount: number } | void>;
}) {
  const { tr } = useI18n();
  const [migrating, setMigrating] = useState(false);
  const [migrateDoneMsg, setMigrateDoneMsg] = useState<string | null>(null);

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const chief = useMemo(
    () => activeAgents.find((a) => isChiefPartner(a, activeAgents)) ?? activeAgents[0],
    [activeAgents],
  );
  const specialists = useMemo(
    () => activeAgents.filter((a) => a.id !== chief?.id),
    [activeAgents, chief],
  );

  const unusedAvailableEngine = useMemo(() => {
    if (activeAgents.length !== 1 || !chief) return undefined;
    for (const p of providersById.values()) {
      if (p.available && p.id !== chief.runtimeProviderId && p.id !== "builtin:keyline") {
        return p;
      }
    }
    return undefined;
  }, [activeAgents.length, chief, providersById]);

  const handleMigrate = async () => {
    if (migrating) return;
    setMigrating(true);
    try {
      const res = await onMigrateLegacyChats();
      if (res) {
        setMigrateDoneMsg(
          tr("已无损归档 {n} 条历史对话至任务归档，原消息全部保留。", "Archived {n} legacy chats into task history.", { n: res.migratedCount }),
        );
      }
    } finally {
      setMigrating(false);
    }
  };

  return (
    <div className="kl-squad-hub">
      <header className="kl-squad-hub-head">
        <div>
          <h1>{tr("伙伴与外部通道", "Partners & Channels")}</h1>
          <p>{tr("首席搭档统一接单统筹；专精伙伴独享引擎、安全边界与跨项目领域品味。所有工作在「任务」台推进交付。", "Your Chief-of-Staff handles daily intake; Specialists bring dedicated engines, sandboxes, and cross-project craft. All work ships in Tasks.")}</p>
        </div>
        <div className="kl-squad-hub-actions">
          <button type="button" className="kl-squad-btn-secondary" onClick={onDiscoverMarketplace}>
            {tr("去广场发现", "Discover")}
          </button>
          <button type="button" className="kl-squad-btn-primary" onClick={onCreatePartner}>
            {tr("+ 添加专精伙伴", "+ Add Specialist")}
          </button>
        </div>
      </header>

      {(legacyChatCount > 0 || migrateDoneMsg) && (
        <div className="kl-squad-migrate-banner">
          {migrateDoneMsg ? (
            <span>{migrateDoneMsg}</span>
          ) : (
            <>
              <span>
                {tr(
                  "检测到 {count} 条旧伙伴私聊 / 独立对话记录。可一键无损归档为历史任务，不污染活跃待办。",
                  "{count} legacy partner/standalone chats found. Archive them losslessly into closed task history without cluttering active tasks.",
                  { count: legacyChatCount },
                )}
              </span>
              <button type="button" className="kl-squad-btn-secondary" disabled={migrating} onClick={() => void handleMigrate()}>
                {migrating ? tr("归档中…", "Archiving…") : tr("一键无损归档", "Archive to Task History")}
              </button>
            </>
          )}
        </div>
      )}

      {chief && (() => {
        const prov = providersById.get(chief.runtimeProviderId);
        const effort = readAgentReasoningEffort(chief);
        const live = resolvePartnerRowLiveStatus({
          agentId: chief.id,
          liveRuns,
          activeAsyncCommands: [],
          fallbackActiveCount: activeRunCountByAgent[chief.id] ?? 0,
          pendingApprovalCount: 0,
        });
        return (
          <section className="kl-chief-hero" data-busy={live.isBusy || undefined}>
            <div className="kl-chief-hero-left">
              <PartnerAvatar
                agent={chief}
                size="lg"
                animated={live.isBusy}
                scene={live.avatarScene}
                dotState={live.isBusy ? "busy" : prov?.available ? "ready" : "offline"}
              />
              <div className="kl-chief-hero-copy">
                <div className="kl-chief-title-row">
                  <h2>{chief.name}</h2>
                  <span className="kl-chief-badge">{tr("首席搭档 · 默认入口", "Chief of Staff · Default")}</span>
                  {live.isBusy && <span className="kl-squad-live-pill">{live.badgeLabel || tr("推进中", "Working")}</span>}
                </div>
                <p className="kl-chief-desc">
                  {chief.description || tr("全局视野、轻日常秒办、语义归属项目与专精小队统筹。", "Global context, fast daily handling, project routing, and squad orchestration.")}
                </p>
                <div className="kl-squad-meta-pills">
                  {prov && (
                    <span className="kl-squad-pill">
                      <RuntimeEngineIcon provider={prov} size={13} />
                      <span>{prov.name}{effort ? ` · ${effort}` : ""}</span>
                    </span>
                  )}
                  <span className="kl-squad-pill">{safetyBadgeLabel(chief.executionSafetyMode, tr)}</span>
                  <span className="kl-squad-pill">
                    {tr("{count} 位专精协防", "{count} specialists ready", { count: specialists.length })}
                  </span>
                </div>
              </div>
            </div>
            <div className="kl-chief-hero-actions">
              <button type="button" className="kl-squad-btn-primary" onClick={() => onStartTaskWithAgent(chief)}>
                {tr("发起新任务", "New Task")}
              </button>
              <button type="button" className="kl-squad-btn-secondary" onClick={() => onOpenPartnerMemory(chief)}>
                {tr("全局记忆", "Memory")}
              </button>
              <button type="button" className="kl-squad-btn-secondary" onClick={() => onEditPartner(chief)}>
                {tr("配置", "Configure")}
              </button>
            </div>
          </section>
        );
      })()}

      <section className="kl-squad-section">
        <div className="kl-squad-section-head">
          <h3>{tr("专精小队 ({count})", "Specialist Squad ({count})", { count: specialists.length })}</h3>
          <span>{tr("与项目正交协作：按任务性质自动或 @直连调用不同引擎与专业品味", "Orthogonal to projects: combine distinct engines, sandboxes & domain craft")}</span>
        </div>
        {specialists.length === 0 ? (
          <div className="kl-squad-empty-card">
            <p>
              {unusedAvailableEngine
                ? tr(
                    "检测到本机已安装「{engine}」。可添一位绑「{engine}」的专精伙伴，用于跨引擎独立复核或专长分工。",
                    "Detected {engine} on this Mac. Add a specialist bound to {engine} for cross-engine verification or domain craft.",
                    { engine: unusedAvailableEngine.name },
                  )
                : tr(
                    "当前由首席搭档独立负责全部任务。需要不同引擎、独立安全沙盒或飞书值守时，随时添加专精伙伴。",
                    "Your Chief-of-Staff handles everything for now. Add specialists whenever you want another engine, sandbox, or external channel bot.",
                  )}
            </p>
            <button type="button" className="kl-squad-btn-secondary" onClick={onCreatePartner}>
              {tr("+ 创建第一位专精伙伴", "+ Create First Specialist")}
            </button>
          </div>
        ) : (
          <div className="kl-squad-grid">
            {specialists.map((ag) => {
              const prov = providersById.get(ag.runtimeProviderId);
              const effort = readAgentReasoningEffort(ag);
              const live = resolvePartnerRowLiveStatus({
                agentId: ag.id,
                liveRuns,
                activeAsyncCommands: [],
                fallbackActiveCount: activeRunCountByAgent[ag.id] ?? 0,
                pendingApprovalCount: 0,
              });
              const boundExts = externalChannels.filter((c) => c.primaryAgentId === ag.id);
              return (
                <article key={ag.id} className="kl-specialist-card" data-busy={live.isBusy || undefined}>
                  <div className="kl-specialist-card-top">
                    <PartnerAvatar
                      agent={ag}
                      size="md"
                      animated={live.isBusy}
                      scene={live.avatarScene}
                      dotState={live.isBusy ? "busy" : prov?.available ? "ready" : "offline"}
                    />
                    <div className="kl-specialist-copy">
                      <div className="kl-specialist-name-row">
                        <strong>{ag.name}</strong>
                        {live.isBusy && <span className="kl-squad-live-pill">{live.badgeLabel || tr("推进中", "Working")}</span>}
                      </div>
                      <p>{ag.description || ag.roleTitle || tr("专精伙伴", "Specialist")}</p>
                    </div>
                  </div>
                  <div className="kl-squad-meta-pills">
                    {prov && (
                      <span className="kl-squad-pill">
                        <RuntimeEngineIcon provider={prov} size={12} />
                        <span>{prov.name}{effort ? ` · ${effort}` : ""}</span>
                      </span>
                    )}
                    <span className="kl-squad-pill">{safetyBadgeLabel(ag.executionSafetyMode, tr)}</span>
                    {boundExts.length > 0 && (
                      <span className="kl-squad-pill">
                        {tr("外部通道 {n}", "{n} channels", { n: boundExts.length })}
                      </span>
                    )}
                  </div>
                  <div className="kl-specialist-card-actions">
                    <button type="button" className="kl-squad-btn-primary" onClick={() => onStartTaskWithAgent(ag)}>
                      {tr("用 TA 发任务", "Start Task")}
                    </button>
                    <button type="button" className="kl-squad-btn-ghost" onClick={() => onOpenPartnerMemory(ag)}>
                      {tr("跨项目经验", "Craft Memory")}
                    </button>
                    <button type="button" className="kl-squad-btn-ghost" onClick={() => onEditPartner(ag)}>
                      {tr("配置", "Settings")}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="kl-squad-section">
        <div className="kl-squad-section-head">
          <h3>{tr("外部消息通道 ({count})", "External Messaging Channels ({count})", { count: externalChannels.length })}</h3>
          <span>{tr("飞书 / 微信 / 企微 / 钉钉独立隔离值守，重要事项一键转入任务台", "Feishu / WeChat / WeCom / DingTalk isolated channels, promote to Tasks in one click")}</span>
        </div>
        {externalChannels.length === 0 ? (
          <div className="kl-squad-empty-card">
            <p>{tr("尚未接入外部群聊或私聊通道。可在任一伙伴配置中的「外部连接」接入飞书、微信或企微。", "No external channels connected yet. Connect Feishu, WeChat, or WeCom inside any partner's settings.")}</p>
          </div>
        ) : (
          <div className="kl-ext-channel-list">
            {externalChannels.map((ch) => {
              const info = formatExternalChannelBadge(ch);
              const boundAgent = ch.primaryAgentId ? activeAgents.find((a) => a.id === ch.primaryAgentId) : undefined;
              const pending = pendingApprovalsByChannel.get(ch.id) ?? 0;
              return (
                <div key={ch.id} className="kl-ext-channel-row">
                  <button type="button" className="kl-ext-channel-main" onClick={() => onOpenExternalChannel(ch)}>
                    <ExternalPlatformIcon platformKey={info.platformKey} scopeKind={info.scopeKind} size={18} />
                    <span className="kl-ext-channel-copy">
                      <strong>{info.cleanTitle}</strong>
                      <small>
                        {info.channelScopeLabel}
                        {boundAgent ? ` · ${tr("值守：{name}", "Bot: {name}", { name: boundAgent.name })}` : ""}
                      </small>
                    </span>
                    {pending > 0 && <span className="kl-squad-warn-pill">{tr("{n} 待批", "{n} pending", { n: pending })}</span>}
                  </button>
                  <button type="button" className="kl-squad-btn-ghost" onClick={() => onPromoteExternalToTask(ch)}>
                    {tr("转为任务", "Promote to Task")}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
