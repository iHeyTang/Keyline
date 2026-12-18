export type MobileInstallEnvironment =
  | "standalone"
  | "in_app_browser"
  | "ios_safari"
  | "ios_other"
  | "android_browser"
  | "other_browser";

export function isStandalonePwaDisplay(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(
    window.matchMedia?.("(display-mode: standalone)").matches
    || (navigator as { standalone?: boolean }).standalone === true,
  );
}

export function isIosSafariBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/i.test(ua) && /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
}

export function detectMobileInstallEnvironment(
  uaInput?: string,
  standaloneInput?: boolean,
): MobileInstallEnvironment {
  const standalone = standaloneInput ?? isStandalonePwaDisplay();
  if (standalone) return "standalone";
  const ua = uaInput ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  if (/MicroMessenger|QQ\/|DingTalk|Lark|Feishu|Weibo/i.test(ua)) {
    return "in_app_browser";
  }
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  if (isIos) {
    if (/Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua)) {
      return "ios_safari";
    }
    return "ios_other";
  }
  if (/Android/i.test(ua)) {
    return "android_browser";
  }
  return "other_browser";
}

const HANDOFF_CHARS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

/**
 * Extracts and formats a Keyline 60s login handoff code (`KL-XXXX-XXXX`) from
 * raw clipboard text or manual input (tolerates lowercase, spaces, missing hyphens).
 */
export function extractHandoffCodeFromText(raw: string): string | null {
  const upper = (raw || "").toUpperCase();
  const explicit = upper.match(/KL[\s-]*([23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4})[\s-]*([23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4})/);
  if (explicit) {
    return `KL-${explicit[1]}-${explicit[2]}`;
  }
  const compact = upper.replace(/[^A-Z0-9]/g, "");
  if (compact.length === 8 && [...compact].every((ch) => HANDOFF_CHARS.includes(ch))) {
    return `KL-${compact.slice(0, 4)}-${compact.slice(4, 8)}`;
  }
  return null;
}
