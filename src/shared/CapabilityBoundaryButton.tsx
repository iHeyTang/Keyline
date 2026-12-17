import { Fragment, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import {
  CAPABILITY_GUIDE_GROUPS,
  CAPABILITY_GUIDE_ITEMS,
  type CapabilitySurfaceId,
} from "./capability-guide";
import { useI18n } from "./i18n";
import "./capability-guide.css";

export function dispatchCapabilityNavigate(surface: CapabilitySurfaceId) {
  window.dispatchEvent(new CustomEvent("keyline:navigate-capability", { detail: { surface } }));
}

function CapabilityGlyph({ id }: { id: CapabilitySurfaceId }) {
  switch (id) {
    case "shortcut":
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.1 1.9L3.6 8.8h4.2l-.9 5.3 5.5-6.9H8.2l.9-5.3z" />
        </svg>
      );
    case "micro_tool":
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.25" y="2.25" width="4.6" height="4.6" rx="1.2" />
          <rect x="9.15" y="2.25" width="4.6" height="4.6" rx="1.2" />
          <rect x="2.25" y="9.15" width="4.6" height="4.6" rx="1.2" />
          <rect x="9.15" y="9.15" width="4.6" height="4.6" rx="1.2" />
        </svg>
      );
    case "automation":
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.75" />
          <path d="M8 4.8V8l2.2 1.45" />
        </svg>
      );
    case "skill":
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2.25 3.6h4.25A1.5 1.5 0 0 1 8 5.1v7.65a1.3 1.3 0 0 0-1.3-1.3H2.25V3.6z" />
          <path d="M13.75 3.6H9.5A1.5 1.5 0 0 0 8 5.1v7.65a1.3 1.3 0 0 1 1.3-1.3h4.45V3.6z" />
        </svg>
      );
  }
}

function ArrowRightGlyph() {
  return (
    <svg className="cap-guide-jump-arrow" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 8h9" />
      <path d="M8.8 4.25L12.55 8l-3.75 3.75" />
    </svg>
  );
}

export function CapabilityBoundaryButton({
  current,
  label,
}: {
  current: CapabilitySurfaceId;
  label?: string;
}) {
  const { tr, isEn } = useI18n();
  const [open, setOpen] = useState(false);
  const resolvedLabel = label ?? tr("怎么选？", "How to choose?");

  return (
    <>
      <button
        type="button"
        className="cap-guide-trigger"
        title={tr(
          "一分钟看懂：快捷指令、小工具、自动化与技能分别适合什么场景",
          "1-minute guide: When to use Quick Actions, Micro-Tools, Automations, and Skills",
        )}
        onClick={() => setOpen(true)}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="6" />
          <path d="M6.4 6.2a1.7 1.7 0 0 1 3.2.7c0 1-1.6 1.2-1.6 2.2" />
          <circle cx="8" cy="11.5" r="0.65" fill="currentColor" stroke="none" />
        </svg>
        <span>{resolvedLabel}</span>
      </button>

      <Modal
        open={open}
        title={tr("四类能力怎么选", "Choosing the Right Capability")}
        description={tr(
          "按「触发方式」与「是否调用 AI」区分，四者互补不重叠。",
          "Distinguished by how they trigger and whether they call AI — four complementary capabilities with no overlap.",
        )}
        className="cap-guide-modal"
        onCancel={() => setOpen(false)}
        onClick={(e) => {
          if (e.target === e.currentTarget) setOpen(false);
        }}
        actions={(
          <div className="cap-guide-footer">
            <span className="cap-guide-footer-tip">
              {isEn ? (
                <>
                  Quick guide: one-click AI prompts use <strong>Quick Actions</strong> · instant local tools use <strong>Micro-Tools</strong> · unattended runs use <strong>Automations</strong> · lasting guidelines use <strong>Skills</strong>
                </>
              ) : (
                <>
                  速记：一键问 AI 用<strong>快捷指令</strong> · 纯本地秒开用<strong>小工具</strong> · 无人值守用<strong>自动化</strong> · 长期立规矩用<strong>技能</strong>
                </>
              )}
            </span>
            <Button
              ref={(el) => {
                if (el) el.autofocus = true;
              }}
              variant="filled"
              size="small"
              onClick={() => setOpen(false)}
            >
              {tr("知道了", "Got it")}
            </Button>
          </div>
        )}
      >
        <div className="cap-guide-groups">
          {CAPABILITY_GUIDE_GROUPS.map((group) => {
            const items = CAPABILITY_GUIDE_ITEMS.filter((item) => item.group === group.id);
            return (
              <section key={group.id} className="cap-guide-group" aria-label={group.label}>
                <div className="cap-guide-group-head">
                  <span className="cap-guide-group-label">{group.label}</span>
                  <span className="cap-guide-group-hint">{group.hint}</span>
                </div>
                <div className="cap-guide-grid">
                  {items.map((item) => {
                    const isCurrent = item.id === current;
                    return (
                      <article
                        key={item.id}
                        className="cap-guide-card"
                        data-surface={item.id}
                        data-current={isCurrent || undefined}
                      >
                        <header className="cap-guide-card-head">
                          <div className="cap-guide-card-lead">
                            <span className="cap-guide-icon" data-surface={item.id}>
                              <CapabilityGlyph id={item.id} />
                            </span>
                            <div className="cap-guide-title-stack">
                              <div className="cap-guide-card-title-row">
                                <h3 className="cap-guide-card-title">{item.title}</h3>
                                {item.titleBadge && (
                                  <span className="cap-guide-title-badge">{item.titleBadge}</span>
                                )}
                              </div>
                              <div className="cap-guide-tagline">{item.tagline}</div>
                            </div>
                          </div>

                          {isCurrent ? (
                            <span className="cap-guide-current-pill">
                              <span className="cap-guide-current-dot" aria-hidden="true" />
                              {tr("当前位置", "Current")}
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="cap-guide-jump-btn"
                              aria-label={item.actionLabel}
                              onClick={() => {
                                setOpen(false);
                                dispatchCapabilityNavigate(item.id);
                              }}
                            >
                              <span>{item.shortActionLabel}</span>
                              <ArrowRightGlyph />
                            </button>
                          )}
                        </header>

                        <p className="cap-guide-summary">{item.summary}</p>

                        <ul className="cap-guide-examples">
                          {item.examples.map((ex) => (
                            <li key={`${ex.scope}-${ex.label}`} className="cap-guide-example-row">
                              <span className="cap-guide-example-scope">{ex.scope}</span>
                              <span className="cap-guide-example-label">{ex.label}</span>
                            </li>
                          ))}
                        </ul>

                        <div className="cap-guide-entry">
                          <span className="cap-guide-entry-title">{tr("入口", "Access")}</span>
                          <div className="cap-guide-entry-list">
                            {item.entryItems.map((segments, idx) => (
                              <Fragment key={idx}>
                                {idx > 0 && <span className="cap-guide-entry-sep" aria-hidden="true">·</span>}
                                <span className="cap-guide-entry-item">
                                  {segments.map((seg, segIdx) =>
                                    seg.code ? (
                                      <kbd key={segIdx} className="cap-guide-kbd">{seg.text}</kbd>
                                    ) : (
                                      <Fragment key={segIdx}>{seg.text}</Fragment>
                                    ),
                                  )}
                                </span>
                              </Fragment>
                            ))}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      </Modal>
    </>
  );
}
