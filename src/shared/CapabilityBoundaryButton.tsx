import { useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import { CAPABILITY_GUIDE_ITEMS, type CapabilitySurfaceId } from "./capability-guide";
import "./capability-guide.css";

export function dispatchCapabilityNavigate(surface: CapabilitySurfaceId) {
  window.dispatchEvent(new CustomEvent("keyline:navigate-capability", { detail: { surface } }));
}

export function CapabilityBoundaryButton({
  current,
  label = "怎么选？",
}: {
  current: CapabilitySurfaceId;
  label?: string;
}) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        className="cap-guide-trigger"
        title="一分钟看懂：快捷指令、微工具、自动化与技能分别适合什么场景"
        onClick={() => setOpen(true)}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="6" />
          <path d="M6.4 6.2a1.7 1.7 0 0 1 3.2.7c0 1-1.6 1.2-1.6 2.2" />
          <circle cx="8" cy="11.5" r="0.65" fill="currentColor" stroke="none" />
        </svg>
        <span>{label}</span>
      </button>

      <Modal
        open={open}
        title="怎么选：快捷指令 / 微工具 / 自动化 / 技能"
        description="按「谁来触发」和「是否需要 AI 思考」区分，四者互补不重叠。"
        className="cap-guide-modal"
        onCancel={() => setOpen(false)}
        onClick={(e) => {
          if (e.target === e.currentTarget) setOpen(false);
        }}
        actions={(
          <Button variant="filled" size="small" onClick={() => setOpen(false)}>
            知道了
          </Button>
        )}
      >
        <div className="cap-guide-grid">
          {CAPABILITY_GUIDE_ITEMS.map((item) => {
            const isCurrent = item.id === current;
            return (
              <div key={item.id} className="cap-guide-card" data-current={isCurrent || undefined}>
                <div className="cap-guide-card-head">
                  <div className="cap-guide-card-title-row">
                    <span className="cap-guide-card-title">{item.title}</span>
                    {isCurrent && <span className="cap-guide-current-pill">当前位置</span>}
                  </div>
                  <span className="cap-guide-tag">{item.tag}</span>
                </div>
                <p className="cap-guide-oneliner">{item.oneLiner}</p>
                <p className="cap-guide-when">{item.whenToUse}</p>
                <div className="cap-guide-trigger-line">入口：{item.triggerHint}</div>
                <div className="cap-guide-examples">
                  {item.examples.map((ex) => (
                    <span key={ex} className="cap-guide-example-chip">{ex}</span>
                  ))}
                </div>
                {!isCurrent && (
                  <div className="cap-guide-card-foot">
                    <Button
                      variant="text"
                      size="small"
                      onClick={() => {
                        setOpen(false);
                        dispatchCapabilityNavigate(item.id);
                      }}
                    >
                      {item.actionLabel} →
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Modal>
    </>
  );
}
