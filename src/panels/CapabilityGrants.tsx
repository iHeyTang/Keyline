import { useState, type ChangeEvent } from "react";
import { CapsuleSelect } from "../../packages/ui/index.js";
import type {
  CapabilityAction, CapabilityGrant, CapabilityIdentity, CapabilityPlugin,
} from "../../packages/agent/plugins/capability-types.ts";
import { useI18n } from "../shared/i18n";
import { capabilityRiskLabel } from "./capability-model";

interface Props {
  agentId: string;
  agentName: string;
  projectId?: string;
  projectName?: string;
  plugin: CapabilityPlugin;
  identity: CapabilityIdentity;
  grants: CapabilityGrant[];
  initialAction?: CapabilityAction;
  initialResource?: string;
  compact?: boolean;
  onChange: (grant: CapabilityGrant, enabled: boolean) => void;
}

export function CapabilityGrants({
  agentId, projectId, projectName, plugin, identity, grants, initialAction, initialResource, compact, onChange,
}: Props) {
  const { tr } = useI18n();
  const actions = plugin.actions.filter((a) => a.account === identity.account && a.expose.includes("agent"));
  const [selected, setSelected] = useState(initialAction?.id ?? "");
  const action = actions.find((a) => a.id === selected) ?? actions[0];
  const [scopeProject, setScopeProject] = useState(Boolean(projectId));
  const [scopeResource, setScopeResource] = useState(true);
  const [resource, setResource] = useState(initialResource ?? "");
  const mine = grants.filter((grant) => grant.agentId === agentId
    && grant.slug === plugin.slug && grant.endpointId === identity.endpointId);
  const review = plugin.pendingGrants?.filter(g => g.agentId === agentId &&
    g.slug === plugin.slug && g.endpointId === identity.endpointId);
  const target: CapabilityGrant | undefined = action && {
    slug: plugin.slug, endpointId: identity.endpointId, agentId, actionId: action.id,
    ...(scopeProject && projectId ? { projectId } : {}),
    ...(scopeResource && action.resourceKey ? { resourceId: resource.trim() } : {}),
  };
  const dependencies = actions.filter(a => action && (a.id === action.previewAction ||
    (action.risk === "paid" && a.id === action.followUp)));
  const missing = dependencies.filter(a => !mine.some(g => g.actionId === a.id &&
    (!g.projectId || g.projectId === target?.projectId) &&
    (!g.resourceId || g.resourceId === target?.resourceId)));
  const duplicate = target && mine.some((grant) =>
    grant.actionId === target.actionId && grant.projectId === target.projectId && grant.resourceId === target.resourceId);

  const actionLabel = (item: CapabilityAction) => item.title + " · " + capabilityRiskLabel(item.risk);
  const options = actions.map(item => <option key={item.id} value={item.id}>{actionLabel(item)}</option>);
  const selection = {
    "aria-label": tr("授权操作", "Grant action"),
    value: action?.id,
    onChange: (event: ChangeEvent<HTMLSelectElement>) => {
      setSelected(event.currentTarget.value);
      setScopeResource(true);
      setResource("");
    },
  };

  return (
    <div className={compact ? "kl-cap-grants kl-cap-grants-compact" : "kl-cap-stack kl-cap-grants"}>
      {!!review?.length && (
        <section className="kl-cap-block">
          <strong>{tr("核对升级前的授权", "Review previous access")}</strong>
          <p>{tr("请确认当前账号、操作和适用范围。确认后仅恢复所选一项。", "Verify the current account, action and scope. Only the selected grant will be restored.")}</p>
          {review.map(g => {
            const current = actions.find(a => a.id === g.actionId);
            const available = current && identity.connected && (!g.resourceId || current.resourceKey);
            return (
              <div className="kl-cap-row" key={JSON.stringify([g.actionId,g.projectId,g.resourceId])}>
                <div className="kl-cap-grow">
                  {current ? current.title + " · " + capabilityRiskLabel(current.risk) : g.actionId}
                  <p>{identity.title} · {g.projectId ?? tr("全部项目", "All projects")} · {g.resourceId ?? tr("全部资源", "All resources")}</p>
                </div>
                {available ? <button type="button" onClick={() => onChange(g,true)}>
                  {tr("按原范围授权", "Grant previous scope")}
                </button> : <small>{tr("当前不可用", "Unavailable")}</small>}
              </div>
            );
          })}
        </section>
      )}
      <section className="kl-cap-block kl-cap-grant-editor">
        <div className="kl-cap-grant-heading">
          <strong>{tr("添加操作授权", "Add operation access")}</strong>
          {compact && !mine.length && <small>{tr("尚未授权", "No grants yet")}</small>}
        </div>
        {action && target && identity.connected ? (
          <>
            <label className="kl-cap-field">
              {tr("操作", "Operation")}
              {compact ? (
                <CapsuleSelect {...selection} className="kl-cap-action-select" variant="compact"
                  selectedLabel={actionLabel(action)} title={actionLabel(action)}>
                  {options}
                </CapsuleSelect>
              ) : <select {...selection}>{options}</select>}
            </label>
            {missing.length > 0 && <p role="status">
              {tr("使用此操作还需单独授权以下操作，范围须覆盖同一账号、项目与资源。",
                  "Grant these actions separately for the same account, project and resource.")}
              {missing.map(a => <button type="button" key={a.id} onClick={() => setSelected(a.id)}>{a.title}</button>)}
            </p>}
            {projectId && (
              <label className="kl-cap-check">
                <input type="checkbox" checked={scopeProject} onChange={(e) => setScopeProject(e.target.checked)} />
                {tr("仅用于项目「{name}」", "Only in project “{name}”", { name: projectName ?? projectId })}
              </label>
            )}
            {action.resourceKey && (
              <>
                <label className="kl-cap-check">
                  <input type="checkbox" checked={scopeResource} onChange={(e) => setScopeResource(e.target.checked)} />
                  {tr("仅允许指定资源", "Only this resource")}
                </label>
                {scopeResource && (
                  <label className="kl-cap-field">
                    {action.inputSchema.properties[action.resourceKey]?.title ?? action.resourceKey}
                    <input value={resource} onChange={(e) => setResource(e.target.value)} placeholder={action.resourceKey} />
                  </label>
                )}
              </>
            )}
            <div className="kl-cap-grant-submit">
              <div>
                <p>{target.projectId ? projectName ?? target.projectId : tr("全部项目", "All projects")}
                  {" · "}{target.resourceId || (target.resourceId === "" ? tr("填写资源范围", "Enter resource scope")
                    : tr("账号可访问的全部资源", "All resources available to this account"))}</p>
                <small>{tr("修改、外发、删除和付费仍需逐次确认。", "Changes, sends, deletes and charges still require review.")}</small>
              </div>
              <button type="button" className={compact ? "kl-cap-primary" : undefined}
                disabled={duplicate || target.resourceId === ""} onClick={() => onChange(target, true)}>
                {duplicate ? tr("已授权", "Granted") : tr("授权此操作", "Grant action")}
              </button>
            </div>
          </>
        ) : <p>{identity.connected ? tr("没有可授权的操作。", "No actions to grant.") : tr("连接后可授权。", "Connect to grant access.")}</p>}
      </section>
      {(!compact || mine.length > 0) && (
        <section className="kl-cap-block">
          <strong>{mine.length
            ? tr("已授权 · {count}", "Granted · {count}", { count: mine.length })
            : tr("尚未授权任何操作", "No operation access yet")}</strong>
          {mine.map((grant) => (
            <div className="kl-cap-row" key={JSON.stringify([grant.actionId, grant.projectId, grant.resourceId])}>
              <div className="kl-cap-grow">
                {actions.find((a) => a.id === grant.actionId)?.title ?? grant.actionId}
                <p>{grant.projectId
                  ? grant.projectId === projectId ? projectName ?? grant.projectId : grant.projectId
                  : tr("全部项目", "All projects")}
                  {" · "}{grant.resourceId ?? tr("全部资源", "All resources")}</p>
              </div>
              <button type="button" onClick={() => onChange(grant, false)}>{tr("撤销", "Revoke")}</button>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
