import type { ButtonHTMLAttributes, CSSProperties, MouseEventHandler, ReactNode } from "react";
import {
  resolveStreamCardSize,
  resolveStreamCardTone,
  type StreamCardCategory,
  type StreamCardIconTone,
  type StreamCardPillTone,
  type StreamCardSize,
  type StreamCardTone,
} from "./stream-card-model";
import "./stream-card.css";

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export interface StreamCardProps {
  category: StreamCardCategory;
  tone?: StreamCardTone;
  size?: StreamCardSize;
  as?: "div" | "section" | "button";
  interactive?: boolean;
  active?: boolean;
  compact?: boolean;
  className?: string;
  style?: CSSProperties;
  "aria-label"?: string;
  onClick?: MouseEventHandler<HTMLElement>;
  children: ReactNode;
}

/**
 * Layer-1 unified card primitive for all Keyline conversation & task stream cards.
 * Guarantees consistent macOS flat geometry, surface/border tokens, width rhythm,
 * and semantic tone differentiation across resource, entity, suggestion, handoff,
 * and decision cards.
 */
export function StreamCard({
  category,
  tone,
  size,
  as = "div",
  interactive,
  active,
  compact,
  className,
  style,
  "aria-label": ariaLabel,
  onClick,
  children,
}: StreamCardProps) {
  const resolvedTone = resolveStreamCardTone(category, tone);
  const resolvedSize = resolveStreamCardSize(category, size);
  const isInteractive = interactive ?? (as === "button" || Boolean(onClick));
  const classes = cx("kl-sc", className);
  const dataAttrs = {
    "data-category": category,
    "data-tone": resolvedTone,
    "data-size": resolvedSize,
    "data-interactive": isInteractive ? "true" : undefined,
    "data-active": active ? "true" : undefined,
    "data-compact": compact ? "true" : undefined,
  };

  if (as === "button") {
    return (
      <button
        type="button"
        className={classes}
        style={style}
        aria-label={ariaLabel}
        onClick={onClick}
        {...dataAttrs}
      >
        {children}
      </button>
    );
  }
  if (as === "section") {
    return (
      <section
        className={classes}
        style={style}
        aria-label={ariaLabel}
        onClick={onClick}
        {...dataAttrs}
      >
        {children}
      </section>
    );
  }
  return (
    <div
      className={classes}
      style={style}
      aria-label={ariaLabel}
      onClick={onClick}
      {...dataAttrs}
    >
      {children}
    </div>
  );
}

export function StreamCardHeader({
  leading,
  title,
  titleAttr,
  badge,
  subtitle,
  subtitleTitle,
  trailing,
  onPrimaryClick,
  primaryAriaLabel,
  className,
}: {
  leading?: ReactNode;
  title: ReactNode;
  titleAttr?: string;
  badge?: ReactNode;
  subtitle?: ReactNode;
  subtitleTitle?: string;
  trailing?: ReactNode;
  onPrimaryClick?: MouseEventHandler<HTMLButtonElement>;
  primaryAriaLabel?: string;
  className?: string;
}) {
  const mainContent = (
    <>
      {leading && <span className="kl-sc-leading">{leading}</span>}
      <span className="kl-sc-title-col">
        <span className="kl-sc-title-row">
          <span className="kl-sc-title" title={titleAttr}>{title}</span>
          {badge}
        </span>
        {subtitle && <span className="kl-sc-subtitle" title={subtitleTitle}>{subtitle}</span>}
      </span>
    </>
  );

  return (
    <div className={cx("kl-sc-header", className)} data-split={onPrimaryClick ? "true" : undefined}>
      {onPrimaryClick ? (
        <button
          type="button"
          className="kl-sc-primary-trigger"
          aria-label={primaryAriaLabel}
          onClick={onPrimaryClick}
        >
          {mainContent}
        </button>
      ) : (
        <div className="kl-sc-main">{mainContent}</div>
      )}
      {trailing && <div className="kl-sc-trailing">{trailing}</div>}
    </div>
  );
}

export function StreamCardIcon({
  tone = "neutral",
  className,
  children,
}: {
  tone?: StreamCardIconTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span className={cx("kl-sc-icon", className)} data-tone={tone} aria-hidden="true">
      {children}
    </span>
  );
}

export function StreamCardPill({
  tone = "neutral",
  className,
  children,
}: {
  tone?: StreamCardPillTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span className={cx("kl-sc-pill", className)} data-tone={tone}>
      {children}
    </span>
  );
}

export function StreamCardBody({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return <div className={cx("kl-sc-body", className)}>{children}</div>;
}

export function StreamCardPreview({
  label,
  lines = 2,
  title,
  className,
  children,
}: {
  label?: string;
  lines?: 1 | 2 | 3;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cx("kl-sc-preview", className)} title={title} data-lines={lines}>
      {label && <div className="kl-sc-preview-label">{label}</div>}
      <div className="kl-sc-preview-text">{children}</div>
    </div>
  );
}

export function StreamCardFooter({
  justify = "start",
  className,
  children,
}: {
  justify?: "start" | "between" | "end";
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cx("kl-sc-footer", className)} data-justify={justify}>
      {children}
    </div>
  );
}

export interface StreamCardActionProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  tone?: "primary" | "secondary" | "ghost" | "ready" | "destructive";
  size?: "sm" | "md";
  iconOnly?: boolean;
}

export function StreamCardAction({
  tone = "secondary",
  size = "md",
  iconOnly = false,
  className,
  type = "button",
  ...rest
}: StreamCardActionProps) {
  return (
    <button
      type={type}
      className={cx("kl-sc-action", className)}
      data-tone={tone}
      data-size={size}
      data-icon-only={iconOnly ? "true" : undefined}
      {...rest}
    />
  );
}
