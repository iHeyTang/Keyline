import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";

export interface PlatformCapabilities {
  platform: string;
  embeddedBrowser: boolean;
  screenshotOverlay: boolean;
  voiceDictation: boolean;
  replaceSelection: boolean;
  nativeNotifications: boolean;
  isDev: boolean;
  yieldingToRelease: boolean;
}

export function fallbackPlatformCapabilities(platformHint?: string): PlatformCapabilities {
  const hint = (
    platformHint
    ?? (typeof navigator !== "undefined" ? navigator.platform : "")
  ).toLowerCase();
  const isMac = hint.includes("mac");
  const isWin = hint.includes("win");
  return {
    platform: isMac ? "macos" : isWin ? "windows" : "unknown",
    embeddedBrowser: isMac || isWin,
    screenshotOverlay: isMac || isWin,
    voiceDictation: isMac,
    replaceSelection: isMac || isWin,
    nativeNotifications: isMac || isWin,
    isDev: false,
    yieldingToRelease: false,
  };
}

let cachedPromise: Promise<PlatformCapabilities> | null = null;
let cachedValue: PlatformCapabilities | null = null;

export function fetchPlatformCapabilities(): Promise<PlatformCapabilities> {
  if (cachedValue) return Promise.resolve(cachedValue);
  if (!cachedPromise) {
    cachedPromise = invoke<PlatformCapabilities>("platform_capabilities")
      .then((value) => {
        cachedValue = {
          ...fallbackPlatformCapabilities(),
          ...value,
        };
        return cachedValue;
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
    let unlisten: (() => void) | undefined;
    void fetchPlatformCapabilities().then((next) => {
      if (mounted) setCaps(next);
    });
    void listen<{ isDev?: boolean; yieldingToRelease?: boolean }>(
      "dev-coexistence-changed",
      (event) => {
        if (!mounted || !event.payload) return;
        setCaps((prev) => {
          const updated: PlatformCapabilities = {
            ...prev,
            isDev: typeof event.payload.isDev === "boolean" ? event.payload.isDev : prev.isDev,
            yieldingToRelease: typeof event.payload.yieldingToRelease === "boolean"
              ? event.payload.yieldingToRelease
              : prev.yieldingToRelease,
          };
          cachedValue = updated;
          return updated;
        });
      },
    ).then((dispose) => {
      if (mounted) {
        unlisten = dispose;
      } else {
        dispose();
      }
    }).catch(() => {});
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);
  return caps;
}
