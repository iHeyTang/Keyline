import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "../../packages/ui/index.js";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import type { CloudStatusSnapshotView } from "../shared/cloud-presentation";
import {
  computeStagedUpdatePopoverPosition,
  type StagedUpdatePopoverPosition,
} from "./staged-update-presentation";
import { describeSidebarAccountDock } from "./sidebar-account-presentation";
import "./sidebar-account-dock.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export interface SidebarAccountDockProps {
  cloudStatus: CloudStatusSnapshotView | null;
  isAccountSettingsActive: boolean;
  onCloudStatusChange: (next: CloudStatusSnapshotView) => void;
  onOpenAccountSettings: () => void;
  onOpenCloudSyncSettings: () => void;
}

export function SidebarAccountDock({
  cloudStatus,
  isAccountSettingsActive,
  onCloudStatusChange,
  onOpenAccountSettings,
  onOpenCloudSyncSettings,
}: SidebarAccountDockProps) {
  const view = describeSidebarAccountDock(cloudStatus);
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFeedback, setRefreshFeedback] = useState("");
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

  useEffect(() => {
    if (!view.signedIn) {
      setOpen(false);
      setConfirmLogout(false);
    }
  }, [view.signedIn]);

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
      setRefreshFeedback("已刷新");
      setTimeout(() => setRefreshFeedback(""), 1800);
    } catch {
      setRefreshFeedback("刷新失败");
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
      const [next, syncCfg] = await Promise.all([
        workspaceRpc<CloudStatusSnapshotView>("cloud_auth_logout"),
        workspaceRpc<{ provider?: string }>("workspace_sync_config_get").catch(() => null),
      ]);
      if (syncCfg?.provider === "keyline_cloud") {
        await workspaceRpc("workspace_sync_config_update", { config: { provider: "none" } }).catch(() => {});
      }
      onCloudStatusChange(next);
      setOpen(false);
    } catch {
      setConfirmLogout(false);
    } finally {
      setLoggingOut(false);
    }
  };

  if (!view.signedIn) {
    return (
      <Tooltip
        content={view.tooltip}
        placement="up"
        className="pp-account-dock-anchor"
        renderAnchor={(anchorProps) => (
          <button
            {...anchorProps}
            ref={triggerRef}
            type="button"
            className="pp-account-dock is-guest"
            onClick={() => openKeylineAccountAuthModal()}
          >
            <span className="pp-account-dock-badge is-guest" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M6.8 18.2h10.8a4.2 4.2 0 0 0 .5-8.36A5.6 5.6 0 0 0 7.2 8.2a3.9 3.9 0 0 0-.4 10Z" />
              </svg>
            </span>
            <span className="pp-account-dock-copy">
              <span className="pp-account-dock-title">{view.title}</span>
              <span className="pp-account-dock-sub">{view.subtitle}</span>
            </span>
            <svg className="pp-account-dock-arrow" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m6.2 3.8 4.2 4.2-4.2 4.2" />
            </svg>
          </button>
        )}
      />
    );
  }

  const popoverStyle = position.placement === "up"
    ? { left: `${position.left}px`, bottom: `${position.bottom}px`, width: `${position.width}px`, maxHeight: `${position.maxHeight}px` }
    : { left: `${position.left}px`, top: `${position.top}px`, width: `${position.width}px`, maxHeight: `${position.maxHeight}px` };

  const popoverNode = open ? (
    <div
      ref={popoverRef}
      id={popoverId}
      className="pp-account-popover"
      role="dialog"
      aria-label="Keyline 账号菜单"
      data-placement={position.placement}
      style={popoverStyle}
    >
      <div className="pp-account-pop-head">
        <span className="pp-account-dock-badge is-signed-in is-lg" aria-hidden="true">
          {view.initial}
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

      <div className="pp-account-pop-status">
        <div className="pp-account-pop-status-row">
          <span className={`pp-account-pop-status-dot is-${view.presenceTone}`} aria-hidden="true" />
          <span className="pp-account-pop-status-text">{view.presenceLabel}</span>
          <span className="pp-account-pop-device" title={view.deviceName}>本机「{view.deviceName}」</span>
        </div>
        {view.onlinePeerCount > 0 && (
          <div className="pp-account-pop-peers">
            同事工位在线：{view.onlinePeerNames.slice(0, 2).join("、")}
            {view.onlinePeerCount > 2 ? ` 等 ${view.onlinePeerCount} 台` : ""}
          </div>
        )}
        {view.pendingApprovalCount > 0 && (
          <button
            type="button"
            className="pp-account-pop-alert"
            onClick={() => {
              setOpen(false);
              onOpenAccountSettings();
            }}
          >
            <span>{view.pendingApprovalCount} 项异机审批待处理</span>
            <span>查看 ›</span>
          </button>
        )}
      </div>

      <div className="pp-account-pop-menu" role="menu">
        <button
          type="button"
          role="menuitem"
          className="pp-account-pop-item"
          onClick={() => {
            setOpen(false);
            onOpenAccountSettings();
          }}
        >
          <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="8" cy="5.2" r="2.6" />
            <path d="M3.2 13.4a4.8 4.8 0 0 1 9.6 0" />
          </svg>
          <span className="pp-account-pop-item-label">账号与在线设备</span>
          <span className="pp-account-pop-item-end">›</span>
        </button>

        <button
          type="button"
          role="menuitem"
          className="pp-account-pop-item"
          onClick={() => {
            setOpen(false);
            onOpenCloudSyncSettings();
          }}
        >
          <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M6.8 18.2h10.8a4.2 4.2 0 0 0 .5-8.36A5.6 5.6 0 0 0 7.2 8.2a3.9 3.9 0 0 0-.4 10Z" />
          </svg>
          <span className="pp-account-pop-item-label">云同步设置</span>
          <span className="pp-account-pop-item-end">›</span>
        </button>

        <button
          type="button"
          role="menuitem"
          className="pp-account-pop-item"
          disabled={refreshing || loggingOut}
          onClick={() => void handleRefresh()}
        >
          <svg className={refreshing ? "pp-account-spin" : undefined} width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
            <path d="M13.5 2.8v2.7h-2.7" />
          </svg>
          <span className="pp-account-pop-item-label">刷新在线状态</span>
          {(refreshing || refreshFeedback) && (
            <span className="pp-account-pop-item-meta">{refreshing ? "刷新中…" : refreshFeedback}</span>
          )}
        </button>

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
            {loggingOut ? "正在退出…" : confirmLogout ? "再次点击确认退出" : "退出登录"}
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
            aria-expanded={open}
            aria-controls={open ? popoverId : undefined}
            aria-haspopup="dialog"
            data-open={open || undefined}
            data-active={isAccountSettingsActive || undefined}
            onClick={() => setOpen((prev) => !prev)}
          >
            <span className="pp-account-dock-badge is-signed-in" aria-hidden="true">
              {view.initial}
              <span className={`pp-account-dock-dot is-${view.presenceTone}`} />
            </span>
            <span className="pp-account-dock-copy">
              <span className="pp-account-dock-title">{view.displayName}</span>
              <span className={`pp-account-dock-sub is-${view.subtitleTone}`}>{view.subtitle}</span>
            </span>
            {view.pendingApprovalCount > 0 ? (
              <span className="pp-tab-badge" data-tone="warn" title="待处理的异机审批">
                {view.pendingApprovalCount}
              </span>
            ) : (
              <svg className="pp-account-dock-chevron" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m4.5 9.8 3.5-3.6 3.5 3.6" />
              </svg>
            )}
          </button>
        )}
      />
      {popoverNode && typeof document !== "undefined" ? createPortal(popoverNode, document.body) : popoverNode}
    </>
  );
}
