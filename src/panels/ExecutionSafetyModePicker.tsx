import { useEffect, useRef, useState } from "react";
import type { ExecutionSafetyMode, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import {
  EXECUTION_SAFETY_MODE_META,
  EXECUTION_SAFETY_MODE_ORDER,
  resolveEffectiveSafetyMode,
  resolveSafetyModeEngineHint,
} from "../shared/execution-safety-modes.ts";
import { useI18n } from "../shared/i18n";

function SafetyModeIcon({ mode }: { mode: ExecutionSafetyMode }) {
  if (mode === "full_auto") {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 2 13 4v3.8c0 3.2-2.1 5.4-5 6.4-2.9-1-5-3.2-5-6.4V4l5-2Z" />
        <path d="M8.5 5.2 6.4 8.3h2.2L7.5 11" />
      </svg>
    );
  }
  if (mode === "auto_approve") {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 2 13 4v3.8c0 3.2-2.1 5.4-5 6.4-2.9-1-5-3.2-5-6.4V4l5-2Z" />
        <path d="M8 5.2 8.7 7.1 10.6 7.8 8.7 8.5 8 10.4 7.3 8.5 5.4 7.8 7.3 7.1 8 5.2Z" />
      </svg>
    );
  }
  if (mode === "readonly") {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.2 8s2.2-3.8 5.8-3.8S13.8 8 13.8 8s-2.2 3.8-5.8 3.8S2.2 8 2.2 8Z" />
        <circle cx="8" cy="8" r="1.7" />
      </svg>
    );
  }
  if (mode === "workspace_write") {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 2 13 4v3.8c0 3.2-2.1 5.4-5 6.4-2.9-1-5-3.2-5-6.4V4l5-2Z" />
        <path d="m5.8 8.1 1.5 1.5 3-3.1" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2 13 4v3.8c0 3.2-2.1 5.4-5 6.4-2.9-1-5-3.2-5-6.4V4l5-2Z" />
      <path d="M6.8 6.4a1.3 1.3 0 1 1 1.9 1.1c-.5.3-.7.6-.7 1.1" />
      <circle cx="8" cy="10.7" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function ExecutionSafetyModePicker({
  partnerName,
  partnerDefaultMode,
  sessionOverrideMode,
  scopeLabel,
  provider,
  disabled = false,
  savingDefault = false,
  onSelectMode,
  onResetToDefault,
  onSetAsPartnerDefault,
}: {
  partnerName?: string;
  partnerDefaultMode?: ExecutionSafetyMode;
  sessionOverrideMode?: ExecutionSafetyMode | null;
  scopeLabel?: string;
  provider?: Pick<RuntimeProviderRecord, "preset" | "name" | "command"> | null;
  disabled?: boolean;
  savingDefault?: boolean;
  onSelectMode: (mode: ExecutionSafetyMode) => void;
  onResetToDefault?: () => void;
  onSetAsPartnerDefault?: (mode: ExecutionSafetyMode) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const resolvedScopeLabel = scopeLabel ?? tr("当前会话", "this session");
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const { defaultMode, effectiveMode, isOverridden } = resolveEffectiveSafetyMode(
    partnerDefaultMode,
    sessionOverrideMode,
  );
  const currentMeta = EXECUTION_SAFETY_MODE_META[effectiveMode];
  const engineHint = resolveSafetyModeEngineHint(effectiveMode, provider);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="pp-safety-picker" ref={rootRef}>
      <button
        type="button"
        className="pp-safety-trigger"
        data-tone={currentMeta.tone}
        data-open={open || undefined}
        data-overridden={isOverridden || undefined}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          isOverridden
            ? tr(
              "审批方式：{current}（{scopeLabel}已覆盖 · 伙伴默认：{fallback}）· {engineHint}",
              "Approval mode: {current} (overridden for {scopeLabel} · Partner default: {fallback}) · {engineHint}",
              {
                current: currentMeta.shortLabel,
                scopeLabel: resolvedScopeLabel,
                fallback: EXECUTION_SAFETY_MODE_META[defaultMode].shortLabel,
                engineHint,
              },
            )
            : tr(
              "审批方式：{current}（{engineHint}）",
              "Approval mode: {current} ({engineHint})",
              {
                current: currentMeta.shortLabel,
                engineHint,
              },
            )
        }
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((prev) => !prev)}
      >
        <SafetyModeIcon mode={effectiveMode} />
        <span className="pp-safety-trigger-label">{currentMeta.shortLabel}</span>
        {isOverridden && <span className="pp-safety-override-dot" aria-hidden="true" />}
        <svg
          className="pp-safety-trigger-chevron"
          width="11"
          height="11"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m3.5 4.75 2.5 2.5 2.5-2.5" />
        </svg>
      </button>

      {open && (
        <div className="pp-safety-popover" role="menu" aria-label={tr("选择审批方式", "Choose approval mode")}>
          <div className="pp-safety-popover-head">
            <span className="pp-safety-popover-title">{tr("审批方式", "Approval Mode")}</span>
            {provider?.name && (
              <span className="pp-safety-popover-engine pp-mono">{provider.name}</span>
            )}
          </div>

          <div className="pp-safety-popover-list">
            {EXECUTION_SAFETY_MODE_ORDER.map((mode) => {
              const meta = EXECUTION_SAFETY_MODE_META[mode];
              const isSelected = mode === effectiveMode;
              const isDefault = mode === defaultMode;
              const hint = resolveSafetyModeEngineHint(mode, provider);
              return (
                <button
                  key={mode}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isSelected}
                  className="pp-safety-option"
                  data-tone={meta.tone}
                  data-selected={isSelected || undefined}
                  onClick={() => {
                    if (mode === defaultMode && onResetToDefault) {
                      onResetToDefault();
                    } else {
                      onSelectMode(mode);
                    }
                    setOpen(false);
                  }}
                >
                  <span className="pp-safety-option-icon" data-tone={meta.tone}>
                    <SafetyModeIcon mode={mode} />
                  </span>
                  <span className="pp-safety-option-copy">
                    <span className="pp-safety-option-top">
                      <span className="pp-safety-option-name">{meta.shortLabel}</span>
                      {isDefault && <span className="pp-safety-default-tag">{tr("伙伴默认", "Partner default")}</span>}
                    </span>
                    <span className="pp-safety-option-desc">{meta.description}</span>
                    <span className="pp-safety-option-hint">{hint}</span>
                  </span>
                  <span className="pp-safety-option-check" aria-hidden="true">
                    {isSelected && (
                      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="m3.5 8.5 3 3 6-6.5" />
                      </svg>
                    )}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="pp-safety-popover-foot">
            {isOverridden && onSetAsPartnerDefault ? (
              <>
                {onResetToDefault && (
                  <button
                    type="button"
                    className="pp-text-link"
                    disabled={savingDefault}
                    onClick={() => {
                      onResetToDefault();
                      setOpen(false);
                    }}
                  >
                    {tr("恢复默认", "Reset to default")}
                  </button>
                )}
                <button
                  type="button"
                  className="pp-safety-save-default-btn"
                  disabled={savingDefault}
                  onClick={() => {
                    void Promise.resolve(onSetAsPartnerDefault(effectiveMode)).then(() => {
                      setOpen(false);
                    });
                  }}
                >
                  {savingDefault
                    ? tr("保存中…", "Saving…")
                    : partnerName
                      ? tr("设为「{partnerName}」默认", "Set as default for {partnerName}", { partnerName })
                      : tr("设为伙伴默认", "Set as Partner default")}
                </button>
              </>
            ) : (
              <span className="pp-safety-popover-note">
                {tr(
                  "默认继承伙伴策略，切换仅对{scopeLabel}生效",
                  "Inherits the Partner's default policy; changes apply only to {scopeLabel}",
                  { scopeLabel: resolvedScopeLabel },
                )}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
