import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  getBrowserFaviconVersion,
  getCachedBrowserFavicon,
  requestBrowserFavicons,
  subscribeBrowserFavicons,
} from "../shared/browser-favicons";

export function useBrowserFavicon(url?: string): string | null {
  useSyncExternalStore(
    subscribeBrowserFavicons,
    getBrowserFaviconVersion,
    getBrowserFaviconVersion,
  );

  useEffect(() => {
    if (url) {
      requestBrowserFavicons([url]);
    }
  }, [url]);

  return getCachedBrowserFavicon(url);
}

export interface BrowserFaviconProps {
  url?: string;
  size: number;
  className?: string;
  fallback?: ReactNode;
}

export function BrowserFavicon({
  url,
  size,
  className,
  fallback = null,
}: BrowserFaviconProps) {
  const src = useBrowserFavicon(url);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  if (!src || failedSrc === src) {
    return <>{fallback}</>;
  }

  return (
    <img
      src={src}
      width={size}
      height={size}
      alt=""
      draggable={false}
      aria-hidden="true"
      className={className}
      onError={() => setFailedSrc(src)}
    />
  );
}
