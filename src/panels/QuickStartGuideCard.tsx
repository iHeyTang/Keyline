import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import {
  computeQuickStartProgress,
  formatAcceleratorTokens,
  formatLauncherBindingTokens,
  type QuickStartGuideState,
  type QuickStartStepId,
} from "../shared/quick-start-guide";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import "./quick-start.css";

type LauncherBinding = { kind: "doubleCommand" } | { kind: "chord"; accelerator: string };

interface QuickStartStepSpec {
  id: QuickStartStepId;
  title: string;
  description: string;
  keys: string[];
  actionLabel: string;
  onAction: () => void;
}

export function QuickStartGuideCard({
  state,
  variant = "inline",
  onToggleStep,
  onMarkStepDone,
  onDismiss,
  onOpenCheatsheet,
  onOpenComposer,
  onOpenContextSettings,
}: {
  state: QuickStartGuideState;
  variant?: "inline" | "modal";
  onToggleStep: (stepId: QuickStartStepId) => void;
  onMarkStepDone: (stepId: QuickStartStepId) => void;
  onDismiss: () => void;
  onOpenCheatsheet: () => void;
  onOpenComposer: () => void;
  onOpenContextSettings: () => void;
}) {
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || navigator.platform.toLowerCase().includes("mac");
  const mod = isMac ? "⌘" : "Ctrl";
  const [launcherTokens, setLauncherTokens] = useState<string[]>(() =>
    isMac ? ["双击 ⌘"] : ["Ctrl", "Shift", "空格"],
  );
  const [shotTokens, setShotTokens] = useState<string[]>(() =>
    isMac ? ["⇧", "⌥", "A"] : ["Ctrl", "Shift", "A"],
  );
  const [contextReady, setContextReady] = useState<boolean>(true);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    void Promise.all([
      invoke<{ binding: LauncherBinding }>("launcher_shortcut_settings").catch(() => null),
      invoke<{ enabled: boolean; accelerator: string }>("screenshot_shortcut_settings").catch(() => null),
      invoke<{ enabled: boolean; accessibility: boolean; inputMonitoring: boolean }>("context_permission_status").catch(() => null),
    ]).then(([launcher, shot, ctx]) => {
      if (!active) return;
      if (launcher?.binding) {
        setLauncherTokens(formatLauncherBindingTokens(launcher.binding, isMac));
      }
      if (shot?.accelerator) {
        setShotTokens(formatAcceleratorTokens(shot.accelerator, isMac));
      }
      if (ctx) {
        setContextReady(ctx.enabled && (!isMac || ctx.accessibility));
      }
    });
    return () => {
      active = false;
    };
  }, [isMac]);

  const progress = useMemo(() => computeQuickStartProgress(state), [state]);

  const steps = useMemo<QuickStartStepSpec[]>(() => [
    {
      id: "flash_launcher",
      title: "随时呼出「浮窗闪派」",
      description: "桌面任意处快速搜应用、本地算术/单位换算，或直接向伙伴快问与派发后台任务。",
      keys: launcherTokens,
      actionLabel: "立即试一下",
      onAction: () => {
        onMarkStepDone("flash_launcher");
        if (isTauri()) {
          void invoke("trigger_launcher_open").catch(() => {});
        }
      },
    },
    {
      id: "screenshot_ask",
      title: "框选截屏：识字、批注或贴图",
      description: caps.screenshotOverlay
        ? "框选屏幕任意区域即可 OCR 提取文字、翻译界面、画框打码，或钉在屏幕上对照参考。"
        : "截图粘贴到浮窗闪派或伙伴对话框，即可直接识别文字、翻译图文或排查报错。",
      keys: caps.screenshotOverlay ? shotTokens : [mod, "V"],
      actionLabel: caps.screenshotOverlay ? "发起截屏" : "打开浮窗",
      onAction: () => {
        onMarkStepDone("screenshot_ask");
        if (isTauri()) {
          void invoke(caps.screenshotOverlay ? "trigger_screenshot_capture" : "trigger_launcher_open").catch(() => {});
        }
      },
    },
    {
      id: "context_menu",
      title: "选中内容后「长按右键」随境处理",
      description: contextReady
        ? "在任意文档、浏览器或访达中选中文本、图片或文件夹，长按右键即可就地翻译、总结或交办任务。"
        : "开启辅助功能权限后，在任意软件选中文字或文件长按右键即可就地调用 AI 与本地工具。",
      keys: ["长按右键"],
      actionLabel: contextReady ? "去调设置" : "检查权限",
      onAction: () => {
        onOpenContextSettings();
      },
    },
    {
      id: "composer_syntax",
      title: "用 `/` `@` `$` 高效指挥伙伴",
      description: "在对话框输入 `/` 调快捷指令、输入 `@` 引用文件/网页 `@tab`/剪贴板，输入 `$` 调用技能。",
      keys: ["/", "@", "$"],
      actionLabel: "去对话试试",
      onAction: () => {
        onMarkStepDone("composer_syntax");
        onOpenComposer();
      },
    },
  ], [caps.screenshotOverlay, contextReady, launcherTokens, mod, onMarkStepDone, onOpenComposer, onOpenContextSettings, shotTokens]);

  return (
    <div className="qs-guide-card" data-variant={variant} role="region" aria-label="3 分钟上手 Keyline">
      <div className="qs-guide-head">
        <div className="qs-guide-head-copy">
          <div className="qs-guide-kicker">
            <span>3 分钟快速上手</span>
            <span>·</span>
            <span>已完成 {progress.done} / {progress.total}</span>
          </div>
          <h3 className="qs-guide-title">
            {progress.allDone
              ? "你已掌握 Keyline 的核心入口"
              : "试试这 4 个高频玩法，立刻发挥全部实力"}
          </h3>
          <p className="qs-guide-sub">
            {progress.allDone
              ? `平时随时按 ${mod}/ 即可呼出完整快捷键速查卡，这张引导卡片可以随时收起。`
              : "亲手触发任意一步会自动勾选完成，也可以直接点右侧按钮立即体验。"}
          </p>
        </div>

        {variant === "inline" && (
          <div className="qs-guide-head-actions">
            <Button variant="text" size="small" onClick={onDismiss}>
              暂不需要
            </Button>
          </div>
        )}
      </div>

      <div className="qs-guide-progress-bar" aria-hidden="true">
        <div className="qs-guide-progress-fill" style={{ width: `${progress.percent}%` }} />
      </div>

      <div className="qs-guide-steps">
        {steps.map((step) => {
          const done = state.completedIds.includes(step.id);
          return (
            <div key={step.id} className="qs-guide-step" data-done={done || undefined}>
              <div className="qs-guide-step-lead">
                <button
                  type="button"
                  className="qs-guide-check"
                  data-done={done || undefined}
                  aria-label={done ? `取消标记「${step.title}」` : `标记「${step.title}」已完成`}
                  aria-pressed={done}
                  onClick={() => onToggleStep(step.id)}
                >
                  {done && (
                    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="m3.2 8.4 3.1 3.1 6.5-6.8" />
                    </svg>
                  )}
                </button>
                <div className="qs-guide-step-copy">
                  <div className="qs-guide-step-title-row">
                    <span className="qs-guide-step-title">{step.title}</span>
                    <span className="qs-kbd-group">
                      {step.keys.map((k, idx) => (
                        <kbd key={`${k}-${idx}`} className="qs-kbd">{k}</kbd>
                      ))}
                    </span>
                  </div>
                  <p className="qs-guide-step-desc">{step.description}</p>
                </div>
              </div>

              <div className="qs-guide-step-trail">
                <Button variant="glass" size="small" onClick={step.onAction}>
                  {step.actionLabel}
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="qs-guide-foot">
        <span>
          提示：随时按 <kbd className="qs-kbd">{mod}</kbd> <kbd className="qs-kbd">/</kbd> 查看全部快捷键与手势
        </span>
        <div className="qs-guide-foot-actions">
          <Button variant="text" size="small" onClick={onOpenCheatsheet}>
            查看全部快捷键
          </Button>
          {progress.allDone && variant === "inline" && (
            <Button variant="filled" size="small" onClick={onDismiss}>
              完成并收起
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export function QuickStartGuideModal({
  open,
  state,
  onClose,
  onToggleStep,
  onMarkStepDone,
  onDismiss,
  onOpenCheatsheet,
  onOpenComposer,
  onOpenContextSettings,
}: {
  open: boolean;
  state: QuickStartGuideState;
  onClose: () => void;
  onToggleStep: (stepId: QuickStartStepId) => void;
  onMarkStepDone: (stepId: QuickStartStepId) => void;
  onDismiss: () => void;
  onOpenCheatsheet: () => void;
  onOpenComposer: () => void;
  onOpenContextSettings: () => void;
}) {
  return (
    <Modal
      open={open}
      title="3 分钟上手 Keyline"
      onCancel={onClose}
      className="qs-cheatsheet-modal"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      actions={(
        <div className="qs-cheatsheet-foot">
          <Button
            variant="text"
            size="small"
            onClick={() => {
              onDismiss();
              onClose();
            }}
          >
            不再在侧边栏提醒
          </Button>
          <Button variant="filled" size="small" onClick={onClose}>
            关闭
          </Button>
        </div>
      )}
    >
      <QuickStartGuideCard
        state={state}
        variant="modal"
        onToggleStep={onToggleStep}
        onMarkStepDone={onMarkStepDone}
        onDismiss={() => {
          onDismiss();
          onClose();
        }}
        onOpenCheatsheet={() => {
          onClose();
          onOpenCheatsheet();
        }}
        onOpenComposer={() => {
          onClose();
          onOpenComposer();
        }}
        onOpenContextSettings={() => {
          onClose();
          onOpenContextSettings();
        }}
      />
    </Modal>
  );
}
