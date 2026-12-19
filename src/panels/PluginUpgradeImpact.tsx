import type { KeylinePluginImportPreview } from "../../packages/agent/plugins/types.ts";
import { useI18n } from "../shared/i18n";

export function PluginUpgradeImpact({ preview }: {preview:KeylinePluginImportPreview}) {
  const { tr } = useI18n();
  const impact = preview.upgradeImpact;
  if (!impact) return null;
  return (
    <div role="note">
      <strong>{preview.name} · {tr("覆盖安装的影响", "Replacing this plugin")}</strong>
      {impact.grants > 0 && <p>{tr(
        "{partners} 位伙伴的 {grants} 项授权将失效，相关工具和技能将暂停。安装后请在伙伴的连接设置中按原范围逐项授权。",
        "{grants} grants for {partners} partners will expire, pausing the associated tools and skills. Review each previous scope in partner connection settings after installation.",
        impact,
      )}</p>}
      {impact.pending > 0 && <p>{tr(
        "{pending} 项待审批操作将被拒绝。如仍需执行，请重新发起。",
        "{pending} pending requests will be rejected. Submit them again if needed.", impact,
      )}</p>}
    </div>
  );
}
