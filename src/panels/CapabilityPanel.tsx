import { matchesWebApp } from "../../packages/agent/plugins/capability-web.ts";
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Switch } from "../../packages/ui/index.js";
import type {
  CapabilityAccount, CapabilityIdentity, CapabilityPlugin, CapabilityReceipt, CapabilitySnapshot,
} from "../../packages/agent/plugins/capability-types.ts";
import { useNotice } from "../shared/FloatingNotice";
import { useI18n } from "../shared/i18n";
import { PluginIcon } from "../shared/PluginIcon";
import { ConnectorQrCardView } from "./AgentSnippetCard";
import type { ConnectorQrSnippetCard } from "./agent-snippets";
import { CapabilityFrame } from "./CapabilityFrame";
import { CapabilityForm } from "./CapabilityForm";
import { CapabilityGrants } from "./CapabilityGrants";
import { CapabilityResult } from "./CapabilityResult";
import { McpAccountControls } from "./McpAccountControls";
import { CapabilitySubscription, CapabilityEventFlow } from "./CapabilitySubscription";
import {
  accountSubscriptions, managedAccountPlugins, type ManagedAccount,
  capabilityCitation, capabilityStatusLabel, choiceAction, declaredViews, viewKey, safeCapabilityUrl, type ResourceChoice,
} from "./capability-model";
import { capabilities, type ConversationScope } from "./capability-rpc";
import "./capability-panel.css";

interface PanelProps extends ConversationScope {
  flowBinding?: import("../../packages/agent/protocol.ts").SignalPluginBinding;
  agentName: string;
  projectId?: string;
  projectName?: string;
  grantsOnly?: boolean;
  partnerSettings?: boolean;
  channelSetup?: ReactNode;
  channelLabel?: string;
  manage?: boolean;
  view?: {slug:string;id:string};
  onOpenSettings?: (page: "connections" | "plugins") => void;
  onReference?: (text: string) => void;
  onOpenTab?: (id: string) => void;
}

type Operation = (callback: () => Promise<void>) => void;

function useCapabilityState(props: PanelProps, enabled = true) {
  const { taskId, channelId, agentId } = props;
  const viewSlug = props.view?.slug, viewId = props.view?.id;
  const [snapshot, setSnapshot] = useState<CapabilitySnapshot>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const showNotice = useNotice();
  const latest = useRef(0);
  const lock = useRef(false);
  const load = useCallback(async () => {
    if (!enabled) return;
    const current = ++latest.current;
    try {
      const next = await capabilities.list({ taskId, channelId, agentId, includeLocalChannels:props.grantsOnly,
        includeIcons: props.manage || props.grantsOnly,
        ...(viewSlug && viewId ? {panel:{slug:viewSlug,id:viewId}} : {}) });
      if (current === latest.current) {
        setSnapshot(next);
        setError("");
      }
    } catch (failure) {
      if (current === latest.current) { setSnapshot(undefined); setError(String(failure)); }
    }
  }, [taskId, channelId, agentId, props.grantsOnly, props.manage, viewSlug, viewId, enabled]);

  useEffect(() => {
    if (!enabled) return;
    void load();
    const focus = () => { if (!lock.current) void load(); };
    window.addEventListener("focus", focus);
    return () => {
      latest.current++;
      window.removeEventListener("focus", focus);
    };
  }, [load, enabled]);

  const plugins = snapshot?.plugins.filter(p => props.flowBinding ? p.slug === props.flowBinding.slug : props.manage || props.grantsOnly ||
    (p.slug === props.view?.slug && p.resources.some(r => r.view?.id === props.view?.id))) ?? [];
  const authenticating = plugins.some(p => p.identities.some(i => i.pending));
  const working = snapshot?.receipts.some((r) => r.status === "running" || r.status === "pending");
  useEffect(() => {
    if ((props.manage || props.grantsOnly) && !authenticating) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && !lock.current) void load();
    }, authenticating ? 2000 : working ? 5000 : 20000);
    return () => window.clearInterval(timer);
  }, [load, authenticating, working, props.grantsOnly, props.manage]);

  const dismissError = () => {
    setError("");
    showNotice("");
  };

  const run: Operation = async (callback) => {
    if (lock.current) return;
    lock.current = true;
    latest.current++;
    setBusy(true);
    dismissError();
    try {
      await callback();
    } catch (failure) {
      showNotice(failure instanceof Error ? failure.message : String(failure), { tone: "error" });
    } finally {
      await load();
      setBusy(false);
      lock.current = false;
    }
  };

  return { snapshot, plugins, busy, error, run, load, dismissError };
}

export function usePartnerPlatformAccess(agentId: string | undefined) {
  return useCapabilityState({ agentId, agentName: "", grantsOnly: true }, Boolean(agentId));
}

export function PartnerPlatformAccess({ agentId, agentName, plugin, state, onOpenSettings, channel, channelLabel }: {
  agentId: string;
  agentName: string;
  plugin: CapabilityPlugin;
  state: ReturnType<typeof usePartnerPlatformAccess>;
  onOpenSettings?: PanelProps["onOpenSettings"];
  channel?: ReactNode;
  channelLabel?: string;
}) {
  const { tr } = useI18n();
  if (!state.snapshot) return null;
  return (
    <div className="kl-cap kl-cap-partner" aria-busy={state.busy}>
      <fieldset disabled={state.busy}>
        {state.busy && <small role="status">{tr("处理中…", "Working…")}</small>}
        <PluginAccounts
          key={plugin.slug + "@" + plugin.version}
          grantsOnly partnerSettings agentId={agentId} agentName={agentName} plugin={plugin}
          snapshot={state.snapshot} run={state.run} reload={state.load}
          onDismissError={state.dismissError} onOpenSettings={onOpenSettings}
          channelSetup={channel} channelLabel={channelLabel}
        />
      </fieldset>
    </div>
  );
}

export function useConnectionAccounts(enabled: boolean) {
  return useCapabilityState({ manage: true, agentName: "" }, enabled);
}

export function ConnectionAccountControls({ state, target }: {
  state: ReturnType<typeof useConnectionAccounts>;
  target: ManagedAccount;
}) {
  const { tr } = useI18n();
  const { snapshot, busy, error, run, load, dismissError } = state;
  const awaiting = useRef<string | undefined>(undefined);
  // Only look up the account name after a browser authorization observed in this dialog.
  useEffect(() => {
    if (!("slug" in target) || busy || !snapshot) return;
    const plugin = snapshot.plugins.find(p => p.slug === target.slug);
    const identity = plugin?.identities.find(i => i.account === target.accountId);
    const key = JSON.stringify([target.slug, target.accountId, plugin?.version]);
    const completed = awaiting.current === key && identity?.connected;
    awaiting.current = identity?.pending ? key : undefined;
    if (completed && !identity.accountLabel && identity.source === "keyline") {
      run(async () => { await capabilities.testMcp(target.slug, target.accountId); });
    }
  }, [busy, run, snapshot, target]);
  if (error) return <p role="alert">{error}</p>;
  if (!snapshot) return <p role="status">{tr("正在读取账号…", "Loading account…")}</p>;
  const plugins = managedAccountPlugins(snapshot.plugins, target);
  if (!plugins.length) return null;
  return (
    <div className="kl-cap kl-cap-connection" aria-busy={busy}>
      <fieldset disabled={busy}>
        {plugins.map(plugin => (
          <section className="kl-cap-stack" key={JSON.stringify([plugin.slug, plugin.version, plugin.accounts[0].id, plugin.identities[0]?.endpointId])}>
            {"endpointId" in target && plugin.identities[0]?.authorization && <strong>{plugin.identities[0].title}</strong>}
            <PluginAccounts manage agentName="" plugin={plugin} snapshot={snapshot}
              run={run} reload={load} onDismissError={dismissError} />
          </section>
        ))}
      </fieldset>
    </div>
  );
}

export function CapabilityPanel(props: PanelProps) {
  const { tr } = useI18n();
  const { snapshot, plugins, busy, error, run, load, dismissError } = useCapabilityState(props);
  return (
    <div className={props.view ? "kl-cap kl-cap-sidebar" : "kl-cap"} aria-busy={busy}>
      <fieldset disabled={busy}>
        {busy && <small role="status">{tr("处理中…", "Working…")}</small>}
        {error && <p role="alert">{error}</p>}
        {!snapshot && !error && <p>{tr("正在读取插件…", "Loading plugins…")}</p>}
        {snapshot && !plugins.length && <p>{tr("暂无可用插件。", "No plugins available.")}</p>}
        {snapshot && plugins.map(plugin => {
          const account = <PluginAccounts key={plugin.slug + "@" + plugin.version} {...props}
            plugin={plugin} snapshot={snapshot} run={run} reload={load} onDismissError={dismissError} />;
          if (props.view || props.flowBinding) return account;
          return <details key={plugin.slug} className="kl-cap-stack">
            <summary>
              <PluginIcon className="kl-cap-plugin-icon" iconDataUrl={plugin.iconDataUrl} />
              {plugin.name} · {plugin.identities.filter(i => i.connected).length} {tr("已连接", "connected")}
            </summary>
            {account}
          </details>;
        })}
      </fieldset>
    </div>
  );
}

export function ViewPreference({view}:{view:ReturnType<typeof declaredViews>[number]}) {
  const { tr } = useI18n();
  const key = viewKey(view);
  const [enabled,setEnabled] = useState(() => localStorage.getItem(key) === "1");
  return <label className="kl-cap-check">
    <input type="checkbox" checked={enabled} onChange={e => {
      localStorage.setItem(key,e.target.checked ? "1" : "0");
      setEnabled(e.target.checked);
      window.dispatchEvent(new Event("keyline-views-changed"));
    }} />
    {tr("在会话和事项侧栏显示「{title}」","Show {title} in conversation and task sidebars",{title:view.title})}
  </label>;
}

interface AppProps extends PanelProps {
  plugin: CapabilityPlugin;
  snapshot: CapabilitySnapshot;
  run: Operation;
  reload: () => Promise<void>;
  onDismissError: () => void;
}

function PluginAccounts(props: AppProps) {
  const { plugin, run, onOpenSettings } = props;
  const { tr } = useI18n();
  const [endpointId, setEndpointId] = useState<string | undefined>(props.flowBinding?.endpointId);
  const [localChannel,setLocalChannel] = useState("");
  const [area, setArea] = useState<"channel" | "grants" | "skills" | "events">(props.channelSetup ? "channel" : "grants");
  const [eventId, setEventId] = useState("");
  const [grantAction, setGrantAction] = useState<string>();
  const grantTab = useRef<HTMLButtonElement>(null);
  const channels = (props.snapshot.localChannels ?? []).filter(c =>
    !props.flowBinding || c.id === props.flowBinding.channelId);
  const channel = channels.find(c => c.id === localChannel) ?? (channels.length === 1 ? channels[0] : undefined);
  const [disconnect, setDisconnect] = useState(false);
  const [qr, setQr] = useState<ConnectorQrSnippetCard>();
  const connected = plugin.identities.filter(i => i.connected);
  const identity = plugin.identities.find((i) => i.endpointId === endpointId)
    ?? (endpointId === undefined && plugin.identities.length === 1 ? plugin.identities[0] : undefined)
    ?? (endpointId === undefined && props.view && connected.length === 1 ? connected[0] : undefined);
  const account = plugin.accounts.find((a) => a.id === identity?.account);

  const beginQr = (auth: NonNullable<CapabilityIdentity["authorization"]>, scopes?:string[]) => run(async () => {
    const id = auth.endpointId;
    const response = await invoke<{
      sessionId?: string; verificationUri?: string; userCode?: string; guidance?: { message?: string };
    }>("agent_workspace_rpc", { method: auth.method, args: { endpointId: id, agentId: props.agentId, scopes } });
    const verificationUri = safeCapabilityUrl(response.verificationUri);
    if (!response.sessionId || !verificationUri) {
      throw new Error(response.guidance?.message || tr("未获得扫码地址。", "No verification URL returned."));
    }
    setQr({
      type: "connector_qr", scopes, platform: auth.platform as ConnectorQrSnippetCard["platform"], flow: auth.flow as ConnectorQrSnippetCard["flow"],
      endpointId: id, verificationUri, sessionId: response.sessionId, userCode: response.userCode,
      title: tr("授权个人身份", "Authorize personal account"),
    });
  });

  const auth = async (account: CapabilityAccount, remove = false) => {
    const response = await capabilities.auth(plugin.slug, account.id, remove);
    setDisconnect(false);
    if (remove) setEndpointId(undefined);
    if (response.url) {
      const url = safeCapabilityUrl(response.url);
      if (!url) throw new Error(tr("授权页面地址无效。", "Invalid authorization URL."));
      await invoke("agent_open_link", { url });
    }
  };

  const subscriptions = props.manage && identity && accountSubscriptions(plugin, identity.account).map(e =>
    <CapabilitySubscription key={e.id + identity.endpointId} slug={plugin.slug} sourceId={e.id}
      title={e.title} endpointId={identity.endpointId} />);
  // Older hosts don't report a source and treat every auth request as browser OAuth.
  if (props.manage && plugin.accounts.length === 1 && plugin.accounts[0].mcpUrl && identity?.source) {
    return (
      <>
        <McpAccountControls plugin={plugin} account={plugin.accounts[0]} identity={identity}
          run={run} auth={auth} />
        {subscriptions}
      </>
    );
  }

  const skillChoices = props.grantsOnly && props.agentId ? plugin.skillChoices ?? [] : [];
  const eventSources = identity?.connected && props.grantsOnly ? plugin.eventSources.filter(e =>
    e.actionId && (!props.flowBinding || (e.actionId === props.flowBinding.actionId &&
      (!props.flowBinding.sourceId || e.id === props.flowBinding.sourceId))) &&
    plugin.resources.some(r => r.id === e.resource && r.account === identity.account)) : [];
  const event = eventSources.find(e => e.id === eventId) ?? eventSources[0];

  const toggleSkill = (id: string, checked: boolean) => {
    const agentId = props.agentId;
    if (agentId) void run(async () => { await capabilities.skill(plugin.slug, id, agentId, checked); });
  };
  const skills = skillChoices.length > 0 && (
    <div className="kl-cap-skill-settings">
      <p>{tr("已启用的技能会在工具获得授权后按需使用。", "Enabled skills are used once the relevant tools are authorized.")}</p>
      {skillChoices.map(skill => (
        <label key={skill.id} className="kl-cap-skill-setting">
          <span>
            <strong>{skill.title}</strong>
            {skill.summary && <small>{skill.summary}</small>}
          </span>
          <Switch checked={skill.enabled} onChange={e => toggleSkill(skill.id, e.currentTarget.checked)} />
        </label>
      ))}
    </div>
  );
  const automation = eventSources.length > 0 && identity && (
    <>
      <div className="kl-cap-event-controls">
        {props.partnerSettings && eventSources.length > 1 && (
          <label className="kl-cap-field">{tr("订阅类型", "Subscription type")}
            <select value={event?.id ?? ""} onChange={e => setEventId(e.target.value)}>
              {eventSources.map(source => <option key={source.id} value={source.id}>{source.title}</option>)}
            </select>
          </label>
        )}
        {channels.length > 1 && <label className="kl-cap-field">{tr("本地对话", "Local conversation")}
          <select value={channel?.id ?? ""} onChange={e => setLocalChannel(e.target.value)}>
            <option value="" disabled>{tr("选择本地对话","Choose a local conversation")}</option>
            {channels.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
          </select>
        </label>}
      </div>
      {channels.length === 0 && <p>{tr("请先打开伙伴的本地对话。","Open a local conversation with this partner first.")}</p>}
      {channel && props.agentId && eventSources.map(e =>
        <div key={JSON.stringify([channel.id,e.id,identity.endpointId])} hidden={props.partnerSettings && e.id !== event?.id}>
        <CapabilityEventFlow
          target={{slug:plugin.slug,endpointId:identity.endpointId,agentId:props.agentId!,channelId:channel.id,
            sourceId:e.id,actionId:e.actionId!}} name={props.agentName} event={e}
          compact={props.partnerSettings}
          onRequireAccess={props.partnerSettings ? () => {
            setGrantAction(e.actionId);
            setArea("grants");
            grantTab.current?.focus();
          } : undefined}
          authorized={props.snapshot.grants.some(g => g.slug === plugin.slug && g.endpointId === identity.endpointId &&
            g.actionId === e.actionId && g.agentId === props.agentId && !g.projectId)} />
        </div>)}
    </>
  );

  const tabs = [
    ...(props.channelSetup ? [{id: "channel" as const, label: props.channelLabel ?? tr("聊天接入", "Chat connection")}] : []),
    {id: "grants" as const, label: tr("操作授权", "Operation access")},
    ...(skillChoices.length ? [{id: "skills" as const, label: tr("配套技能", "Included skills")}] : []),
    ...(eventSources.length ? [{id: "events" as const, label: tr("变更订阅", "Change subscriptions")}] : []),
  ];
  const activeArea = tabs.some(tab => tab.id === area) ? area : "grants";
  const showsAccount = !props.partnerSettings || activeArea !== "channel";

  return (
    <>
      {props.partnerSettings && tabs.length > 1 && (
        <div className="kl-cap-section-nav" role="group" aria-label={plugin.name}>
          {tabs.map(tab => <button type="button" key={tab.id} aria-pressed={tab.id === activeArea}
            ref={tab.id === "grants" ? grantTab : undefined} onClick={() => setArea(tab.id)}>{tab.label}</button>)}
        </div>
      )}
      {props.partnerSettings && activeArea === "channel" && props.channelSetup}
      {showsAccount && <>
      <div className={props.partnerSettings || (props.view && identity?.connected) ? "kl-cap-account" : "kl-cap-stack"}>
      {props.partnerSettings && plugin.identities.length === 1 && identity && (
        <strong className="kl-cap-account-title">{identity.title}</strong>
      )}
      {!props.manage && !!plugin.identities.length && (!props.partnerSettings || plugin.identities.length > 1) && (
        <select disabled={Boolean(props.flowBinding)} aria-label={tr("选择账号", "Account")} value={identity?.endpointId ?? ""}
          onChange={(event) => { setEndpointId(event.target.value); setDisconnect(false); setQr(undefined); setGrantAction(undefined); props.onDismissError(); }}>
          {!identity && <option value="" disabled>{tr("请选择账号", "Choose an account")}</option>}
          {plugin.identities.map((i) => (
            <option key={i.endpointId} value={i.endpointId}>
              {i.title}{props.snapshot.receipts.some((r) => r.slug === plugin.slug && r.endpointId === i.endpointId && r.status === "pending")
                ? tr(" · 待确认", " · Review") : ""}
              {plugin.identities.some(other => other !== i && other.title === i.title) ? " · " + i.endpointId : ""}
            </option>
          ))}
        </select>
      )}
      <div className="kl-cap-row">
        {identity?.connected && (!props.manage || account?.mcpUrl || identity.authorization) && (
          <small className="kl-cap-grow" data-account-status="connected">{tr("已连接", "Connected")}</small>
        )}
        {identity && !identity.connected && (
          <small className="kl-cap-grow">{identity.pending
            ? tr("请在浏览器完成授权", "Finish authorization in your browser")
            : tr("未连接", "Disconnected")}</small>
        )}
        {onOpenSettings && (identity?.reauthorize ||
          (plugin.accounts.some((a) => a.connectorId) && (!props.partnerSettings || !identity?.connected))) && (
          <button type="button" onClick={() => onOpenSettings("connections")}>
            {props.partnerSettings ? tr("管理账号", "Manage accounts") : tr("外部连接", "Connections")}
          </button>
        )}
        {identity?.authorization?.kind === "qr" && (
          <button type="button" onClick={() => qr ? setQr(undefined) : beginQr(identity.authorization!)}>
            {qr ? tr("取消扫码", "Cancel scan") : identity.connected
              ? tr("重新授权", "Reauthorize") : tr("扫码授权", "Authorize via QR")}
          </button>
        )}
        {!qr && identity?.authorization?.additionalScopes?.length ? (
          <button type="button" title={identity.authorization.additionalScopes.join(", ")}
            onClick={() => beginQr(identity.authorization!,identity.authorization!.additionalScopes)}>
            {identity.authorization.additionalLabel ?? tr("申请额外权限","Request additional access")}
          </button>
        ) : null}
        {plugin.accounts.filter((a) => a.mcpUrl && !plugin.identities.some((i) => i.account === a.id && (i.connected || i.pending || i.reauthorize))).map((a) => (
          <button type="button" key={a.id} onClick={() => run(() => auth(a))}>{tr("授权", "Connect")} · {a.title}</button>
        ))}
        {identity?.connected && account?.mcpUrl && (
          <button type="button" onClick={() => setDisconnect(!disconnect)}>{disconnect ? tr("取消", "Cancel") : tr("断开", "Disconnect")}</button>
        )}
      </div>
      </div>
      {identity?.error && <p role="alert">{identity.error}</p>}
      {qr && qr.endpointId === identity?.authorization?.endpointId && (
        <ConnectorQrCardView card={qr}
          onAuthorized={() => run(async () => setQr(undefined))}
          onOpenLink={(link) => {
            const url = safeCapabilityUrl(link);
            if (url) run(async () => { await invoke("agent_open_link", { url }); });
          }} />
      )}
      {disconnect && account?.mcpUrl && identity?.connected && (
        <button type="button" onClick={() => run(() => auth(account, true))}>
          {identity.source === "codex" ? tr("仅解除 Keyline 关联", "Unlink from Keyline only")
            : tr("确认断开此账号", "Confirm disconnection")} · {identity.accountLabel || identity.title}
        </button>
      )}
      {!plugin.identities.length && <p>{tr("请先连接账号，再选择操作。", "Connect an account to choose an action.")}</p>}
      </>}
      {!props.partnerSettings && skills && (
        <details className="kl-cap-support"><summary>{tr("配套技能 · {n}", "Included skills · {n}", { n: skillChoices.length })}</summary>{skills}</details>
      )}
      {subscriptions}
      {!props.partnerSettings && automation && (
        <details className="kl-cap-support" open={props.flowBinding ? true : undefined}>
          <summary>{tr("变更自动化", "Change automation")}</summary>{automation}
        </details>
      )}
      <div className="kl-cap-grant-area" hidden={props.partnerSettings && activeArea !== "grants"}>
        {props.grantsOnly && props.agentId && !!plugin.pendingActions?.length && (
          <small>{tr("升级或恢复插件后，请核对账号和范围，再逐项授权。", "After upgrading or restoring a plugin, verify the account and scope before granting each action again.")} {plugin.pendingActions.map(id => plugin.actions.find(a=>a.id===id)?.title ?? id).join(" · ")}
            <button type="button" onClick={()=>run(async()=>{await capabilities.dismissReminders(plugin.slug,props.agentId!);})}>
              {tr("清除此插件的提醒","Dismiss reminders for this plugin")}
            </button>
          </small>
        )}
        {props.grantsOnly && props.agentId && plugin.replacesLegacyAccess !== undefined && (
          <small>{plugin.replacesLegacyAccess
            ? tr("此伙伴已按操作授权。撤销后不会恢复旧工具，需重新授权才能继续使用。",
                "This partner uses per-action access. Revoking access will not re-enable legacy tools. Grant an action again to resume.")
            : tr("首次授权后，此伙伴将只使用已授权的插件操作，原有账号和会话保留。",
                "After the first grant, this partner will use only authorized plugin actions. Accounts and conversations are preserved.")}</small>
        )}
        {!props.manage && identity && account && <AccountWorkspace
          key={JSON.stringify([props.taskId,props.agentId,props.channelId,identity.endpointId,identity.connected,
            props.view?.id,props.snapshot.panel?.revisions[identity.endpointId],grantAction])}
          {...props} identity={identity} initialGrantAction={grantAction} />}
      </div>
      {props.partnerSettings && skills && <div hidden={activeArea !== "skills"}>{skills}</div>}
      {props.partnerSettings && automation && <div hidden={activeArea !== "events"}>{automation}</div>}
    </>
  );
}

function AccountWorkspace(props: AppProps & { identity: CapabilityIdentity; initialGrantAction?: string }) {
  const { identity, plugin, snapshot, run, taskId, channelId, agentId, agentName, projectId, projectName } = props;
  const { tr, formatDateTime } = useI18n();
  const { slug } = plugin;
  const { endpointId, account } = identity;
  const scope = { taskId, channelId, agentId };
  const target = { slug, endpointId };
  const sections = plugin.resources.flatMap(r => r.account === account && r.view && r.view.id === props.view?.id ? [r.view] : []);
  const actions = sections.flatMap(view => view.actions.flatMap(id =>
    plugin.actions.filter(a => a.id === id && a.account === account && a.expose.includes("panel"))));
  const events = plugin.eventSources.filter(e => plugin.resources.some(r => r.id === e.resource && r.account === account));
  const receipts = snapshot.receipts.filter((row) =>
    row.slug === slug && row.endpointId === endpointId && (taskId ? row.taskId === taskId : !row.taskId && row.channelId === channelId));
  const [section, setSection] = useState(props.grantsOnly ? "grants"
    : receipts.some((r) => r.status === "pending" || r.status === "running") ? "history" : "use");
  const [fallback,setFallback] = useState(false);
  const panel = snapshot.panel?.slug === slug && snapshot.panel.viewId === props.view?.id &&
    !props.grantsOnly && identity.connected && actions.length ? snapshot.panel : undefined;
  const revision = panel?.revisions[endpointId];
  const custom = !!panel && !!revision && !fallback;
  const [selected, setSelected] = useState("");
  const [choices, setChoices] = useState<Map<string, { receiptId: string; item: ResourceChoice }>>(new Map());
  const [focus, setFocus] = useState<string>();
  const showNotice = useNotice();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const currentSection = sections.find(s => s.actions.includes(selected)) ?? sections[0];
  const available = actions.filter(a => currentSection?.actions.includes(a.id));
  const action = available.find(a => a.id === selected) ?? available.find(a => a.risk === "read") ?? available[0];
  const resourceKey = action?.resource ?? action?.id;
  const previous = choices.get(resourceKey);
  const choice = previous && receipts.some((r) => r.id === previous.receiptId && r.result) ? previous.item : undefined;
  const receipt = focus ? receipts.find((row) => row.id === focus) : undefined;
  const receiptAction = plugin.actions.find((a) => a.id === receipt?.actionId);
  const pending = receipts.filter((r) => r.status === "pending").length;
  const tabs = [
    ["use", tr("浏览", "Browse")],
    ["history", tr("活动", "Activity") + (pending ? " " + pending : "")],
    ...(agentId ? [["grants", tr("授权", "Access")]] : []),
    ...(events.length ? [["events", tr("订阅", "Events")]] : []),
  ];

  const showReceipt = (send: () => Promise<CapabilityReceipt>) => run(async () => {
    const saved = await send();
    setFocus(saved.id);
    showNotice("");
  });

  const cite = async (id: string, partId?:string) => {
    const ref = await capabilities.reference(scope, id, partId);
    if (mounted.current) {
      props.onReference?.(capabilityCitation(plugin.name, ref));
      showNotice(tr("已引用到草稿，请核对后再发送。", "Added to draft. Review before sending."));
    }
  };
  const open = async (id: string, artifact=false, linkId?:string) => {
    const { tabId } = await capabilities.open(scope, id, artifact,linkId);
    if (mounted.current) props.onOpenTab?.(tabId);
  };
  const currentAction = receiptAction ?? action;
  const resourceId = currentAction?.resourceKey
    ? (receipt?.input ?? choice?.input)?.[currentAction.resourceKey] : undefined;

  return (
    <>
      {!props.grantsOnly && (
        <div className="kl-cap-tabs">
          {tabs.map(([id, label]) => (
            <button type="button" key={id} aria-pressed={section === id} onClick={() => {
              setSection(id);
              props.onDismissError();
              showNotice("");
              if (id === "history" || id === "use") setFocus(undefined);
            }}>{label}</button>
          ))}
        </div>
      )}
      {(fallback || (!panel && sections.some(view => view.panelEntry) && identity.connected)) && section === "use" && <p role="alert">{tr("面板加载失败，已切换到基础操作。","Panel failed to load. Using basic actions.")}</p>}
      {custom && (
        <CapabilityFrame html={panel.html} title={sections[0].title} account={account}
          active={section === "use" && !receipt} actions={actions.map(a => a.id)} receipts={receipts}
          onFailure={() => setFallback(true)}
          onReview={id => { setSection("use"); setFocus(id); showNotice(""); }}
          run={async (actionId,input) => {
            showNotice("");
            const saved = await capabilities.run(scope,target,actionId,input,crypto.randomUUID(),{id:panel.viewId,revision});
            if (mounted.current) {
              if (saved.status === "pending" || saved.status === "unknown") await props.reload();
              else void props.reload();
            }
            return saved;
          }}
          reference={agentId && props.onReference ? cite : undefined}
          open={(id,linkId)=>open(id,false,linkId)} />
      )}
      {section === "grants" && agentId && (
        <CapabilityGrants {...{ identity, plugin, agentId, agentName, projectId, projectName }}
          initialAction={plugin.actions.find(action => action.id === props.initialGrantAction) ?? currentAction}
          compact={props.partnerSettings} initialResource={typeof resourceId === "string" ? resourceId : undefined}
          grants={snapshot.grants}
          onChange={(grant, enabled) => run(async () => {
            await capabilities.grant(grant, enabled);
            showNotice(enabled ? tr("已授权", "Access granted") : tr("已撤销", "Access revoked"));
          })} />
      )}
      {section === "events" && events.map(event => (
        <div key={event.id}>
          {event.delivery.includes("webhook") && <CapabilitySubscription {...target} sourceId={event.id} title={event.title} />}
          {event.actionId && (agentId && channelId && !taskId ? (
            <CapabilityEventFlow target={{...target,agentId,channelId,sourceId:event.id,actionId:event.actionId}}
              name={agentName} event={event}
              authorized={snapshot.grants.some(g => g.slug === slug && g.endpointId === endpointId &&
                g.actionId === event.actionId && g.agentId === agentId && !g.projectId)} />
          ) : <small>{tr("在伙伴本地对话中设置自动读取。","Configure automatic reads in a local conversation.")}</small>)}
        </div>
      ))}
      {(section === "history" || section === "use") && (receipt ? (
        <CapabilityResult key={receipt.id} receipt={receipt} action={receiptAction} identity={identity}
          webApp={plugin.webApps.find((app) => app.account === account && matchesWebApp(app,receipt.result?.url))}
          onBack={() => { setFocus(undefined); showNotice(""); }}
          onDecide={(approve,subject) => showReceipt(() => capabilities.decide(receipt.id, approve,subject))}
          onRefresh={() => showReceipt(() => capabilities.refresh(receipt.id))}
          onReference={agentId && props.onReference ? (partId) => run(() => cite(receipt.id,partId)) : undefined}
          onOpen={(artifact,linkId) => run(() => open(receipt.id,artifact,linkId))}
          onPage={(input) => showReceipt(() => capabilities.run(scope, target, receipt.actionId, input, crypto.randomUUID()))}
          onPick={custom ? undefined : (item) => {
            const next = choiceAction(actions, item) ?? action;
            if (!next) return;
            setChoices((old) => new Map(old).set(next.resource ?? next.id, { item, receiptId: receipt.id }));
            setSelected(next.id);
            setFocus(undefined);
            setSection("use");
          }} />
      ) : section === "history" ? (
        <div className="kl-cap-stack">
          {!receipts.length && <p>{tr("当前对话中暂无操作。", "No activity in this conversation.")}</p>}
          {receipts.map((row) => (
            <button type="button" key={row.id} className="kl-cap-item" onClick={() => setFocus(row.id)}>
              <strong>{row.result?.title || plugin.actions.find((a) => a.id === row.actionId)?.title || row.actionId}</strong>
              <small>{capabilityStatusLabel(row.status)} · {formatDateTime(row.updatedAt)}</small>
            </button>
          ))}
        </div>
      ) : custom ? null : identity.connected && action ? (
        <div className="kl-cap-stack">
          {choice && (
            <div className="kl-cap-row">
              <strong className="kl-cap-grow">{choice.title}</strong>
              <button type="button" onClick={() => setChoices((old) => {
                const next = new Map(old);
                next.delete(resourceKey);
                return next;
              })}>{tr("清除选择", "Clear selection")}</button>
            </div>
          )}
          {sections.length > 1 && <div className="kl-cap-tabs">{sections.map(s => <button key={s.section}
            type="button" aria-pressed={currentSection === s} onClick={() => setSelected(s.actions[0])}>
            {s.section}</button>)}</div>}
          <div className="kl-cap-row">{available.map(a => <button key={a.id} type="button"
            aria-pressed={a.id === action.id} onClick={() => setSelected(a.id)}>{a.title}</button>)}</div>
          <CapabilityForm key={JSON.stringify([action.id, choice?.id])} action={action} choice={choice}
            onRun={(input) => showReceipt(() => capabilities.run(scope, target, action.id, input, crypto.randomUUID()))} />
        </div>
      ) : <p>{tr("暂无可执行的操作。", "No actions available.")}</p>)}
    </>
  );
}
