import { useEffect, useId, useRef, useState } from "react";
import { CUSTOM_DECISION_OPTION_ID, DECLINE_PROPOSALS_OPTION_ID } from "../../packages/agent/protocol.ts";
import type { DecisionOption } from "../../packages/agent/protocol.ts";
import { isRejectApprovalOption, orderDecisionChoicesForList } from "../shared/approval-presentation";
import { useI18n } from "../shared/i18n";
import { createImeCompositionGuard } from "../shared/ime-guard";

export function DecisionChoices({
  options,
  recommendedOptionId,
  supportsCustomDecision,
  busy,
  busyOptionId,
  note,
  onNoteChange,
  onChoose,
  onSubmit,
  optionsClassName,
}: {
  options: readonly DecisionOption[];
  recommendedOptionId?: string;
  supportsCustomDecision: boolean;
  busy: boolean;
  busyOptionId: string | null;
  note: string;
  onNoteChange: (note: string) => void;
  onChoose: (option: DecisionOption) => void;
  onSubmit: () => void;
  optionsClassName?: string;
}) {
  const { tr } = useI18n();
  const [otherOpen, setOtherOpen] = useState(() => Boolean(note.trim()));
  const inputRef = useRef<HTMLInputElement>(null);
  const otherButtonRef = useRef<HTMLButtonElement>(null);
  const inputId = useId();
  const ime = useRef(createImeCompositionGuard());
  const exitOption = options.find((option) => option.id === DECLINE_PROPOSALS_OPTION_ID);
  const choices = orderDecisionChoicesForList(
    options.filter((option) => option.id !== DECLINE_PROPOSALS_OPTION_ID),
    recommendedOptionId,
  );
  const otherLabel = tr("填写其他安排", "Suggest another arrangement");
  const submittingLabel = tr("提交中…", "Submitting…");

  useEffect(() => {
    if (otherOpen) inputRef.current?.focus();
  }, [otherOpen]);

  return (
    <>
      {choices.length > 0 && (
        <div className={optionsClassName}>
          <div className="pp-decision-choice-list" role="group" aria-label={tr("可选方案", "Available options")}>
            {choices.map((option) => {
              const recommended = option.id === recommendedOptionId;
              return (
                <button
                  key={option.id}
                  type="button"
                  className="pp-decision-choice-item"
                  data-recommended={recommended || undefined}
                  data-destructive={isRejectApprovalOption(option) || undefined}
                  disabled={busy}
                  onClick={() => onChoose(option)}
                >
                  <span className="pp-decision-choice-head">
                    <span className="pp-decision-choice-label">
                      {busy && busyOptionId === option.id ? submittingLabel : option.label}
                    </span>
                    {recommended && <span className="pp-decision-rec-pill">{tr("推荐", "Recommended")}</span>}
                  </span>
                  {option.description && <span className="pp-decision-choice-desc">{option.description}</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {(supportsCustomDecision || exitOption) && (
        <div className="pp-decision-actions">
          <div className="pp-decision-action-row">
            {supportsCustomDecision && (
              <button
                ref={otherButtonRef}
                type="button"
                className="pp-decision-text-action"
                aria-expanded={otherOpen}
                aria-controls={inputId}
                disabled={busy}
                onClick={() => setOtherOpen((open) => !open)}
              >
                {otherLabel}
              </button>
            )}
            {exitOption && (
              <button
                type="button"
                className="pp-decision-text-action"
                disabled={busy}
                onClick={() => onChoose(exitOption)}
              >
                {busy && busyOptionId === exitOption.id
                  ? submittingLabel
                  : exitOption.label === "不采用以上方案"
                    ? tr("不采用以上方案", "Decline these options")
                    : exitOption.label}
              </button>
            )}
          </div>
          {supportsCustomDecision && (
            <div id={inputId} hidden={!otherOpen}>
              <div className="pp-decision-other-row">
                <input
                  ref={inputRef}
                  className="pp-decision-other-input"
                  type="text"
                  aria-label={otherLabel}
                  value={note}
                  disabled={busy}
                  placeholder={tr("输入你的安排或要求", "Enter your instructions")}
                  onChange={(event) => onNoteChange(event.target.value)}
                  onBlur={() => ime.current.onBlur()}
                  onCompositionStart={() => ime.current.onCompositionStart()}
                  onCompositionEnd={(event) => ime.current.onCompositionEnd(event)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      if (ime.current.shouldIgnoreKeyDown(event)) return;
                      event.preventDefault();
                      event.stopPropagation();
                      if (note.trim() && !busy) onSubmit();
                    }
                    if (event.key === "Escape" && !ime.current.shouldIgnoreKeyDown(event, { stopPropagationOnGhost: true })) {
                      event.preventDefault();
                      event.stopPropagation();
                      setOtherOpen(false);
                      otherButtonRef.current?.focus();
                    }
                  }}
                />
                <button
                  type="button"
                  className="pp-btn-primary pp-decision-other-submit"
                  disabled={busy || !note.trim()}
                  onClick={onSubmit}
                >
                  {busy && busyOptionId === CUSTOM_DECISION_OPTION_ID ? submittingLabel : tr("提交", "Submit")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
