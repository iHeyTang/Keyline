import type { KeylineCloudService } from "./keyline-cloud.ts";
import { defaultFirstPartner, firstPartnerAvatar, firstPartnerValidationError, type FirstPartnerDraft } from "./first-partner.ts";
import type { AgentStore } from "./store.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";

/** First use discovers devices and memberships without probing sync or importing anything. */
export async function inspectFirstUseAccount(
  cloud: Pick<KeylineCloudService, "getStatusSnapshot" | "refreshDevices">,
  listTeams: () => Promise<unknown[]>,
) {
  const current = cloud.getStatusSnapshot();
  if (!current.signedIn || !current.user) throw new Error("请先登录 Keyline。");
  const [teams, devices] = await Promise.allSettled([
    listTeams(),
    cloud.refreshDevices(),
  ]);
  const updated = cloud.getStatusSnapshot();
  if (!updated.signedIn || updated.user?.id !== current.user.id || updated.serverUrl !== current.serverUrl) {
    throw new Error("账号已切换，请重新检查。");
  }
  return {
    serverUrl: current.serverUrl,
    userId: current.user.id,
    teamCount: teams.status === "fulfilled" ? teams.value.length : null,
    devices: devices.status === "fulfilled" ? devices.value : null,
    deviceId: current.deviceId,
    name: current.user.displayName,
  };
}

/** Validate the confirmed card before creating a workspace. A retry never edits an existing partner. */
export function beginFirstUse(
  store: AgentStore,
  args: Record<string, unknown>,
  cloud: Pick<KeylineCloudService, "getStatusSnapshot">,
) {
  const { workspace } = store;
  const requestedId = typeof args.orgId === "string" ? args.orgId.trim() : "";
  const personal = workspace.listOrganizations().filter((org) => !org.cloudSpaceId);
  const target = requestedId ? workspace.getOrganization(requestedId)
    : personal.find((org) => org.id === workspace.getActiveOrganizationId()) ?? personal[0];
  if (target?.archived || target?.cloudSpaceDetached) throw new Error("无法打开已归档或已退出的工作区。");
  // Remote access never initializes the local workspace, even for an older UI.
  if (args.deviceId) throw new Error("请在「我的设备」中打开远程电脑。");
  if (target) {
    const existing = workspace.findSecretaryAgent(target.id);
    if (existing) {
      workspace.setActiveOrganizationId(target.id);
      return { orgId: target.id, agentId: existing.id };
    }
  }
  const runtimeProviderId = typeof args.runtimeProviderId === "string" ? args.runtimeProviderId.trim() : "";
  const provider = runtimeProviderId && workspace.findProvider(runtimeProviderId);
  if (!provider || !provider.available) {
    throw new Error("当前执行引擎不可用，请重新检查。");
  }
  if (runtimeProviderId === KEYLINE_RUNTIME_ID && !cloud.getStatusSnapshot().signedIn) {
    throw new Error("请先登录 Keyline。");
  }

  const locale = typeof args.locale === "string" ? args.locale : "zh-CN";
  const en = locale === "en-US";
  // Older clients omit the entire card. Never fill in missing fields in a submitted card.
  const draft = args.partner === undefined ? defaultFirstPartner(locale) : args.partner as FirstPartnerDraft;
  const error = firstPartnerValidationError(draft, locale);
  if (error) throw new Error(error);
  const name = draft.name.trim();
  const roleTitle = draft.roleTitle?.trim() ?? "";
  const description = draft.description.trim();
  const avatar = firstPartnerAvatar(draft.appearanceId);
  const model = provider.preset === "codebuddy" && typeof args.model === "string" ? args.model.trim() : "";
  if (model.length > 256 || /[\x00-\x1f]/.test(model)) throw new Error("请重新选择 WorkBuddy 模型。");
  const org = target ?? workspace.upsertOrganization({
    name: en ? "My Keyline" : "我的 Keyline", slug: "personal", activate: true,
  });
  const agent = workspace.upsertAgent({
    orgId: org.id, name, roleTitle, description, avatar, runtimeProviderId,
    ...(model ? { runtimeOverride: { model } } : {}),
    systemPrompt: en
      ? `You are ${name}${roleTitle ? `, the user's ${roleTitle}` : ""}. Help the user with the following request.\n${description}\nUnderstand the goal, take useful steps and verify results. Ask before taking actions that require the user's permission.`
      : `你是「${name}」${roleTitle ? `，担任${roleTitle}` : ""}。请按用户的以下期望提供帮助。\n${description}\n先理解目标，再动手解决并核实结果。遇到需要用户授权的操作时先征求同意。`,
    workspacePolicy: "isolated_dir", memoryMode: "read_global_write_private", isSecretary: true,
  });
  workspace.setActiveOrganizationId(org.id);
  return { orgId: org.id, agentId: agent.id };
}
