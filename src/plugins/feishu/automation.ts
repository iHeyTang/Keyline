import type { SignalSourceConfig, PlatformEndpoint } from "../../../packages/agent/protocol.ts";
import { tr } from "../../shared/i18n.ts";

export const bitable = {
  kind: "feishu_bitable" as const,
  label: () => tr("飞书多维表格", "Feishu Bitable"),
  starter: () => ({
    id: "feishu-bitable-flow",
    kind: "signal_flow" as const,
    badge: tr("连线流", "Signal Flow"),
    title: tr("飞书表格自动接单并收尾回写", "Auto-handle Feishu Bitable rows & sync status"),
    description: tr(
      "定时增量检测飞书多维表格中待排查记录，去重立项修复并在你拍板后回写状态",
      "Poll Feishu Bitable for rows pending investigation, deduplicate and create tasks, and write back status after your approval",
    ),
    prompt: tr(
      "盯住飞书多维表格里状态为待排查的记录，自动建任务修复并在收尾时提 PR 并把状态改为待验证",
      "Watch Feishu Bitable for rows marked pending investigation, automatically create tasks to fix them, open a PR when done, and update the status to pending verification",
    ),
  }),
  titleHint: (_source: SignalSourceConfig) => "",
  hasAdvanced: (source?: SignalSourceConfig) => source?.kind === "feishu_bitable" &&
    Boolean(source.tableId?.trim() || source.viewId?.trim()),
  validate(source?: SignalSourceConfig, endpoints?: readonly PlatformEndpoint[]) {
    if (source?.kind !== "feishu_bitable" || !source.urlOrToken?.trim()) {
      return tr("请粘贴飞书多维表格或知识库表格链接。", "Please paste a Feishu Bitable or Wiki table URL.");
    }
    const accounts = endpoints?.filter(ep => ep.platform === "feishu" && ep.enabled);
    if (accounts && (source.endpointId ? !accounts.some(ep => ep.id === source.endpointId) : accounts.length !== 1)) {
      return tr("请选择已启用的飞书账号。", "Select an enabled Feishu account.");
    }
    return null;
  },
  build(source: SignalSourceConfig | undefined, pollIntervalSec: number, seedExisting: boolean, endpoints?: readonly PlatformEndpoint[]): SignalSourceConfig {
    const accounts = endpoints?.filter(ep => ep.platform === "feishu" && ep.enabled);
    const value = source?.kind === "feishu_bitable" ? source : undefined;
    return {
      ...value, kind: "feishu_bitable", urlOrToken: value?.urlOrToken?.trim() || "",
      endpointId: value?.endpointId || (accounts?.length === 1 ? accounts[0]?.id : undefined), tableId: value?.tableId?.trim() || undefined,
      viewId: value?.viewId?.trim() || undefined, pollIntervalSec: Math.max(30, pollIntervalSec), seedExisting,
    };
  },
};
