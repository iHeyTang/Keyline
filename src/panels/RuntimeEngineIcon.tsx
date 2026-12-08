import { useId } from "react";
import type { RuntimeProviderRecord } from "../../packages/agent/protocol.ts";

export type RuntimeEngineBrand =
  | "builtin_api"
  | "codex"
  | "claude"
  | "gemini"
  | "agy"
  | "dsh"
  | "opencode"
  | "custom";

type RuntimeIconSource = Pick<RuntimeProviderRecord, "kind" | "preset" | "id" | "name" | "command">;

export function resolveRuntimeEngineBrand(provider: RuntimeIconSource): RuntimeEngineBrand {
  if (provider.kind === "builtin_api" || provider.id === "builtin-api") return "builtin_api";
  const preset = provider.preset?.toLowerCase();
  const id = provider.id.toLowerCase();
  const name = provider.name.toLowerCase();
  const cmd = (provider.command ?? "").toLowerCase();

  if (preset === "codex" || id.includes("codex") || name.includes("codex") || cmd.endsWith("/codex") || cmd === "codex") {
    return "codex";
  }
  if (preset === "claude" || id.includes("claude") || name.includes("claude") || cmd.endsWith("/claude") || cmd === "claude") {
    return "claude";
  }
  if (preset === "gemini" || id.includes("gemini") || name.includes("gemini") || cmd.endsWith("/gemini") || cmd === "gemini") {
    return "gemini";
  }
  if (preset === "agy" || id.includes("agy") || name.includes("antigravity") || cmd.endsWith("/agy") || cmd === "agy") {
    return "agy";
  }
  if (preset === "dsh" || id.includes("dsh") || name.includes("deepseek") || name.includes("dsh") || cmd.endsWith("/dsh") || cmd === "dsh") {
    return "dsh";
  }
  if (preset === "acp" || id.includes("opencode") || name.includes("opencode") || cmd.includes("opencode")) {
    return "opencode";
  }
  return "custom";
}

export function RuntimeEngineIcon({
  provider,
  size = 17,
  monochrome = false,
  className,
}: {
  provider: RuntimeIconSource;
  size?: number;
  monochrome?: boolean;
  className?: string;
}) {
  const brand = resolveRuntimeEngineBrand(provider);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const gradId = `pp-runtime-brand-${brand}-${uid}`;

  switch (brand) {
    case "codex":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill={monochrome ? "currentColor" : "#10a37f"}
          aria-hidden="true"
        >
          <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08-4.778 2.758a.795.795 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
        </svg>
      );

    case "claude":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : "#d97757"}
          strokeWidth="2.15"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M12 3v18M3 12h18M5.64 5.64l12.72 12.72M18.36 5.64 5.64 18.36" />
          <path d="M8.55 3.68 15.45 20.32M20.32 8.55 3.68 15.45" strokeWidth="1.65" />
        </svg>
      );

    case "gemini":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill={monochrome ? "currentColor" : `url(#${gradId})`}
          aria-hidden="true"
        >
          {!monochrome && (
            <defs>
              <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="3" y1="3" x2="21" y2="21">
                <stop offset="0%" stopColor="#4285f4" />
                <stop offset="55%" stopColor="#8b5cf6" />
                <stop offset="100%" stopColor="#d96570" />
              </linearGradient>
            </defs>
          )}
          <path d="M12 2.2c.55 5.45 4.35 9.25 9.8 9.8-5.45.55-9.25 4.35-9.8 9.8-.55-5.45-4.35-9.25-9.8-9.8 5.45-.55 9.25-4.35 9.8-9.8Z" />
        </svg>
      );

    case "agy":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : `url(#${gradId})`}
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {!monochrome && (
            <defs>
              <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="5" y1="4" x2="19" y2="20">
                <stop offset="0%" stopColor="#2563eb" />
                <stop offset="100%" stopColor="#6366f1" />
              </linearGradient>
            </defs>
          )}
          <path d="M5.2 19.2 12 4.6l6.8 14.6" />
          <path d="M7.6 15.2c2.5-1.5 6.3-1.5 8.8 0" />
        </svg>
      );

    case "dsh":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill={monochrome ? "currentColor" : `url(#${gradId})`}
          aria-hidden="true"
        >
          {!monochrome && (
            <defs>
              <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="3" y1="5" x2="21" y2="19">
                <stop offset="0%" stopColor="#4d6bfe" />
                <stop offset="100%" stopColor="#2563eb" />
              </linearGradient>
            </defs>
          )}
          <path d="M21.2 9.4c-.5-.4-1.3-.3-2 .2-.4.3-.8.8-1.1 1.4-.9-2.8-3.5-4.8-6.8-4.8-3.2 0-5.8 1.9-6.9 4.5-.8-.2-1.6-.8-2-1.6-.2-.4-.7-.5-1-.1-.6.9-.6 2.3.1 3.3.5.7 1.3 1.2 2.2 1.4.4 3.2 3.3 5.5 7.4 5.5 4.4 0 7.7-2.6 8.3-6.2.8-.5 1.7-1.5 2-2.5.1-.5 0-.9-.2-1.1ZM9.4 13.4a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5Z" />
        </svg>
      );

    case "opencode":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : "#0ea5e9"}
          strokeWidth="2"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="4" y="4" width="16" height="16" rx="3.5" />
          <rect
            x="8.8"
            y="8.8"
            width="6.4"
            height="6.4"
            rx="1"
            fill={monochrome ? "currentColor" : "#0284c7"}
            stroke="none"
          />
        </svg>
      );

    case "builtin_api":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : `url(#${gradId})`}
          strokeWidth="1.95"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {!monochrome && (
            <defs>
              <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="4" y1="3" x2="20" y2="21">
                <stop offset="0%" stopColor="#007aff" />
                <stop offset="100%" stopColor="#0ea5e9" />
              </linearGradient>
            </defs>
          )}
          <path d="M12 3.2 19.6 7.6v8.8L12 20.8l-7.6-4.4V7.6L12 3.2Z" />
          <path d="M12 8.2v7.6M8.7 10.1l6.6 3.8M15.3 10.1l-6.6 3.8" strokeWidth="1.65" />
        </svg>
      );

    case "custom":
    default:
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : "#7c3aed"}
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="4.5" width="18" height="15" rx="3" />
          <path d="m7.5 10 2.8 2.2-2.8 2.2M12.5 14.5h4" />
        </svg>
      );
  }
}
