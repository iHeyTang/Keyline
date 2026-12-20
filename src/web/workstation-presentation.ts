import { deviceDisplayName } from "../shared/cloud-presentation.ts";

type ComputerName = { name: string; remark?: string };

// Keep the full name in menus. On narrow title bars, a unique location is
// easier to recognize than the same truncated hardware name on every Mac.
function locationLabel(name: string): string {
  return name.trim().replace(/(?:\s+|的)(?:MacBook(?: Pro| Air)?|Mac (?:mini|Studio|Pro)|iMac|Windows(?: PC)?|PC)$/i, "").trim();
}

export function shortComputerName(device: ComputerName, peers: readonly ComputerName[]): string {
  const name = deviceDisplayName(device);
  if (device.remark?.trim() || peers.length === 1) return name;
  const short = locationLabel(name);
  if (!short || peers.filter(peer => locationLabel(deviceDisplayName(peer)).toLowerCase() === short.toLowerCase()).length > 1) {
    return name;
  }
  return short;
}
