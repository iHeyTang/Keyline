import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CapabilityAccount, CapabilityIdentity, CapabilityPlugin, CapabilityReceipt, CapabilitySnapshot,
} from "../../packages/agent/plugins/capability-types.ts";
import { useI18n } from "../shared/i18n";
import { ConnectorQrCardView } from "./AgentSnippetCard";
import type { ConnectorQrSnippetCard } from "./agent-snippets";
import { CapabilityForm } from "./CapabilityForm";
import { CapabilityGrants } from "./CapabilityGrants";
import { CapabilityResult } from "./CapabilityResult";
import { CapabilitySubscription, PageChangeFlow } from "./CapabilitySubscription";
import {
  capabilityCitation, capabilityStatusLabel, choiceAction, safeCapabilityUrl, type ResourceChoice,
} from "./capability-model";
import { capabilities, type ConversationScope } from "./capability-rpc";
import "./capability-panel.css";

interface PanelProps extends ConversationScope {
  agentName: string;
  projectId?: string;
  projectName?: string;
  grantsOnly?: boolean;
  onOpenSettings?: (page: "connections" | "plugins") => void;
  onReference?: (text: string) => void;
  onOpenTab?: (id: string) => void;
}

type Operation = (callback: () => Promise<void>) => void;

export function CapabilityPanel(props: PanelProps) {
  const { tr } = useI18n();
  const { taskId, channelId, agentId } = props;
  const [snapshot, setSnapshot] = useState<CapabilitySnapshot>();
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const latest = useRef(0);
  const lock = useRef(false);
  const load = useCallback(async () => {
    const current = ++latest.current;
    try {
      const next = await capabilities.list({ taskId, channelId, agentId });
      if (current === latest.current) {
        setSnapshot(next);
        setSelected((previous) => previous || next.receipts.find((r) => r.status === "pending")?.slug
          || next.receipts[0]?.slug || next.plugins[0]?.slug || "");
      }
    } catch (failure) {
      if (current === latest.current) { setSnapshot(undefined); setError(String(failure)); }
    }
  }, [taskId, channelId, agentId]);

  useEffect(() => {
    void load();
    const focus = () => { if (!lock.current) void load(); };
    window.addEventListener("focus", focus);
    return () => {
      latest.current++;
      window.removeEventListener("focus", focus);
    };
  }, [load]);

  const plugin = snapshot?.plugins.find((p) => p.slug === selected) ?? snapshot?.plugins[0];
  const authenticating = plugin?.identities.some((i) => i.pending);
  const working = snapshot?.receipts.some((r) => r.status === "running" || r.status === "pending");
  useEffect(() => {
    if (props.grantsOnly && !authenticating) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && !lock.current) void load();
    }, authenticating ? 2000 : working ? 5000 : 20000);
    return () => window.clearInterval(timer);
  }, [load, authenticating, working, props.grantsOnly]);

  const run: Operation = async (callback) => {
    if (lock.current) return;
    lock.current = true;
    latest.current++;
    setBusy(true);
    setError("");
    try {
      await callback();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      await load();
      setBusy(false);
      lock.current = false;
    }
  };

  return (
    <div className="kl-cap" aria-busy={busy}>
      <fieldset disabled={busy}>
        <div className="kl-cap-row">
          {plugin && (
            <select className="kl-cap-grow" aria-label={tr("选择应用", "Application")} value={plugin.slug}
              onChange={(event) => { setSelected(event.target.value); setError(""); }}>
              {snapshot?.plugins.map((app) => (
                <option key={app.slug} value={app.slug}>
                  {app.name}{snapshot.receipts.some((r) => r.slug === app.slug && r.status === "pending")
                    ? tr(" · 待确认", " · Review") : ""}
                </option>
              ))}
            </select>
          )}
          <button type="button" onClick={() => { setError(""); void load(); }}>{tr("刷新", "Refresh")}</button>
        </div>
        {busy && <small role="status">{tr("处理中…", "Working…")}</small>}
        {error && <p role="alert">{error}</p>}
        {!snapshot && !error && <p>{tr("正在读取应用…", "Loading apps…")}</p>}
        {snapshot && !plugin && (
          <>
            <p>{tr("启用提供账号操作的能力插件后，即可在这里使用。", "Enable a plugin that provides account actions to get started.")}</p>
            {props.onOpenSettings && <button type="button" onClick={() => props.onOpenSettings?.("plugins")}>{tr("管理能力插件", "Manage plugins")}</button>}
          </>
        )}
        {snapshot && plugin && (
          <PluginAccounts key={plugin.slug + "@" + plugin.version} {...props}
            plugin={plugin} snapshot={snapshot} run={run} onDismissError={() => setError("")} />
        )}
      </fieldset>
    </div>
  );
}

interface AppProps extends PanelProps {
  plugin: CapabilityPlugin;
  snapshot: CapabilitySnapshot;
  run: Operation;
  onDismissError: () => void;
}

function PluginAccounts(props: AppProps) {
  const { plugin, run, onOpenSettings } = props;
  const { tr } = useI18n();
  const [endpointId, setEndpointId] = useState<string>();
  const [disconnect, setDisconnect] = useState(false);
  const [qr, setQr] = useState<ConnectorQrSnippetCard>();
  const identity = plugin.identities.find((i) => i.endpointId === endpointId)
    ?? (endpointId === undefined && plugin.identities.length === 1 ? plugin.identities[0] : undefined);
  const account = plugin.accounts.find((a) => a.id === identity?.account);

  const beginQr = (id: string) => run(async () => {
    const response = await invoke<{
      sessionId?: string; verificationUri?: string; userCode?: string; guidance?: { message?: string };
    }>("agent_workspace_rpc", { method: "feishu_oauth_begin", args: { endpointId: id, agentId: props.agentId } });
    const verificationUri = safeCapabilityUrl(response.verificationUri);
    if (!response.sessionId || !verificationUri) {
      throw new Error(response.guidance?.message || tr("未获得扫码地址。", "No verification URL returned."));
    }
    setQr({
      type: "connector_qr", platform: "feishu", flow: "feishu_user_oauth",
      endpointId: id, verificationUri, sessionId: response.sessionId, userCode: response.userCode,
      title: tr("授权个人身份", "Authorize personal account"),
    });
  });

  const auth = (account: CapabilityAccount, remove = false) => run(async () => {
    const response = await capabilities.auth(plugin.slug, account.id, remove);
    setDisconnect(false);
    if (remove) setEndpointId(undefined);
    if (response.url) {
      const url = safeCapabilityUrl(response.url);
      if (!url) throw new Error(tr("授权页面地址无效。", "Invalid authorization URL."));
      await invoke("agent_open_link", { url });
    }
  });

  return (
    <>
      {!!plugin.identities.length && (
        <select aria-label={tr("选择账号", "Account")} value={identity?.endpointId ?? ""}
          onChange={(event) => { setEndpointId(event.target.value); setDisconnect(false); setQr(undefined); props.onDismissError(); }}>
          {!identity && <option value="" disabled>{tr("请选择账号", "Choose an account")}</option>}
          {plugin.identities.map((i) => (
            <option key={i.endpointId} value={i.endpointId}>
              {i.title}{props.snapshot.receipts.some((r) => r.slug === plugin.slug && r.endpointId === i.endpointId && r.status === "pending")
                ? tr(" · 待确认", " · Review") : ""}
              {plugin.identities.length > 1 ? " · " + i.endpointId : ""}
            </option>
          ))}
        </select>
      )}
      <div className="kl-cap-row">
        {identity?.connected && <small className="kl-cap-grow">{tr("已连接", "Connected")}</small>}
        {identity && !identity.connected && (
          <small className="kl-cap-grow">{identity.pending
            ? tr("请在浏览器完成授权", "Finish authorization in your browser")
            : tr("未连接", "Disconnected")}</small>
        )}
        {onOpenSettings && plugin.accounts.some((a) => a.connectorId) && (
          <button type="button" onClick={() => onOpenSettings("connections")}>{tr("外部连接", "Connections")}</button>
        )}
        {identity?.feishuOAuthEndpointId && (
          <button type="button" onClick={() => qr ? setQr(undefined) : beginQr(identity.feishuOAuthEndpointId!)}>
            {qr ? tr("取消扫码", "Cancel scan") : identity.connected
              ? tr("重新授权", "Reauthorize") : tr("扫码授权", "Authorize via QR")}
          </button>
        )}
        {plugin.accounts.filter((a) => a.mcpUrl && !plugin.identities.some((i) => i.account === a.id && i.connected)).map((a) => (
          <button type="button" key={a.id} onClick={() => auth(a)}>{tr("授权", "Connect")} · {a.title}</button>
        ))}
        {identity?.connected && account?.mcpUrl && (
          <button type="button" onClick={() => setDisconnect(!disconnect)}>{disconnect ? tr("取消", "Cancel") : tr("断开", "Disconnect")}</button>
        )}
      </div>
      {identity?.error && <p role="alert">{identity.error}</p>}
      {qr && qr.endpointId === identity?.feishuOAuthEndpointId && (
        <ConnectorQrCardView card={qr}
          onAuthorized={() => run(async () => setQr(undefined))}
          onOpenLink={(link) => {
            const url = safeCapabilityUrl(link);
            if (url) run(async () => { await invoke("agent_open_link", { url }); });
          }} />
      )}
      {disconnect && account?.mcpUrl && identity?.connected && (
        <button type="button" onClick={() => auth(account, true)}>
          {tr("确认断开此账号", "Confirm disconnection")} · {identity.title}
        </button>
      )}
      {!plugin.identities.length && <p>{tr("请先连接账号，再选择操作。", "Connect an account to choose an action.")}</p>}
      {identity && account && <AccountWorkspace key={identity.endpointId + ":" + identity.connected} {...props} identity={identity} />}
    </>
  );
}

function AccountWorkspace(props: AppProps & { identity: CapabilityIdentity }) {
  const { identity, plugin, snapshot, run, taskId, channelId, agentId, agentName, projectId, projectName } = props;
  const { tr, formatDateTime } = useI18n();
  const { slug } = plugin;
  const { endpointId, account } = identity;
  const scope = { taskId, channelId, agentId };
  const target = { slug, endpointId };
  const actions = plugin.actions.filter((a) => a.account === account && a.expose.includes("panel"));
  const events = plugin.eventSources.filter((s) =>
    s.delivery.includes("webhook") && plugin.resources.some((r) => r.id === s.resource && r.account === account));
  const pageReader = events.some((s) => s.id === "page.changed")
    ? actions.find((a) => a.id === "page.read" && a.resourceKey === "pageId" && a.risk === "read" && a.expose.includes("automation"))
    : undefined;
  const receipts = snapshot.receipts.filter((row) =>
    row.slug === slug && row.endpointId === endpointId && (taskId ? row.taskId === taskId : !row.taskId && row.channelId === channelId));
  const [section, setSection] = useState(props.grantsOnly ? "grants"
    : receipts.some((r) => r.status === "pending" || r.status === "running") ? "history" : "use");
  const [selected, setSelected] = useState("");
  const [choices, setChoices] = useState<Map<string, { receiptId: string; item: ResourceChoice }>>(new Map());
  const [focus, setFocus] = useState<string>();
  const [notice, setNotice] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const action = actions.find((a) => a.id === selected) ?? actions.find((a) => a.risk === "read") ?? actions[0];
  const resourceKey = action?.resource ?? action?.id;
  const previous = choices.get(resourceKey);
  const choice = previous && receipts.some((r) => r.id === previous.receiptId && r.result) ? previous.item : undefined;
  const receipt = focus ? receipts.find((row) => row.id === focus) : undefined;
  const receiptAction = plugin.actions.find((a) => a.id === receipt?.actionId);
  const pending = receipts.filter((r) => r.status === "pending").length;
  const tabs = [
    ["use", tr("操作", "Actions")],
    ["history", tr("活动", "Activity") + (pending ? " " + pending : "")],
    ...(agentId ? [["grants", tr("授权", "Access")]] : []),
    ...(events.length ? [["events", tr("订阅", "Events")]] : []),
  ];

  const showReceipt = (send: () => Promise<CapabilityReceipt>) => run(async () => {
    const saved = await send();
    setFocus(saved.id);
    setNotice("");
  });

  const reference = (id: string) => run(async () => {
    const ref = await capabilities.reference(scope, id);
    if (mounted.current) {
      props.onReference?.(capabilityCitation(plugin.name, ref));
      setNotice(tr("已引用到草稿，请核对后再发送。", "Added to draft. Review before sending."));
    }
  });
  const open = (id: string) => run(async () => {
    const { tabId } = await capabilities.open(scope, id);
    if (mounted.current) props.onOpenTab?.(tabId);
  });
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
              setNotice("");
              if (id === "history" || id === "use") setFocus(undefined);
            }}>{label}</button>
          ))}
        </div>
      )}
      {notice && <small role="status">{notice}</small>}
      {section === "grants" && agentId && (
        <CapabilityGrants {...{ identity, plugin, agentId, agentName, projectId, projectName }}
          initialAction={currentAction} initialResource={typeof resourceId === "string" ? resourceId : undefined}
          grants={snapshot.grants}
          onChange={(grant, enabled) => run(async () => {
            await capabilities.grant(grant, enabled);
            setNotice(enabled ? tr("已授权", "Access granted") : tr("已撤销", "Access revoked"));
          })} />
      )}
      {section === "events" && events.map((event) => (
        <CapabilitySubscription key={event.id} {...target} sourceId={event.id} title={event.title} />
      ))}
      {section === "events" && pageReader && (agentId && channelId && !taskId ? (
        <PageChangeFlow target={{ ...target, agentId, channelId, actionId: pageReader.id }} name={agentName}
          authorized={snapshot.grants.some((grant) => grant.slug === slug && grant.endpointId === endpointId &&
            grant.actionId === pageReader.id && grant.agentId === agentId && !grant.projectId)} />
      ) : <small>{tr("在伙伴的本地对话中，可设置页面更新后自动读取。", "Open a local partner conversation to enable automatic reading of updates.")}</small>)}
      {(section === "history" || section === "use") && (receipt ? (
        <CapabilityResult key={receipt.id} receipt={receipt} action={receiptAction} identity={identity}
          webApp={plugin.webApps.find((app) => app.account === account && safeCapabilityUrl(receipt.result?.url)
            && app.origins.includes(new URL(receipt.result!.url!).origin))}
          onBack={() => { setFocus(undefined); setNotice(""); }}
          onDecide={(approve) => showReceipt(() => capabilities.decide(receipt.id, approve))}
          onRefresh={() => showReceipt(() => capabilities.refresh(receipt.id))}
          onReference={agentId && props.onReference ? () => reference(receipt.id) : undefined}
          onOpen={() => open(receipt.id)}
          onPage={(input) => showReceipt(() => capabilities.run(scope, target, receipt.actionId, input, crypto.randomUUID()))}
          onPick={(item) => {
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
      ) : identity.connected && action ? (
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
          <select aria-label={tr("选择操作", "Choose action")} value={action.id} onChange={(e) => setSelected(e.target.value)}>
            {actions.map((a) => <option key={a.id} value={a.id}>{a.title}</option>)}
          </select>
          <CapabilityForm key={JSON.stringify([action.id, choice?.id])} action={action} choice={choice}
            onRun={(input) => showReceipt(() => capabilities.run(scope, target, action.id, input, crypto.randomUUID()))} />
        </div>
      ) : <p>{tr("暂无可执行的操作。", "No actions available.")}</p>)}
    </>
  );
}
