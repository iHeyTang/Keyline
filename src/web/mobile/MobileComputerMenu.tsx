import { useEffect, useState } from "react";
import { useI18n } from "../../shared/i18n.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
import { ALL_WORKSTATIONS_ID } from "../../shared/workstation-presentation.ts";
import { formatMobileTime, formatPlatformLabel, type MobileRootTab } from "./mobile-helpers.ts";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";
import {
  CheckIcon, ChevronDownIcon, ChevronRightIcon, ComputerIcon, MobileBottomSheet, MobileNavBar, RefreshIcon,
} from "./MobilePrimitives.tsx";

interface ComputerProps {
  store: MobileWorkspaceStore;
  onSelect: (id: string) => void;
  onManage: () => void;
}

function ComputerList({ store, onSelect, onManage }: ComputerProps) {
  const { tr } = useI18n();
  const showAllOption = store.workstations.length > 1;
  const onlineCount = store.onlineWorkstations?.length
    ?? store.workstations.filter(c => c.online).length;
  return (
    <div className="m-computers">
      {showAllOption && (
        <button
          type="button"
          className="m-computer-row"
          data-computer-id={ALL_WORKSTATIONS_ID}
          aria-pressed={store.isAllDevicesMode}
          onClick={() => onSelect(ALL_WORKSTATIONS_ID)}
        >
          <ComputerIcon />
          <span className="m-computer-copy">
            <strong>{tr("全部设备", "All computers")}</strong>
            <span>
              <i className={onlineCount > 0 ? "m-live-dot" : "m-live-dot is-off"} />
              {tr("{online}/{total} 台在线 · 默认聚合查看", "{online}/{total} online · Aggregated view", {
                online: onlineCount,
                total: store.workstations.length,
              })}
            </span>
          </span>
          {store.isAllDevicesMode && <CheckIcon />}
        </button>
      )}
      {store.workstations.map(computer => {
        const current = !store.isAllDevicesMode && computer.deviceId === store.bridge.workstation?.deviceId;
        const pending = store.bridge.approvalDeviceIds.has(computer.deviceId);
        const seen = !computer.online && formatMobileTime(computer.lastSeenAt);
        const summary = store.deviceSummaries?.[computer.deviceId];
        const cachedLabel = !computer.online && summary?.cachedAt
          ? tr(" · 有离线缓存", " · Cached")
          : "";
        const name = deviceDisplayName(computer);
        const duplicate = store.workstations.some(peer => peer.deviceId !== computer.deviceId && deviceDisplayName(peer) === name);
        return (
          <button
            key={computer.deviceId}
            type="button"
            className="m-computer-row"
            data-computer-id={computer.deviceId}
            aria-pressed={current}
            onClick={() => onSelect(computer.deviceId)}
          >
            <ComputerIcon />
            <span className="m-computer-copy">
              <strong>{name}</strong>
              {computer.remark && <span className="m-device-original">{computer.name}</span>}
              <span>
                <i className={computer.online ? "m-live-dot" : "m-live-dot is-off"} />
                {computer.online ? tr("在线", "Online") : tr("离线", "Offline")}
                {duplicate && ` · ${formatPlatformLabel(computer.platform)} · ${computer.deviceId.slice(-4)}`}
                {seen && tr(" · 最后在线 {time}", " · Last seen {time}", { time: seen })}
                {cachedLabel}
                {pending && tr(" · 有待审批", " · Pending review")}
                {current && store.canSwitchOrganization && tr(" · 切换该电脑的工作区 ›", " · Switch workspace on this computer ›")}
              </span>
            </span>
            {current && <CheckIcon />}
          </button>
        );
      })}
      <button type="button" className="m-computer-row is-manage" onClick={onManage}>
        {tr("管理设备", "Manage devices")} <ChevronRightIcon />
      </button>
    </div>
  );
}

export function MobileComputerMenu({ store, chooseWorkspace, onSelect, onManage }: ComputerProps & {
  chooseWorkspace: boolean;
}) {
  const { tr } = useI18n();
  const [sheet, setSheet] = useState<"computer" | "workspace" | null>(chooseWorkspace ? "workspace" : null);
  const { workstation, approvalDeviceIds } = store.bridge;
  const isAll = Boolean(store.isAllDevicesMode || store.bridge.workstationState === "all");
  const multiple = store.workstations.length > 1;
  useEffect(() => {
    if (sheet === "workspace" && !store.loading && !store.canSwitchOrganization) setSheet(null);
  }, [sheet, store.loading, store.canSwitchOrganization]);
  if (!workstation && !isAll) return null;

  const onlineCount = store.onlineWorkstations?.length ?? store.workstations.filter(c => c.online).length;
  const workspace = !isAll && store.canSwitchOrganization ? store.activeOrg : null;
  const pendingElsewhere = isAll
    ? false
    : store.workstations.some(c => c.deviceId !== workstation?.deviceId && approvalDeviceIds.has(c.deviceId));
  const pickerTitle = multiple ? tr("切换设备视图", "Switch computer view") : tr("当前电脑", "Current computer");
  const label = isAll
    ? tr("全部设备 · {online}/{total} 台在线", "All computers · {online}/{total} online", {
        online: onlineCount,
        total: store.workstations.length,
      })
    : [workstation ? deviceDisplayName(workstation) : "", workspace?.name, workstation?.online ? tr("在线", "Online") : tr("离线", "Offline")].filter(Boolean).join(" · ");
  const close = () => setSheet(null);
  const openWorkspace = sheet === "workspace" && !!workspace;
  const openComputer = sheet === "computer";
  const isOnlineDot = isAll ? onlineCount > 0 : Boolean(workstation?.online);

  return (
    <>
      <button
        type="button"
        className="m-workstation-trigger"
        aria-label={`${pickerTitle} · ${label}${pendingElsewhere ? tr(" · 其他电脑有待审批", " · Pending review elsewhere") : ""}`}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={openComputer || openWorkspace}
        onClick={() => setSheet(!multiple && workspace ? "workspace" : "computer")}
      >
        <i className={isOnlineDot ? "m-live-dot" : "m-live-dot is-off"} />
        <span className="m-computer-label">
          <span>{isAll ? tr("全部设备", "All") : store.computerLabel}</span>
          {isAll && store.workstations.length > 0 && (
            <small>{onlineCount > 0 ? tr("{n} 台在线", "{n} online", { n: onlineCount }) : tr("离线", "Offline")}</small>
          )}
          {!isAll && workspace && <small>{workspace.name}</small>}
        </span>
        <ChevronDownIcon />
        {pendingElsewhere && <i className="m-computer-pending" />}
      </button>
      <MobileBottomSheet
        open={openComputer || openWorkspace}
        title={openComputer ? pickerTitle : tr("该电脑的工作区", "Workspaces on this computer")}
        onClose={close}
      >
        {openComputer ? (
          <ComputerList
            store={store}
            onManage={() => { close(); onManage(); }}
            onSelect={id => {
              if (!isAll && workstation && id === workstation.deviceId && workspace) setSheet("workspace");
              else { close(); onSelect(id); }
            }}
          />
        ) : (
          <>
            {multiple && workstation && (
              <button type="button" className="m-computer-return" onClick={() => setSheet("computer")}>
                <ComputerIcon />{deviceDisplayName(workstation)}<ChevronDownIcon />
              </button>
            )}
            {store.availableOrganizations.map(org => {
              const selected = org.id === workspace?.id;
              return (
                <button
                  key={org.id}
                  type="button"
                  className={`m-action-item${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    close();
                    if (!selected) void store.switchOrganization(org.id);
                  }}
                >
                  <i className="m-org-dot" style={{ background: org.color || "var(--m-text)" }} />
                  <span className="m-computer-org">{org.name}</span>
                  {selected && <CheckIcon />}
                </button>
              );
            })}
            {!multiple && (
              <button type="button" className="m-computer-row is-manage" onClick={() => { close(); onManage(); }}>
                {tr("管理设备", "Manage devices")} <ChevronRightIcon />
              </button>
            )}
          </>
        )}
      </MobileBottomSheet>
    </>
  );
}

export function MobileComputerStart({ store, tab, autoOpen, onSelect, onManage, onServices, onTeams }: ComputerProps & {
  tab: MobileRootTab;
  autoOpen: boolean;
  onServices: () => void;
  onTeams?: () => void;
}) {
  const { tr } = useI18n();
  const state = store.bridge.workstationState;
  const [open, setOpen] = useState(() => autoOpen && state === "choose");
  const canSelect = store.workstations.length > 0 && (state === "choose" || state === "unavailable");
  const inactive = state === "inactive";
  const title = inactive ? tr("个人云服务未开通", "Personal cloud is inactive")
    : state === "entitlementError" ? tr("暂时无法确认云服务状态", "Unable to check your cloud status")
    : state === "unsupported" ? tr("云服务需要升级", "Service update required")
    : state === "error" ? tr("暂时无法读取电脑列表", "Unable to load computers")
    : state === "unavailable" ? tr("指定的电脑不可用", "Computer unavailable")
    : canSelect ? tr("选择要访问的电脑", "Choose a computer")
    : tr("连接你的电脑", "Connect your computer");
  const navTitle = tab === "tasks" ? tr("任务", "Tasks")
    : tab === "inbox" ? tr("待处理", "Inbox")
    : tab === "devices" ? tr("设备", "Devices")
    : tr("我的", "Me");
  return (
    <>
      <MobileNavBar
        title={navTitle}
        right={
          <button type="button" className="m-nav-icon-btn" aria-label={tr("刷新电脑列表", "Refresh computers")}
            onClick={() => { void store.refreshDevices(); }}>
            <RefreshIcon />
          </button>
        }
      />
      <div className="m-empty">
        <div className="m-empty-icon"><ComputerIcon /></div>
        <h3>{title}</h3>
        <p>{inactive
          ? tr("手机远程访问电脑需要个人云服务。仍可接收团队分享。", "Remote computer access requires personal cloud. You can still receive team shares.")
          : state === "unsupported"
          ? tr("当前云服务不支持指定电脑，请联系管理员升级。", "This service needs an update to support computer selection.")
          : canSelect
            ? tr("可切换至全部设备聚合视图，或重新选择一台在线电脑。", "Switch to the All Computers view or choose an available computer.")
            : state === "error" || state === "entitlementError"
              ? tr("请稍后刷新。仍可查看账号权益和团队。", "Try refreshing later. You can still view your benefits and teams.")
              : tr("在电脑上打开 Keyline，登录同一账号后即可连接。", "Open Keyline on your computer and sign in with this account to connect.")}</p>
        {canSelect && (
          <div className="m-computer-cloud-actions">
            {store.workstations.length > 1 && (
              <button type="button" className="m-btn m-btn-primary" onClick={() => onSelect(ALL_WORKSTATIONS_ID)}>
                {tr("查看全部设备", "View all computers")}
              </button>
            )}
            <button
              type="button"
              className={store.workstations.length > 1 ? "m-btn m-btn-secondary" : "m-btn m-btn-primary"}
              onClick={() => setOpen(true)}
            >
              {tr("选择电脑", "Choose computer")}
            </button>
          </div>
        )}
        <div className="m-computer-cloud-actions">
          <button type="button" className={inactive ? "m-btn m-btn-primary" : "m-btn m-btn-secondary"} onClick={onServices}>
            {tr("权益与用量", "Benefits & Usage")}
          </button>
          {onTeams && <button type="button" className="m-btn m-btn-secondary" onClick={onTeams}>
            {tr("团队管理", "Manage teams")}
          </button>}
        </div>
      </div>
      <MobileBottomSheet open={open && canSelect} title={tr("选择电脑", "Choose computer")} onClose={() => setOpen(false)}>
        <ComputerList store={store} onSelect={onSelect} onManage={() => { setOpen(false); onManage(); }} />
      </MobileBottomSheet>
    </>
  );
}

export function MobileComputerNotice({ store, tab }: { store: MobileWorkspaceStore; tab: MobileRootTab }) {
  const { tr } = useI18n();
  const cachedTime = store.offlineCachedAt ? formatMobileTime(store.offlineCachedAt) : "";
  const isAll = Boolean(store.isAllDevicesMode);
  const hint = isAll
    ? tr("全部电脑当前离线 · 仅展示本地只读缓存，打开桌面端 Keyline 后自动恢复实时连接", "All computers are offline · Showing local read-only cache until a desktop comes online")
    : cachedTime
      ? tr("电脑离线 · 当前为 {time} 的本地只读缓存，打开电脑端 Keyline 后可操作", "Computer offline · Showing read-only cache from {time}. Open Keyline Desktop to interact", { time: cachedTime })
      : tab === "inbox" || (tab as string) === "approvals"
        ? tr("电脑离线 · 请在电脑上打开 Keyline 后处理审批", "Computer offline · Open Keyline Desktop to handle approvals")
        : tr("电脑离线 · 请在电脑上打开 Keyline 以实时连接", "Computer offline · Open Keyline Desktop to connect live");
  return <div className="m-workstation-notice" role="status">{hint}</div>;
}
