import { invoke, isTauri } from "@tauri-apps/api/core";

export interface CapturedScreenshotResult {
  name: string;
  mimeType: string;
  base64: string;
  file: File;
}

interface RawCapturedScreenshot {
  name: string;
  mimeType: string;
  base64: string;
}

export async function captureScreenRegionFile(): Promise<CapturedScreenshotResult | null> {
  if (!isTauri()) return null;
  const raw = await invoke<RawCapturedScreenshot | null>("capture_screen_region");
  if (!raw || !raw.base64) return null;
  const bin = atob(raw.base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  const mimeType = raw.mimeType || "image/png";
  const file = new File([bytes], raw.name || "screenshot.png", { type: mimeType });
  return {
    name: file.name,
    mimeType,
    base64: raw.base64,
    file,
  };
}
