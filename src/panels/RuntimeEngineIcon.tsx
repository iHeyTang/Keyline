import type { RuntimePreset, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import aider from "./runtime-icons/aider.png";
import amp from "./runtime-icons/amp.svg";
import antigravity from "./runtime-icons/antigravity.svg";
import auggie from "./runtime-icons/auggie.svg";
import claude from "./runtime-icons/claude-code.svg";
import cline from "./runtime-icons/cline.svg";
import codex from "./runtime-icons/codex.svg";
import copilot from "./runtime-icons/copilot.svg";
import crush from "./runtime-icons/crush.png";
import doubao from "./runtime-icons/doubao-work.png";
import droid from "./runtime-icons/droid.svg";
import dsh from "./runtime-icons/dsh.svg";
import goose from "./runtime-icons/goose.svg";
import grok from "./runtime-icons/grok.svg";
import hermes from "./runtime-icons/hermes.png";
import kimi from "./runtime-icons/kimi.png";
import kiro from "./runtime-icons/kiro.svg";
import openclaw from "./runtime-icons/openclaw.svg";
import opencode from "./runtime-icons/opencode.svg";
import pi from "./runtime-icons/pi.svg";
import qoder from "./runtime-icons/qoder.png";
import qwen from "./runtime-icons/qwen.svg";
import trae from "./runtime-icons/trae.svg";
import workbuddy from "./runtime-icons/workbuddy.svg";
import "./runtime-icons/appearance.css";

export type RuntimeEngineBrand = RuntimePreset;
type ProductIcon = { src: string; ink?: boolean; viewBox?: string };

// The protocol also covers retired tools. Tests check artwork against the active catalog.
// Ink marks need a light foreground when Keyline switches to dark mode.
const productIcons: Partial<Record<RuntimeEngineBrand, ProductIcon>> = {
  agy: { src: antigravity, viewBox: "2.5 2.5 19 19" },
  aider: { src: aider },
  amp: { src: amp },
  auggie: { src: auggie, ink: true },
  claude: { src: claude },
  cline: { src: cline, ink: true },
  codebuddy: { src: workbuddy },
  codex: { src: codex },
  copilot: { src: copilot, ink: true },
  crush: { src: crush },
  doubao: { src: doubao },
  droid: { src: droid, ink: true },
  dsh: { src: dsh, ink: true },
  goose: { src: goose, ink: true },
  grok: { src: grok, ink: true },
  hermes: { src: hermes },
  kimi: { src: kimi },
  kiro: { src: kiro },
  openclaw: { src: openclaw },
  opencode: { src: opencode, ink: true },
  pi: { src: pi, ink: true },
  qoder: { src: qoder },
  qwen: { src: qwen },
  trae: { src: trae },
};

type RuntimeIconSource = Pick<RuntimeProviderRecord, "kind" | "preset" | "id" | "name" | "command">;

export function resolveRuntimeEngineBrand(provider: RuntimeIconSource): RuntimeEngineBrand {
  const catalogEntry = findRuntimeCatalogEntry(provider);
  if (catalogEntry) return catalogEntry.preset;
  if (provider.preset === "acp" || provider.kind === "acp_local") return "acp";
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
  const icon = productIcons[brand];
  if (icon) {
    const { src, ink, viewBox } = icon;
    // Each SVG remains an independent image, so repeated gradient and mask IDs cannot collide.
    return (
      <svg className={className} width={size} height={size} aria-hidden="true"
        data-runtime-brand={brand} data-runtime-ink={ink} viewBox={viewBox ?? "0 0 24 24"}
        filter={monochrome ? "grayscale(1)" : undefined}>
        <image href={src} width="24" height="24" />
      </svg>
    );
  }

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
