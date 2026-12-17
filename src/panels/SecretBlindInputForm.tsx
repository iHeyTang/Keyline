import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { formatCompactExternalUrl } from "../../packages/agent/approval-links.ts";
import type { ApprovalRequest } from "../../packages/agent/protocol.ts";
import {
  getSecretInputCopy,
  type ApprovalSecretInputMeta,
} from "../shared/approval-presentation.ts";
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
  onCancel: () => Promise<void> | void;
  onOpenLink?: (href: string) => void;
}) {
  const { tr } = useI18n();
  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState("");
  const platformCaps = usePlatformCapabilities();
  const copy = getSecretInputCopy(secretMeta.targetKind, platformCaps.platform);

  useEffect(() => {
    setValues({});
    setRevealed({});
    setSubmitting(false);
    setErrorText("");
  }, [approval.id]);

  const missingRequired = secretMeta.fields.some(
    (field) => field.required !== false && !(values[field.id] ?? "").trim(),
  );
  const hasAnyValue = secretMeta.fields.some((field) => Boolean((values[field.id] ?? "").trim()));
  const canSubmit = !submitting && !missingRequired && hasAnyValue;

  const handleSubmit = async () => {
    if (!canSubmit) return;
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
    setValues({});
    setRevealed({});
    try {
      await onCancel();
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

      {errorText && (
        <div className="pp-secret-error" role="alert">
          {errorText}
        </div>
      )}

      <div className="pp-secret-actions">
        <button
          type="submit"
          className="pp-btn-primary"
          disabled={!canSubmit}
        >
          {submitting ? copy.submittingLabel : copy.submitLabel}
        </button>
        <Button
          type="button"
          variant="glass"
          disabled={submitting}
          data-destructive=""
          onClick={() => { void handleCancel(); }}
        >
          {copy.cancelLabel}
        </Button>
      </div>
    </form>
  );
}
