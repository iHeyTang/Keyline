import { useMemo, useState } from "react";
import type {
  AgentProfile,
  Channel,
  ExternalChannelLink,
  LiveRunSummary,
  RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import {
  findChiefOfStaffAgent,
  isChiefOfStaffAgent,
} from "../shared/partner-squad";
import { ExternalPlatformIcon } from "./workspace-window-helpers";
import { PartnerAvatar } from "./PartnerAvatar";
import { RuntimeEngineIcon } from "./RuntimeEngineIcon";
import { readAgentReasoningEffort } from "../../packages/agent/reasoning-effort.ts";
import { formatExternalChannelBadge } from "../shared/external-message-origin";
import { resolvePartnerRowLiveStatus } from "./partner-sidebar-status";

export function isChiefPartner(
  agent: AgentProfile,
  allActive: readonly AgentProfile[],
  secretaryAgentId?: string,
): boolean {
  const chief = findChiefOfStaffAgent(allActive, secretaryAgentId);
  if (chief) return chief.id === agent.id;
  return isChiefOfStaffAgent(agent, secretaryAgentId);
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

function errorMessageText(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    const msg = (err as { message: string }).message.trim();
    if (msg) return msg;
  }
  return fallback;
}

export function PartnerSquadHub({
  agents,
  secretaryAgentId,
  providersById,
  externalChannels,
  externalChannelLinksByChannel,
  liveRuns,
  activeRunCountByAgent,
  pendingApprovalsByChannel,
  legacyChatCount,
  onStartTaskWithAgent,
  onEditPartner,
  onOpenPartnerMemory,
  onSetChiefPartner,
  onCreatePartner,
  onDiscoverMarketplace,
  onOpenExternalChannel,
  onPromoteExternalToTask,
  onMigrateLegacyChats,
}: {
  agents: readonly AgentProfile[];
  secretaryAgentId?: string;
  providersById: ReadonlyMap<string, RuntimeProviderRecord>;
  externalChannels: readonly Channel[];
  externalChannelLinksByChannel?: ReadonlyMap<string, ExternalChannelLink>;
  liveRuns: readonly LiveRunSummary[];
  activeRunCountByAgent: Record<string, number>;
  pendingApprovalsByChannel: ReadonlyMap<string, number>;
  legacyChatCount: number;
  onStartTaskWithAgent: (agent: AgentProfile) => void;
  onEditPartner: (agent: AgentProfile) => void;
  onOpenPartnerMemory: (agent: AgentProfile) => void;
  onSetChiefPartner?: (agent: AgentProfile) => Promise<void> | void;
  onCreatePartner: () => void;
  onDiscoverMarketplace: () => void;
  onOpenExternalChannel: (ch: Channel) => void;
  onPromoteExternalToTask: (ch: Channel) => void;
  onMigrateLegacyChats: () => Promise<{ migratedCount: number; archivedEmptyCount: number } | void>;
}) {
  const { tr } = useI18n();
  const [migrating, setMigrating] = useState(false);
  const [migrateDoneMsg, setMigrateDoneMsg] = useState<string | null>(null);
  const [migrateError, setMigrateError] = useState<string | null>(null);
  const [settingChiefId, setSettingChiefId] = useState<string | null>(null);
  const [chiefError, setChiefError] = useState<string | null>(null);

  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const chief = useMemo(
    () => findChiefOfStaffAgent(activeAgents, secretaryAgentId),
    [activeAgents, secretaryAgentId],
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
    setMigrateError(null);
    try {
      const res = await onMigrateLegacyChats();
      if (res) {
        const { migratedCount = 0, archivedEmptyCount = 0 } = res;
        if (migratedCount > 0 && archivedEmptyCount > 0) {
          setMigrateDoneMsg(
            tr(
              "已无损归档 {migrated} 条历史对话至任务归档，并清理 {empty} 条空白会话，原消息全部保留。",
              "Archived {migrated} legacy chats into task history and cleaned up {empty} empty chats.",
              { migrated: migratedCount, empty: archivedEmptyCount },
            ),
          );
        } else if (migratedCount > 0) {
          setMigrateDoneMsg(
            tr(
              "已无损归档 {n} 条历史对话至任务归档，原消息全部保留。",
              "Archived {n} legacy chats into task history.",
              { n: migratedCount },
            ),
          );
        } else if (archivedEmptyCount > 0) {
          setMigrateDoneMsg(
            tr(
              "已清理 {n} 条空白历史会话。",
              "Cleaned up {n} empty legacy chats.",
              { n: archivedEmptyCount },
            ),
          );
        } else {
          setMigrateDoneMsg(
            tr("没有需要归档的历史对话。", "No legacy chats needed archiving."),
          );
        }
      }
    } catch (err) {
      setMigrateError(
        errorMessageText(err, tr("归档历史对话失败，请稍后重试。", "Failed to archive legacy chats. Please try again.")),
      );
    } finally {
      setMigrating(false);
    }
  };

  const handleSetChief = async (agent: AgentProfile) => {
    if (!onSetChiefPartner || settingChiefId) return;
    setSettingChiefId(agent.id);
    setChiefError(null);
    try {
      await onSetChiefPartner(agent);
    } catch (err) {
      setChiefError(
        errorMessageText(err, tr("设为首席搭档失败，请稍后重试。", "Failed to set Chief of Staff. Please try again.")),
      );
    } finally {
      setSettingChiefId(null);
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

      {(legacyChatCount > 0 || migrateDoneMsg || migrateError) && (
        <div
          className="kl-squad-migrate-banner"
          data-tone={migrateError ? "error" : undefined}
          role={migrateError ? "alert" : "status"}
        >
          {migrateError ? (
            <>
              <span>{migrateError}</span>
              <span className="kl-squad-banner-actions">
                {legacyChatCount > 0 && (
                  <button
                    type="button"
                    className="kl-squad-btn-secondary"
                    disabled={migrating}
                    onClick={() => void handleMigrate()}
                  >
                    {migrating ? tr("重试中…", "Retrying…") : tr("重试", "Retry")}
                  </button>
                )}
                <button
                  type="button"
                  className="kl-squad-migrate-dismiss"
                  aria-label={tr("关闭提示", "Dismiss")}
                  onClick={() => setMigrateError(null)}
                >
                  ×
                </button>
              </span>
            </>
          ) : migrateDoneMsg ? (
            <>
              <span>{migrateDoneMsg}</span>
              <button
                type="button"
                className="kl-squad-migrate-dismiss"
                aria-label={tr("关闭提示", "Dismiss")}
                onClick={() => setMigrateDoneMsg(null)}
              >
                ×
              </button>
            </>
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

      {chiefError && (
        <div className="kl-squad-migrate-banner" data-tone="error" role="alert">
          <span>{chiefError}</span>
          <button
            type="button"
            className="kl-squad-migrate-dismiss"
            aria-label={tr("关闭提示", "Dismiss")}
            onClick={() => setChiefError(null)}
          >
            ×
          </button>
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
              const isSettingThis = settingChiefId === ag.id;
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
                    {onSetChiefPartner && (
                      <button
                        type="button"
                        className="kl-squad-btn-ghost"
                        disabled={Boolean(settingChiefId) || prov?.available === false}
                        title={prov?.available === false
                          ? tr("该伙伴绑定引擎当前不可用", "This partner's runtime engine is currently unavailable")
                          : tr("设为默认统筹的首席搭档", "Promote as default Chief of Staff")}
                        onClick={() => void handleSetChief(ag)}
                      >
                        {isSettingThis ? tr("设置中…", "Setting…") : tr("设为首席搭档", "Set as Chief")}
                      </button>
                    )}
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
              const link = externalChannelLinksByChannel?.get(ch.id);
              const info = formatExternalChannelBadge(ch, link);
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
