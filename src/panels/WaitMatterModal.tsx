import { useEffect, useMemo, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type { MatterSummary, MatterWaitingMeta } from "../../packages/agent/protocol.ts";
import { resolveMatterInteractionState } from "../shared/matter-disposition";

type WaitPreset = "none" | "1h" | "evening" | "tomorrow" | "custom";

function computePresetWakeAt(preset: WaitPreset, customDateTime: string): number | undefined {
  const now = new Date();
  if (preset === "1h") {
    return now.getTime() + 60 * 60 * 1000;
  }
  if (preset === "evening") {
    const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 18, 0, 0, 0);
    if (target.getTime() <= now.getTime() + 15 * 60 * 1000) {
      target.setDate(target.getDate() + 1);
    }
    return target.getTime();
  }
  if (preset === "tomorrow") {
    const target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0);
    return target.getTime();
  }
  if (preset === "custom" && customDateTime.trim()) {
    const parsed = new Date(customDateTime);
    if (Number.isFinite(parsed.getTime()) && parsed.getTime() > Date.now()) {
      return parsed.getTime();
    }
  }
  return undefined;
}

const QUICK_REASONS = ["等外部回复", "稍后再细看", "晚上自己验证", "先放一放"];

export function WaitMatterModal({
  open,
  matter,
  allMatters,
  initialReason,
  busy = false,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  matter: MatterSummary | null;
  allMatters: readonly MatterSummary[];
  initialReason?: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (waitingMeta: MatterWaitingMeta) => Promise<void> | void;
}) {
  const [selectedDepIds, setSelectedDepIds] = useState<string[]>([]);
  const [wakePreset, setWakePreset] = useState<WaitPreset>("none");
  const [customDateTime, setCustomDateTime] = useState("");
  const [reason, setReason] = useState("");
  const [autoResume, setAutoResume] = useState(false);
  const [autoResumePrompt, setAutoResumePrompt] = useState("");

  useEffect(() => {
    if (!open || !matter) return;
    const prev = matter.waitingMeta;
    setSelectedDepIds(prev?.waitForMatterIds ?? []);
    setWakePreset(prev?.wakeAt ? "custom" : "none");
    if (prev?.wakeAt) {
      const d = new Date(prev.wakeAt);
      const local = new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
      setCustomDateTime(local);
    } else {
      const nextHour = new Date(Date.now() + 2 * 60 * 60 * 1000);
      const local = new Date(nextHour.getTime() - nextHour.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
      setCustomDateTime(local);
    }
    setReason(prev?.reason ?? initialReason?.trim() ?? "");
    setAutoResume(prev?.onWakeAction === "auto_resume");
    setAutoResumePrompt(prev?.autoResumePrompt ?? "");
  }, [open, matter, initialReason]);

  const candidateDeps = useMemo(() => {
    if (!matter) return [];
    return allMatters.filter((m) => {
      if (m.task.id === matter.task.id) return false;
      const state = resolveMatterInteractionState(m);
      return state !== "closed";
    });
  }, [allMatters, matter]);

  if (!open || !matter) return null;

  const hasWakeTrigger = selectedDepIds.length > 0 || wakePreset !== "none";

  const toggleDep = (id: string) => {
    setSelectedDepIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const handleSubmit = async () => {
    if (busy) return;
    const wakeAt = computePresetWakeAt(wakePreset, customDateTime);
    const meta: MatterWaitingMeta = {
      ...(reason.trim() ? { reason: reason.trim() } : {}),
      ...(selectedDepIds.length > 0 ? { waitForMatterIds: selectedDepIds, waitMode: "all" } : {}),
      ...(wakeAt ? { wakeAt } : {}),
      ...(hasWakeTrigger && autoResume ? {
        onWakeAction: "auto_resume",
        ...(autoResumePrompt.trim() ? { autoResumePrompt: autoResumePrompt.trim() } : {}),
      } : { onWakeAction: "notify_user" }),
      setAt: Date.now(),
    };
    await onConfirm(meta);
  };

  return (
    <Modal
      open={open}
      title={`搁置任务 · ${matter.task.title}`}
      className="pp-wait-matter-modal"
      onCancel={onCancel}
    >
      <div className="pp-wait-modal-body">
        <p className="pp-wait-modal-lead">
          将此任务移入「已搁置」，不占眼前待办；条件达成或到点后会自动回到「待我处理」。
        </p>

        {candidateDeps.length > 0 && (
          <div className="pp-wait-section">
            <div className="pp-wait-section-title">等另一个任务完成（可选）</div>
            <div className="pp-wait-dep-list">
              {candidateDeps.slice(0, 8).map((dep) => {
                const checked = selectedDepIds.includes(dep.task.id);
                const depState = resolveMatterInteractionState(dep);
                return (
                  <button
                    key={dep.task.id}
                    type="button"
                    className="pp-wait-dep-chip"
                    data-selected={checked || undefined}
                    onClick={() => toggleDep(dep.task.id)}
                  >
                    <span className="pp-wait-dep-check" aria-hidden="true">{checked ? "✓" : ""}</span>
                    <span className="pp-wait-dep-title">{dep.task.title}</span>
                    <span className="pp-wait-dep-state">
                      {depState === "in_progress" ? "推进中" : depState === "waiting" ? "已搁置" : depState === "awaiting_approval" ? "待拍板" : "待处理"}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="pp-wait-section">
          <div className="pp-wait-section-title">到点再提醒我（可选）</div>
          <div className="pp-wait-preset-row">
            {([
              ["none", "不设定时"],
              ["1h", "1 小时后"],
              ["evening", "今天 18:00"],
              ["tomorrow", "明早 09:00"],
              ["custom", "自定义"],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className="pp-wait-preset-btn"
                data-active={wakePreset === key || undefined}
                onClick={() => setWakePreset(key)}
              >
                {label}
              </button>
            ))}
          </div>
          {wakePreset === "custom" && (
            <input
              type="datetime-local"
              className="keyline-input pp-wait-datetime-input"
              value={customDateTime}
              onChange={(e) => setCustomDateTime(e.target.value)}
            />
          )}
        </div>

        {hasWakeTrigger && (
          <div className="pp-wait-section pp-wait-autoresume-box">
            <label className="pp-wait-checkbox-row">
              <input
                type="checkbox"
                checked={autoResume}
                onChange={(e) => setAutoResume(e.target.checked)}
              />
              <span>
                <strong>条件达成后自动续跑下一步</strong>
                <small>不勾选时默认回到「待我处理」等你确认</small>
              </span>
            </label>
            {autoResume && (
              <input
                type="text"
                className="keyline-input pp-wait-note-input"
                value={autoResumePrompt}
                placeholder="可选：写明自动续跑时给伙伴的下一步指令…"
                onChange={(e) => setAutoResumePrompt(e.target.value)}
              />
            )}
          </div>
        )}

        <div className="pp-wait-section">
          <div className="pp-wait-section-title">搁置备注（可选）</div>
          <div className="pp-wait-quick-reasons">
            {QUICK_REASONS.map((presetReason) => (
              <button
                key={presetReason}
                type="button"
                className="pp-wait-reason-chip"
                data-active={reason === presetReason || undefined}
                onClick={() => setReason((curr) => (curr === presetReason ? "" : presetReason))}
              >
                {presetReason}
              </button>
            ))}
          </div>
          <input
            type="text"
            className="keyline-input pp-wait-note-input"
            value={reason}
            placeholder="例如：等飞书上产品确认文案、晚上真机测一下…"
            onChange={(e) => setReason(e.target.value)}
          />
        </div>

        <div className="pp-wait-modal-actions">
          <Button variant="glass" disabled={busy} onClick={onCancel}>取消</Button>
          <button
            type="button"
            className="pp-btn-primary"
            disabled={busy}
            onClick={() => { void handleSubmit(); }}
          >
            {busy ? "保存中…" : (matter.disposition === "waiting" ? "保存搁置条件" : "确认搁置")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
