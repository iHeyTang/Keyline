import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { formatCompactExternalUrl } from "../../packages/agent/approval-links.ts";
import type { ApprovalRequest } from "../../packages/agent/protocol.ts";
import {
  getSecretInputCopy,
  type ApprovalResolveOutcome,
  type ApprovalSecretInputMeta,
} from "../shared/approval-presentation.ts";
import { createImeCompositionGuard } from "../shared/ime-guard";
import { usePlatformCapabilities } from "../shared/platform-capabilities.ts";
import { useI18n } from "../shared/i18n";
import { ApprovalRichText, openApprovalLink } from "./ApprovalRichText";

export function SecretBlindInputForm({
  approval,
  secretMeta,
  compact = false,
  onSubmitted,
  onCancel,
  onOpenLink,
}: {
  approval: ApprovalRequest;
  secretMeta: ApprovalSecretInputMeta;
  compact?: boolean;
  onSubmitted?: () => Promise<void> | void;
  onCancel: () => Promise<ApprovalResolveOutcome | void> | ApprovalResolveOutcome | void;
  onOpenLink?: (href: string) => void;
}) {
  const { tr } = useI18n();
  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState("");
  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const imeRef = useRef(createImeCompositionGuard());
  const platformCaps = usePlatformCapabilities();
  const copy = getSecretInputCopy(secretMeta.targetKind, platformCaps.platform);

  useEffect(() => {
    setValues({});
    setRevealed({});
    setSubmitting(false);
    setErrorText("");
  }, [approval.id]);

  const requiredFields = secretMeta.fields.filter((field) => field.required !== false);
  const missingRequiredFields = requiredFields.filter((field) => !(values[field.id] ?? "").trim());
  const missingRequired = missingRequiredFields.length > 0;
  const hasAnyValue = secretMeta.fields.some((field) => Boolean((values[field.id] ?? "").trim()));
  const canSubmit = !submitting && !missingRequired && hasAnyValue;

  const handleSubmit = async () => {
    if (submitting) return;
    if (missingRequiredFields.length > 0) {
      const firstMissing = missingRequiredFields[0]!;
      inputRefs.current[firstMissing.id]?.focus();
      setErrorText(tr("请先填写必填项「{label}」。", 'Please fill in required field "{label}".', { label: firstMissing.label }));
      return;
    }
    if (!hasAnyValue) {
      const firstField = secretMeta.fields[0];
      if (firstField) inputRefs.current[firstField.id]?.focus();
      setErrorText(tr("请至少填写一项凭据后再提交。", "Please enter at least one credential before submitting."));
      return;
    }
    setSubmitting(true);
    setErrorText("");
    const payload: Record<string, string> = {};
    for (const field of secretMeta.fields) {
      const trimmed = (values[field.id] ?? "").trim();
      if (trimmed) payload[field.id] = trimmed;
    }
    try {
      await invoke("agent_secret_approval_submit", {
        approvalId: approval.id,
        values: payload,
      });
      // Immediately clear plaintext from React memory once Rust finishes blind-writing.
      setValues({});
      setRevealed({});
      window.dispatchEvent(new CustomEvent("keyline:secret-approval-submitted", {
        detail: {
          approvalId: approval.id,
          rootTaskId: approval.rootTaskId,
        },
      }));
      if (secretMeta.targetKind === "tool_secret" && (secretMeta.toolId || secretMeta.toolSlug)) {
        window.dispatchEvent(new CustomEvent("keyline:tool-secret-updated", {
          detail: {
            toolId: secretMeta.toolId,
            toolSlug: secretMeta.toolSlug,
          },
        }));
      } else if (secretMeta.targetKind === "keychain_generic") {
        window.dispatchEvent(new CustomEvent("keyline:tool-secret-updated", {
          detail: {
            service: secretMeta.service,
            account: secretMeta.account,
          },
        }));
      }
      await onSubmitted?.();
    } catch (err) {
      setErrorText(typeof err === "string" ? err : err instanceof Error ? err.message : copy.submitErrorFallback);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (submitting) return;
    setSubmitting(true);
    setErrorText("");
    try {
      const outcome = await onCancel();
      if (outcome && typeof outcome === "object" && "ok" in outcome && !outcome.ok) {
        setErrorText(outcome.error || tr("取消操作失败，请稍后重试。", "Failed to cancel. Please try again."));
        return;
      }
      setValues({});
      setRevealed({});
    } catch (err) {
      setErrorText(typeof err === "string" ? err : err instanceof Error ? err.message : tr("取消操作失败，请稍后重试。", "Failed to cancel. Please try again."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      className="pp-secret-blind-form"
      data-compact={compact || undefined}
      data-keyline-selectable=""
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        void handleSubmit();
      }}
    >
      <div className="pp-secret-body">
        <div
          className="pp-secret-privacy-banner"
          data-ephemeral={copy.isEphemeral || undefined}
        >
        {copy.isEphemeral ? (
          <svg
            className="pp-secret-lock-icon"
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="8" cy="8.5" r="5.25" />
            <path d="M8 5.75V8.5l2 1.25" />
            <path d="M6.25 1.75h3.5" />
          </svg>
        ) : (
          <svg
            className="pp-secret-lock-icon"
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="3.25" y="7" width="9.5" height="6.75" rx="1.75" />
            <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
          </svg>
        )}
        <span>{copy.privacyBanner}</span>
      </div>

      <div className="pp-secret-target-row">
        <span className="pp-secret-target-label">{copy.targetRowLabel}</span>
        <span className="pp-secret-target-value pp-mono">{secretMeta.targetSummary}</span>
      </div>

      {secretMeta.actionUrl && (
        <div className="pp-secret-action-link-row">
          <span className="pp-secret-target-label">{tr("获取页面", "Source page")}</span>
          <a
            href={secretMeta.actionUrl}
            className="pp-secret-action-link"
            title={secretMeta.actionUrl}
            onClick={(e) => {
              e.preventDefault();
              openApprovalLink(secretMeta.actionUrl!, onOpenLink);
            }}
          >
            <span className="pp-mono pp-secret-action-url">
              {secretMeta.actionLabel || formatCompactExternalUrl(secretMeta.actionUrl, 58)}
            </span>
            <span className="pp-secret-action-open" aria-hidden="true">{tr("打开 ↗", "Open ↗")}</span>
          </a>
        </div>
      )}

      <div className="pp-secret-fields">
        {secretMeta.fields.map((field, index) => {
          const isShown = Boolean(revealed[field.id]);
          const val = values[field.id] ?? "";
          const inputId = `pp-secret-${approval.id}-${field.id}`;
          return (
            <div key={field.id} className="pp-secret-field">
              <div className="pp-secret-field-head">
                <label htmlFor={inputId} className="pp-secret-field-label">
                  {field.label}
                  {field.required !== false && <span className="pp-secret-required" aria-hidden="true">*</span>}
                </label>
                {field.targetKey && field.targetKey !== field.label && (
                  <span className="pp-secret-field-key pp-mono">{field.targetKey}</span>
                )}
              </div>
              <div className="pp-secret-input-wrap">
                <input
                  ref={(el) => { inputRefs.current[field.id] = el; }}
                  id={inputId}
                  type={isShown ? "text" : "password"}
                  className="pp-decision-note-input pp-secret-input"
                  value={val}
                  disabled={submitting}
                  autoFocus={index === 0}
                  autoComplete="new-password"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  placeholder={field.placeholder || tr("粘贴或输入 {label}…", "Paste or enter {label}…", { label: field.label })}
                  onCompositionStart={() => imeRef.current.onCompositionStart()}
                  onCompositionEnd={(e) => imeRef.current.onCompositionEnd(e)}
                  onBlur={() => imeRef.current.onBlur()}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    if (imeRef.current.shouldIgnoreKeyDown(e)) return;
                    const nextMissing = secretMeta.fields
                      .slice(index + 1)
                      .find((f) => f.required !== false && !(values[f.id] ?? "").trim())
                      ?? missingRequiredFields.find((f) => f.id !== field.id);
                    if (nextMissing) {
                      e.preventDefault();
                      inputRefs.current[nextMissing.id]?.focus();
                      return;
                    }
                    if (!canSubmit) {
                      e.preventDefault();
                      void handleSubmit();
                    }
                  }}
                  onChange={(e) => {
                    const next = e.target.value;
                    setValues((prev) => ({ ...prev, [field.id]: next }));
                    if (errorText) setErrorText("");
                  }}
                />
                <button
                  type="button"
                  className="pp-secret-reveal-btn"
                  disabled={submitting}
                  aria-label={isShown ? tr("隐藏明文", "Hide secret") : tr("显示明文", "Show secret")}
                  onClick={() => setRevealed((prev) => ({ ...prev, [field.id]: !prev[field.id] }))}
                >
                  {isShown ? tr("隐藏", "Hide") : tr("显示", "Show")}
                </button>
              </div>
              {field.hint && (
                <div className="pp-secret-field-hint">
                  <ApprovalRichText text={field.hint} onOpenLink={onOpenLink} />
                </div>
              )}
            </div>
          );
        })}
        </div>
      </div>

      <div className="pp-secret-footer">
        {errorText && (
          <div className="pp-secret-error" role="alert">
            {errorText}
          </div>
        )}

        <div className="pp-secret-actions">
          {missingRequired && requiredFields.length > 1 && (
            <span className="pp-secret-progress">
              {tr("还差 {count} 项必填", "{count} required left", { count: missingRequiredFields.length })}
            </span>
          )}
          <div className="pp-secret-action-btns">
            <Button
              type="button"
              variant="glass"
              disabled={submitting}
              data-destructive=""
              onClick={() => { void handleCancel(); }}
            >
              {copy.cancelLabel}
            </Button>
            <button
              type="submit"
              className="pp-btn-primary"
              disabled={!canSubmit}
            >
              {submitting ? copy.submittingLabel : copy.submitLabel}
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}
