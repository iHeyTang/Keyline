import { createHash } from "node:crypto";
import { connectorPrincipal } from "./connector-inbox.ts";
import type { ConnectorManager } from "./connector-manager.ts";
import type { ConnectorStore } from "./connector-store.ts";
import type { OutboundTarget, PartnerBinding } from "./types.ts";

export interface AutomationPush {
  bindingId: string;
  explicitChatId?: string;
  header: string;
  body: string;
}

function resolvePush(manager: ConnectorManager, store: ConnectorStore, params: AutomationPush) {
  const ref = params.bindingId.trim();
  let binding: PartnerBinding | undefined = store.getBinding(ref);
  const endpoint = store.getEndpoint(binding?.endpointId ?? ref);
  if (!endpoint?.enabled || !store.matchesChatOrigin(endpoint)) return;
  if (!binding) {
    // Historical schedules stored an endpoint ID. They must not bypass a
    // subsequent binding's scope or silently choose between several partners.
    const candidates = store.listBindingsForEndpoint(endpoint.id);
    if (candidates.length > 1) return;
    binding = candidates[0];
  }
  if (binding && (!binding.enabled || binding.outboundPolicy === "read_only")) return;
  const plugin = manager.tryGetPlugin(endpoint.platform);
  if (!plugin) return;
  const { canSendProactive, canReply } = plugin.capabilities.outbound;
  const explicit = params.explicitChatId?.trim();
  const scope = binding?.scope;
  const result = (target: OutboundTarget) => ({
    endpointId: endpoint.id, binding, target, config: endpoint.config,
  });
  if (plugin.defaultPushTarget) {
    if (!canSendProactive || (explicit && explicit !== plugin.defaultPushTarget) ||
        scope?.muteChatIds?.includes(plugin.defaultPushTarget)) return;
    return result({ externalChatId: plugin.defaultPushTarget });
  }
  const links = store.listChannelLinksForEndpoint(endpoint.id)
    .filter(link => !binding || link.agentId === binding.agentId);
  const owner = manager.resolveOwnerDmForEndpoint(endpoint, links, binding?.agentId);
  const owners = new Set([...(endpoint.config.ownerOpenIds ?? []), ...(endpoint.config.ownerCanonicalIds ?? []),
    ...(scope?.ownerCanonicalIds ?? [])]);
  if (!explicit && !owner && endpoint.config.ownerDmChatId) return;
  const chatId = explicit || owner?.externalChatId || (owners.size === 1 ? [...owners][0] : undefined);
  if (!chatId || scope?.muteChatIds?.includes(chatId)) return;
  const matches = links.filter(link => link.externalChatId === chatId);
  const link = matches.find(l => !l.externalThreadId);
  // Legacy schedules contain no thread field. Never widen a topic to its channel.
  if (!link && matches.length) return;
  if (link?.sourceKind === "group") {
    if (!scope || !canSendProactive || scope.groupPolicy === "disabled" ||
        (scope.groupPolicy === "allowlist" && !scope.allowChatIds?.includes(chatId))) return;
    return result({ externalChatId: chatId, sourceKind: "group" });
  }
  if (scope && !scope.allowDm) return;
  if (link?.sourceKind === "peer_dm") {
    if (!scope || !canSendProactive || scope.dmPolicy === "owner_only" ||
        (scope.dmPolicy === "allowlist" && !scope.allowChatIds?.includes(chatId))) return;
    return result({ externalChatId: chatId, sourceKind: "peer_dm" });
  }
  if (link && link.sourceKind !== "owner_dm") return;
  const discovered = owner?.externalChatId === chatId && !owner.externalThreadId;
  // A saved chat ID alone is not proof of current ownership. For main-era
  // links without an owner snapshot, verify the last known DM sender.
  const lastSender = discovered && link && !endpoint.config.ownerDmSender
    ? store.listRecentEventsForChannelLink(link.id, 1)[0]?.payload?.senderOpenId : undefined;
  const confirmed = discovered && Boolean(endpoint.config.ownerDmSender ||
    (typeof lastSender === "string" && owners.has(lastSender)));
  if (!confirmed && !owners.has(chatId)) return;
  if (!canSendProactive && (!canReply || !confirmed)) return;
  return result({ externalChatId: chatId, sourceKind: "owner_dm",
    ...(confirmed ? { replyContext: manager.buildProactiveReplyContext(endpoint.platform, owner?.metadata) } : {}) });
}

/** Fingerprint the actual recipient, even while disabled. Never persist secrets, URLs or reply contexts in receipts. */
export function inspectAutomationPush(manager: ConnectorManager, store: ConnectorStore, params: AutomationPush): {
  targetHash?: string; agentId?: string; destination?: string; reason?: string; action?: "check_target" | "reconnect";
} {
  const ref = params.bindingId.trim();
  let binding = store.getBinding(ref);
  const endpoint = store.getEndpoint(binding?.endpointId ?? ref);
  if (!endpoint) return { reason: "原连接已移除，请检查规则的通知目标。", action: "check_target" as const };
  const destination = endpoint.label;
  if (!binding) {
    const bindings = store.listBindingsForEndpoint(endpoint.id);
    if (bindings.length > 1) return { destination, reason: "此连接有多个伙伴，请在规则中重新选择。", action: "check_target" as const };
    binding = bindings[0];
  }
  const plugin = manager.tryGetPlugin(endpoint.platform);
  const selected = resolvePush(manager, store, params);
  const cfg = endpoint.config;
  const owners = new Set([...(cfg.ownerOpenIds ?? []), ...(cfg.ownerCanonicalIds ?? []), ...(binding?.scope.ownerCanonicalIds ?? [])]);
  const links = plugin?.defaultPushTarget ? [] : store.listChannelLinksForEndpoint(endpoint.id)
    .filter(link => !binding || link.agentId === binding.agentId);
  const chat = selected?.target.externalChatId ?? (params.explicitChatId?.trim() || plugin?.defaultPushTarget ||
    manager.resolveOwnerDmForEndpoint(endpoint, links, binding?.agentId)?.externalChatId ||
    cfg.ownerDmChatId || (owners.size === 1 ? [...owners][0] : undefined));
  const link = links.find(item => item.externalChatId === chat && !item.externalThreadId);
  const source = selected?.target.sourceKind ?? link?.sourceKind ?? (plugin?.defaultPushTarget ? undefined : "owner_dm");
  const targetHash = chat ? createHash("sha256").update(JSON.stringify([
    connectorPrincipal(endpoint), endpoint.createdAt, endpoint.credentialKey, endpoint.identityKind,
    binding?.id, binding?.agentId, binding?.createdAt, ref, params.explicitChatId, chat, source,
    cfg.domain, cfg.webhookUrl, cfg.emailUsername, cfg.smtpHost, cfg.robotCode, cfg.slackApiBase, cfg.telegramApiBase,
  ])).digest("hex") : undefined;
  const title = link?.externalTitle?.trim() || (cfg.ownerDmChatId === chat && cfg.ownerDmTitle?.trim());
  const result = { destination: title ? (destination + " · " + title).slice(0, 140) : destination, targetHash, agentId: binding?.agentId };
  if (!endpoint.enabled || !plugin?.send || (plugin.accountOnly && endpoint.status !== "connected") || !store.matchesChatOrigin(endpoint))
    return { ...result, reason: "通知连接已停用或不可用，请恢复原连接。", action: "reconnect" as const };
  if (!selected)
    return { ...result, reason: "通知目标无效或没有发送权限，请检查原会话和伙伴授权。", action: "check_target" as const };
  return result;
}

export async function sendAutomationSummary(
  manager: ConnectorManager, store: ConnectorStore, params: AutomationPush, beforeSubmit?: () => void,
) {
  const selected = resolvePush(manager, store, params);
  if (!selected) return;
  const body = params.body.trim().slice(0, 3_600) || "已完成处理，可在 Keyline 工作台查看完整详情。";
  return manager.sendViaEndpoint(selected.endpointId, selected.target, { text: `${params.header}\n\n${body}`, format: "markdown" }, () => {
    if (selected.binding) manager.assertActiveBinding(selected.binding);
    if (JSON.stringify(resolvePush(manager, store, params)) !== JSON.stringify(selected))
      throw new Error("自动化推送目标或权限发生变化，请重新确认。");
    beforeSubmit?.();
  });
}
