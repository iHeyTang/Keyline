export function resolveTooltipDelayMs(value?: string | number | null): number;
export function attachTooltip(anchor: HTMLElement, options?: {
  hoverable?: boolean;
  onOpenChange?: (open: boolean) => void;
}): () => void;
