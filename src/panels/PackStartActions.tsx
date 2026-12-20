import type { PackStart } from "../../packages/agent/template-pack.ts";
import { Button } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import type { ManagedResource, ResourceTarget } from "./marketplace-resources";

export type LaunchPack = (item: ResourceTarget, example?: boolean) => void;

export function PackStartActions({ start, resources, onStart, compact }: {
  start?: PackStart;
  resources: ManagedResource[];
  onStart?: LaunchPack;
  compact?: boolean;
}) {
  const { tr, isEn } = useI18n();
  if (!start || !onStart) return null;
  const item = resources.find(r => r.kind === start.kind && r.id === start.key);
  if (!item) return null;
  const labels = {
    tool: tr("打开工具", "Open tool"),
    partner: tr("开始对话", "Start chat"),
    playbook: tr("预览指令", "Preview shortcut"),
    automation: tr("配置规则", "Configure rule"),
    plugin: tr("管理插件", "Manage plugin"),
  };
  return <>
    {!compact && start.kind === "tool" && start.example &&
      <Button size="small" variant="glass" onClick={() => onStart(item, true)}>
        {tr("使用示例体验", "Try an example")}
      </Button>}
    <Button size="small" title={item.name} variant={compact ? "text" : "filled"} onClick={() => onStart(item)}>
      {(!isEn && start.label) || labels[start.kind]}
    </Button>
  </>;
}
