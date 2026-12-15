import type { MatterPhase } from "../../packages/agent/protocol.ts";

export const MATTER_PHASE_META: Record<
  MatterPhase,
  { label: string; tone: "busy" | "warn" | "ready" | "muted" }
> = {
  triaged: { label: "已立项", tone: "busy" },
  planning: { label: "规划中", tone: "busy" },
  running: { label: "推进中", tone: "busy" },
  recovering: { label: "排查中", tone: "busy" },
  needs_boss: { label: "待确认", tone: "warn" },
  finalizing: { label: "汇总中", tone: "busy" },
  completed: { label: "已完成", tone: "ready" },
  stopped: { label: "已停止", tone: "muted" },
  interrupted: { label: "已中断", tone: "warn" },
  cancelled: { label: "已终止", tone: "muted" },
};
