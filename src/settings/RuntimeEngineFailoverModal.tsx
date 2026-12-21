import { useState, type FormEvent } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type { RuntimeEngineFailoverPolicy } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import { SettingsSelect } from "./controls";
import { keylineAiDisclosure } from "../panels/KeylineAiAccess";
import { errorMessage } from "./Preferences";

interface BackupChoice {
  key: string;
  name: string;
  isKeylineAI?: boolean;
}

export function RuntimeEngineFailoverModal({
  engineName,
  policy,
  choices,
  quotaReadable,
  onClose,
  onSave,
}: {
  engineName: string;
  policy?: RuntimeEngineFailoverPolicy;
  choices: BackupChoice[];
  quotaReadable: boolean;
  onClose: () => void;
  onSave: (policy: RuntimeEngineFailoverPolicy) => Promise<void>;
}) {
  const { tr } = useI18n();
  const [order, setOrder] = useState(policy?.backupEngineKeys ?? []);
  const [reserve, setReserve] = useState(String(policy?.reservePercent ?? 0));
  const [preferred, setPreferred] = useState(policy?.preferredEngineKey ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const nameFor = (key: string) => choices.find((choice) => choice.key === key)?.name;
  const remainingChoices = choices.filter((choice) => !order.includes(choice.key));
  const usableOrder = order.filter(nameFor);
  const addLabel = remainingChoices.length
    ? tr("添加备用引擎…", "Add backup engine…")
    : tr("没有其他可加入的引擎", "No more engines to add");
  const automaticLabel = tr("自动切换", "Automatic");
  const modeLabel = nameFor(preferred) ?? automaticLabel;

  function move(index: number, direction: -1 | 1) {
    const next = [...order];
    const target = index + direction;
    [next[index], next[target]] = [next[target]!, next[index]!];
    setOrder(next);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await onSave({
        backupEngineKeys: usableOrder,
        reservePercent: Number(reserve),
        ...(usableOrder.includes(preferred) ? { preferredEngineKey: preferred } : {}),
      });
      onClose();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      className="rt-sheet-modal"
      title={tr("{name} 的备用引擎", "Backup Engines for {name}", { name: engineName })}
      onCancel={() => { if (!saving) onClose(); }}
      actions={(
        <>
          <div className="rt-path-modal-spacer" />
          <Button variant="text" disabled={saving} onClick={onClose}>{tr("取消", "Cancel")}</Button>
          <Button variant="filled" className="rt-sheet-primary-btn" type="submit" form="rt-failover-form" disabled={saving}>
            {saving ? tr("保存中…", "Saving…") : tr("保存", "Save")}
          </Button>
        </>
      )}
    >
      <form id="rt-failover-form" className="rt-slot-form" onSubmit={(event) => { void save(event); }}>
        <p className="rt-slot-row-sub">
          {tr("绑定此引擎的伙伴共用此设置。主引擎限流或不可用时，按下列顺序接力。",
            "All partners bound to this engine share these settings. Backups run in this order when the main engine is rate-limited or unavailable.")}
        </p>
        <div className="rt-slot-group">
          {order.map((key, index) => {
            const name = nameFor(key) ?? tr("已停用或移除的引擎", "Disabled or removed engine");
            return (
              <div key={key} className="rt-slot-row">
                <span className="rt-slot-row-label">{index + 1}. {name}</span>
                <div className="rt-failover-order-actions">
                  <button type="button" className="rt-icon-btn" disabled={saving || index === 0}
                    aria-label={tr("上移 {name}", "Move {name} up", { name })} onClick={() => move(index, -1)}>↑</button>
                  <button type="button" className="rt-icon-btn" disabled={saving || index === order.length - 1}
                    aria-label={tr("下移 {name}", "Move {name} down", { name })} onClick={() => move(index, 1)}>↓</button>
                  <button type="button" className="rt-icon-btn" disabled={saving}
                    aria-label={tr("移除 {name}", "Remove {name}", { name })}
                    onClick={() => {
                      setOrder(order.filter((candidate) => candidate !== key));
                      if (preferred === key) setPreferred("");
                    }}>×</button>
                </div>
              </div>
            );
          })}
          <div className="rt-slot-row">
            <SettingsSelect
              className="rt-failover-select"
              aria-label={tr("添加备用引擎", "Add backup engine")}
              value=""
              selectedLabel={addLabel}
              disabled={saving || !remainingChoices.length}
              onChange={(event) => setOrder([...order, event.target.value])}
            >
              <option value="" disabled>{addLabel}</option>
              {remainingChoices.map((choice) => <option key={choice.key} value={choice.key}>{choice.name}</option>)}
            </SettingsSelect>
          </div>
        </div>

        {choices.some((choice) => choice.isKeylineAI && order.includes(choice.key)) && (
          <p className="rt-slot-row-sub">{keylineAiDisclosure()}</p>
        )}
        <div className="rt-slot-group">
          <div className="rt-slot-row rt-slot-row-tall">
            <div className="rt-slot-row-stack">
              <label className="rt-slot-row-label" htmlFor="rt-failover-mode">{tr("新任务使用", "Run New Tasks On")}</label>
              <span className="rt-slot-row-sub">
                {tr("手动切换后，选择「自动切换」即可恢复按额度和可用状态调度。",
                  "After switching manually, select Automatic to resume routing by quota and availability.")}
              </span>
            </div>
            <SettingsSelect
              id="rt-failover-mode"
              className="rt-failover-select"
              value={usableOrder.includes(preferred) ? preferred : ""}
              selectedLabel={modeLabel}
              disabled={saving || !usableOrder.length}
              onChange={(event) => setPreferred(event.target.value)}
            >
              <option value="">{automaticLabel}</option>
              {usableOrder.map((key) => <option key={key} value={key}>{nameFor(key)}</option>)}
            </SettingsSelect>
          </div>
          <div className="rt-slot-row rt-slot-row-tall">
            <div className="rt-slot-row-stack">
              <label className="rt-slot-row-label" htmlFor="rt-failover-reserve">{tr("自动切换阈值", "Automatic Switching Threshold")}</label>
              <span className="rt-slot-row-sub">
                {tr("自动模式下，主引擎剩余额度不高于此值时优先使用备用引擎。备用都不可用时，仍可使用主引擎的剩余额度。设为 0 关闭阈值。",
                  "In Automatic mode, prefer backups at or below this level. If none are available, the main engine can still use its remaining quota. Set to 0 to disable the threshold.")}
              </span>
              {!quotaReadable && (
                <span className="rt-slot-row-sub">
                  {tr("当前未读到额度百分比，仍可手动切换或在限流时自动接力。",
                    "Quota percentage is currently unavailable. Manual switching and failover on rate limits remain available.")}
                </span>
              )}
            </div>
            <div className="rt-slot-num-control">
              <input
                id="rt-failover-reserve"
                type="number"
                min={0}
                max={99}
                className="rt-slot-num-input"
                value={reserve}
                disabled={saving || !usableOrder.length}
                onChange={(event) => setReserve(event.target.value)}
              />
              <span className="rt-slot-num-unit">%</span>
            </div>
          </div>
        </div>
        {error && <p className="rt-path-modal-error" role="alert">{error}</p>}
      </form>
    </Modal>
  );
}
