import { useRef, type ReactNode } from "react";
import type { CapabilitySnapshot } from "../../packages/agent/plugins/capability-types.ts";
import { Modal } from "../../packages/ui/index.js";
import { makeExtensionMonogramSvg, ModalTitleWithClose } from "../shared/connector-extension-ui";
import { PluginIcon } from "../shared/PluginIcon";
import { useI18n } from "../shared/i18n";
import { safeCapabilityUrl } from "../panels/capability-model";

export function standaloneAccounts(snapshot?: CapabilitySnapshot) {
  return snapshot?.plugins.flatMap(plugin => plugin.accounts
    .filter(account => account.mcpUrl)
    .map(account => ({
      plugin,
      account,
      identity: plugin.identities.find(identity => identity.account === account.id),
    }))) ?? [];
}

type StandaloneAccount = ReturnType<typeof standaloneAccounts>[number];

function accountTitle({ plugin, account }: StandaloneAccount) {
  return plugin.accounts?.filter(a => a.mcpUrl).length > 1
    ? plugin.name + " · " + account.title : plugin.name;
}

function serviceHost({ account }: StandaloneAccount) {
  const url = safeCapabilityUrl(account.mcpUrl);
  return url ? new URL(url).host : account.title;
}

export function StandaloneAccountItem({ item, onOpen }: {
  item: StandaloneAccount;
  onOpen: () => void;
}) {
  const { tr } = useI18n();
  const { plugin, identity } = item;
  const target = "plugin-account:" + plugin.slug;
  const icon = <PluginIcon className="pp-conn-brand-img" iconDataUrl={plugin.iconDataUrl}
    fallback={makeExtensionMonogramSvg(plugin.name)} />;
  const accountName = identity?.accountLabel;
  const title = accountTitle(item);
  const source = identity?.source === "codex" ? "Codex" : "Keyline";
  const state = identity?.error || identity?.reauthorize ? "warn" : "ready";

  if (identity?.connected) {
    return (
      <div className="pp-conn-live-item" data-settings-target={target}>
        <div className="pp-conn-live-top">
          <div className="pp-conn-live-lead">
            <span className="pp-conn-brand-icon pp-conn-brand-icon-live">
              {icon}
              <span className="pp-conn-status-dot" data-state={state} aria-hidden="true" />
            </span>
            <div className="pp-conn-live-identity">
              <div className="pp-conn-live-head">
                <span className="pp-set-label">{title}</span>
                <span className="pp-skill-source">MCP</span>
              </div>
              <div className="pp-conn-live-sub kl-mcp-live-sub">
                <span className="pp-conn-status-text" data-state={state}>
                  {state === "ready" ? tr("已连接", "Connected") : tr("连接异常", "Connection issue")}
                </span>
                {accountName && <span className="pp-conn-live-stat">· {accountName}</span>}
                <span className="pp-conn-live-stat">· {source}</span>
              </div>
            </div>
          </div>
          <button type="button" className="pp-conn-act-btn pp-conn-act-btn-primary" onClick={onOpen}
            aria-label={tr("配置 {name}", "Configure {name}", { name: title })}>
            {tr("配置", "Configure")}
          </button>
        </div>
        {identity.error && <div className="pp-conn-warn-banner">{identity.error}</div>}
      </div>
    );
  }

  return (
    <button type="button" className="pp-conn-tile" data-settings-target={target} onClick={onOpen}>
      <div className="pp-conn-tile-top">
        <div className="pp-conn-tile-brand">
          <span className="pp-conn-brand-icon">{icon}</span>
          <div className="pp-conn-tile-titles">
            <span className="pp-conn-tile-name">{title}</span>
            <span className="pp-conn-tile-cat">{tr("MCP 连接器", "MCP connector")}</span>
          </div>
        </div>
        <span className="pp-conn-tile-cta">{identity?.reauthorize ? tr("修复", "Fix") : tr("接入", "Connect")}</span>
      </div>
      <p className="pp-conn-tile-desc">
        {identity?.pending
          ? tr("请在浏览器完成授权", "Finish authorization in your browser")
          : identity?.error || (identity?.reauthorize ? tr("请验证连接或重新关联。", "Verify or reconnect this account.")
            : serviceHost(item))}
      </p>
    </button>
  );
}

export function StandaloneAccountModal({ item, onClose, children }: {
  item: StandaloneAccount;
  onClose: () => void;
  children: ReactNode;
}) {
  const { tr } = useI18n();
  const backdropDown = useRef(false);
  const name = accountTitle(item);
  const title = item.identity?.connected
    ? tr("配置 {name}", "Configure {name}", { name })
    : tr("接入 {name}", "Connect {name}", { name });
  return (
    <Modal
      open
      className="kl-mcp-modal"
      title={<ModalTitleWithClose onClose={onClose} title={
        <span className="kl-mcp-heading">
          <PluginIcon className="pp-conn-brand-img" iconDataUrl={item.plugin.iconDataUrl}
            fallback={makeExtensionMonogramSvg(item.plugin.name)} />
          <span>{title}<small>{serviceHost(item)}</small></span>
        </span>
      } />}
      onCancel={onClose}
      onPointerDown={event => { backdropDown.current = event.target === event.currentTarget; }}
      onClick={event => {
        if (backdropDown.current && event.target === event.currentTarget) onClose();
        backdropDown.current = false;
      }}
    >
      {children}
    </Modal>
  );
}
