import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, Modal, SegmentedCapsule } from "../../packages/ui/index.js";
import {
  formatAcceleratorTokens,
  formatPttKeyCap,
  toLauncherKeyCombo,
  type GuideModalTab,
  type KeyComboDisplay,
  type QuickStartGuideState,
  type QuickStartStepId,
} from "../shared/quick-start-guide";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import "./quick-start.css";

type LauncherBinding = { kind: "doubleCommand" } | { kind: "chord"; accelerator: string };

interface LiveShortcutInfo {
  launcherCombo: KeyComboDisplay;
  screenshotTokens: string[] | null;
  clipboardTokens: string[] | null;
  pttKeyCap: string | null;
  contextEnabled: boolean;
  contextReady: boolean;
  contextHoldMs: number;
}

function useLiveShortcuts(active: boolean, isMac: boolean): LiveShortcutInfo {
  const [live, setLive] = useState<LiveShortcutInfo>(() => ({
    launcherCombo: isMac ? { prefix: "双击", keys: ["⌘"] } : { keys: ["Ctrl", "Shift", "空格"] },
    screenshotTokens: isMac ? ["⇧", "⌥", "A"] : ["Ctrl", "Shift", "A"],
    clipboardTokens: null,
    pttKeyCap: isMac ? "右 ⌥" : null,
    contextEnabled: true,
    contextReady: true,
    contextHoldMs: 200,
  }));

  useEffect(() => {
    if (!active || !isTauri()) return;
    let mounted = true;
    void Promise.all([
      invoke<{ binding: LauncherBinding }>("launcher_shortcut_settings").catch(() => null),
      invoke<{ enabled: boolean; accelerator: string }>("screenshot_shortcut_settings").catch(() => null),
      invoke<{ enabled: boolean; key: string; supported: boolean }>("ptt_shortcut_settings").catch(() => null),
      invoke<{ enabled: boolean; accessibility: boolean; inputMonitoring: boolean; holdDurationMs?: number }>("context_permission_status").catch(() => null),
      invoke<{ enabled: boolean; accelerator: string }>("clipboard_shortcut_settings").catch(() => null),
    ]).then(([launcher, shot, ptt, ctx, clip]) => {
      if (!mounted) return;
      setLive({
        launcherCombo: toLauncherKeyCombo(launcher?.binding, isMac),
        screenshotTokens:
          shot && shot.enabled && shot.accelerator
            ? formatAcceleratorTokens(shot.accelerator, isMac)
            : shot && !shot.enabled
              ? null
              : (isMac ? ["⇧", "⌥", "A"] : ["Ctrl", "Shift", "A"]),
        clipboardTokens:
          clip && clip.enabled && clip.accelerator
            ? formatAcceleratorTokens(clip.accelerator, isMac)
            : null,
        pttKeyCap:
          ptt && ptt.supported && ptt.enabled
            ? formatPttKeyCap(ptt.key)
            : null,
        contextEnabled: ctx ? ctx.enabled : true,
        contextReady: ctx ? (ctx.enabled && (!isMac || ctx.accessibility)) : true,
        contextHoldMs: ctx?.holdDurationMs ?? 200,
      });
    });
    return () => {
      mounted = false;
    };
  }, [active, isMac]);

  return live;
}

function KeyCap({ label }: { label: string }) {
  const wide = label.length > 1;
  return (
    <kbd className="qs-key" data-wide={wide || undefined}>
      {label}
    </kbd>
  );
}

function KeyCombo({
  combo,
  sequence = false,
  size = "regular",
  inactiveLabel,
}: {
  combo?: KeyComboDisplay | null;
  sequence?: boolean;
  size?: "regular" | "large";
  inactiveLabel?: string;
}) {
  if (!combo || combo.keys.length === 0) {
    return inactiveLabel ? <span className="qs-key-muted">{inactiveLabel}</span> : null;
  }
  const ariaLabel = [combo.prefix, combo.keys.join(" + ")].filter(Boolean).join(" ");
  return (
    <span
      className="qs-key-group"
      data-sequence={sequence || undefined}
      data-size={size === "large" ? "large" : undefined}
      aria-label={ariaLabel}
    >
      {combo.prefix && <span className="qs-key-prefix">{combo.prefix}</span>}
      {combo.keys.map((key, idx) => (
        <KeyCap key={`${key}-${idx}`} label={key} />
      ))}
    </span>
  );
}

function KeyPair({ left, right }: { left: string[]; right: string[] }) {
  return (
    <span className="qs-key-pair">
      <KeyCombo combo={{ keys: left }} />
      <span className="qs-key-sep" aria-hidden="true">/</span>
      <KeyCombo combo={{ keys: right }} />
    </span>
  );
}

function CheckMark() {
  return (
    <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m3.2 8.4 3.1 3.1 6.5-6.8" />
    </svg>
  );
}

/* ============================================================================
   Miniature UI Visual Diagrams (Show WHERE it happens & WHAT it looks like)
   ============================================================================ */

function StepIllustration({ stepId }: { stepId: QuickStartStepId }) {
  if (stepId === "flash_launcher") {
    return (
      <div className="qs-scene qs-scene-desktop" aria-hidden="true">
        <div className="qs-scene-bg-win">
          <div className="qs-scene-dots"><span /><span /><span /></div>
          <div className="qs-scene-ghost-lines">
            <span style={{ width: "52%" }} />
            <span style={{ width: "78%" }} />
            <span style={{ width: "40%" }} />
          </div>
        </div>
        <div className="qs-mock-launcher">
          <div className="qs-mock-launcher-input">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <circle cx="7" cy="7" r="4.5" />
              <path d="m10.5 10.5 3 3" />
            </svg>
            <span>搜应用、算 128×3.5，或直接问伙伴…</span>
          </div>
          <div className="qs-mock-launcher-rows">
            <div className="qs-mock-launcher-row" data-active="true">
              <span className="qs-mock-badge">速算</span>
              <span className="qs-mock-row-text">128 × 3.5 = 448</span>
              <span className="qs-mock-row-hint">↵ 复制</span>
            </div>
            <div className="qs-mock-launcher-row">
              <span className="qs-mock-badge" data-tone="accent">伙伴</span>
              <span className="qs-mock-row-text">帮我整理今天的会议纪要</span>
            </div>
          </div>
        </div>
        <span className="qs-scene-tag">桌面任意界面上方弹出</span>
      </div>
    );
  }

  if (stepId === "screenshot_ask") {
    return (
      <div className="qs-scene qs-scene-shot" aria-hidden="true">
        <div className="qs-scene-shot-scrim" />
        <div className="qs-mock-crop">
          <span className="qs-mock-handle" data-pos="tl" />
          <span className="qs-mock-handle" data-pos="tr" />
          <span className="qs-mock-handle" data-pos="bl" />
          <span className="qs-mock-handle" data-pos="br" />
          <div className="qs-mock-crop-content">
            <span className="qs-mock-crop-title">页面报错或外文段落</span>
            <span className="qs-mock-crop-line" style={{ width: "86%" }} />
            <span className="qs-mock-crop-line" style={{ width: "64%" }} />
          </div>
        </div>
        <div className="qs-mock-shot-bar">
          <span>识字</span>
          <span>翻译</span>
          <span>批注</span>
          <span data-active="true">贴图</span>
        </div>
        <span className="qs-scene-tag">拖动框选屏幕任意区域</span>
      </div>
    );
  }

  if (stepId === "context_menu") {
    return (
      <div className="qs-scene qs-scene-context" aria-hidden="true">
        <div className="qs-mock-doc">
          <div className="qs-scene-dots"><span /><span /><span /></div>
          <div className="qs-mock-doc-body">
            <div className="qs-mock-doc-line" style={{ width: "62%" }} />
            <div className="qs-mock-doc-selected">
              <span>一段选中的英文或资料</span>
            </div>
            <div className="qs-mock-doc-line" style={{ width: "74%" }} />
            <div className="qs-mock-doc-line" style={{ width: "48%" }} />
          </div>
        </div>
        <div className="qs-mock-popover">
          <div className="qs-mock-popover-item" data-active="true">翻译选中内容</div>
          <div className="qs-mock-popover-item">总结核心要点</div>
          <div className="qs-mock-popover-item">交给伙伴处理</div>
        </div>
        <span className="qs-scene-tag">在浏览器 / 文档 / 访达中长按右键</span>
      </div>
    );
  }

  return (
    <div className="qs-scene qs-scene-chat" aria-hidden="true">
      <div className="qs-mock-app">
        <div className="qs-mock-app-rail">
          <span className="qs-mock-rail-dot" />
          <span className="qs-mock-rail-line" />
          <span className="qs-mock-rail-line" data-active="true" />
          <span className="qs-mock-rail-line" />
        </div>
        <div className="qs-mock-app-main">
          <div className="qs-mock-chat-bubble" />
          <div className="qs-mock-composer">
            <div className="qs-mock-tokens">
              <span className="qs-mock-token" data-kind="slash">/总结</span>
              <span className="qs-mock-token" data-kind="at">@周报.md</span>
              <span className="qs-mock-token" data-kind="skill">$润色</span>
            </div>
            <div className="qs-mock-composer-sub">
              <span>/ 指令</span>
              <span>@ 引用文件或网页</span>
              <span>$ 指定技能</span>
            </div>
          </div>
        </div>
      </div>
      <span className="qs-scene-tag">在 Keyline 主窗口底部输入框</span>
    </div>
  );
}

interface GuideStepSpec {
  id: QuickStartStepId;
  scope: "global" | "window";
  index: number;
  title: string;
  subtitle: string;
  where: string;
  what: string;
  howHint: string;
  combo: KeyComboDisplay;
  sequence?: boolean;
  needsPermission?: boolean;
}

function useGuideSteps(live: LiveShortcutInfo, isMac: boolean): GuideStepSpec[] {
  const caps = usePlatformCapabilities();
  const mod = isMac ? "⌘" : "Ctrl";

  return useMemo(() => [
    {
      id: "flash_launcher",
      scope: "global",
      index: 1,
      title: "桌面随时呼出",
      subtitle: "浮窗闪派",
      howHint: "任意软件上方按下",
      where: "电脑任意软件上方（不用切回 Keyline）",
      what: "搜索应用与文件、算术换算，或直接向伙伴提问与派任务。",
      combo: live.launcherCombo,
    },
    {
      id: "screenshot_ask",
      scope: "global",
      index: 2,
      title: "框选屏幕内容",
      subtitle: "截屏识字与贴图",
      howHint: caps.screenshotOverlay ? "按下后拖动框选" : "截屏后直接粘贴",
      where: caps.screenshotOverlay
        ? "屏幕任意位置，支持跨窗口截取"
        : "截图后粘贴到浮窗或对话框",
      what: caps.screenshotOverlay
        ? "提取文字、翻译界面、画框打码，或将截图钉在屏幕置顶对照。"
        : "直接识别图片文字、翻译内容或排查页面报错。",
      combo: {
        keys: caps.screenshotOverlay
          ? (live.screenshotTokens ?? (isMac ? ["⇧", "⌥", "A"] : ["Ctrl", "Shift", "A"]))
          : [mod, "V"],
      },
    },
    {
      id: "context_menu",
      scope: "global",
      index: 3,
      title: "选中后长按右键",
      subtitle: "随境菜单",
      howHint: `选中后按住约 ${(live.contextHoldMs / 1000).toFixed(1)} 秒`,
      where: "浏览器、文档或访达中选中文字、图片或文件后",
      what: "就地弹出快捷菜单，一键翻译、总结要点或交给伙伴处理。",
      combo: { prefix: "长按", keys: ["右键"] },
      needsPermission: !live.contextReady,
    },
    {
      id: "composer_syntax",
      scope: "window",
      index: 4,
      title: "对话框符号指令",
      subtitle: "指令、引用与技能",
      howHint: "在底部输入框键入",
      where: "Keyline 主窗口底部的伙伴对话框中",
      what: "输入 / 调快捷指令，@ 引用文件、伙伴或网页，输入 $ 指定技能。",
      combo: { keys: ["/", "@", "$"] },
      sequence: true,
    },
  ], [caps.screenshotOverlay, isMac, live.contextHoldMs, live.contextReady, live.launcherCombo, live.screenshotTokens, mod]);
}

/* ============================================================================
   Tab 1: Calm Master-Detail Visual Showcase
   ============================================================================ */

function QuickStartShowcase({
  steps,
  activeStepId,
  onSelectStep,
  completedIds,
  onOpenContextSettings,
}: {
  steps: GuideStepSpec[];
  activeStepId: QuickStartStepId;
  onSelectStep: (id: QuickStartStepId) => void;
  completedIds: readonly QuickStartStepId[];
  onOpenContextSettings: () => void;
}) {
  const activeStep = steps.find((s) => s.id === activeStepId) ?? steps[0];
  const globalSteps = steps.filter((s) => s.scope === "global");
  const windowSteps = steps.filter((s) => s.scope === "window");

  const renderStepButton = (step: GuideStepSpec) => {
    const selected = step.id === activeStep.id;
    const done = completedIds.includes(step.id);
    return (
      <button
        key={step.id}
        type="button"
        className="qs-step-item"
        aria-current={selected ? "step" : undefined}
        onClick={() => onSelectStep(step.id)}
      >
        <span className="qs-step-num" data-done={done || undefined} data-selected={selected || undefined}>
          {done ? <CheckMark /> : step.index}
        </span>
        <span className="qs-step-meta">
          <span className="qs-step-name">{step.title}</span>
          <span className="qs-step-sub">{step.subtitle}</span>
        </span>
      </button>
    );
  };

  return (
    <div className="qs-showcase">
      <nav
        className="qs-step-nav"
        aria-label="核心功能导览"
        onKeyDown={(event) => {
          const idx = steps.findIndex((s) => s.id === activeStep.id);
          if (event.key === "ArrowDown") {
            event.preventDefault();
            onSelectStep(steps[(idx + 1) % steps.length].id);
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            onSelectStep(steps[(idx - 1 + steps.length) % steps.length].id);
          }
        }}
      >
        <div className="qs-step-group">
          <div className="qs-step-group-label">桌面全局</div>
          {globalSteps.map(renderStepButton)}
        </div>
        <div className="qs-step-group">
          <div className="qs-step-group-label">Keyline 窗口内</div>
          {windowSteps.map(renderStepButton)}
        </div>
      </nav>

      <div className="qs-stage" aria-live="polite">
        <StepIllustration stepId={activeStep.id} />

        <div className="qs-stage-head">
          <h3 className="qs-stage-title">{activeStep.title}</h3>
        </div>

        <div className="qs-trigger-bar" role="group" aria-label="唤起方式">
          <div className="qs-trigger-lead">
            <span className="qs-trigger-label">唤起方式</span>
            <KeyCombo combo={activeStep.combo} sequence={activeStep.sequence} size="large" />
          </div>
          <span className="qs-trigger-hint">{activeStep.howHint}</span>
        </div>

        <dl className="qs-stage-facts">
          <div className="qs-stage-fact">
            <dt>在哪用</dt>
            <dd>{activeStep.where}</dd>
          </div>
          <div className="qs-stage-fact">
            <dt>做什么</dt>
            <dd>{activeStep.what}</dd>
          </div>
        </dl>

        {activeStep.needsPermission && (
          <div className="qs-stage-notice">
            <span>当前尚未开启辅助功能权限</span>
            <button type="button" className="qs-stage-notice-link" onClick={onOpenContextSettings}>
              前往设置开启 →
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
   Tab 2: Clean Borderless 2-Column Shortcut Table
   ============================================================================ */

interface ShortcutRowSpec {
  id: string;
  label: string;
  renderKey: () => ReactNode;
}

function ShortcutGroup({
  title,
  note,
  rows,
}: {
  title: string;
  note?: string;
  rows: ShortcutRowSpec[];
}) {
  return (
    <section className="qs-sc-group" aria-label={title}>
      <div className="qs-sc-group-head">
        <h3 className="qs-sc-group-title">{title}</h3>
        {note && <span className="qs-sc-group-note">{note}</span>}
      </div>
      <div className="qs-sc-list">
        {rows.map((row) => (
          <div key={row.id} className="qs-sc-row">
            <span className="qs-sc-label">{row.label}</span>
            <span className="qs-sc-keys">{row.renderKey()}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function ShortcutsReferencePanel({
  live,
  isMac,
}: {
  live: LiveShortcutInfo;
  isMac: boolean;
}) {
  const caps = usePlatformCapabilities();
  const mod = isMac ? "⌘" : "Ctrl";
  const shift = isMac ? "⇧" : "Shift";
  const enter = isMac ? "↵" : "Enter";

  const globalRows: ShortcutRowSpec[] = [
    {
      id: "launcher",
      label: "浮窗闪派",
      renderKey: () => <KeyCombo combo={live.launcherCombo} />,
    },
    ...(caps.screenshotOverlay
      ? [{
          id: "screenshot",
          label: "框选截屏",
          renderKey: () => (
            <KeyCombo
              combo={live.screenshotTokens ? { keys: live.screenshotTokens } : null}
              inactiveLabel="未开启"
            />
          ),
        }]
      : []),
    {
      id: "context",
      label: "右键随境面板",
      renderKey: () => (
        <KeyCombo
          combo={live.contextEnabled ? { prefix: "长按", keys: ["右键"] } : null}
          inactiveLabel="未开启"
        />
      ),
    },
    ...(live.clipboardTokens
      ? [{
          id: "clipboard",
          label: "剪贴板历史",
          renderKey: () => <KeyCombo combo={{ keys: live.clipboardTokens! }} />,
        }]
      : []),
    ...(isMac
      ? [{
          id: "ptt",
          label: "全局语音快说",
          renderKey: () => (
            <KeyCombo
              combo={live.pttKeyCap ? { prefix: "按住", keys: [live.pttKeyCap] } : null}
              inactiveLabel="未开启"
            />
          ),
        }]
      : []),
  ];

  const composerRows: ShortcutRowSpec[] = [
    {
      id: "slash",
      label: "调用快捷指令",
      renderKey: () => <KeyCombo combo={{ keys: ["/"] }} />,
    },
    {
      id: "mention",
      label: "引用文件、伙伴与网页",
      renderKey: () => <KeyCombo combo={{ keys: ["@"] }} />,
    },
    {
      id: "skill",
      label: "显式调用技能",
      renderKey: () => <KeyCombo combo={{ keys: ["$"] }} />,
    },
    {
      id: "send",
      label: "发送消息",
      renderKey: () => <KeyCombo combo={{ keys: [enter] }} />,
    },
    {
      id: "newline",
      label: "换行",
      renderKey: () => <KeyCombo combo={{ keys: [shift, enter] }} />,
    },
  ];

  const navigationRows: ShortcutRowSpec[] = [
    {
      id: "palette",
      label: "全局搜索与命令面板",
      renderKey: () => <KeyCombo combo={{ keys: [mod, "K"] }} />,
    },
    {
      id: "tasks",
      label: "任务工作台",
      renderKey: () => <KeyCombo combo={{ keys: [mod, "1"] }} />,
    },
    {
      id: "chat",
      label: "伙伴对话",
      renderKey: () => <KeyCombo combo={{ keys: [mod, "2"] }} />,
    },
    {
      id: "tools",
      label: "工具与快捷指令",
      renderKey: () => <KeyCombo combo={{ keys: [mod, "3"] }} />,
    },
    {
      id: "automations",
      label: "自动化",
      renderKey: () => <KeyCombo combo={{ keys: [mod, "4"] }} />,
    },
    {
      id: "marketplace",
      label: "模板广场与 Remix",
      renderKey: () => <KeyCombo combo={{ keys: [mod, "5"] }} />,
    },
    {
      id: "org",
      label: "切换组织",
      renderKey: () => <KeyCombo combo={{ keys: [mod, shift, "O"] }} />,
    },
    {
      id: "settings",
      label: "打开设置",
      renderKey: () => <KeyCombo combo={{ keys: [mod, ","] }} />,
    },
    {
      id: "guide",
      label: "使用指南与快捷键",
      renderKey: () => <KeyCombo combo={{ keys: [mod, "/"] }} />,
    },
  ];

  const toolRows: ShortcutRowSpec[] = [
    ...(caps.screenshotOverlay
      ? [
          {
            id: "shot-annotate",
            label: "截屏红框 / 箭头 / 马赛克",
            renderKey: () => <KeyCombo combo={{ keys: ["R", "A", "M"] }} sequence />,
          },
          {
            id: "shot-pin",
            label: "截屏钉在屏幕贴图",
            renderKey: () => <KeyCombo combo={{ keys: ["P"] }} />,
          },
        ]
      : []),
    {
      id: "browser-tabs",
      label: "新建 / 关闭网页标签",
      renderKey: () => <KeyPair left={[mod, "T"]} right={[mod, "W"]} />,
    },
    {
      id: "browser-url",
      label: "聚焦浏览器地址栏",
      renderKey: () => <KeyCombo combo={{ keys: [mod, "L"] }} />,
    },
    {
      id: "esc",
      label: "关闭浮层或取消操作",
      renderKey: () => <KeyCombo combo={{ keys: ["Esc"] }} />,
    },
  ];

  return (
    <div className="qs-sc-columns">
      <div className="qs-sc-col">
        <ShortcutGroup title="全局入口" note="实时同步设置" rows={globalRows} />
        <ShortcutGroup title="对话输入" rows={composerRows} />
      </div>
      <div className="qs-sc-col">
        <ShortcutGroup title="工作台导航" rows={navigationRows} />
        <ShortcutGroup title="截屏与浏览器" rows={toolRows} />
      </div>
    </div>
  );
}

/* ============================================================================
   Inline Empty-State Overview Card (Quiet, Zero Surprise Jumps)
   ============================================================================ */

export function QuickStartGuideCard({
  onDismiss,
  onOpenGuide,
  onOpenShortcuts,
}: {
  onDismiss: () => void;
  onOpenGuide: (stepId?: QuickStartStepId) => void;
  onOpenShortcuts: () => void;
}) {
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || navigator.platform.toLowerCase().includes("mac");
  const live = useLiveShortcuts(true, isMac);
  const steps = useGuideSteps(live, isMac);

  return (
    <div className="qs-inline-card" role="region" aria-label="快速认识 Keyline">
      <div className="qs-inline-head">
        <span className="qs-inline-title">快速认识 Keyline</span>
        <div className="qs-inline-actions">
          <Button variant="text" size="small" onClick={onOpenShortcuts}>
            全部快捷键
          </Button>
          <Button variant="text" size="small" onClick={onDismiss}>
            收起
          </Button>
        </div>
      </div>

      <div className="qs-inline-grid">
        {steps.map((step) => (
          <button
            key={step.id}
            type="button"
            className="qs-inline-item"
            onClick={() => onOpenGuide(step.id)}
          >
            <div className="qs-inline-item-top">
              <span className="qs-inline-item-title">{step.title}</span>
              <KeyCombo combo={step.combo} sequence={step.sequence} />
            </div>
            <span className="qs-inline-item-desc">{step.where}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/* ============================================================================
   Unified Guide Modal (Quick-Start Visual Tour + Complete Shortcut Sheet)
   ============================================================================ */

export function QuickStartGuideModal({
  open,
  activeTab,
  onTabChange,
  initialStep = "flash_launcher",
  state,
  onClose,
  onOpenShortcutSettings,
  onOpenContextSettings,
}: {
  open: boolean;
  activeTab: GuideModalTab;
  onTabChange: (tab: GuideModalTab) => void;
  initialStep?: QuickStartStepId;
  state: QuickStartGuideState;
  onClose: () => void;
  onOpenShortcutSettings: () => void;
  onOpenContextSettings: () => void;
}) {
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || navigator.platform.toLowerCase().includes("mac");
  const live = useLiveShortcuts(open, isMac);
  const steps = useGuideSteps(live, isMac);
  const [selectedStepId, setSelectedStepId] = useState<QuickStartStepId>(initialStep);

  useEffect(() => {
    if (open) {
      setSelectedStepId(initialStep);
    }
  }, [open, initialStep]);

  const currentIdx = Math.max(0, steps.findIndex((s) => s.id === selectedStepId));
  const hasPrev = currentIdx > 0;
  const hasNext = currentIdx < steps.length - 1;

  return (
    <Modal
      open={open}
      title="使用指南"
      aria-describedby=""
      description={open ? (
        <SegmentedCapsule
          role="tablist"
          aria-label="使用指南分区"
          className="qs-modal-tabs"
          onKeyDown={(event) => {
            if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
              event.preventDefault();
              onTabChange(activeTab === "quickstart" ? "shortcuts" : "quickstart");
            }
          }}
        >
          <Button
            role="tab"
            variant="capsule"
            tabIndex={activeTab === "quickstart" ? 0 : -1}
            aria-selected={activeTab === "quickstart"}
            onClick={() => onTabChange("quickstart")}
          >
            快速上手
          </Button>
          <Button
            role="tab"
            variant="capsule"
            tabIndex={activeTab === "shortcuts" ? 0 : -1}
            aria-selected={activeTab === "shortcuts"}
            onClick={() => onTabChange("shortcuts")}
          >
            快捷键
          </Button>
        </SegmentedCapsule>
      ) : null}
      className="qs-guide-modal"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      actions={(
        <div className="qs-modal-foot">
          <div className="qs-modal-foot-lead">
            {activeTab === "shortcuts" ? (
              <Button
                variant="text"
                size="small"
                onClick={() => {
                  onClose();
                  onOpenShortcutSettings();
                }}
              >
                自定义全局快捷键 →
              </Button>
            ) : (
              <div className="qs-pager">
                <span className="qs-pager-count">{currentIdx + 1} / {steps.length}</span>
                <Button
                  variant="text"
                  size="small"
                  disabled={!hasPrev}
                  onClick={() => setSelectedStepId(steps[currentIdx - 1].id)}
                >
                  上一项
                </Button>
                <Button
                  variant="text"
                  size="small"
                  disabled={!hasNext}
                  onClick={() => setSelectedStepId(steps[currentIdx + 1].id)}
                >
                  下一项
                </Button>
              </div>
            )}
          </div>
          <Button
            ref={(el) => {
              if (el) el.autofocus = true;
            }}
            variant="filled"
            size="small"
            onClick={onClose}
          >
            知道了
          </Button>
        </div>
      )}
    >
      {open && (
        activeTab === "quickstart" ? (
          <QuickStartShowcase
            steps={steps}
            activeStepId={selectedStepId}
            onSelectStep={setSelectedStepId}
            completedIds={state.completedIds}
            onOpenContextSettings={() => {
              onClose();
              onOpenContextSettings();
            }}
          />
        ) : (
          <ShortcutsReferencePanel live={live} isMac={isMac} />
        )
      )}
    </Modal>
  );
}
