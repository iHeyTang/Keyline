import { useEffect, useMemo, useRef, useState } from "react";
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

function formatDepStateLabel(matter: MatterSummary): string {
  const state = resolveMatterInteractionState(matter);
  if (state === "in_progress") return "推进中";
  if (state === "waiting") return "已搁置";
  if (state === "awaiting_approval") return "待拍板";
  return "待处理";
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
  const [depMenuOpen, setDepMenuOpen] = useState(false);
  const [depQuery, setDepQuery] = useState("");
  const [wakePreset, setWakePreset] = useState<WaitPreset>("none");
  const [customDateTime, setCustomDateTime] = useState("");
  const [reason, setReason] = useState("");
  const [autoResume, setAutoResume] = useState(false);
  const [autoResumePrompt, setAutoResumePrompt] = useState("");
  const depDropdownRef = useRef<HTMLDivElement | null>(null);
  const depSearchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open || !matter) return;
    const prev = matter.waitingMeta;
    setSelectedDepIds(prev?.waitForMatterIds ?? []);
    setDepMenuOpen(false);
    setDepQuery("");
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

  const candidateDepsById = useMemo(
    () => new Map(candidateDeps.map((m) => [m.task.id, m])),
    [candidateDeps],
  );

  const filteredDeps = useMemo(() => {
    const q = depQuery.trim().toLowerCase();
    if (!q) return candidateDeps;
    return candidateDeps.filter((dep) => dep.task.title.toLowerCase().includes(q));
  }, [candidateDeps, depQuery]);

  const selectedDeps = useMemo(
    () => selectedDepIds
      .map((id) => candidateDepsById.get(id))
      .filter((m): m is MatterSummary => Boolean(m)),
    [selectedDepIds, candidateDepsById],
  );

  useEffect(() => {
    if (!depMenuOpen) return;
    if (candidateDeps.length > 5) {
      requestAnimationFrame(() => depSearchRef.current?.focus({ preventScroll: true }));
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && depDropdownRef.current?.contains(target)) return;
      setDepMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setDepMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [depMenuOpen, candidateDeps.length]);

  if (!open || !matter) return null;

  const hasWakeTrigger = selectedDepIds.length > 0 || wakePreset !== "none";
  const isEditingExisting = matter.disposition === "waiting";

  const toggleDep = (id: string) => {
    setSelectedDepIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
    setDepMenuOpen(false);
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

  const depTriggerLabel = selectedDeps.length === 0
    ? "不依赖其他任务"
    : selectedDeps.length === 1
      ? selectedDeps[0]!.task.title
      : `已选 ${selectedDeps.length} 个前置任务`;

  return (
    <Modal
      open={open}
      title={isEditingExisting ? `搁置条件 · ${matter.task.title}` : `设置搁置条件 · ${matter.task.title}`}
      description="可选配置前置任务、定时提醒或备注；条件达成或到点后会自动回到「待我处理」。"
      className="pp-wait-matter-modal"
      onCancel={onCancel}
      actions={(
        <>
          <Button variant="text" disabled={busy} onClick={onCancel}>取消</Button>
          <Button
            variant="filled"
            className="agent-modal-primary"
            disabled={busy}
            onClick={() => { void handleSubmit(); }}
          >
            {busy ? "保存中…" : (isEditingExisting ? "保存条件" : "确认搁置")}
          </Button>
        </>
      )}
    >
      <div className="pp-wait-modal-body">
        {candidateDeps.length > 0 && (
          <div className="pp-wait-section">
            <div className="pp-wait-section-title">等另一个任务完成（可选）</div>
            <div className="pp-wait-dep-dropdown" ref={depDropdownRef}>
              <button
                type="button"
                className="pp-wait-dep-trigger"
                data-open={depMenuOpen || undefined}
                data-placeholder={selectedDeps.length === 0 || undefined}
                data-has-clear={selectedDeps.length > 0 || undefined}
                aria-haspopup="listbox"
                aria-expanded={depMenuOpen}
                onClick={() => {
                  setDepMenuOpen((openNow) => {
                    if (openNow) return false;
                    setDepQuery("");
                    return true;
                  });
                }}
              >
                <span className="pp-wait-dep-trigger-text">{depTriggerLabel}</span>
                <svg
                  className="pp-wait-dep-caret"
                  data-open={depMenuOpen || undefined}
                  width="12"
                  height="12"
                  viewBox="0 0 12 12"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m3 4.5 3 3 3-3" />
                </svg>
              </button>
              {selectedDeps.length > 0 && (
                <button
                  type="button"
                  className="pp-wait-dep-clear"
                  aria-label="清空前置任务"
                  onClick={() => {
                    setSelectedDepIds([]);
                    setDepMenuOpen(false);
                  }}
                >
                  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                    <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
                  </svg>
                </button>
              )}

              {depMenuOpen && (
                <div className="pp-wait-dep-menu" role="listbox" aria-label="选择前置任务" aria-multiselectable="true">
                  {candidateDeps.length > 5 && (
                    <div className="pp-wait-dep-search-wrap">
                      <input
                        ref={depSearchRef}
                        type="text"
                        className="pp-wait-dep-search"
                        value={depQuery}
                        placeholder="搜索任务名称…"
                        onChange={(e) => setDepQuery(e.target.value)}
                      />
                    </div>
                  )}
                  <div className="pp-wait-dep-options" data-searchable={candidateDeps.length > 5 || undefined}>
                    {!depQuery.trim() && (
                      <button
                        type="button"
                        role="option"
                        aria-selected={selectedDepIds.length === 0}
                        className="pp-wait-dep-option"
                        data-selected={selectedDepIds.length === 0 || undefined}
                        onClick={() => {
                          setSelectedDepIds([]);
                          setDepMenuOpen(false);
                        }}
                      >
                        <span className="pp-wait-dep-check" aria-hidden="true">
                          {selectedDepIds.length === 0 ? "✓" : ""}
                        </span>
                        <span className="pp-wait-dep-title pp-wait-dep-none">不依赖其他任务</span>
                      </button>
                    )}
                    {filteredDeps.length === 0 ? (
                      <div className="pp-wait-dep-empty">没有匹配的任务</div>
                    ) : (
                      filteredDeps.map((dep) => {
                        const checked = selectedDepIds.includes(dep.task.id);
                        return (
                          <button
                            key={dep.task.id}
                            type="button"
                            role="option"
                            aria-selected={checked}
                            className="pp-wait-dep-option"
                            data-selected={checked || undefined}
                            onClick={() => toggleDep(dep.task.id)}
                          >
                            <span className="pp-wait-dep-check" aria-hidden="true">{checked ? "✓" : ""}</span>
                            <span className="pp-wait-dep-title">{dep.task.title}</span>
                            <span className="pp-wait-dep-state">{formatDepStateLabel(dep)}</span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>

            {selectedDeps.length > 1 && (
              <div className="pp-wait-dep-tags">
                {selectedDeps.map((dep) => (
                  <span key={dep.task.id} className="pp-wait-dep-tag">
                    <span className="pp-wait-dep-tag-label">{dep.task.title}</span>
                    <button
                      type="button"
                      className="pp-wait-dep-tag-remove"
                      aria-label={`移除前置任务 ${dep.task.title}`}
                      onClick={() => setSelectedDepIds((prev) => prev.filter((id) => id !== dep.task.id))}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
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
              className="pp-wait-datetime-input"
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
                className="keyline-checkbox"
                checked={autoResume}
                onChange={(e) => setAutoResume(e.target.checked)}
              />
              <span className="pp-wait-checkbox-copy">
                <strong>条件达成后自动续跑下一步</strong>
                <small>不勾选时默认回到「待我处理」等你确认</small>
              </span>
            </label>
            {autoResume && (
              <input
                type="text"
                className="pp-wait-note-input"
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
            className="pp-wait-note-input"
            value={reason}
            placeholder="例如：等飞书上产品确认文案、晚上真机测一下…"
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />
        </div>
      </div>
    </Modal>
  );
}
