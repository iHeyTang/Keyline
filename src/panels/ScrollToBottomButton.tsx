import { Button, Tooltip } from "../../packages/ui/index.js";

export interface ScrollToBottomButtonProps {
  onClick: () => void;
  label?: string;
}

export function ScrollToBottomButton({
  onClick,
  label = "回到底部",
}: ScrollToBottomButtonProps) {
  return (
    <Tooltip
      className="agent-latest-anchor"
      content={label}
      placement="up"
      renderAnchor={(props) => (
        <Button
          {...props}
          variant="glass"
          size="large"
          iconOnly
          className="agent-latest"
          aria-label={label}
          onClick={onClick}
        >
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M8 3.5v9m-3.5-3.5L8 12.5 11.5 9" />
          </svg>
        </Button>
      )}
    />
  );
}
