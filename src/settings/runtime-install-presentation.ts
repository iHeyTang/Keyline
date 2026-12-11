import type { RuntimeInstallJob, RuntimePackageManager } from "../../packages/agent/protocol.ts";

export function shortenHomePath(raw?: string): string {
  if (!raw) return "";
  return raw.trim().replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

export function formatShortVersion(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(trimmed);
  return match?.[1] ?? trimmed;
}

export function formatInstallDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (safeMs < 1000) return "< 1 秒";
  const totalSec = Math.round(safeMs / 1000);
  if (totalSec < 60) return `${totalSec} 秒`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec === 0 ? `${min} 分钟` : `${min} 分 ${String(sec).padStart(2, "0")} 秒`;
}

export function formatElapsedClock(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

export function channelShortLabel(manager: RuntimePackageManager): string {
  switch (manager) {
    case "npm":
      return "npm";
    case "pypi":
      return "uv / pip";
    case "homebrew":
      return "Homebrew";
    case "script":
      return "官方脚本";
    default:
      return "安装包";
  }
}

export function extractLatestActivityLine(logs: string[]): string | undefined {
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    const line = logs[i]?.trim();
    if (!line || line.startsWith("$ ")) continue;
    return line;
  }
  const first = logs[0]?.trim();
  return first || undefined;
}

export function deriveInstallStageLabel(
  job: Pick<RuntimeInstallJob, "action" | "manager" | "logs" | "status">,
): string {
  const isUpgrade = job.action === "upgrade";
  const outputLines = job.logs
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("$ "));

  if (outputLines.length === 0) {
    if (job.manager === "script") {
      return isUpgrade ? "正在连接官方源并拉取更新脚本…" : "正在连接官方源并拉取安装脚本…";
    }
    const ch = channelShortLabel(job.manager);
    return isUpgrade ? `正在通过 ${ch} 拉取最新版本…` : `正在通过 ${ch} 下载安装包…`;
  }

  const latest = outputLines[outputLines.length - 1]!.toLowerCase();
  if (/(added \d+ package|changed \d+ package|successfully installed|🍺|installed .+ in )/.test(latest)) {
    return "安装命令已完成，正在校验可执行文件与版本…";
  }
  if (/(download|fetch|pouring|bottle|receiving|http|curl|resolving)/.test(latest)) {
    return "正在下载软件包资源…";
  }
  if (/(extract|unpack|reify|link|building|compiling|installing)/.test(latest)) {
    return "正在解压并写入可执行文件…";
  }
  return isUpgrade ? "正在更新并配置运行环境…" : "正在安装并配置运行环境…";
}
