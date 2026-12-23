import { invoke, isTauri } from "@tauri-apps/api/core";
import { Fragment, memo } from "react";
import {
  extractApprovalTextSegments,
  formatCompactExternalUrl,
  normalizeApprovalExternalUrl,
} from "../../packages/agent/approval-links.ts";
import { browserLinkHref } from "./browser-links";

export function openApprovalLink(href: string, onOpenLink?: (href: string) => void): void {
  const trimmed = href.trim();
  if (!trimmed) return;
  if (onOpenLink) {
    onOpenLink(trimmed);
    return;
  }
  const external = normalizeApprovalExternalUrl(trimmed);
  if (!external) return;
  if (isTauri()) {
    void invoke("agent_open_link", { url: external }).catch(() => {});
    return;
  }
  if (typeof window !== "undefined") {
    window.open(external, "_blank", "noopener,noreferrer");
  }
}

export const ApprovalRichText = memo(function ApprovalRichText({
  text,
  onOpenLink,
}: {
  text: string;
  onOpenLink?: (href: string) => void;
}) {
  const segments = extractApprovalTextSegments(text);
  if (segments.length === 0) return null;
  return (
    <>
      {segments.map((seg, idx) => (
        seg.kind === "text" ? (
          <Fragment key={idx}>{seg.text}</Fragment>
        ) : (
          <a
            key={idx}
            href={seg.href}
            className="pp-approval-inline-link"
            title={seg.href}
            data-browser-link-href={browserLinkHref(seg.href)}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              openApprovalLink(seg.href, onOpenLink);
            }}
            onAuxClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            {seg.label}
          </a>
        )
      ))}
    </>
  );
});

export const ApprovalExternalUrlLink = memo(function ApprovalExternalUrlLink({
  url,
  label,
  className,
  onOpenLink,
}: {
  url: string;
  label?: string;
  className?: string;
  onOpenLink?: (href: string) => void;
}) {
  const normalized = normalizeApprovalExternalUrl(url);
  if (!normalized) {
    return <span className={className}>{label || url}</span>;
  }
  return (
    <a
      href={normalized}
      className={className ? `pp-approval-inline-link ${className}` : "pp-approval-inline-link"}
      title={normalized}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        openApprovalLink(normalized, onOpenLink);
      }}
    >
      {label || formatCompactExternalUrl(normalized, 88)}
    </a>
  );
});
