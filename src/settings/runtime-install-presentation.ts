import type { RuntimeInstallJob, RuntimePackageManager } from "../../packages/agent/protocol.ts";
import { tr } from "../shared/i18n.ts";

export function shortenHomePath(raw?: string): string {
  if (!raw) return "";
  return raw
    .trim()
    .replace(/^\/(?:Users|home)\/[^/]+/, "~")
    .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/i, "~");
}

export function formatShortVersion(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(trimmed);
  return match?.[1] ?? trimmed;
}

export function formatInstallDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (safeMs < 1000) return tr("< 1 秒", "< 1s");
  const totalSec = Math.round(safeMs / 1000);
  if (totalSec < 60) return tr("{sec} 秒", "{sec}s", { sec: totalSec });
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec === 0
    ? tr("{min} 分钟", "{min} min", { min })
    : tr("{min} 分 {sec} 秒", "{min}m {sec}s", { min, sec: String(sec).padStart(2, "0") });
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
      return tr("官方脚本", "Official Script");
    default:
      return tr("安装包", "Package");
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
      return isUpgrade
        ? tr("正在连接官方源并拉取更新脚本…", "Connecting to official source to fetch update script…")
        : tr("正在连接官方源并拉取安装脚本…", "Connecting to official source to fetch install script…");
    }
    const ch = channelShortLabel(job.manager);
    return isUpgrade
      ? tr("正在通过 {ch} 拉取最新版本…", "Fetching latest version via {ch}…", { ch })
      : tr("正在通过 {ch} 下载安装包…", "Downloading package via {ch}…", { ch });
  }

  const latest = outputLines[outputLines.length - 1]!.toLowerCase();
  if (/(added \d+ package|changed \d+ package|successfully installed|🍺|installed .+ in )/.test(latest)) {
    return tr("安装命令已完成，正在校验可执行文件与版本…", "Install command finished. Verifying executable and version…");
  }
  if (/(download|fetch|pouring|bottle|receiving|http|curl|resolving)/.test(latest)) {
    return tr("正在下载软件包资源…", "Downloading package assets…");
  }
  if (/(extract|unpack|reify|link|building|compiling|installing)/.test(latest)) {
    return tr("正在解压并写入可执行文件…", "Extracting and writing executables…");
  }
  return isUpgrade
    ? tr("正在更新并配置运行环境…", "Updating and configuring runtime environment…")
    : tr("正在安装并配置运行环境…", "Installing and configuring runtime environment…");
}
