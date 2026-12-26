import { useMemo } from "react";
import type { AgentProfile } from "../../../packages/agent/protocol.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { useI18n } from "../../shared/i18n.ts";
import {
  canActOnReviewVerdict,
  type ReviewRecordLike,
} from "../../shared/matter-review-learning.ts";
import {
  formatAgentEngineSummary,
  normalizeEngineProviderLabel,
  selectSuggestedIndependentReviewer,
  type CompactProviderLike,
} from "../../shared/partner-squad.ts";
import { CheckIcon, MobileBottomSheet } from "./MobilePrimitives.tsx";

export function MobileReviewVerdictBox({
  review,
  reviewId,
  verdict,
  issues,
  latestFollowupCreatedAt,
  actedAction,
  busy = false,
  workstationOnline,
  onAction,
}: {
  review?: ReviewRecordLike | null;
  reviewId?: string;
  verdict?: string;
  issues: readonly string[];
  latestFollowupCreatedAt?: number | null;
  actedAction?: "revise" | "accept";
  busy?: boolean;
  workstationOnline: boolean;
  onAction?: (reviewId: string, action: "revise" | "accept") => Promise<void> | void;
}) {
  const { tr } = useI18n();

  const resolvedReviewId = review?.id ?? reviewId;
  const resolvedVerdict = review?.verdict ?? verdict;
  const resolvedAction = actedAction ?? review?.acknowledgedAction ?? undefined;

  const effectiveReview: ReviewRecordLike | null = resolvedReviewId && resolvedVerdict
    ? {
        id: resolvedReviewId,
        verdict: resolvedVerdict,
        decidedAt: review?.decidedAt,
        createdAt: review?.createdAt,
        acknowledgedAction: resolvedAction ?? null,
        superseded: review?.superseded,
      }
    : null;

  const canShowActions = Boolean(
    resolvedReviewId
    && onAction
    && !resolvedAction
    && canActOnReviewVerdict(effectiveReview, { latestFollowupCreatedAt }),
  );

  if (issues.length === 0 && !canShowActions && !resolvedAction) {
    return null;
  }

  return (
    <div className="m-review-verdict-box" data-verdict={resolvedVerdict ?? "unknown"}>
      {issues.length > 0 && (
        <ol className="m-review-issues-list" aria-label={tr("复核发现要点", "Review findings")}>
          {issues.map((issue, idx) => (
            <li key={idx}>{issue}</li>
          ))}
        </ol>
      )}
      {canShowActions && resolvedReviewId && onAction ? (
        <div className="m-review-verdict-actions">
          <button
            type="button"
            className="m-btn m-btn-primary m-btn-sm"
            disabled={!workstationOnline || busy}
            onClick={() => { void onAction(resolvedReviewId, "revise"); }}
          >
            {busy ? tr("处理中…", "Working…") : tr("按意见修订", "Revise per Feedback")}
          </button>
          <button
            type="button"
            className="m-btn m-btn-secondary m-btn-sm"
            disabled={!workstationOnline || busy}
            onClick={() => { void onAction(resolvedReviewId, "accept"); }}
          >
            {tr("忽略，直接采用", "Ignore & Accept")}
          </button>
        </div>
      ) : resolvedAction === "revise" ? (
        <div className="m-review-verdict-done">
          <span className="m-pill is-accent">{tr("已下发修订意见", "Revision Dispatched")}</span>
        </div>
      ) : resolvedAction === "accept" ? (
        <div className="m-review-verdict-done">
          <span className="m-pill is-ready">{tr("已确认采用当前交付", "Deliverable Accepted")}</span>
        </div>
      ) : null}
    </div>
  );
}

export function MobileIndependentVerifyContent({
  owner,
  agents,
  providers,
  selection,
  focusPoints,
  onSelectionChange,
  onFocusPointsChange,
}: {
  owner?: AgentProfile;
  agents: readonly AgentProfile[];
  providers: readonly CompactProviderLike[];
  selection: string;
  focusPoints: string;
  onSelectionChange: (value: string) => void;
  onFocusPointsChange: (value: string) => void;
}) {
  const { tr } = useI18n();
  const activeAgents = useMemo(() => agents.filter((a) => !a.archived), [agents]);
  const availableProviders = useMemo(() => providers.filter((p) => p.available !== false), [providers]);
  const ownerProviderId = (owner?.runtimeProviderId || "keyline-ai").trim();

  const suggested = useMemo(
    () => selectSuggestedIndependentReviewer(activeAgents, owner?.id, availableProviders),
    [activeAgents, owner?.id, availableProviders],
  );
  const suggestedAgent = useMemo(
    () => (suggested?.agentId ? activeAgents.find((a) => a.id === suggested.agentId) : undefined),
    [suggested, activeAgents],
  );
  const suggestedProviderName = useMemo(
    () => (suggested?.providerId ? normalizeEngineProviderLabel(suggested.providerId, availableProviders) : ""),
    [suggested, availableProviders],
  );

  const singlePartnerSingleEngine = activeAgents.length <= 1 && availableProviders.length <= 1;

  const autoDescription = useMemo(() => {
    if (suggested?.kind === "agent" && suggestedAgent) {
      if (suggested.crossEngine) {
        return tr(
          "将优先由不同引擎的「{name}」在干净上下文复核",
          "Prefers cross-engine peer “{name}” in a fresh context",
          { name: suggestedAgent.name },
        );
      }
      if (!suggested.sameAsOwner) {
        return tr(
          "将优先由「{name}」在干净只读上下文复核",
          "Prefers peer “{name}” in a fresh read-only context",
          { name: suggestedAgent.name },
        );
      }
    }
    if (suggested?.kind === "provider" && suggestedProviderName) {
      return tr(
        "将自动切换至异构引擎「{engine}」在干净上下文复核",
        "Switches to alternate engine “{engine}” in a fresh context",
        { engine: suggestedProviderName },
      );
    }
    return tr(
      "在干净只读隔离上下文中独立检验当前交付",
      "Runs an isolated read-only review in a fresh context",
    );
  }, [suggested, suggestedAgent, suggestedProviderName, tr]);

  return (
    <>
      <p className="m-verify-sheet-hint">
        {tr(
          "使用全新只读隔离上下文交叉审视当前交付与文档，不污染主线程上下文，完成后可一键按意见修订或直接采用。",
          "Reviews current deliverables in a clean, isolated read-only context without polluting the main thread.",
        )}
      </p>

      <div className="m-field">
        <span className="m-field-label">{tr("复核伙伴", "Reviewer")}</span>
        <div className="m-list-group" role="radiogroup" aria-label={tr("选择复核方式", "Choose reviewer")}>
          <button
            type="button"
            role="radio"
            aria-checked={selection === ""}
            className="m-list-cell"
            onClick={() => onSelectionChange("")}
          >
            <span className="m-cell-body">
              <span className="m-cell-top" style={{ justifyContent: "flex-start", gap: 6 }}>
                <span className="m-cell-title">{tr("自动选择（优先跨引擎）", "Auto (Cross-Engine Preferred)")}</span>
                <span className="m-pill is-accent">{tr("推荐", "Recommended")}</span>
              </span>
              <span className="m-cell-sub">{autoDescription}</span>
            </span>
            {selection === "" && <CheckIcon />}
          </button>

          {activeAgents.map((agent) => {
            const key = `agent:${agent.id}`;
            const selected = selection === key;
            const isLead = Boolean(owner && agent.id === owner.id);
            const agProviderId = (agent.runtimeProviderId || "keyline-ai").trim();
            const isCrossEngine = Boolean(!isLead && owner && agProviderId !== ownerProviderId);
            const engine = formatAgentEngineSummary(agent, providers);
            const subText = [engine, agent.roleTitle || agent.description].filter(Boolean).join(" · ");
            return (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={selected}
                className="m-list-cell"
                onClick={() => onSelectionChange(key)}
              >
                <PartnerAvatar agent={agent} size="sm" />
                <span className="m-cell-body">
                  <span className="m-cell-top" style={{ justifyContent: "flex-start", gap: 6 }}>
                    <span className="m-cell-title">{agent.name}</span>
                    {isCrossEngine && <span className="m-pill is-purple">{tr("跨引擎", "Cross-engine")}</span>}
                    {isLead && <span className="m-pill is-muted">{tr("当前主办 · 干净上下文", "Lead · Clean Context")}</span>}
                  </span>
                  {subText && <span className="m-cell-sub">{subText}</span>}
                </span>
                {selected && <CheckIcon />}
              </button>
            );
          })}
        </div>
      </div>

      {availableProviders.length > 1 && (
        <div className="m-field m-verify-engine-section">
          <span className="m-field-label">{tr("或直接指定复核引擎", "Or Pick a Specific Engine")}</span>
          <div className="m-list-group" role="radiogroup" aria-label={tr("指定复核引擎", "Choose verification engine")}>
            {availableProviders.map((prov) => {
              const key = `provider:${prov.id}`;
              const selected = selection === key;
              const isCrossEngine = prov.id.trim() !== ownerProviderId;
              const label = normalizeEngineProviderLabel(prov.id, availableProviders);
              return (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className="m-list-cell"
                  onClick={() => onSelectionChange(key)}
                >
                  <span className="m-cell-body">
                    <span className="m-cell-top" style={{ justifyContent: "flex-start", gap: 6 }}>
                      <span className="m-cell-title">{label}</span>
                      {isCrossEngine && <span className="m-pill is-purple">{tr("跨引擎", "Cross-engine")}</span>}
                    </span>
                    {prov.defaultModel && <span className="m-cell-sub">{prov.defaultModel}</span>}
                  </span>
                  {selected && <CheckIcon />}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {singlePartnerSingleEngine && (
        <p className="m-verify-note">
          {tr(
            "当前仅配置了 1 位伙伴与 1 个引擎，将在全新只读隔离上下文中做无偏见自检。接入第二个引擎后可自动解锁跨引擎交叉验货。",
            "Only one partner and engine are available, so verification runs in an isolated read-only context. Add a second engine to unlock cross-engine verification.",
          )}
        </p>
      )}

      <div className="m-field">
        <label className="m-field-label" htmlFor="m-verify-focus">
          {tr("重点核查方向（可选）", "Focus Points (optional)")}
        </label>
        <textarea
          id="m-verify-focus"
          className="m-textarea m-verify-focus-input"
          rows={3}
          value={focusPoints}
          placeholder={tr("例如：重点核对边界条件、数据准确性或遗漏风险", "e.g. Check edge cases, accuracy, or missing risks")}
          onChange={(e) => onFocusPointsChange(e.target.value)}
        />
      </div>
    </>
  );
}

export function MobileIndependentVerifySheet({
  open,
  submitting,
  workstationOnline,
  owner,
  agents,
  providers,
  selection,
  focusPoints,
  onSelectionChange,
  onFocusPointsChange,
  onClose,
  onConfirm,
}: {
  open: boolean;
  submitting: boolean;
  workstationOnline: boolean;
  owner?: AgentProfile;
  agents: readonly AgentProfile[];
  providers: readonly CompactProviderLike[];
  selection: string;
  focusPoints: string;
  onSelectionChange: (value: string) => void;
  onFocusPointsChange: (value: string) => void;
  onClose: () => void;
  onConfirm: () => Promise<void> | void;
}) {
  const { tr } = useI18n();

  return (
    <MobileBottomSheet
      open={open}
      title={tr("发起独立复核", "Independent Verify")}
      onClose={onClose}
      footer={(
        <div className="m-doc-review-actions">
          <button
            type="button"
            className="m-btn m-btn-secondary m-btn-sm"
            disabled={submitting}
            onClick={onClose}
          >
            {tr("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="m-btn m-btn-primary m-btn-sm"
            disabled={submitting || !workstationOnline}
            onClick={() => { void onConfirm(); }}
          >
            {submitting ? tr("派发中…", "Starting…") : tr("发起独立复核", "Start Independent Verify")}
          </button>
        </div>
      )}
    >
      <MobileIndependentVerifyContent
        owner={owner}
        agents={agents}
        providers={providers}
        selection={selection}
        focusPoints={focusPoints}
        onSelectionChange={onSelectionChange}
        onFocusPointsChange={onFocusPointsChange}
      />
    </MobileBottomSheet>
  );
}
