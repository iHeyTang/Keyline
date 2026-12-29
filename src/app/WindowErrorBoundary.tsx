import { invoke, isTauri } from "@tauri-apps/api/core";
import { Component, type ErrorInfo, type ReactNode } from "react";
import type { HostRuntimeInfo } from "../../packages/agent/protocol";
import { subscribeLocale, tr } from "../shared/i18n";

interface WindowErrorBoundaryProps {
  windowLabel: string;
  children: ReactNode;
}

interface WindowErrorBoundaryState {
  error: Error | null;
  copied: boolean;
}

export class WindowErrorBoundary extends Component<WindowErrorBoundaryProps, WindowErrorBoundaryState> {
  state: WindowErrorBoundaryState = { error: null, copied: false };
  private unsubLocale?: () => void;

  componentDidMount() {
    this.unsubLocale = subscribeLocale(() => {
      if (this.state.error) this.forceUpdate();
    });
  }

  componentWillUnmount() {
    this.unsubLocale?.();
  }

  static getDerivedStateFromError(error: Error): WindowErrorBoundaryState {
    return { error, copied: false };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[Keyline:${this.props.windowLabel}] Uncaught render error:`, error, info.componentStack);
    if (this.props.windowLabel === "screenshot" && isTauri()) {
      // Never trap the user behind a crashed full-screen overlay.
      void invoke("screenshot_overlay_dismiss", { restoreFocus: true }).catch(() => {});
    }
    if (isTauri() && (this.props.windowLabel === "agent-workspace" || this.props.windowLabel === "launcher" || this.props.windowLabel === "settings")) {
      void invoke<HostRuntimeInfo>("host_runtime_info")
        .then((hostInfo) => {
          if (hostInfo?.activeUiTrial && hostInfo.activeUiVersion) {
            return invoke("ota_report_ui_boot_failure", {
              version: hostInfo.activeUiVersion,
              reason: error.message || String(error),
            });
          }
        })
        .catch(() => {});
    }
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleReset = () => {
    this.setState({ error: null, copied: false });
  };

  private handleCopy = () => {
    const err = this.state.error;
    if (!err) return;
    const text = `[${this.props.windowLabel}] ${err.name}: ${err.message}\n${err.stack ?? ""}`.trim();
    void navigator.clipboard?.writeText(text).then(() => {
      this.setState({ copied: true });
    }).catch(() => {});
  };

  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.windowLabel === "screenshot") return null;

    const message = this.state.error.message || String(this.state.error);
    return (
      <div
        role="alert"
        style={{
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          boxSizing: "border-box",
          background: "var(--keyline-surface-canvas, #f7f7f8)",
          color: "var(--keyline-text-primary, #18181b)",
          fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif",
        }}
      >
        <div
          style={{
            width: "100%",
            maxWidth: 440,
            padding: 20,
            borderRadius: 14,
            background: "var(--keyline-surface-elevated, #ffffff)",
            border: "1px solid var(--keyline-border-subtle, rgba(0, 0, 0, 0.08))",
            boxShadow: "0 12px 32px rgba(0, 0, 0, 0.08)",
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          <div style={{ fontSize: "var(--keyline-font-size-subtitle, 15px)", fontWeight: 600 }}>{tr("页面显示遇到一点问题", "Something went wrong displaying this view")}</div>
          <div
            style={{
              fontSize: "calc(12.5px * var(--keyline-font-scale, 1))",
              lineHeight: 1.55,
              color: "var(--keyline-text-secondary, #52525b)",
              wordBreak: "break-word",
            }}
          >
            {message}
          </div>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 4 }}>
            <button
              type="button"
              onClick={this.handleCopy}
              style={{
                padding: "6px 12px",
                borderRadius: 8,
                border: "1px solid var(--keyline-border-subtle, rgba(0, 0, 0, 0.12))",
                background: "transparent",
                color: "inherit",
                fontSize: "calc(12.5px * var(--keyline-font-scale, 1))",
                cursor: "pointer",
              }}
            >
              {this.state.copied ? tr("已复制", "Copied") : tr("复制错误", "Copy Error")}
            </button>
            <button
              type="button"
              onClick={this.handleReset}
              style={{
                padding: "6px 12px",
                borderRadius: 8,
                border: "1px solid var(--keyline-border-subtle, rgba(0, 0, 0, 0.12))",
                background: "transparent",
                color: "inherit",
                fontSize: "calc(12.5px * var(--keyline-font-scale, 1))",
                cursor: "pointer",
              }}
            >
              {tr("重试", "Retry")}
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              style={{
                padding: "6px 12px",
                borderRadius: 8,
                border: "none",
                background: "var(--keyline-accent, #18181b)",
                color: "#ffffff",
                fontSize: "calc(12.5px * var(--keyline-font-scale, 1))",
                fontWeight: 500,
                cursor: "pointer",
              }}
            >
              {tr("重新加载", "Reload")}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
