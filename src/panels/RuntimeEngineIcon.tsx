import { useId } from "react";
import type { RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";

export type RuntimeEngineBrand =
  | "keyline"
  | "codex"
  | "claude"
  | "gemini"
  | "agy"
  | "dsh"
  | "opencode"
  | "hermes"
  | "openclaw"
  | "cursor"
  | "copilot"
  | "kiro"
  | "goose"
  | "cline"
  | "auggie"
  | "droid"
  | "amp"
  | "pi"
  | "crush"
  | "aider"
  | "qwen"
  | "kimi"
  | "codebuddy"
  | "doubao"
  | "trae"
  | "qoder"
  | "iflow"
  | "acp"
  | "custom";

type RuntimeIconSource = Pick<RuntimeProviderRecord, "kind" | "preset" | "id" | "name" | "command">;

export function resolveRuntimeEngineBrand(provider: RuntimeIconSource): RuntimeEngineBrand {
  const catalogEntry = findRuntimeCatalogEntry(provider);
  if (catalogEntry) return catalogEntry.preset;
  if (provider.preset === "acp" || provider.kind === "acp_local") return "acp";
  return "custom";
}

function MonogramBadge({
  label,
  color,
  size,
  monochrome,
  className,
}: {
  label: string;
  color: string;
  size: number;
  monochrome: boolean;
  className?: string;
}) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <rect
        x="2.5"
        y="2.5"
        width="19"
        height="19"
        rx="5.5"
        fill={monochrome ? "currentColor" : color}
        fillOpacity={monochrome ? 0.14 : 0.16}
        stroke={monochrome ? "currentColor" : color}
        strokeWidth="1.7"
      />
      <text
        x="12"
        y="15.8"
        textAnchor="middle"
        fill={monochrome ? "currentColor" : color}
        fontSize={label.length > 1 ? "9.5" : "11.5"}
        fontWeight="700"
        fontFamily="system-ui, -apple-system, sans-serif"
      >
        {label}
      </text>
    </svg>
  );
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
    case "keyline":
      return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
          <path
            fill={monochrome ? "currentColor" : "var(--keyline-text-primary, currentColor)"}
            fillRule="evenodd"
            d="M12 4C18.3 4 23 8 23 13.2S19 19 12 19 1 18 1 13.2 5.7 4 12 4ZM7.6 9.2a1.25 1.43 0 1 0 .01 0Zm6.3 2.9q1.9-3.6 4 0a.79.79 0 0 0 1.36-.8q-3.4-5.1-6.72 0a.79.79 0 0 0 1.36.8Z"
          />
        </svg>
      );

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
          fill={monochrome ? "currentColor" : "#4d6bfe"}
          aria-hidden="true"
        >
          <g transform="translate(-145.05 -8.04)">
            <path d="M168.384 12.9517C168.138 12.8317 168.033 13.0607 167.889 13.1767C167.84 13.2142 167.799 13.2632 167.757 13.3082C167.399 13.6912 166.98 13.9427 166.433 13.9127C165.632 13.8677 164.949 14.1192 164.345 14.7312C164.217 13.9767 163.79 13.5262 163.141 13.2372C162.802 13.0872 162.458 12.9367 162.22 12.6102C162.054 12.3776 162.009 12.1186 161.926 11.8631C161.873 11.7091 161.82 11.5516 161.643 11.5251C161.45 11.4951 161.375 11.6566 161.299 11.7916C160.997 12.3436 160.88 12.9517 160.892 13.5677C160.918 14.9532 161.503 16.0568 162.666 16.8418C162.798 16.9318 162.832 17.0218 162.79 17.1533C162.711 17.4238 162.617 17.6863 162.534 17.9568C162.481 18.1293 162.402 18.1673 162.217 18.0918C161.579 17.8253 161.028 17.4308 160.541 16.9543C159.714 16.1548 158.967 15.2722 158.035 14.5812C157.816 14.4197 157.597 14.2697 157.37 14.1267C156.419 13.2032 157.495 12.4446 157.744 12.3546C158.004 12.2606 157.834 11.9376 156.993 11.9416C156.151 11.9451 155.381 12.2271 154.4 12.6027C154.256 12.6592 154.105 12.7002 153.951 12.7342C153.06 12.5652 152.135 12.5277 151.169 12.6367C149.35 12.8392 147.897 13.6992 146.829 15.1672C145.546 16.9318 145.244 18.9368 145.613 21.0279C146.002 23.232 147.127 25.0565 148.855 26.4831C150.648 27.9621 152.713 28.6871 155.068 28.5481C156.499 28.4656 158.091 28.2741 159.888 26.7536C160.341 26.9791 160.816 27.0691 161.605 27.1366C162.212 27.1931 162.797 27.1066 163.25 27.0126C163.96 26.8626 163.911 26.2056 163.654 26.0851C161.575 25.1165 162.031 25.5105 161.616 25.1915C162.673 23.9415 164.287 21.7194 164.785 18.6938C164.834 18.3598 164.896 17.8893 164.889 17.6188C164.885 17.4538 164.923 17.3898 165.111 17.3708C165.632 17.3108 166.138 17.1683 166.603 16.9128C167.95 16.1768 168.494 14.9677 168.622 13.5187C168.641 13.2972 168.618 13.0682 168.384 12.9517ZM156.642 25.9951C154.626 24.4105 153.649 23.889 153.245 23.9115C152.868 23.934 152.936 24.366 153.019 24.6475C153.106 24.9255 153.219 25.117 153.377 25.361C153.487 25.5225 153.562 25.7625 153.268 25.9431C152.619 26.3446 151.49 25.808 151.437 25.7815C150.124 25.008 149.025 23.987 148.251 22.5905C147.504 21.2464 147.07 19.8044 146.998 18.2653C146.979 17.8938 147.089 17.7623 147.459 17.6948C147.946 17.6048 148.448 17.5858 148.934 17.6573C150.992 17.9578 152.743 18.8773 154.211 20.3344C155.049 21.1639 155.683 22.1554 156.336 23.124C157.03 24.1525 157.777 25.1325 158.729 25.9361C159.065 26.2176 159.333 26.4316 159.589 26.5896C158.816 26.6761 157.525 26.6946 156.642 25.9961V25.9951ZM157.608 19.7814C157.608 19.6164 157.74 19.4849 157.906 19.4849C157.943 19.4849 157.977 19.4924 158.008 19.5034C158.049 19.5184 158.087 19.5409 158.117 19.5749C158.17 19.6274 158.2 19.7024 158.2 19.7814C158.2 19.9464 158.068 20.0779 157.902 20.0779C157.736 20.0779 157.608 19.9464 157.608 19.7814ZM160.608 21.3204C160.416 21.3994 160.223 21.4669 160.038 21.4744C159.751 21.4894 159.438 21.3729 159.268 21.2304C159.004 21.0089 158.815 20.8849 158.736 20.4984C158.702 20.3334 158.721 20.0779 158.751 19.9314C158.819 19.6159 158.744 19.4134 158.521 19.2294C158.34 19.0793 158.11 19.0378 157.857 19.0378C157.762 19.0378 157.676 18.9963 157.611 18.9628C157.506 18.9103 157.419 18.7788 157.502 18.6173C157.528 18.5648 157.657 18.4373 157.687 18.4148C158.03 18.2193 158.426 18.2833 158.793 18.4298C159.132 18.5688 159.389 18.8238 159.759 19.1844C160.136 19.6199 160.204 19.7399 160.419 20.0669C160.589 20.3224 160.744 20.5849 160.85 20.8854C160.914 21.0729 160.831 21.2264 160.608 21.3204Z" />
          </g>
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

    case "hermes":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : "#d97706"}
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M4 8.5c3.2 0 5.5 1.2 8 3.5 2.5-2.3 4.8-3.5 8-3.5" />
          <path d="M5.5 13c2.4 0 4.5.9 6.5 2.6 2-1.7 4.1-2.6 6.5-2.6" />
          <path d="M12 5v14.5" />
        </svg>
      );

    case "openclaw":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : "#e11d48"}
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M9.5 18.5c-3.8-1.4-5.5-5-4.7-8.7.5-2.3 2.1-4.1 4.2-4.8-.9 2.3-.5 4.7 1.2 6.2" />
          <path d="M14.5 18.5c3.8-1.4 5.5-5 4.7-8.7-.5-2.3-2.1-4.1-4.2-4.8.9 2.3.5 4.7-1.2 6.2" />
          <path d="M12 13.2v6.3" />
        </svg>
      );

    case "cursor":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : "#111827"}
          strokeWidth="1.9"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4L12 2.8Z" fill={monochrome ? "currentColor" : "#1f2937"} fillOpacity={0.14} />
          <path d="M12 2.8v9.2m0 0 8-4.6m-8 4.6-8-4.6" />
        </svg>
      );

    case "copilot":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : "#6e40c9"}
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M5.5 10.5A6.5 6.5 0 0 1 18.5 10.5v4.3a2.7 2.7 0 0 1-2.7 2.7H8.2a2.7 2.7 0 0 1-2.7-2.7v-4.3Z" />
          <circle cx="9.6" cy="12.2" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="14.4" cy="12.2" r="1.2" fill="currentColor" stroke="none" />
          <path d="M3 12.2v2.1M21 12.2v2.1" />
        </svg>
      );

    case "qwen":
      return <MonogramBadge label="Q" color="#6366f1" size={size} monochrome={monochrome} className={className} />;
    case "kimi":
      return <MonogramBadge label="K" color="#0f766e" size={size} monochrome={monochrome} className={className} />;
    case "codebuddy":
      return <MonogramBadge label="CB" color="#0052d9" size={size} monochrome={monochrome} className={className} />;
    case "doubao":
      return <MonogramBadge label="Db" color="#2563eb" size={size} monochrome={monochrome} className={className} />;
    case "trae":
      return <MonogramBadge label="T" color="#10b981" size={size} monochrome={monochrome} className={className} />;
    case "qoder":
      return <MonogramBadge label="Qd" color="#ea580c" size={size} monochrome={monochrome} className={className} />;
    case "iflow":
      return <MonogramBadge label="iF" color="#0284c7" size={size} monochrome={monochrome} className={className} />;
    case "kiro":
      return <MonogramBadge label="Kr" color="#7c3aed" size={size} monochrome={monochrome} className={className} />;
    case "goose":
      return <MonogramBadge label="Gs" color="#16a34a" size={size} monochrome={monochrome} className={className} />;
    case "cline":
      return <MonogramBadge label="Cl" color="#2563eb" size={size} monochrome={monochrome} className={className} />;
    case "auggie":
      return <MonogramBadge label="Au" color="#4f46e5" size={size} monochrome={monochrome} className={className} />;
    case "droid":
      return <MonogramBadge label="Dr" color="#e11d48" size={size} monochrome={monochrome} className={className} />;
    case "amp":
      return <MonogramBadge label="A" color="#dc2626" size={size} monochrome={monochrome} className={className} />;
    case "pi":
      return <MonogramBadge label="π" color="#ca8a04" size={size} monochrome={monochrome} className={className} />;
    case "crush":
      return <MonogramBadge label="Cr" color="#db2777" size={size} monochrome={monochrome} className={className} />;
    case "aider":
      return <MonogramBadge label="Ai" color="#059669" size={size} monochrome={monochrome} className={className} />;

    case "acp":
      return (
        <svg
          className={className}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke={monochrome ? "currentColor" : "#0891b2"}
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="6.5" cy="12" r="3" />
          <circle cx="17.5" cy="6.5" r="3" />
          <circle cx="17.5" cy="17.5" r="3" />
          <path d="M9.2 10.6 14.8 7.9M9.2 13.4l5.6 2.7" />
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
