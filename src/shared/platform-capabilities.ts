import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

export interface PlatformCapabilities {
  platform: string;
  screenshotOverlay: boolean;
  voiceDictation: boolean;
  replaceSelection: boolean;
  nativeNotifications: boolean;
}

function fallbackPlatformCapabilities(): PlatformCapabilities {
  const isMac = typeof navigator !== "undefined"
    && navigator.platform.toLowerCase().includes("mac");
  return {
    platform: isMac ? "macos" : "unknown",
    screenshotOverlay: isMac,
    voiceDictation: isMac,
    replaceSelection: isMac,
    nativeNotifications: isMac,
  };
}

let cachedPromise: Promise<PlatformCapabilities> | null = null;
let cachedValue: PlatformCapabilities | null = null;

export function fetchPlatformCapabilities(): Promise<PlatformCapabilities> {
  if (cachedValue) return Promise.resolve(cachedValue);
  if (!cachedPromise) {
    cachedPromise = invoke<PlatformCapabilities>("platform_capabilities")
      .then((value) => {
        cachedValue = value;
        return value;
      })
      .catch(() => {
        const fallback = fallbackPlatformCapabilities();
        cachedValue = fallback;
        return fallback;
      });
  }
  return cachedPromise;
}

export function usePlatformCapabilities(): PlatformCapabilities {
  const [caps, setCaps] = useState<PlatformCapabilities>(
    () => cachedValue ?? fallbackPlatformCapabilities(),
  );
  useEffect(() => {
    let mounted = true;
    void fetchPlatformCapabilities().then((next) => {
      if (mounted) setCaps(next);
    });
    return () => { mounted = false; };
  }, []);
  return caps;
}
