import { createContext, useContext, type ReactNode, type Ref } from "react";
import type { JsonValue } from "../../packages/sdk/index.js";
import { Button } from "../../packages/ui/index.js";

type CaptureView = () => JsonValue | undefined | Promise<JsonValue | undefined>;

export const ContextViewNavigation = createContext<{
  openLauncher: (capture?: CaptureView) => void;
  disabled: boolean;
  error: string;
} | null>(null);

function OpenInLauncherButton({ capture }: { capture?: CaptureView }) {
  const navigation = useContext(ContextViewNavigation);
  if (!navigation) return null;
  return (
    <div className="open-in-launcher">
      <Button variant="capsule" iconOnly aria-label="在主面板打开"
        title="在主面板打开" disabled={navigation.disabled} onClick={() => navigation.openLauncher(capture)}>
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none">
          <path d="M7 4.25H4.25a1 1 0 0 0-1 1v6.5a1 1 0 0 0 1 1h6.5a1 1 0 0 0 1-1V9M8.5 3.25h4.25V7.5m0-4.25L7 9"
            stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </Button>
      {navigation.error && <span className="open-in-launcher-error error-text" role="alert">{navigation.error}</span>}
    </div>
  );
}

interface ExtensionViewHeaderProps {
  title: string;
  onBack: () => void;
  backRef?: Ref<HTMLButtonElement>;
  backDisabled?: boolean;
  children?: ReactNode;
  captureForLauncher?: CaptureView;
}

export function ExtensionViewHeader({ title, onBack, backRef, backDisabled, children, captureForLauncher }: ExtensionViewHeaderProps) {
  return (
    <header className="extension-view-header">
      <div className="extension-view-heading">
        <Button variant="capsule" iconOnly ref={backRef} aria-label="返回"
          onClick={onBack} disabled={backDisabled}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
            <path d="M13 8H3m4-4L3 8l4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </Button>
        <OpenInLauncherButton capture={captureForLauncher} />
        <h1 className="extension-view-title" title={title}>{title}</h1>
      </div>
      {children && <div className="extension-view-accessories">{children}</div>}
    </header>
  );
}
