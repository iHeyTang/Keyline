/**
 * Generates an RFC 4122 v4 UUID that works in both secure contexts (HTTPS / localhost)
 * and non-secure LAN HTTP previews where `crypto.randomUUID` is unavailable.
 */
function fallbackRandomUuid(): `${string}-${string}-${string}-${string}-${string}` {
  const c = globalThis.crypto;
  if (typeof c?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
    return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}` as `${string}-${string}-${string}-${string}-${string}`;
  }
  const s4 = () => Math.floor((1 + Math.random()) * 0x10000).toString(16).slice(1);
  return `${s4()}${s4()}-${s4()}-4${s4().slice(1)}-a${s4().slice(1)}-${s4()}${s4()}${s4()}` as `${string}-${string}-${string}-${string}-${string}`;
}

export function webRandomUuid(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === "function") {
    return c.randomUUID();
  }
  return fallbackRandomUuid();
}

/**
 * Polyfills `crypto.randomUUID` in non-secure HTTP contexts (e.g. LAN mobile testing)
 * so shared panels, A2UI components, and third-party libraries work without HTTPS.
 */
export function installWebRandomUuidPolyfill(): void {
  const c = globalThis.crypto;
  if (!c || typeof c.randomUUID === "function") return;
  try {
    Object.defineProperty(c, "randomUUID", {
      value: fallbackRandomUuid,
      configurable: true,
      writable: true,
    });
  } catch {
    try {
      const proto = Object.getPrototypeOf(c);
      if (proto) {
        Object.defineProperty(proto, "randomUUID", {
          value: fallbackRandomUuid,
          configurable: true,
          writable: true,
        });
      }
    } catch {
      // Ignore read-only Crypto implementations
    }
  }
}
