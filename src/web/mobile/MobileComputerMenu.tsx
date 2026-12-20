import { useEffect, useState } from "react";
import { useI18n } from "../../shared/i18n.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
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
  return (
    <div className="m-computers">
      {store.workstations.map(computer => {
        const current = computer.deviceId === store.bridge.workstation?.deviceId;
        const pending = store.bridge.approvalDeviceIds.has(computer.deviceId);
        const seen = !computer.online && formatMobileTime(computer.lastSeenAt);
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
  const multiple = store.workstations.length > 1;
  useEffect(() => {
    if (sheet === "workspace" && !store.loading && !store.canSwitchOrganization) setSheet(null);
  }, [sheet, store.loading, store.canSwitchOrganization]);
  if (!workstation) return null;

  const workspace = store.canSwitchOrganization ? store.activeOrg : null;
  const pendingElsewhere = store.workstations.some(c => c.deviceId !== workstation.deviceId && approvalDeviceIds.has(c.deviceId));
  const pickerTitle = multiple ? tr("切换电脑", "Switch computer") : tr("当前电脑", "Current computer");
  const label = [deviceDisplayName(workstation), workspace?.name, workstation.online ? tr("在线", "Online") : tr("离线", "Offline")].filter(Boolean).join(" · ");
  const close = () => setSheet(null);
  const openWorkspace = sheet === "workspace" && !!workspace;
  const openComputer = sheet === "computer";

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
        <i className={workstation.online ? "m-live-dot" : "m-live-dot is-off"} />
        <span className="m-computer-label">
          <span>{store.computerLabel}</span>
          {workspace && <small>{workspace.name}</small>}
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
              if (id === workstation.deviceId && workspace) setSheet("workspace");
              else { close(); onSelect(id); }
            }}
          />
        ) : (
          <>
            {multiple && (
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
  const title = inactive ? tr("开通个人云服务", "Activate personal cloud")
    : state === "entitlementError" ? tr("暂时无法确认云服务状态", "Unable to check your plan")
    : state === "unsupported" ? tr("云服务需要升级", "Service update required")
    : state === "error" ? tr("暂时无法读取电脑列表", "Unable to load computers")
    : state === "unavailable" ? tr("指定的电脑不可用", "Computer unavailable")
    : canSelect ? tr("选择要访问的电脑", "Choose a computer")
    : tr("连接你的电脑", "Connect your computer");
  return (
    <>
      <MobileNavBar
        title={tab === "tasks" ? tr("任务", "Tasks") : tab === "partners" ? tr("伙伴", "Partners") : tr("审批", "Approvals")}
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
          ? tr("开通后可从手机查看电脑上的任务、与伙伴对话和处理审批。接收团队分享无需开通。", "Activate to view tasks, chat with partners and review approvals remotely. Receiving team shares is free.")
          : state === "unsupported"
          ? tr("当前云服务不支持指定电脑，请联系管理员升级。", "This service needs an update to support computer selection.")
          : canSelect
            ? tr("任务、伙伴和审批来自你选择的电脑。", "Tasks, partners and approvals belong to the selected computer.")
            : state === "error" || state === "entitlementError"
              ? tr("请稍后刷新。你仍可查看套餐和团队。", "Try refreshing later. Plans and teams are still available.")
              : tr("在电脑上打开 Keyline，登录同一账号后即可连接。", "Open Keyline on your computer and sign in with this account to connect.")}</p>
        {canSelect && <button type="button" className="m-btn m-btn-primary" onClick={() => setOpen(true)}>
          {tr("选择电脑", "Choose computer")}
        </button>}
        <div className="m-computer-cloud-actions">
          <button type="button" className={inactive ? "m-btn m-btn-primary" : "m-btn m-btn-secondary"} onClick={onServices}>
            {inactive ? tr("查看套餐", "View plans") : tr("套餐与用量", "Plans & Usage")}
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
  const { tr, formatDateTime } = useI18n();
  const { lastRecordAt, offlineRecordsReady } = store.bridge;
  let hint = tr("电脑离线", "Computer offline");
  if (tab === "approvals") {
    hint = tr("电脑离线，暂不可审批", "Computer offline · Approvals paused");
  } else if (offlineRecordsReady && !store.loading) {
    if (lastRecordAt) {
      hint = tr("电脑离线 · 显示 {time} 的记录", "Computer offline · Saved {time}", {
        time: formatDateTime(lastRecordAt, { dateStyle: "short", timeStyle: "short" }),
      });
    } else if (tab === "tasks" && store.matters.some(m => m.task.cloudQueued)) {
      hint = tr("电脑离线 · 已排队的任务等待上线", "Computer offline · Queued tasks are waiting");
    } else {
      hint = tr("电脑离线 · 暂无保存的记录", "Computer offline · No saved records");
    }
  }
  return <div className="m-workstation-notice" role="status">{hint}</div>;
}
