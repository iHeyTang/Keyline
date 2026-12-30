import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import type { KeyComboDisplay } from "../shared/quick-start-guide";

export type TourStepId = "partners" | "tasks" | "projects" | "tools" | "desktop";

interface TourStepDef {
  id: TourStepId;
  targetSelector: string;
  tag: string;
  title: string;
  body: string;
  hint?: string;
}

interface SpotlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

function formatComboInline(combo?: KeyComboDisplay | null): string {
  if (!combo || combo.keys.length === 0) return "⌘";
  return [combo.prefix, combo.keys.join(" + ")].filter(Boolean).join(" ");
}

/**
 * On-demand, gentle 5-step sidebar spotlight tour.
 * Never auto-opens; invoked only when the user asks to see where each core concept lives.
 */
export function WorkspaceSpotlightTour({
  open,
  launcherCombo,
  onClose,
  onComplete,
}: {
  open: boolean;
  launcherCombo?: KeyComboDisplay | null;
  onClose: () => void;
  onComplete?: () => void;
}) {
  const { tr } = useI18n();
  const [stepIndex, setStepIndex] = useState(0);
  const [rect, setRect] = useState<SpotlightRect | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const comboText = formatComboInline(launcherCombo);

  const steps = useMemo<TourStepDef[]>(() => [
    {
      id: "partners",
      targetSelector: '[data-tour-target="partners"]',
      tag: tr("核心 1 / 4 · 我的伙伴", "Core 1 / 4 · My Partner"),
      title: tr("随时响应的专属 AI 伙伴", "Your Dedicated AI Partner"),
      body: tr(
        "平时有事直接发任务或对话，你的伙伴会记住长期偏好与上下文，并在「设置 → 我的伙伴」里随时调整形象、自定义指令与长期记忆。",
        "Dispatch tasks or chat anytime. Your Partner remembers your preferences and context—customize appearance, custom instructions, and long-term memory in Settings → My Partner.",
      ),
    },
    {
      id: "tasks",
      targetSelector: '[data-tour-target="tasks"]',
      tag: tr("核心 2 / 4 · 任务", "Core 2 / 4 · Tasks"),
      title: tr("复杂事项交给后台追踪交付", "Tracked Background Tasks"),
      body: tr(
        "需要多步执行、产出文件、跨引擎自动接力，或涉及关键步骤等你审批的复杂事项，放到「任务」里推进，过程和结果一目了然。",
        "Move multi-step work, deliverables, cross-engine handoff, and approval gates into Tasks so progress stays traceable.",
      ),
    },
    {
      id: "projects",
      targetSelector: '[data-tour-target="projects"]',
      tag: tr("核心 3 / 4 · 空间", "Core 3 / 4 · Spaces"),
      title: tr("记住长期上下文的独立空间", "Long-Lived Spaces"),
      body: tr(
        "围绕长期业务或例行工作建一个空间，绑定本地目录或只读关联其他空间与外部消息，沉淀资料库 Wiki 与规范，任务会自动共享背景，不用每次重复交代。",
        "Create a Space for ongoing work with its own folder, Wiki, and read-only links to peer Spaces or External Channels—tasks inside share that context automatically.",
      ),
    },
    {
      id: "tools",
      targetSelector: '[data-tour-target="tools"]',
      tag: tr("核心 4 / 4 · 工具", "Core 4 / 4 · Tools"),
      title: tr("把成果沉淀成 0-Token 小工具", "Reusable 0-Token Tools"),
      body: tr(
        "Keyline 的特色：让伙伴把反复要用的清单、表单、看板做成纯本地交互小工具。收进这里或钉成独立小窗，下次打开直接接着用，不重聊也不耗额度。",
        "Keyline's signature workflow: turn recurring checklists, forms, and boards into local 0-Token interactive tools you can reopen anytime.",
      ),
    },
    {
      id: "desktop",
      targetSelector: "",
      tag: tr("桌面全局呼出", "Anywhere on Desktop"),
      title: tr("不用切回窗口，随时唤出 Keyline", "Summon Keyline Over Any App"),
      body: tr(
        "在任意软件上方按 {combo} 就能呼出浮窗闪派，选中文字长按右键可呼出随境菜单。随时按 {guideShortcut}、在命令面板搜索「指南」或从已登录账号菜单打开「使用指南」。",
        "Press {combo} over any app for Quick Dispatch, or hold right-click on selected text for the Context Panel. Press {guideShortcut}, search Guide in Command Palette, or open User Guide from the signed-in account menu.",
        {
          combo: comboText,
          guideShortcut: typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent || "")
            ? "⌘/"
            : "Ctrl+/",
        },
      ),
    },
  ], [comboText, tr]);

  const currentStep = steps[Math.min(stepIndex, steps.length - 1)]!;

  useEffect(() => {
    if (open) setStepIndex(0);
  }, [open]);

  const measure = useCallback(() => {
    if (!open || typeof document === "undefined" || !currentStep.targetSelector) {
      setRect(null);
      return;
    }
    const target = document.querySelector<HTMLElement>(currentStep.targetSelector);
    if (!target) {
      setRect(null);
      return;
    }
    const bounds = target.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) {
      setRect(null);
      return;
    }
    const pad = 4;
    setRect({
      top: Math.max(4, Math.round(bounds.top - pad)),
      left: Math.max(4, Math.round(bounds.left - pad)),
      width: Math.round(bounds.width + pad * 2),
      height: Math.round(bounds.height + pad * 2),
    });
  }, [currentStep.targetSelector, open]);

  useLayoutEffect(() => {
    measure();
    if (!open) return;
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    const raf = window.requestAnimationFrame(measure);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [measure, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        if (stepIndex < steps.length - 1) setStepIndex((i) => i + 1);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (stepIndex > 0) setStepIndex((i) => i - 1);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, open, stepIndex, steps.length]);

  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => cardRef.current?.focus({ preventScroll: true }));
    }
  }, [open, stepIndex]);

  if (!open) return null;

  const isFirst = stepIndex === 0;
  const isLast = stepIndex >= steps.length - 1;

  // Position the compact popover to the right of the highlighted sidebar item, clamped inside viewport.
  const vw = typeof window !== "undefined" ? window.innerWidth : 1080;
  const vh = typeof window !== "undefined" ? window.innerHeight : 720;
  const cardWidth = Math.min(316, vw - 24);
  const estimatedHeight = 198;
  const cardStyle = rect
    ? (() => {
        const preferRight = rect.left + rect.width + 14 + cardWidth <= vw - 12;
        const left = preferRight
          ? rect.left + rect.width + 14
          : Math.max(12, Math.min(rect.left, vw - cardWidth - 12));
        const rawTop = preferRight
          ? rect.top - 8
          : rect.top + rect.height + 12;
        const top = Math.max(16, Math.min(rawTop, vh - estimatedHeight - 16));
        return { top, left, width: cardWidth };
      })()
    : {
        top: Math.max(24, Math.round((vh - estimatedHeight) / 2)),
        left: Math.max(12, Math.round((vw - cardWidth) / 2)),
        width: cardWidth,
      };

  const finish = () => {
    onComplete?.();
    onClose();
  };

  return (
    <div
      className="qs-tour-layer"
      data-centered={!rect || undefined}
      role="dialog"
      aria-modal="false"
      aria-label={tr("工作台定位导览", "Workspace Spotlight Tour")}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {rect && (
        <div
          className="qs-tour-spotlight"
          aria-hidden="true"
          style={{
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          }}
        />
      )}
      <div
        ref={cardRef}
        tabIndex={-1}
        className="qs-tour-card"
        style={cardStyle}
      >
        <div className="qs-tour-head">
          <span className="qs-tour-tag">{currentStep.tag}</span>
          <button
            type="button"
            className="qs-tour-close"
            aria-label={tr("退出导览", "Exit tour")}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <h3 className="qs-tour-title">{currentStep.title}</h3>
        <p className="qs-tour-body">{currentStep.body}</p>
        <div className="qs-tour-foot">
          <div className="qs-tour-dots" aria-label={tr("第 {cur} 步，共 {total} 步", "Step {cur} of {total}", { cur: stepIndex + 1, total: steps.length })}>
            {steps.map((s, idx) => (
              <button
                key={s.id}
                type="button"
                className="qs-tour-dot"
                data-active={idx === stepIndex || undefined}
                aria-label={s.title}
                onClick={() => setStepIndex(idx)}
              />
            ))}
          </div>
          <div className="qs-tour-actions">
            {!isFirst && (
              <Button variant="text" size="small" onClick={() => setStepIndex((i) => Math.max(0, i - 1))}>
                {tr("上一步", "Back")}
              </Button>
            )}
            {isLast ? (
              <Button variant="filled" size="small" onClick={finish}>
                {tr("开始使用", "Get Started")}
              </Button>
            ) : (
              <Button variant="filled" size="small" onClick={() => setStepIndex((i) => Math.min(steps.length - 1, i + 1))}>
                {tr("下一步", "Next")}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
