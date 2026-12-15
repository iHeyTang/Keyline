import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "../../packages/ui/index.js";
import type { AgentProfile } from "../../packages/agent/protocol.ts";
import type { MentionableAgent } from "../../packages/agent/agent-mention.ts";
import {
  resolveMatterComposerRouting,
  type MatterGroupMember,
  type MatterGroupRoster,
} from "../shared/matter-group-members";
import type { AgentDraft } from "./agent-draft";
import { PartnerAvatar } from "./PartnerAvatar";

interface DraftStoreLike {
  getSnapshot: () => AgentDraft;
  subscribe: (listener: () => void) => () => void;
}

const LIVE_STATE_LABEL: Record<MatterGroupMember["liveState"], string> = {
  reviewing: "独立复核中",
  working: "工作中",
  queued: "排队中",
  idle: "",
};

const POPOVER_WIDTH = 312;
const VIEWPORT_MARGIN = 10;

export const MatterGroupMembersButton = memo(function MatterGroupMembersButton({
  roster,
  compact = false,
  disabled = false,
  onMentionPartner,
  onInviteReview,
}: {
  roster: MatterGroupRoster;
  compact?: boolean;
  disabled?: boolean;
  onMentionPartner: (agent: AgentProfile) => void;
  onInviteReview: (agent: AgentProfile) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const updatePos = useCallback(() => {
    const anchor = triggerRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - POPOVER_WIDTH - VIEWPORT_MARGIN);
    const left = Math.min(Math.max(VIEWPORT_MARGIN, rect.left), maxLeft);
    const top = Math.min(rect.bottom + 6, Math.max(VIEWPORT_MARGIN, window.innerHeight - 160));
    setPos({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePos();
    window.addEventListener("resize", updatePos);
    window.addEventListener("scroll", updatePos, true);
    return () => {
      window.removeEventListener("resize", updatePos);
      window.removeEventListener("scroll", updatePos, true);
    };
  }, [open, updatePos]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (roster.members.length === 0) return null;

  const visibleAvatars = roster.members.slice(0, 4);
  const overflowCount = Math.max(0, roster.members.length - visibleAvatars.length);
  const firstActivePeer = roster.activePeerMembers[0];
  const hasAnyActive = roster.activeMembers.length > 0;

  const buttonLabel = firstActivePeer
    ? `${firstActivePeer.agent.name} ${firstActivePeer.liveState === "reviewing" ? "复核中" : "工作中"}${roster.activePeerMembers.length > 1 ? ` +${roster.activePeerMembers.length - 1}` : ""}`
    : `${roster.members.length} 位伙伴`;

  const tooltipText = roster.invitablePeers.length > 0
    ? `当前任务群聊成员（${roster.members.length} 位）· 点击查看或邀请伙伴协作/复核`
    : `当前任务群聊成员（${roster.members.length} 位）· 点击点名发言或发起复核`;

  const renderMemberRow = (member: MatterGroupMember) => {
    const isActive = member.liveState !== "idle";
    const statusText = LIVE_STATE_LABEL[member.liveState];
    const scene = member.liveState === "reviewing" || member.liveState === "working"
      ? "tooling"
      : member.liveState === "queued"
        ? "thinking"
        : "idle";
    return (
      <div
        key={member.agent.id}
        className="pp-matter-member-row"
        data-active={isActive || undefined}
      >
        <div className="pp-matter-member-main">
          <div className="pp-matter-member-avatar-wrap">
            <PartnerAvatar
              agent={member.agent}
              size="xs"
              animated={isActive}
              scene={scene}
              fallbackLabel={member.isOwner ? "PM" : "AI"}
            />
            {isActive && (
              <span
                className="pp-matter-member-live-dot"
                data-state={member.liveState}
                aria-hidden="true"
              />
            )}
          </div>
          <div className="pp-matter-member-copy">
            <div className="pp-matter-member-name-line">
              <span className="pp-matter-member-name">{member.agent.name}</span>
              <span
                className="pp-matter-member-role"
                data-tone={member.isOwner ? "owner" : member.roleLabel === "独立复核" ? "purple" : "muted"}
              >
                {member.roleLabel}
              </span>
            </div>
            {(statusText || member.agent.roleTitle) && (
              <span className="pp-matter-member-sub">
                {statusText
                  ? (member.activeTaskTitle ? `${statusText} · ${member.activeTaskTitle}` : statusText)
                  : member.agent.roleTitle}
              </span>
            )}
          </div>
        </div>
        <div className="pp-matter-member-actions">
          <button
            type="button"
            className="pp-matter-member-act-btn"
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              onMentionPartner(member.agent);
            }}
          >
            @发言
          </button>
          <button
            type="button"
            className="pp-matter-member-act-btn"
            data-tone="purple"
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              onInviteReview(member.agent);
            }}
          >
            复核
          </button>
        </div>
      </div>
    );
  };

  return (
    <>
      <Tooltip
        content={tooltipText}
        placement="down"
        renderAnchor={(props) => (
          <button
            {...props}
            ref={triggerRef}
            type="button"
            className="pp-matter-members-btn"
            data-open={open || undefined}
            data-active={hasAnyActive || undefined}
            data-peer-active={Boolean(firstActivePeer) || undefined}
            data-compact={compact || undefined}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={tooltipText}
            onClick={() => setOpen((v) => !v)}
          >
            <span className="pp-matter-members-stack" aria-hidden="true">
              {visibleAvatars.map((member) => {
                const isActive = member.liveState !== "idle";
                return (
                  <span
                    key={member.agent.id}
                    className="pp-matter-members-stack-item"
                    data-active={isActive || undefined}
                    data-state={member.liveState}
                  >
                    <PartnerAvatar
                      agent={member.agent}
                      size="xs"
                      animated={false}
                      fallbackLabel={member.isOwner ? "PM" : "AI"}
                    />
                  </span>
                );
              })}
              {overflowCount > 0 && (
                <span className="pp-matter-members-overflow">+{overflowCount}</span>
              )}
            </span>
            {!compact && (
              <span className="pp-matter-members-label">{buttonLabel}</span>
            )}
          </button>
        )}
      />

      {open && pos && typeof document !== "undefined" && createPortal(
        <div
          ref={popoverRef}
          className="pp-matter-members-popover"
          role="dialog"
          aria-label="任务群聊成员"
          style={{ top: pos.top, left: pos.left, width: POPOVER_WIDTH }}
        >
          <div className="pp-matter-members-section">
            <div className="pp-matter-members-section-head">
              <span>当前任务成员 ({roster.members.length})</span>
              {roster.activeMembers.length > 0 && (
                <span className="pp-matter-members-active-count">
                  {roster.activeMembers.length} 位工作中
                </span>
              )}
            </div>
            <div className="pp-matter-members-list">
              {roster.members.map(renderMemberRow)}
            </div>
          </div>

          {roster.invitablePeers.length > 0 && (
            <>
              <div className="pp-header-menu-sep" />
              <div className="pp-matter-members-section">
                <div className="pp-matter-members-section-head">
                  <span>邀请伙伴加入协同</span>
                </div>
                <div className="pp-matter-members-list">
                  {roster.invitablePeers.map((peer) => (
                    <div key={peer.id} className="pp-matter-member-row">
                      <div className="pp-matter-member-main">
                        <div className="pp-matter-member-avatar-wrap">
                          <PartnerAvatar agent={peer} size="xs" fallbackLabel="AI" />
                        </div>
                        <div className="pp-matter-member-copy">
                          <div className="pp-matter-member-name-line">
                            <span className="pp-matter-member-name">{peer.name}</span>
                          </div>
                          {peer.roleTitle && (
                            <span className="pp-matter-member-sub">{peer.roleTitle}</span>
                          )}
                        </div>
                      </div>
                      <div className="pp-matter-member-actions">
                        <button
                          type="button"
                          className="pp-matter-member-act-btn"
                          disabled={disabled}
                          onClick={() => {
                            setOpen(false);
                            onMentionPartner(peer);
                          }}
                        >
                          @邀请
                        </button>
                        <button
                          type="button"
                          className="pp-matter-member-act-btn"
                          data-tone="purple"
                          disabled={disabled}
                          onClick={() => {
                            setOpen(false);
                            onInviteReview(peer);
                          }}
                        >
                          请复核
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>,
        document.body,
      )}
    </>
  );
});

export const MatterComposerRoutingStrip = memo(function MatterComposerRoutingStrip({
  draftStore,
  agents,
  ownerId,
  ownerName,
}: {
  draftStore: DraftStoreLike;
  agents: readonly MentionableAgent[];
  ownerId?: string;
  ownerName?: string;
}) {
  const draft = useSyncExternalStore(
    draftStore.subscribe,
    draftStore.getSnapshot,
    draftStore.getSnapshot,
  );
  const hint = resolveMatterComposerRouting({
    text: draft.text,
    commandId: draft.command?.id ?? null,
    agents,
    ownerId,
    ownerName,
  });
  if (!hint) return null;
  return (
    <div className="pp-composer-routing-strip" data-tone={hint.tone} role="status">
      <span className="pp-composer-routing-badge" data-tone={hint.tone}>
        {hint.badge}
      </span>
      <span className="pp-composer-routing-text">{hint.text}</span>
    </div>
  );
});
