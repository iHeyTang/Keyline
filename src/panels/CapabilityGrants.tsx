import { useState } from "react";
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
  onChange: (grant: CapabilityGrant, enabled: boolean) => void;
}

export function CapabilityGrants({
  agentId, agentName, projectId, projectName, plugin, identity, grants, initialAction, initialResource, onChange,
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
  const target: CapabilityGrant | undefined = action && {
    slug: plugin.slug, endpointId: identity.endpointId, agentId, actionId: action.id,
    ...(scopeProject && projectId ? { projectId } : {}),
    ...(scopeResource && action.resourceKey ? { resourceId: resource.trim() } : {}),
  };
  const duplicate = target && mine.some((grant) =>
    grant.actionId === target.actionId && grant.projectId === target.projectId && grant.resourceId === target.resourceId);

  return (
    <div className="kl-cap-stack">
      <section className="kl-cap-block">
        <strong>{tr("允许「{name}」使用此账号", "Allow {name} to use this account", { name: agentName })}</strong>
        <p>{tr("仅授权所选操作。修改、外发、删除和付费仍需逐次确认。", "Only the selected action is granted. Changes, sends, deletes and charges still require review.")}</p>
        {action && target && identity.connected ? (
          <>
            <select aria-label={tr("授权操作", "Grant action")} value={action.id} onChange={(e) => {
              setSelected(e.target.value);
              setScopeResource(true);
              setResource("");
            }}>
              {actions.map((item) => <option key={item.id} value={item.id}>{item.title} · {capabilityRiskLabel(item.risk)}</option>)}
            </select>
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
            <p>{target.projectId ? projectName ?? target.projectId : tr("全部项目", "All projects")}
              {" · "}{target.resourceId ?? tr("账号可访问的全部资源", "All resources available to this account")}</p>
            <button type="button" disabled={duplicate || target.resourceId === ""} onClick={() => onChange(target, true)}>
              {duplicate ? tr("已授权", "Granted") : tr("授权此操作", "Grant action")}
            </button>
          </>
        ) : <p>{identity.connected ? tr("没有可授权的操作。", "No actions to grant.") : tr("连接后可授权。", "Connect to grant access.")}</p>}
      </section>
      <section className="kl-cap-block">
        <strong>{tr("该伙伴已有的权限", "Current access for this partner")}</strong>
        {!mine.length && <p>{tr("尚未授权此账号。", "No access to this account yet.")}</p>}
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
    </div>
  );
}
