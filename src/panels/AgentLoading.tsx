import { AgentGlyph } from "./AgentGlyph";
import "./agent-loading.css";

export function AgentLoading({ label }: { label: string }) {
  return <div className="agent-loading" role="status">
    <span className="agent-loading-mark" aria-hidden="true"><AgentGlyph size={22} /></span>
    <span>{label}</span>
  </div>;
}
