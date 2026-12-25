import { useRef } from "react";
import type { MediaStepMetadata } from "../../packages/agent/media-provenance.ts";

export type MediaModelIconKind =
  | "seed"
  | "doubao"
  | "gemini"
  | "openai"
  | "kling"
  | "mureka"
  | "claude"
  | "keyline"
  | "generic";

let nextMediaIconGradId = 0;

function useSvgGradId(prefix: string): string {
  const idRef = useRef<string | null>(null);
  if (!idRef.current) {
    nextMediaIconGradId += 1;
    idRef.current = `kl-mmi-${prefix}-${nextMediaIconGradId}`;
  }
  return idRef.current;
}

export function resolveMediaModelIconKind(
  meta: Pick<MediaStepMetadata, "modelId" | "modelLabel" | "badgeProvider" | "provider">,
): MediaModelIconKind {
  const modelKey = `${meta.modelId ?? ""} ${meta.modelLabel ?? ""}`.trim().toLowerCase();
  if (modelKey) {
    if (/(?:^|[\s_-])(?:seedream|seedance|seed-audio|seed_audio|seed\b)/.test(modelKey)) {
      return "seed";
    }
    if (modelKey.includes("doubao") || modelKey.includes("豆包")) {
      return "doubao";
    }
    if (/(?:nano[\s-]?banana|neon[\s-]?banana|gemini|imagen|veo)/.test(modelKey)) {
      return "gemini";
    }
    if (/(?:gpt[\s-]?image|gpt-4o|openai|dall[\s-]?e|sora)/.test(modelKey)) {
      return "openai";
    }
    if (modelKey.includes("kling") || modelKey.includes("可灵")) {
      return "kling";
    }
    if (modelKey.includes("mureka")) {
      return "mureka";
    }
    if (modelKey.includes("claude")) {
      return "claude";
    }
  }

  const engineKey = (meta.badgeProvider ?? "").trim().toLowerCase();
  if (engineKey) {
    if (engineKey === "antigravity" || engineKey.includes("gemini")) return "gemini";
    if (engineKey === "codex" || engineKey.includes("openai")) return "openai";
    if (engineKey.includes("claude")) return "claude";
    if (engineKey.includes("doubao") || engineKey.includes("豆包")) return "doubao";
    if (engineKey === "keyline") return "keyline";
  }

  return meta.provider === "keyline" ? "keyline" : "generic";
}

export function MediaModelIcon({
  meta,
  size = 12,
  className,
}: {
  meta: Pick<MediaStepMetadata, "modelId" | "modelLabel" | "badgeProvider" | "provider">;
  size?: number;
  className?: string;
}) {
  const kind = resolveMediaModelIconKind(meta);
  const gradA = useSvgGradId(`${kind}-a`);
  const gradB = useSvgGradId(`${kind}-b`);

  switch (kind) {
    case "seed":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          data-model-icon="seed"
        >
          <path d="M1.8 5.2 4.1 4v8.2l-2.3 1.2V5.2Z" fill="#325AB4" />
          <path d="M5.2 8.2 7.5 7v6.6l-2.3 1.2V8.2Z" fill="#2F80ED" />
          <path d="M8.6 5.4 10.9 4.2v7.2l-2.3 1.2V5.4Z" fill="#00B4D8" />
          <path d="M12 2.4 14.3 1.2v11l-2.3 1.2V2.4Z" fill="#00D6B9" />
        </svg>
      );

    case "doubao":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          data-model-icon="doubao"
        >
          <defs>
            <linearGradient id={gradA} x1="2" y1="2" x2="14" y2="14" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#38BDF8" />
              <stop offset="55%" stopColor="#2563EB" />
              <stop offset="100%" stopColor="#4F46E5" />
            </linearGradient>
          </defs>
          <circle cx="8" cy="8" r="6.5" fill={`url(#${gradA})`} />
          <circle cx="5.9" cy="7.3" r="1.1" fill="#FFFFFF" />
          <circle cx="10.1" cy="7.3" r="1.1" fill="#FFFFFF" />
          <path d="M5.7 10.1c.6.75 1.4 1.1 2.3 1.1s1.7-.35 2.3-1.1" stroke="#FFFFFF" strokeWidth="1.25" strokeLinecap="round" />
        </svg>
      );

    case "gemini":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          data-model-icon="gemini"
        >
          <defs>
            <linearGradient id={gradA} x1="1.5" y1="1.5" x2="14.5" y2="14.5" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#1BA1E3" />
              <stop offset="38%" stopColor="#5489D6" />
              <stop offset="72%" stopColor="#9B72CB" />
              <stop offset="100%" stopColor="#D96570" />
            </linearGradient>
          </defs>
          <path
            d="M8 0.75C8.32 4.95 11.05 7.68 15.25 8C11.05 8.32 8.32 11.05 8 15.25C7.68 11.05 4.95 8.32 0.75 8C4.95 7.68 7.68 4.95 8 0.75Z"
            fill={`url(#${gradA})`}
          />
        </svg>
      );

    case "openai":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
          data-model-icon="openai"
        >
          <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
        </svg>
      );

    case "kling":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          data-model-icon="kling"
        >
          <defs>
            <linearGradient id={gradA} x1="2" y1="2.5" x2="13.5" y2="10.5" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#10B981" />
              <stop offset="100%" stopColor="#06B6D4" />
            </linearGradient>
            <linearGradient id={gradB} x1="2.5" y1="13.5" x2="14" y2="5.5" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#06B6D4" />
              <stop offset="100%" stopColor="#3B82F6" />
            </linearGradient>
          </defs>
          <path
            d="M2.1 10.6C3 5.5 6.8 2.3 13.5 2.2C10.5 5.3 8.1 7.5 6.3 11C4.6 10.45 3.2 10.4 2.1 10.6Z"
            fill={`url(#${gradA})`}
          />
          <path
            d="M13.9 5.4C13 10.5 9.2 13.7 2.5 13.8C5.5 10.7 7.9 8.5 9.7 5C11.4 5.55 12.8 5.6 13.9 5.4Z"
            fill={`url(#${gradB})`}
          />
        </svg>
      );

    case "mureka":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          data-model-icon="mureka"
        >
          <defs>
            <linearGradient id={gradA} x1="2" y1="3.5" x2="14" y2="12.5" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#A855F7" />
              <stop offset="100%" stopColor="#EC4899" />
            </linearGradient>
          </defs>
          <path
            d="M2.4 12.3V5.2c0-1 1.2-1.45 1.9-.75L8 8.25l3.7-3.8c.7-.7 1.9-.25 1.9.75v7.1"
            stroke={`url(#${gradA})`}
            strokeWidth="2.05"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "claude":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          data-model-icon="claude"
        >
          <path
            d="M8 1.8v12.4M1.8 8h12.4M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8"
            stroke="#D97757"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      );

    case "keyline":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
          data-model-icon="keyline"
        >
          <path
            fillRule="evenodd"
            d="M12 4C18.3 4 23 8 23 13.2S19 19 12 19 1 18 1 13.2 5.7 4 12 4ZM7.6 9.2a1.25 1.43 0 1 0 .01 0Zm6.3 2.9q1.9-3.6 4 0a.79.79 0 0 0 1.36-.8q-3.4-5.1-6.72 0a.79.79 0 0 0 1.36.8Z"
          />
        </svg>
      );

    default:
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="currentColor"
          aria-hidden="true"
          data-model-icon="generic"
        >
          <path d="M8 1.5 9.65 6.35 14.5 8 9.65 9.65 8 14.5 6.35 9.65 1.5 8 6.35 6.35 8 1.5Z" />
        </svg>
      );
  }
}
