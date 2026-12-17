import { Card } from "../../packages/ui/index.js";
import { CONTENT_FILTER_REASON } from "../../packages/agent/protocol";
import { useI18n } from "../shared/i18n";
import "../../packages/ui/card.css";

function describeRunError(detail: string, tr: (zh: string, en: string) => string) {
  switch (detail.toLowerCase()) {
    case CONTENT_FILTER_REASON:
      return tr("模型服务因内容过滤停止了回答", "The model service stopped responding due to content filtering");
    case "provider finish_reason: network_error":
      return tr("模型服务的网络连接中断了", "Network connection to the model service was interrupted");
    default:
      // Keep Keyline's own short, actionable explanations visible.
      if (/^\p{Script=Han}[^\r\n]{0,119}$/u.test(detail)) return detail;
      return tr("这次回答未能完成", "This response could not be completed");
  }
}

export function AgentRunError({ error }: { error?: string }) {
  const { tr } = useI18n();
  const detail = error?.trim() ?? "";
  const summary = describeRunError(detail, tr);
  const label = <>
    <svg className="agent-error-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.35" strokeLinecap="round">
      <circle cx="8" cy="8" r="5.85" /><path d="M8 4.9v3.55m0 2.3v.1" />
    </svg>
    <span role="status">{summary}</span>
  </>;
  return <Card className="agent-run-error">
    {detail && detail !== summary ? <details className="agent-disclosure">
      <summary className="agent-error-label" title={tr("查看技术详情", "View technical details")}>
        {label}<span className="keyline-disclosure-chevron" aria-hidden="true" />
      </summary>
      <pre aria-label={tr("技术详情", "Technical details")}>{detail}</pre>
    </details> : <div className="agent-error-label">{label}</div>}
  </Card>;
}
