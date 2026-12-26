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
import { useI18n } from "../shared/i18n";

interface DraftStoreLike {
  getSnapshot: () => AgentDraft;
  subscribe: (listener: () => void) => () => void;
}

const POPOVER_WIDTH = 304;
const VIEWPORT_MARGIN = 10;

export const MatterGroupMembersButton = memo(function MatterGroupMembersButton({
  roster,
  compact = false,
  disabled = false,
  onMentionPartner,
  onStopTask,
}: {
  roster: MatterGroupRoster;
  compact?: boolean;
  disabled?: boolean;
  onMentionPartner: (agent: AgentProfile) => void;
  onStopTask?: (taskId: string) => void;
}) {
  const { tr } = useI18n();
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

  const extraActiveCount = roster.activePeerMembers.length - 1;
  const buttonLabel = firstActivePeer
    ? (extraActiveCount > 0
        ? tr("{name} 工作中 +{extra}", "{name} working +{extra}", {
            name: firstActivePeer.agent.name,
            extra: extraActiveCount,
          })
        : tr("{name} 工作中", "{name} working", { name: firstActivePeer.agent.name }))
    : (roster.members.length === 1
        ? tr("{count} 位成员", "{count} member", { count: roster.members.length })
        : tr("{count} 位成员", "{count} members", { count: roster.members.length }));

  const tooltipText = roster.invitablePeers.length > 0
    ? tr(
        "当前任务成员（{count} 位）· 点击查看或拉入其他伙伴",
        "Task members ({count}) · Click to view or invite other Partners",
        { count: roster.members.length },
      )
    : tr(
        "当前任务成员（{count} 位）· 点击 @ 指定成员发言",
        "Task members ({count}) · Click to @mention a member",
        { count: roster.members.length },
      );

  const renderMemberRow = (member: MatterGroupMember) => {
    const isActive = member.liveState !== "idle";
    const statusText = member.liveState === "working"
      ? tr("工作中", "Working")
      : member.liveState === "queued"
        ? tr("排队中", "Queued")
        : "";
    const scene = member.liveState === "working"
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
              {member.isOwner && (
                <span className="pp-matter-member-role" data-tone="owner">
                  {tr("负责人", "Owner")}
                </span>
              )}
            </div>
            {(statusText || member.agent.roleTitle) && (
              <span className="pp-matter-member-sub">
                {statusText || member.agent.roleTitle}
              </span>
            )}
          </div>
        </div>
        <div className="pp-matter-member-actions">
          {isActive && member.activeTaskId && onStopTask && (
            <button
              type="button"
              className="pp-matter-member-act-btn"
              disabled={disabled}
              onClick={() => {
                setOpen(false);
                onStopTask(member.activeTaskId!);
              }}
            >
              {tr("停止", "Stop")}
            </button>
          )}
          <button
            type="button"
            className="pp-matter-member-act-btn"
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              onMentionPartner(member.agent);
            }}
          >
            {tr("@发言", "@Mention")}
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
          aria-label={tr("任务群聊成员", "Task chat members")}
          style={{ top: pos.top, left: pos.left, width: POPOVER_WIDTH }}
        >
          <div className="pp-matter-members-section">
            <div className="pp-matter-members-section-head">
              <span>{tr("参与伙伴 ({count})", "Participants ({count})", { count: roster.members.length })}</span>
              {hasAnyActive && (
                <div className="pp-matter-member-actions">
                  <span className="pp-matter-members-active-count">
                    {tr("{count} 位工作中", "{count} working", { count: roster.activeMembers.length })}
                  </span>
                </div>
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
                  <span>{tr("拉其他伙伴加入", "Invite other Partners")}</span>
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
                          {tr("拉入任务", "Invite")}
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
  skipMentionRouting = false,
  onToggleSkipMentionRouting,
}: {
  draftStore: DraftStoreLike;
  agents: readonly MentionableAgent[];
  ownerId?: string;
  ownerName?: string;
  skipMentionRouting?: boolean;
  onToggleSkipMentionRouting?: () => void;
}) {
  const { tr } = useI18n();
  const draft = useSyncExternalStore(
    draftStore.subscribe,
    draftStore.getSnapshot,
    draftStore.getSnapshot,
  );
  const hint = resolveMatterComposerRouting({
    text: draft.text,
    agents,
    ownerId,
    ownerName,
  });
  if (!hint) return null;
  const fallbackName = ownerName || tr("首席搭档", "Chief");
  return (
    <div className="pp-composer-routing-strip" data-skipped={skipMentionRouting || undefined} role="status">
      <span className="pp-composer-routing-badge">
        {skipMentionRouting ? tr("仅作引用", "Reference") : hint.badge}
      </span>
      <span className="pp-composer-routing-text" title={skipMentionRouting ? undefined : hint.text}>
        {skipMentionRouting
          ? tr("本条仍发给「{owner}」，@ 伙伴仅作上下文引用", "Sending to {owner} — @mentions kept as context references only", { owner: fallbackName })
          : hint.text}
      </span>
      {onToggleSkipMentionRouting && (
        <button
          type="button"
          className="pp-composer-routing-toggle"
          onClick={onToggleSkipMentionRouting}
        >
          {skipMentionRouting
            ? tr("恢复直派", "Direct reply")
            : tr("改为发给 {owner}", "Send to {owner}", { owner: fallbackName })}
        </button>
      )}
    </div>
  );
});
