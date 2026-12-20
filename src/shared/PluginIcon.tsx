import { useState } from "react";

/** Only render the local image supplied by the plugin registry. */
export function PluginIcon({ iconDataUrl, className, fallback }: {
  iconDataUrl?: string;
  className: string;
  fallback?: string;
}) {
  const [failed, setFailed] = useState<string>();
  const image = iconDataUrl?.startsWith("data:image/") && iconDataUrl !== failed ? iconDataUrl : undefined;
  const src = image || fallback;
  return src ? (
    <img className={className} src={src} alt="" draggable={false}
      onError={image ? () => setFailed(image) : undefined} />
  ) : null;
}
