import { useState, type ReactNode } from "react";
import type { AgentProfile, Channel } from "../../../packages/agent/protocol.ts";
import { findCanonicalDirectChannel } from "../../panels/chat-channel-model.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { MobilePartnerChat } from "./MobilePartnerChat.tsx";
import type { MobileChatTarget } from "./MobilePartnersTab.tsx";
import { CheckIcon, MobileBottomSheet, MobileNavBar, PartnersTabIcon } from "./MobilePrimitives.tsx";
import { findChiefOfStaffAgent, isMobileChannelUnread } from "./mobile-helpers.ts";
import type { MobileSession } from "./mobile-session.ts";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function mobileDirectChatTarget(channels: readonly Channel[], agent: AgentProfile): MobileChatTarget {
  return {
    channelId: findCanonicalDirectChannel(channels, agent.id)?.id ?? `channel:${agent.id.replace(/^agent:/, "")}`,
    agentId: agent.id,
    title: agent.name,
    subtitle: agent.description,
  };
}

export function MobilePartnerHome({ store, session, active, chooserOpen, leading, onSelectComputer, onOpenMatter, onOpenChooser, onCloseChooser }: {
  store: MobileWorkspaceStore;
  session: MobileSession;
  active: boolean;
  chooserOpen: boolean;
  onOpenChooser: () => void;
  onCloseChooser: () => void;
  leading: ReactNode;
  onSelectComputer: (id: string) => void;
  onOpenMatter: (taskId: string) => void;
}) {
  const { tr } = useI18n();
  const scope = JSON.stringify([store.bridge.workstation?.deviceId, store.activeOrgId]);
  const [selection, setSelection] = useState(() => session.partnerSelections.get(scope));
  const partners = store.agents.filter(agent => !agent.archived);
  const partner = partners.find(agent => agent.id === selection)
    ?? findChiefOfStaffAgent(partners, store.secretaryAgentId)
    ?? partners[0];

  // All Computers can contain the same direct channel ID on multiple hosts.
  // A direct conversation always needs an explicit device context.
  if (store.isAllDevicesMode || !partner) {
    return (
      <>
        <MobileNavBar title={tr("伙伴", "Partners")} left={leading} />
        <div className="m-empty">
          <div className="m-empty-icon"><PartnersTabIcon /></div>
          <h3>{store.isAllDevicesMode
            ? tr("选择伙伴所在的电脑", "Choose your partner’s computer")
            : store.loading ? tr("正在读取伙伴…", "Loading partners…") : tr("这个空间暂无伙伴", "No partners in this workspace")}</h3>
          {store.isAllDevicesMode && (
            <>
              <p>{tr("打开这台电脑上的伙伴主对话，可接着桌面端聊。", "Continue the same conversation from your desktop.")}</p>
              <div className="m-partner-computers">
                {store.workstations.map(device => (
                  <button key={device.deviceId} type="button" className="m-btn m-btn-secondary"
                    onClick={() => onSelectComputer(device.deviceId)}>
                    {deviceDisplayName(device)}
                    <span>{device.online ? tr("在线", "Online") : tr("离线", "Offline")}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </>
    );
  }

  const target = mobileDirectChatTarget(store.channels, partner);
  return (
    <>
      <MobilePartnerChat
        key={store.draftSlot("chat", target.channelId).key}
        target={target}
        store={store}
        active={active && !chooserOpen}
        home={{ leading, onChoosePartner: onOpenChooser, snapshots: session.partnerSnapshots }}
        onOpenMatter={onOpenMatter}
      />
      <MobileBottomSheet open={active && chooserOpen} title={tr("切换伙伴", "Switch partner")}
        onClose={onCloseChooser}>
        <div className="m-list-group">
          {partners.map(agent => {
            const unread = isMobileChannelUnread(findCanonicalDirectChannel(store.channels, agent.id));
            return <button key={agent.id} className="m-list-cell" type="button"
              aria-pressed={partner.id === agent.id} onClick={() => {
                session.partnerSelections.set(scope, agent.id);
                setSelection(agent.id);
                onCloseChooser();
              }}>
              <PartnerAvatar agent={agent} size="sm" />
              <span className="m-cell-body">
                <span className="m-cell-title">{agent.name}</span>
                {unread && <span className="m-partner-unread-label">{tr("新回复", "New reply")}</span>}
                {agent.description && <span className="m-cell-sub">{agent.description}</span>}
              </span>
              {partner.id === agent.id && <CheckIcon />}
            </button>;
          })}
        </div>
      </MobileBottomSheet>
    </>
  );
}
