// Keep the full name in menus. On narrow title bars, a unique location is
// easier to recognize than the same truncated hardware name on every Mac.
function locationLabel(name: string): string {
  return name.trim().replace(/(?:\s+|的)(?:MacBook(?: Pro| Air)?|Mac (?:mini|Studio|Pro)|iMac|Windows(?: PC)?|PC)$/i, "").trim();
}

export function shortComputerName(name: string, peers: readonly { name: string }[]): string {
  const short = locationLabel(name);
  if (!short || peers.filter(peer => locationLabel(peer.name).toLowerCase() === short.toLowerCase()).length > 1) {
    return name.trim();
  }
  return short;
}
