import type { MatterPhase } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface MatterPhaseMetaEntry {
  readonly label: string;
  readonly tone: "busy" | "warn" | "ready" | "muted";
}

export const MATTER_PHASE_META: Record<MatterPhase, MatterPhaseMetaEntry> = {
  triaged: { get label() { return tr("推进中", "In Progress"); }, tone: "busy" },
  planning: { get label() { return tr("推进中", "In Progress"); }, tone: "busy" },
  running: { get label() { return tr("推进中", "In Progress"); }, tone: "busy" },
  recovering: { get label() { return tr("排查中", "Investigating"); }, tone: "busy" },
  needs_boss: { get label() { return tr("待确认", "Needs Confirmation"); }, tone: "warn" },
  finalizing: { get label() { return tr("汇总中", "Finalizing"); }, tone: "busy" },
  completed: { get label() { return tr("已完成", "Completed"); }, tone: "ready" },
  stopped: { get label() { return tr("已停止", "Stopped"); }, tone: "muted" },
  interrupted: { get label() { return tr("已中断", "Interrupted"); }, tone: "warn" },
  cancelled: { get label() { return tr("已终止", "Cancelled"); }, tone: "muted" },
};
