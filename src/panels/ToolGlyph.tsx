import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";

export function QrCodeGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.3" y="2.3" width="4.2" height="4.2" rx="0.8" />
      <rect x="9.5" y="2.3" width="4.2" height="4.2" rx="0.8" />
      <rect x="2.3" y="9.5" width="4.2" height="4.2" rx="0.8" />
      <path d="M9.6 9.6h1.6v1.6H9.6zM12.4 12.4h1.3v1.3h-1.3zM12.4 9.6h1.3M9.6 12.6h1.5" />
    </svg>
  );
}

export function ToolGlyph({ tool }: { tool: ToolRegistryRecord }) {
  const builtin = findBuiltinTool(tool.id);
  const triggers = tool.triggers ?? [];
  const slugKey = tool.slug.toLowerCase();
  const iconKind = builtin?.icon
    ?? (triggers.includes("clipboard") || slugKey.includes("clipboard") ? "clipboard"
      : triggers.includes("json") || slugKey.includes("json") ? "json"
      : triggers.includes("qr_generate") || triggers.includes("qr_decode") || slugKey.includes("qr") ? "qr"
      : triggers.includes("diff") || slugKey.includes("diff") ? "diff"
      : triggers.includes("color") || slugKey.includes("color") ? "color"
      : triggers.includes("calc") || slugKey.includes("calc") ? "calc"
      : triggers.includes("image") || slugKey.includes("image") ? "image"
      : triggers.includes("files") || slugKey.includes("files") ? "files"
      : undefined);
  if (iconKind === "clipboard") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3.2" y="3" width="9.6" height="11" rx="2" />
        <path d="M5.8 3V2.4a1 1 0 0 1 1-1h2.4a1 1 0 0 1 1 1V3" />
        <path d="M5.8 7h4.4M5.8 10h3" />
      </svg>
    );
  }
  if (iconKind === "json") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5.5 3.2c-1.2 0-1.6.6-1.6 1.6v1.6c0 .8-.4 1.3-1.1 1.6.7.3 1.1.8 1.1 1.6v1.6c0 1 .4 1.6 1.6 1.6" />
        <path d="M10.5 3.2c1.2 0 1.6.6 1.6 1.6v1.6c0 .8.4 1.3 1.1 1.6-.7.3-1.1.8-1.1 1.6v1.6c0 1-.4 1.6-1.6 1.6" />
      </svg>
    );
  }
  if (iconKind === "qr") {
    return <QrCodeGlyph />;
  }
  if (iconKind === "diff") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="2.5" width="11.6" height="11" rx="2" />
        <path d="M8 2.5v11M4.4 6.5h1.8M5.3 5.6v1.8M9.8 9.5h2" />
      </svg>
    );
  }
  if (iconKind === "color") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m10.8 2.8 2.4 2.4-6.4 6.4-3.1.8.8-3.1 6.3-6.5Z" />
        <path d="m9 4.6 2.4 2.4" />
      </svg>
    );
  }
  if (iconKind === "calc") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.8" y="2" width="10.4" height="12" rx="2" />
        <path d="M5 4.8h6M5.2 8h1.5M9.3 8h1.5M5.2 10.8h1.5M9.3 10.8h1.5" />
      </svg>
    );
  }
  if (iconKind === "image") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2" />
        <circle cx="5.8" cy="6.2" r="1.1" />
        <path d="M3.2 11.4 6.4 8.5l2.3 2 1.8-1.6 2.3 2.5" />
      </svg>
    );
  }
  if (iconKind === "files") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="7.2" cy="7.2" r="4.5" />
        <path d="m10.8 10.8 2.8 2.8" />
      </svg>
    );
  }
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
    </svg>
  );
}
