import type { KeylineCloudService } from "./keyline-cloud.ts";
import { compilePartnerAppearance } from "./mofli-appearance.ts";
import type { AgentStore } from "./store.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";

/** Read only the sync directory. Browser projections and device registrations are not backups. */
export async function inspectFirstUseAccount(
  cloud: Pick<KeylineCloudService, "getStatusSnapshot" | "authenticatedJson" | "refreshDevices">,
  listTeams: () => Promise<unknown[]>,
) {
  const current = cloud.getStatusSnapshot();
  if (!current.signedIn || !current.user) throw new Error("请先登录 Keyline。");
  const [sync, teams, devices] = await Promise.allSettled([
    cloud.authenticatedJson<{ entries: { path: string; mtimeMs: number }[] }>("/v1/sync/list?prefix=devices"),
    listTeams(),
    cloud.refreshDevices(),
  ]);
  const updated = cloud.getStatusSnapshot();
  if (!updated.signedIn || updated.user?.id !== current.user.id || updated.serverUrl !== current.serverUrl) {
    throw new Error("账号已切换，请重新检查。");
  }
  const manifests = sync.status === "fulfilled" && Array.isArray(sync.value?.entries)
    ? sync.value.entries.filter((e) => /^devices\/[^/]+\/manifest\.json$/.test(e.path)
      && e.path.split("/")[1] !== current.deviceId) : null;
  return {
    syncCount: manifests?.length ?? null,
    syncedAt: manifests?.reduce((latest, e) => Math.max(latest, Number(e.mtimeMs) || 0), 0),
    teamCount: teams.status === "fulfilled" ? teams.value.length : null,
    devices: devices.status === "fulfilled" ? devices.value : null,
    deviceId: current.deviceId,
    name: current.user.displayName,
  };
}

/** No DB writes before the user chooses an engine. A retry never edits an existing partner. */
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
  const deviceId = typeof args.deviceId === "string" ? args.deviceId.trim() : "";
  const runtimeProviderId = typeof args.runtimeProviderId === "string" ? args.runtimeProviderId.trim() : "";
  if (deviceId) {
    const account = cloud.getStatusSnapshot();
    const remote = account.devices.find((d) => d.deviceId === deviceId);
    if (!account.signedIn || !remote?.online || remote.isCurrentDevice || deviceId === account.deviceId
      || remote.capabilities?.supportsWorkstation === false || remote.capabilities?.isWebClient
      || /web$/i.test(remote.platform)) {
      throw new Error("这台电脑已离线或暂不可用，请重新选择。");
    }
  }
  let agent = target && workspace.findSecretaryAgent(target.id);
  if (!agent && !deviceId) {
    if (!runtimeProviderId || !workspace.findProvider(runtimeProviderId)?.available) {
      throw new Error("当前执行引擎不可用，请重新检查。");
    }
    if (runtimeProviderId === KEYLINE_RUNTIME_ID && !cloud.getStatusSnapshot().signedIn) {
      throw new Error("请先登录 Keyline。");
    }
  }
  const en = args.locale === "en-US";
  const org = target ?? workspace.upsertOrganization({
    name: en ? "My Keyline" : "我的 Keyline", slug: "personal", activate: true,
  });
  if (!agent) {
    const mofli = compilePartnerAppearance({
      preset: "gentleman", skin: "mofli-dough", color: "violet", material: "velvet", eyes: "solid", temperament: "mellow",
    });
    agent = workspace.upsertAgent({
      orgId: org.id,
      name: en ? "My partner" : "我的搭档",
      roleTitle: en ? "AI assistant" : "AI 助手",
      description: en ? "Organize ideas, make plans and get things done." : "整理想法、制定计划，帮你完成工作和生活中的任务。",
      systemPrompt: en
        ? "Help with daily life, learning and work. Understand the goal, take useful steps and verify results. Ask before taking actions that require the user's permission."
        : "你是用户的搭档，帮助处理生活、学习和工作中的事情。先理解目标，再动手解决并核实结果。遇到需要用户授权的操作时先征求同意。",
      // A remote engine belongs to its own workstation. Never bind its ID to a local runtime.
      runtimeProviderId: deviceId ? "" : runtimeProviderId,
      avatar: { icon: "sparkles", color: mofli.skin.colors.body, mofli },
      workspacePolicy: "isolated_dir", memoryMode: "read_global_write_private", isSecretary: true,
    });
  }
  workspace.setActiveOrganizationId(org.id);
  return { orgId: org.id, agentId: agent.id, ...(deviceId ? { deviceId } : {}) };
}
