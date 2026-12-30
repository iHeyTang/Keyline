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
