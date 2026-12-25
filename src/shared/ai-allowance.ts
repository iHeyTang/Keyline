import { formatDateTime, tr } from "./i18n.ts";

export function weeklyResetLabel(resetsAt?: number | null): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) {
    return tr("首次使用后每 7 天重置", "Resets every 7 days from first use");
  }
  return tr("每 7 天重置，下次为 {time}", "Resets every 7 days · Next reset {time}", {
    time: formatDateTime(resetsAt, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
  });
}

export function formatCny(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const sign = safe < 0 ? "-" : "";
  const abs = Math.abs(safe);
  if (abs > 0 && abs < 0.01) {
    return `${sign}¥${abs.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  }
  return `${sign}¥${abs.toFixed(2)}`;
}
