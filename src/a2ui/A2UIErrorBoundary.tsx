import { Component, type ErrorInfo, type ReactNode } from "react";
import { subscribeLocale, tr } from "../shared/i18n";

export interface A2UIErrorBoundaryProps {
  resetKey?: unknown;
  contextLabel?: string;
  fallback?: ReactNode | ((error: Error, reset: () => void) => ReactNode);
  children: ReactNode;
}

interface A2UIErrorBoundaryState {
  error: Error | null;
  lastResetKey: unknown;
}

/**
 * Local error boundary isolating untrusted/dynamic A2UI surfaces and inline
 * message cards so a single malformed payload degrades gracefully in place
 * instead of crashing the entire window via WindowErrorBoundary.
 */
export class A2UIErrorBoundary extends Component<A2UIErrorBoundaryProps, A2UIErrorBoundaryState> {
  state: A2UIErrorBoundaryState = {
    error: null,
    lastResetKey: this.props.resetKey,
  };
  private unsubLocale?: () => void;

  componentDidMount() {
    this.unsubLocale = subscribeLocale(() => {
      if (this.state.error) this.forceUpdate();
    });
  }

  componentWillUnmount() {
    this.unsubLocale?.();
  }

  static getDerivedStateFromError(error: Error): Partial<A2UIErrorBoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(
    props: A2UIErrorBoundaryProps,
    state: A2UIErrorBoundaryState,
  ): Partial<A2UIErrorBoundaryState> | null {
    if (!Object.is(props.resetKey, state.lastResetKey)) {
      return {
        error: null,
        lastResetKey: props.resetKey,
      };
    }
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const tag = this.props.contextLabel || "A2UI";
    console.error(`[Keyline:${tag}] Isolated card render error:`, error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    if (typeof this.props.fallback === "function") {
      return this.props.fallback(error, this.handleReset);
    }
    if (this.props.fallback !== undefined) {
      return this.props.fallback;
    }

    return (
      <div className="a2ui-callout" data-tone="warn" role="status">
        <div className="a2ui-callout-copy">
          <div className="a2ui-callout-title">{tr("这段内容暂时无法正常显示", "Unable to display this content")}</div>
          <div>{error.message || tr("卡片格式不太兼容，不影响继续对话。", "This card format isn't fully compatible, but you can continue the conversation.")}</div>
        </div>
      </div>
    );
  }
}
