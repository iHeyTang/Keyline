import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "../../packages/ui/index.js";
import type { CloudStatusSnapshotView } from "../shared/cloud-presentation";
import {
  computeStagedUpdatePopoverPosition,
  type StagedUpdatePopoverPosition,
} from "./staged-update-presentation";
import { describeSidebarAccountDock } from "./sidebar-account-presentation";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import { UserMofliAvatar } from "../shared/UserMofliAvatar";
import { UserProfileModal } from "../shared/UserProfileModal";
import { useI18n } from "../shared/i18n";
import "./sidebar-account-dock.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export interface SidebarAccountDockProps {
  compact?: boolean;
  cloudStatus: CloudStatusSnapshotView | null;
  isAccountSettingsActive: boolean;
  onCloudStatusChange: (next: CloudStatusSnapshotView) => void;
  onSignIn?: () => void;
  onOpenAccountSettings: () => void;
  onOpenServices: () => void;
  onOpenTeams: () => void;
  onOpenGuide?: () => void;
  guideShortcut?: string;
}

export function SidebarAccountDock({
  compact = false,
  cloudStatus,
  isAccountSettingsActive,
  onCloudStatusChange,
  onSignIn,
  onOpenAccountSettings,
  onOpenServices,
  onOpenTeams,
  onOpenGuide,
  guideShortcut,
}: SidebarAccountDockProps) {
  const { tr, isEn } = useI18n();
  const view = describeSidebarAccountDock(cloudStatus);
  const [open, setOpen] = useState(false);
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFeedback, setRefreshFeedback] = useState<"" | "ok" | "error">("");
  const [loggingOut, setLoggingOut] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [position, setPosition] = useState<StagedUpdatePopoverPosition>({
    left: 12,
    bottom: 64,
    width: 256,
    maxHeight: 380,
    placement: "up",
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  const signedInAvatarUrl = view?.signedIn ? view.avatarUrl : undefined;

  useEffect(() => {
    setAvatarFailed(false);
  }, [signedInAvatarUrl]);

  useEffect(() => {
    if (!view || !view.signedIn) {
      setOpen(false);
      setProfileModalOpen(false);
      setConfirmLogout(false);
    }
  }, [view]);

  useEffect(() => {
    if (!open) {
      setConfirmLogout(false);
      setRefreshFeedback("");
    }
  }, [open]);

  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current;
    if (!anchor) return false;
    const rect = anchor.getBoundingClientRect();
    if (
      (rect.width === 0 && rect.height === 0)
      || rect.bottom < 0
      || rect.top > window.innerHeight
    ) {
      return false;
    }
    setPosition(
      computeStagedUpdatePopoverPosition(rect, {
        width: window.innerWidth,
        height: window.innerHeight,
      }, {
        preferredWidth: 256,
        edgeGap: 10,
        gap: 8,
        maxPopoverHeight: 400,
      }),
    );
    return true;
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    if (!updatePosition()) {
      setOpen(false);
      return;
    }
    const onResizeOrScroll = () => {
      if (!updatePosition()) setOpen(false);
    };
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);
    return () => {
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const handleRefresh = async () => {
    if (refreshing || loggingOut) return;
    setRefreshing(true);
    setRefreshFeedback("");
    try {
      const res = await workspaceRpc<{ status?: CloudStatusSnapshotView }>("cloud_devices_refresh");
      if (res?.status) {
        onCloudStatusChange(res.status);
      }
      setRefreshFeedback("ok");
      setTimeout(() => setRefreshFeedback(""), 1800);
    } catch {
      setRefreshFeedback("error");
      setTimeout(() => setRefreshFeedback(""), 2200);
    } finally {
      setRefreshing(false);
    }
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    if (!confirmLogout) {
      setConfirmLogout(true);
      return;
    }
    setLoggingOut(true);
    try {
      const next = await workspaceRpc<CloudStatusSnapshotView>("cloud_auth_logout");
      onCloudStatusChange(next);
      setOpen(false);
    } catch {
      setConfirmLogout(false);
    } finally {
      setLoggingOut(false);
    }
  };

  if (!view) {
    return null;
  }

  if (!view.signedIn) {
    const triggerSignIn = () => {
      if (onSignIn) {
        onSignIn();
        return;
      }
      openKeylineAccountAuthModal({
        contextHint: view.expired
          ? tr(
              "上次登录已失效（{reason}），重新登录后恢复远程访问与异机审批。",
              "Previous sign-in ended ({reason}). Sign in again to restore remote access and approvals.",
              { reason: view.sessionEndedReason },
            )
          : tr(
              "登录后可从手机或其他电脑远程访问本机、处理异机审批，并体验内置 AI。",
              "Sign in to access this computer remotely from mobile or another device, handle approvals, and use built-in AI.",
            ),
        onSuccess: onCloudStatusChange,
      });
    };

    return (
      <Tooltip
        content={view.tooltip}
        placement="up"
        className="pp-account-dock-anchor"
        renderAnchor={(anchorProps) => (
          <button
            {...anchorProps}
            type="button"
            className={`pp-account-dock is-guest${view.expired ? " is-expired" : ""}`}
            data-compact={compact || undefined}
            data-expired={view.expired || undefined}
            aria-label={view.title}
            onClick={triggerSignIn}
          >
            <span className={`pp-account-dock-badge is-guest${view.expired ? " is-expired" : ""}`} aria-hidden="true">
              <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="8" cy="5.4" r="2.5" />
                <path d="M3.4 13.3a4.6 4.6 0 0 1 9.2 0" />
              </svg>
              {view.expired && <span className="pp-account-dock-dot is-connecting" />}
            </span>
            <span className="pp-account-dock-copy">
              <span className="pp-account-dock-title">
                <span className="pp-account-dock-title-full">{view.title}</span>
                <span className="pp-account-dock-title-short" aria-hidden="true">{view.shortTitle}</span>
              </span>
              {!compact && (
                <span className={`pp-account-dock-sub is-${view.subtitleTone}`}>{view.subtitle}</span>
              )}
            </span>
          </button>
        )}
      />
    );
  }

  const popoverStyle = position.placement === "up"
    ? { left: `${position.left}px`, bottom: `${position.bottom}px`, width: `${position.width}px`, maxHeight: `${position.maxHeight}px` }
    : { left: `${position.left}px`, top: `${position.top}px`, width: `${position.width}px`, maxHeight: `${position.maxHeight}px` };

  const showAvatarImage = Boolean(view.avatarUrl) && !avatarFailed;
  const canEditProfile = cloudStatus?.supportsUserProfile !== false;

  const popoverNode = open ? (
    <div
      ref={popoverRef}
      id={popoverId}
      className="pp-account-popover"
      role="dialog"
      aria-label={tr("Keyline 账号菜单", "Keyline account menu")}
      data-placement={position.placement}
      style={popoverStyle}
    >
      {canEditProfile ? (
        <button
          type="button"
          className="pp-account-pop-head is-editable"
          title={tr("自定义昵称和头像", "Customize name and avatar")}
          onClick={() => {
            setOpen(false);
            setProfileModalOpen(true);
          }}
        >
          <span className={`pp-account-dock-badge is-signed-in is-lg${showAvatarImage ? "" : " is-mofli"}`} aria-hidden="true">
            {showAvatarImage ? (
              <span className="pp-account-dock-avatar-clip">
                <img
                  className="pp-account-dock-avatar-img"
                  src={view.avatarUrl}
                  alt=""
                  onError={() => setAvatarFailed(true)}
                />
              </span>
            ) : (
              <UserMofliAvatar
                userId={cloudStatus?.user?.id}
                displayName={view.displayName}
                email={view.email}
                size="md"
                className="pp-account-dock-mofli"
              />
            )}
            <span className={`pp-account-dock-dot is-${view.presenceTone}`} />
          </span>
          <div className="pp-account-pop-identity">
            <div className="pp-account-pop-name-row">
              <span className="pp-account-pop-name">{view.displayName}</span>
              <span className="pp-account-pop-region">{view.regionLabel}</span>
            </div>
            {view.email && (
              <div className="pp-account-pop-email" title={view.email}>{view.email}</div>
            )}
          </div>
          <span className="pp-account-pop-edit-icon" aria-hidden="true">
            <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11.3 2.4a1.6 1.6 0 0 1 2.3 2.3L5.6 12.7l-3 .7.7-3 8-8Z" />
            </svg>
          </span>
        </button>
      ) : (
        <div className="pp-account-pop-head">
          <span className={`pp-account-dock-badge is-signed-in is-lg${showAvatarImage ? "" : " is-mofli"}`} aria-hidden="true">
            {showAvatarImage ? (
              <span className="pp-account-dock-avatar-clip">
                <img
                  className="pp-account-dock-avatar-img"
                  src={view.avatarUrl}
                  alt=""
                  onError={() => setAvatarFailed(true)}
                />
              </span>
            ) : (
              <UserMofliAvatar
                userId={cloudStatus?.user?.id}
                displayName={view.displayName}
                email={view.email}
                size="md"
                className="pp-account-dock-mofli"
              />
            )}
            <span className={`pp-account-dock-dot is-${view.presenceTone}`} />
          </span>
          <div className="pp-account-pop-identity">
            <div className="pp-account-pop-name-row">
              <span className="pp-account-pop-name">{view.displayName}</span>
              <span className="pp-account-pop-region">{view.regionLabel}</span>
            </div>
            {view.email && (
              <div className="pp-account-pop-email" title={view.email}>{view.email}</div>
            )}
          </div>
        </div>
      )}

      <div className="pp-account-pop-status">
        <div className="pp-account-pop-status-row">
          <span className={`pp-account-pop-status-dot is-${view.presenceTone}`} aria-hidden="true" />
          <span className="pp-account-pop-status-text">{view.presenceLabel}</span>
          <span className="pp-account-pop-device" title={view.deviceName}>
            {tr("本机「{name}」", "This device: {name}", { name: view.deviceName })}
          </span>
          <button
            type="button"
            className={`pp-account-pop-refresh-btn${refreshFeedback ? ` is-${refreshFeedback}` : ""}`}
            aria-label={tr("刷新在线状态", "Refresh Online Status")}
            title={
              refreshing
                ? tr("正在刷新在线状态…", "Refreshing online status…")
                : refreshFeedback === "ok"
                  ? tr("在线状态已刷新", "Online status refreshed")
                  : refreshFeedback === "error"
                    ? tr("刷新失败，点击重试", "Refresh failed, click to retry")
                    : tr("刷新在线状态", "Refresh Online Status")
            }
            disabled={refreshing || loggingOut}
            onClick={() => void handleRefresh()}
          >
            {refreshFeedback === "ok" ? (
              <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m3.5 8.4 3 3 6-6.4" />
              </svg>
            ) : (
              <svg className={refreshing ? "pp-account-spin" : undefined} width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
                <path d="M13.5 2.8v2.7h-2.7" />
              </svg>
            )}
          </button>
        </div>
        {view.onlinePeerCount > 0 && (
          <div className="pp-account-pop-peers">
            {view.onlinePeerCount > 2
              ? tr(
                  "我的电脑在线 · {names} 等 {count} 台",
                  "Peer workstations online: {names} ({count} total)",
                  {
                    names: view.onlinePeerNames.slice(0, 2).join(isEn ? ", " : "、"),
                    count: view.onlinePeerCount,
                  },
                )
              : tr(
                  "我的电脑在线 · {names}",
                  "Peer workstations online: {names}",
                  {
                    names: view.onlinePeerNames.slice(0, 2).join(isEn ? ", " : "、"),
                  },
                )}
          </div>
        )}
        {view.pendingApprovalCount > 0 && (
          <button
            type="button"
            className="pp-account-pop-alert"
            data-mobile-nav-close="true"
            onClick={() => {
              setOpen(false);
              onOpenAccountSettings();
            }}
          >
            <span>
              {view.pendingApprovalCount === 1
                ? tr("{count} 项异机审批待处理", "1 remote approval pending", { count: view.pendingApprovalCount })
                : tr("{count} 项异机审批待处理", "{count} remote approvals pending", { count: view.pendingApprovalCount })}
            </span>
            <span>{tr("查看 ›", "View ›")}</span>
          </button>
        )}
      </div>

      <div className="pp-account-pop-menu" role="menu">
        <button
          type="button"
          role="menuitem"
          className="pp-account-pop-item"
          data-mobile-nav-close="true"
          onClick={() => {
            setOpen(false);
            onOpenAccountSettings();
          }}
        >
          <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="8" cy="5.2" r="2.6" />
            <path d="M3.2 13.4a4.8 4.8 0 0 1 9.6 0" />
          </svg>
          <span className="pp-account-pop-item-label">{tr("账号与设备", "Account & Devices")}</span>
          <span className="pp-account-pop-item-end">›</span>
        </button>

        <button
          type="button"
          role="menuitem"
          className="pp-account-pop-item"
          data-mobile-nav-close="true"
          onClick={() => {
            setOpen(false);
            onOpenServices();
          }}
        >
          <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M6.8 18.2h10.8a4.2 4.2 0 0 0 .5-8.36A5.6 5.6 0 0 0 7.2 8.2a3.9 3.9 0 0 0-.4 10Z" />
          </svg>
          <span className="pp-account-pop-item-label">{tr("余额与用量", "Balance & Usage")}</span>
          <span className="pp-account-pop-item-end">›</span>
        </button>

        <button
          type="button"
          role="menuitem"
          aria-haspopup="dialog"
          className="pp-account-pop-item"
          data-mobile-nav-close="true"
          onClick={() => {
            setOpen(false);
            onOpenTeams();
          }}
        >
          <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
            <circle cx="9" cy="8" r="3.5" />
            <path d="M2.5 20v-1a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v1M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14.4a5 5 0 0 1 3.5 4.8v.8" />
          </svg>
          <span className="pp-account-pop-item-label">{tr("团队管理", "Manage teams")}</span>
          <span className="pp-account-pop-item-end">›</span>
        </button>

        {onOpenGuide && (
          <button
            type="button"
            role="menuitem"
            className="pp-account-pop-item"
            data-mobile-nav-close="true"
            onClick={() => {
              setOpen(false);
              onOpenGuide();
            }}
          >
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.5 3.6A1.6 1.6 0 0 1 4.1 2H8v11.5H4.1a1.6 1.6 0 0 0-1.6 1.2V3.6Z" />
              <path d="M13.5 3.6A1.6 1.6 0 0 0 11.9 2H8v11.5h3.9a1.6 1.6 0 0 1 1.6 1.2V3.6Z" />
            </svg>
            <span className="pp-account-pop-item-label">{tr("使用指南", "User Guide")}</span>
            {guideShortcut ? (
              <span className="pp-account-pop-item-meta">{guideShortcut}/</span>
            ) : (
              <span className="pp-account-pop-item-end">›</span>
            )}
          </button>
        )}

        <div className="pp-account-pop-divider" role="separator" />

        <button
          type="button"
          role="menuitem"
          className={`pp-account-pop-item is-danger${confirmLogout ? " is-confirming" : ""}`}
          disabled={loggingOut}
          onClick={() => void handleLogout()}
        >
          <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M6 13.5H3.5A1.5 1.5 0 0 1 2 12V4a1.5 1.5 0 0 1 1.5-1.5H6" />
            <path d="M10.5 11.2 13.7 8l-3.2-3.2" />
            <path d="M13.5 8H6" />
          </svg>
          <span className="pp-account-pop-item-label">
            {loggingOut
              ? tr("正在退出…", "Signing out…")
              : confirmLogout
                ? tr("再次点击确认退出", "Click again to sign out")
                : tr("退出登录", "Sign Out")}
          </span>
        </button>
      </div>
    </div>
  ) : null;

  return (
    <>
      <Tooltip
        content={view.tooltip}
        placement="up"
        className="pp-account-dock-anchor"
        renderAnchor={(anchorProps) => (
          <button
            {...anchorProps}
            ref={triggerRef}
            type="button"
            className="pp-account-dock is-signed-in"
            data-compact={compact || undefined}
            aria-expanded={open}
            aria-controls={open ? popoverId : undefined}
            aria-haspopup="dialog"
            data-open={open || undefined}
            data-active={isAccountSettingsActive || undefined}
            onClick={() => setOpen((prev) => !prev)}
          >
            <span className={`pp-account-dock-badge is-signed-in${showAvatarImage ? "" : " is-mofli"}`} aria-hidden="true">
              {showAvatarImage ? (
                <span className="pp-account-dock-avatar-clip">
                  <img
                    className="pp-account-dock-avatar-img"
                    src={view.avatarUrl}
                    alt=""
                    onError={() => setAvatarFailed(true)}
                  />
                </span>
              ) : (
                <UserMofliAvatar
                  userId={cloudStatus?.user?.id}
                  displayName={view.displayName}
                  email={view.email}
                  size={compact ? "xs" : "sm"}
                  className="pp-account-dock-mofli"
                />
              )}
              <span className={`pp-account-dock-dot is-${view.presenceTone}`} />
            </span>
            <span className="pp-account-dock-copy">
              <span className="pp-account-dock-title">{view.displayName}</span>
              {!compact && (
                <span className={`pp-account-dock-sub is-${view.subtitleTone}`}>{view.subtitle}</span>
              )}
            </span>
            {view.pendingApprovalCount > 0 ? (
              <span className="pp-tab-badge" data-tone="warn" title={tr("待处理的异机审批", "Pending remote approvals")}>
                {view.pendingApprovalCount}
              </span>
            ) : !compact ? (
              <svg className="pp-account-dock-chevron" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m4.5 9.8 3.5-3.6 3.5 3.6" />
              </svg>
            ) : null}
          </button>
        )}
      />
      {popoverNode && typeof document !== "undefined" ? createPortal(popoverNode, document.body) : popoverNode}
      {profileModalOpen && cloudStatus?.user && (
        <UserProfileModal
          open={profileModalOpen}
          user={cloudStatus.user}
          serverUrl={cloudStatus.serverUrl}
          onClose={() => setProfileModalOpen(false)}
          onSaved={onCloudStatusChange}
        />
      )}
    </>
  );
}
