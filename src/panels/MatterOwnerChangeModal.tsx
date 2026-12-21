import { useId, useState } from "react";
import { Button, CapsuleSelect, Modal } from "../../packages/ui/index.js";
import type { AgentProfile, MatterSummary } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import { isPartnerSetupPending } from "../shared/matter-disposition";
import { errorText } from "./workspace-window-helpers";

export function matterOwnerCandidates(matter: MatterSummary, agents: readonly AgentProfile[]) {
  if (isPartnerSetupPending(matter)) return [];
  const orgId = matter.task.orgId ?? agents.find((agent) => agent.id === matter.ownerAgentId)?.orgId;
  return agents.filter((agent) => !agent.archived && agent.id !== matter.ownerAgentId && agent.orgId === orgId);
}

export function MatterOwnerChangeModal({ matter, agents, onChange, onClose }: {
  matter: MatterSummary;
  agents: readonly AgentProfile[];
  onChange: (taskId: string, ownerAgentId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const fieldId = useId();
  const [selectedId, setSelectedId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const currentOwner = agents.find((agent) => agent.id === matter.ownerAgentId);
  const candidates = matterOwnerCandidates(matter, agents);
  const selected = candidates.find((agent) => agent.id === selectedId);
  const placeholder = tr("选择伙伴", "Choose a partner");

  const changeOwner = async () => {
    if (!selected || saving) return;
    setSaving(true);
    setError("");
    try {
      await onChange(matter.task.id, selected.id);
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      size="compact"
      title={tr("更换负责人", "Change task owner")}
      description={tr(
        "「{title}」中后续未点名的消息将由新负责人接手。",
        'The new owner will handle future messages in "{title}" when no partner is mentioned.',
        { title: matter.task.title },
      )}
      aria-busy={saving || undefined}
      onCancel={() => { if (!saving) onClose(); }}
      actions={(
        <>
          <Button type="button" variant="text" disabled={saving} onClick={onClose}>{tr("取消", "Cancel")}</Button>
          <Button type="button" variant="filled" disabled={!selected || saving} onClick={() => { void changeOwner(); }}>
            {saving ? tr("更换中…", "Changing…") : tr("确认更换", "Confirm change")}
          </Button>
        </>
      )}
    >
      <div className="pp-onboard-field">
        <label className="pp-onboard-label" htmlFor={fieldId}>{tr("新负责人", "New owner")}</label>
        <CapsuleSelect
          id={fieldId}
          className="pp-onboard-select"
          selectedLabel={selected?.name ?? placeholder}
          value={selected?.id ?? ""}
          disabled={saving || candidates.length === 0}
          onChange={(event) => setSelectedId(event.target.value)}
        >
          <option value="" disabled>{placeholder}</option>
          {candidates.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </CapsuleSelect>
        {currentOwner && (
          <p className="pp-confirm-modal-desc">{tr("当前负责人：{name}", "Current owner: {name}", { name: currentOwner.name })}</p>
        )}
        {error && <p className="pp-onboard-error" role="alert">{error}</p>}
      </div>
    </Modal>
  );
}
