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
  type WorkspaceExploreStepId,
} from "../shared/quick-start-guide";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { useI18n } from "../shared/i18n";
import { fileManagerName } from "../shared/platform-copy";
import "./quick-start.css";

type LauncherBinding = { kind: "doubleCommand" } | { kind: "chord"; accelerator: string };

interface LiveShortcutInfo {
  launcherCombo: KeyComboDisplay;
  screenshotTokens: string[] | null;
  pttKeyCap: string | null;
  contextEnabled: boolean;
  contextReady: boolean;
  contextHoldMs: number;
}

function localizeKeyToken(token: string, tr: (zh: string, en: string) => string): string {
  if (token === "空格") return tr("空格", "Space");
  if (token === "右 ⌥") return tr("右 ⌥", "Right ⌥");
  if (token === "左 ⌥") return tr("左 ⌥", "Left ⌥");
  if (token === "右 ⌘") return tr("右 ⌘", "Right ⌘");
  if (token === "右键") return tr("右键", "Right-click");
  return token;
}

function localizeComboPrefix(prefix: string | undefined, tr: (zh: string, en: string) => string): string | undefined {
  if (!prefix) return prefix;
  if (prefix === "双击") return tr("双击", "Double-tap");
  if (prefix === "长按") return tr("长按", "Hold");
  if (prefix === "按住") return tr("按住", "Hold");
  return prefix;
}

function useLiveShortcuts(active: boolean, isMac: boolean): LiveShortcutInfo {
  const { tr, locale } = useI18n();
  const [rawLive, setRawLive] = useState<LiveShortcutInfo>(() => ({
    launcherCombo: isMac ? { prefix: "双击", keys: ["⌘"] } : { keys: ["Ctrl", "Shift", "空格"] },
    screenshotTokens: isMac ? ["⇧", "⌥", "A"] : ["Ctrl", "Shift", "A"],
    pttKeyCap: isMac ? "右 ⌥" : null, // i18n-audit-ignore (localized via localizeKeyToken)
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
    ]).then(([launcher, shot, ptt, ctx]) => {
      if (!mounted) return;
      setRawLive({
        launcherCombo: toLauncherKeyCombo(launcher?.binding, isMac),
        screenshotTokens:
          shot && shot.enabled && shot.accelerator
            ? formatAcceleratorTokens(shot.accelerator, isMac)
            : shot && !shot.enabled
              ? null
              : (isMac ? ["⇧", "⌥", "A"] : ["Ctrl", "Shift", "A"]),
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
  }, [active, isMac, locale]);

  return useMemo<LiveShortcutInfo>(() => ({
    ...rawLive,
    launcherCombo: {
      prefix: localizeComboPrefix(rawLive.launcherCombo.prefix, tr),
      keys: rawLive.launcherCombo.keys.map((k) => localizeKeyToken(k, tr)),
    },
    screenshotTokens: rawLive.screenshotTokens?.map((k) => localizeKeyToken(k, tr)) ?? null,
    pttKeyCap: rawLive.pttKeyCap ? localizeKeyToken(rawLive.pttKeyCap, tr) : null,
  }), [rawLive, tr]);
}

export function useLiveLauncherCombo(active = true): KeyComboDisplay {
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || (typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac"));
  const live = useLiveShortcuts(active, isMac);
  return live.launcherCombo;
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
  const { tr } = useI18n();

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
            <span>{tr("搜应用、算 128×3.5，或直接问伙伴…", "Search apps, calc 128×3.5, or ask a Partner…")}</span>
          </div>
          <div className="qs-mock-launcher-rows">
            <div className="qs-mock-launcher-row" data-active="true">
              <span className="qs-mock-badge">{tr("速算", "Calc")}</span>
              <span className="qs-mock-row-text">128 × 3.5 = 448</span>
              <span className="qs-mock-row-hint">{tr("↵ 复制", "↵ Copy")}</span>
            </div>
            <div className="qs-mock-launcher-row">
              <span className="qs-mock-badge" data-tone="accent">{tr("伙伴", "Partner")}</span>
              <span className="qs-mock-row-text">{tr("帮我整理今天的会议纪要", "Summarize today's meeting notes")}</span>
            </div>
          </div>
        </div>
        <span className="qs-scene-tag">{tr("桌面任意界面上方弹出", "Opens above any desktop window")}</span>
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
            <span className="qs-mock-crop-title">{tr("页面报错或外文段落", "Page error or foreign text")}</span>
            <span className="qs-mock-crop-line" style={{ width: "86%" }} />
            <span className="qs-mock-crop-line" style={{ width: "64%" }} />
          </div>
        </div>
        <div className="qs-mock-shot-bar">
          <span>{tr("识字", "OCR")}</span>
          <span>{tr("翻译", "Translate")}</span>
          <span>{tr("批注", "Annotate")}</span>
          <span data-active="true">{tr("贴图", "Pin")}</span>
        </div>
        <span className="qs-scene-tag">{tr("拖动框选屏幕任意区域", "Drag to select any area on screen")}</span>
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
              <span>{tr("一段选中的英文或资料", "Selected text or snippet")}</span>
            </div>
            <div className="qs-mock-doc-line" style={{ width: "74%" }} />
            <div className="qs-mock-doc-line" style={{ width: "48%" }} />
          </div>
        </div>
        <div className="qs-mock-popover">
          <div className="qs-mock-popover-item" data-active="true">{tr("翻译选中内容", "Translate selection")}</div>
          <div className="qs-mock-popover-item">{tr("总结核心要点", "Summarize key points")}</div>
          <div className="qs-mock-popover-item">{tr("交给伙伴处理", "Send to Partner")}</div>
        </div>
        <span className="qs-scene-tag">{tr("在浏览器 / 文档 / {fm}中长按右键", "Hold right-click in browser, docs, or {fm}", { fm: fileManagerName() })}</span>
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
              <span className="qs-mock-token" data-kind="slash">{tr("/总结", "/summarize")}</span>
              <span className="qs-mock-token" data-kind="at">{tr("@周报.md", "@weekly.md")}</span>
              <span className="qs-mock-token" data-kind="skill">{tr("$润色", "$polish")}</span>
            </div>
            <div className="qs-mock-composer-sub">
              <span>{tr("/ 指令", "/ Actions")}</span>
              <span>{tr("@ 引用文件或网页", "@ Files or web")}</span>
              <span>{tr("$ 指定技能", "$ Skills")}</span>
            </div>
          </div>
        </div>
      </div>
      <span className="qs-scene-tag">{tr("在 Keyline 主窗口底部输入框", "Bottom input bar in the Keyline window")}</span>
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
  const { tr } = useI18n();
  const caps = usePlatformCapabilities();
  const mod = isMac ? "⌘" : "Ctrl";

  return useMemo(() => [
    {
      id: "flash_launcher",
      scope: "global",
      index: 1,
      title: tr("桌面随时呼出", "Summon Anywhere"),
      subtitle: tr("浮窗闪派", "Quick Dispatch Launcher"),
      howHint: tr("任意软件上方按下", "Press over any app"),
      where: tr("电脑任意软件上方（不用切回 Keyline）", "Over any app on your computer (no need to switch back to Keyline)"),
      what: tr("搜索应用与文件、算术换算，或直接向伙伴提问与派任务。", "Search apps and files, calculate or convert, or ask a Partner and dispatch tasks directly."),
      combo: live.launcherCombo,
    },
    {
      id: "screenshot_ask",
      scope: "global",
      index: 2,
      title: tr("框选屏幕内容", "Capture Screen Region"),
      subtitle: tr("截屏识字与贴图", "Screenshot OCR & Pin"),
      howHint: caps.screenshotOverlay ? tr("按下后拖动框选", "Press and drag to select") : tr("截屏后直接粘贴", "Capture then paste"),
      where: caps.screenshotOverlay
        ? tr("屏幕任意位置，支持跨窗口截取", "Anywhere on screen, across windows")
        : tr("截图后粘贴到浮窗或对话框", "Paste screenshots into the Launcher or chat"),
      what: caps.screenshotOverlay
        ? tr("提取文字、翻译界面、画框打码，或将截图钉在屏幕置顶对照。", "Extract text, translate UI, annotate or blur, or pin screenshots on top for reference.")
        : tr("直接识别图片文字、翻译内容或排查页面报错。", "Recognize text in images, translate content, or troubleshoot screen errors."),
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
      title: tr("选中后长按右键", "Select & Hold Right-Click"),
      subtitle: tr("随境菜单", "Context Panel"),
      howHint: tr("选中后按住约 {sec} 秒", "Hold for ~{sec}s after selecting", { sec: (live.contextHoldMs / 1000).toFixed(1) }),
      where: tr("浏览器、文档或{fm}中选中文字、图片或文件后", "After selecting text, images, or files in a browser, doc, or {fm}", { fm: fileManagerName() }),
      what: tr("就地弹出快捷菜单，一键翻译、总结要点或交给伙伴处理。", "Opens a contextual menu in place to translate, summarize, or hand off to a Partner."),
      combo: { prefix: tr("长按", "Hold"), keys: [tr("右键", "Right-click")] },
      needsPermission: !live.contextReady,
    },
    {
      id: "composer_syntax",
      scope: "window",
      index: 4,
      title: tr("对话框符号指令", "Chat Composer Triggers"),
      subtitle: tr("指令、引用与技能", "Actions, Mentions & Skills"),
      howHint: tr("在底部输入框键入", "Type in the bottom input"),
      where: tr("Keyline 主窗口底部的伙伴对话框中", "In the Partner chat composer at the bottom of Keyline"),
      what: tr("输入 / 调快捷指令，@ 引用文件、伙伴或网页，输入 $ 指定技能。", "Type / for Quick Actions, @ to mention files, Partners, or web pages, and $ for Skills."),
      combo: { keys: ["/", "@", "$"] },
      sequence: true,
    },
  ], [caps.screenshotOverlay, isMac, live.contextHoldMs, live.contextReady, live.launcherCombo, live.screenshotTokens, mod, tr]);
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
  const { tr } = useI18n();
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
        aria-label={tr("核心功能导览", "Core features tour")}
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
          <div className="qs-step-group-label">{tr("桌面全局", "Global Desktop")}</div>
          {globalSteps.map(renderStepButton)}
        </div>
        <div className="qs-step-group">
          <div className="qs-step-group-label">{tr("Keyline 窗口内", "Inside Keyline")}</div>
          {windowSteps.map(renderStepButton)}
        </div>
      </nav>

      <div className="qs-stage" aria-live="polite">
        <StepIllustration stepId={activeStep.id} />

        <div className="qs-stage-head">
          <h3 className="qs-stage-title">{activeStep.title}</h3>
        </div>

        <div className="qs-trigger-bar" role="group" aria-label={tr("唤起方式", "How to trigger")}>
          <div className="qs-trigger-lead">
            <span className="qs-trigger-label">{tr("唤起方式", "Trigger")}</span>
            <KeyCombo combo={activeStep.combo} sequence={activeStep.sequence} size="large" />
          </div>
          <span className="qs-trigger-hint">{activeStep.howHint}</span>
        </div>

        <dl className="qs-stage-facts">
          <div className="qs-stage-fact">
            <dt>{tr("在哪用", "Where")}</dt>
            <dd>{activeStep.where}</dd>
          </div>
          <div className="qs-stage-fact">
            <dt>{tr("做什么", "What it does")}</dt>
            <dd>{activeStep.what}</dd>
          </div>
        </dl>

        {activeStep.needsPermission && (
          <div className="qs-stage-notice">
            <span>{tr("当前尚未开启辅助功能权限", "Accessibility permission is not enabled yet")}</span>
            <button type="button" className="qs-stage-notice-link" onClick={onOpenContextSettings}>
              {tr("前往设置开启 →", "Enable in Settings →")}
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
  const { tr } = useI18n();
  const caps = usePlatformCapabilities();
  const mod = isMac ? "⌘" : "Ctrl";
  const shift = isMac ? "⇧" : "Shift";
  const enter = isMac ? "↵" : "Enter";

  const globalRows: ShortcutRowSpec[] = [
    {
      id: "launcher",
      label: tr("浮窗闪派", "Quick Dispatch Launcher"),
      renderKey: () => <KeyCombo combo={live.launcherCombo} />,
    },
    ...(caps.screenshotOverlay
      ? [{
          id: "screenshot",
          label: tr("框选截屏", "Region Screenshot"),
          renderKey: () => (
            <KeyCombo
              combo={live.screenshotTokens ? { keys: live.screenshotTokens } : null}
              inactiveLabel={tr("未开启", "Off")}
            />
          ),
        }]
      : []),
    {
      id: "context",
      label: tr("右键随境面板", "Right-Click Context Panel"),
      renderKey: () => (
        <KeyCombo
          combo={live.contextEnabled ? { prefix: tr("长按", "Hold"), keys: [tr("右键", "Right-click")] } : null}
          inactiveLabel={tr("未开启", "Off")}
        />
      ),
    },
    ...(isMac
      ? [{
          id: "ptt",
          label: tr("全局语音快说", "Global Push-to-Talk"),
          renderKey: () => (
            <KeyCombo
              combo={live.pttKeyCap ? { prefix: tr("按住", "Hold"), keys: [live.pttKeyCap] } : null}
              inactiveLabel={tr("未开启", "Off")}
            />
          ),
        }]
      : []),
  ];

  const composerRows: ShortcutRowSpec[] = [
    {
      id: "slash",
      label: tr("调用快捷指令", "Invoke Quick Action"),
      renderKey: () => <KeyCombo combo={{ keys: ["/"] }} />,
    },
    {
      id: "mention",
      label: tr("引用文件、伙伴与网页", "Mention files, Partners & web"),
      renderKey: () => <KeyCombo combo={{ keys: ["@"] }} />,
    },
    {
      id: "skill",
      label: tr("显式调用技能", "Invoke Skill explicitly"),
      renderKey: () => <KeyCombo combo={{ keys: ["$"] }} />,
    },
    {
      id: "quote-selection",
      label: tr("引用选中的对话内容", "Quote selected conversation text"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, "L"] }} />,
    },
    {
      id: "side-question",
      label: tr("对选中内容发起侧边提问", "Side question on selection"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, "E"] }} />,
    },
    {
      id: "send",
      label: tr("发送消息", "Send message"),
      renderKey: () => <KeyCombo combo={{ keys: [enter] }} />,
    },
    {
      id: "newline",
      label: tr("换行", "New line"),
      renderKey: () => <KeyCombo combo={{ keys: [shift, enter] }} />,
    },
  ];

  const navigationRows: ShortcutRowSpec[] = [
    {
      id: "palette",
      label: tr("全局搜索与命令面板", "Global Search & Command Palette"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, "K"] }} />,
    },
    {
      id: "tasks",
      label: tr("任务工作台", "Task Workspace"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, "1"] }} />,
    },
    {
      id: "chat",
      label: tr("伙伴对话", "Partner Chat"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, "2"] }} />,
    },
    {
      id: "tools",
      label: tr("工具与快捷指令", "Tools & Quick Actions"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, "3"] }} />,
    },
    {
      id: "automations",
      label: tr("自动化", "Automations"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, "4"] }} />,
    },
    {
      id: "marketplace",
      label: tr("模板广场与 Remix", "Marketplace & Remix"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, "5"] }} />,
    },
    {
      id: "org",
      label: tr("打开团队管理", "Manage teams"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, shift, "O"] }} />,
    },
    {
      id: "settings",
      label: tr("打开设置", "Open Settings"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, ","] }} />,
    },
    {
      id: "font-scale-step",
      label: tr("增大 / 减小界面字号", "Increase / Decrease UI Font Size"),
      renderKey: () => <KeyPair left={[mod, "+"]} right={[mod, "-"]} />,
    },
    {
      id: "font-scale-reset",
      label: tr("恢复标准界面字号", "Reset UI Font Size"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, "0"] }} />,
    },
    {
      id: "guide",
      label: tr("使用指南与快捷键", "User Guide & Hotkeys"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, "/"] }} />,
    },
  ];

  const toolRows: ShortcutRowSpec[] = [
    ...(caps.screenshotOverlay
      ? [
          {
            id: "shot-annotate",
            label: tr("截屏红框 / 箭头 / 马赛克", "Screenshot Box / Arrow / Mosaic"),
            renderKey: () => <KeyCombo combo={{ keys: ["R", "A", "M"] }} sequence />,
          },
          {
            id: "shot-pin",
            label: tr("截屏钉在屏幕贴图", "Pin Screenshot to Screen"),
            renderKey: () => <KeyCombo combo={{ keys: ["P"] }} />,
          },
        ]
      : []),
    {
      id: "browser-tabs",
      label: tr("新建 / 关闭网页标签", "New / Close Browser Tab"),
      renderKey: () => <KeyPair left={[mod, "T"]} right={[mod, "W"]} />,
    },
    {
      id: "browser-url",
      label: tr("聚焦浏览器地址栏", "Focus Browser Address Bar"),
      renderKey: () => <KeyCombo combo={{ keys: [mod, "L"] }} />,
    },
    {
      id: "esc",
      label: tr("关闭浮层或取消操作", "Close Overlay or Cancel"),
      renderKey: () => <KeyCombo combo={{ keys: ["Esc"] }} />,
    },
  ];

  return (
    <div className="qs-sc-columns">
      <div className="qs-sc-col">
        <ShortcutGroup title={tr("全局入口", "Global Entry Points")} note={tr("实时同步设置", "Synced with settings")} rows={globalRows} />
        <ShortcutGroup title={tr("对话输入", "Chat Composer")} rows={composerRows} />
      </div>
      <div className="qs-sc-col">
        <ShortcutGroup title={tr("工作台导航", "Workspace Navigation")} rows={navigationRows} />
        <ShortcutGroup title={tr("截屏与浏览器", "Screenshot & Browser")} rows={toolRows} />
      </div>
    </div>
  );
}

/* ============================================================================
   Tab 1: Core Concepts (Projects / Tasks / Partners / Tools + Live Explore)
   ============================================================================ */

function PillarIcon({ kind }: { kind: "partners" | "projects" | "tasks" | "tools" }) {
  if (kind === "partners") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="6.2" cy="5.5" r="2.3" />
        <path d="M2.2 13a4 4 0 0 1 8 0" />
        <circle cx="11.4" cy="6.2" r="1.7" />
        <path d="M11.6 9.8a3.1 3.1 0 0 1 2.6 3.2" />
      </svg>
    );
  }
  if (kind === "projects") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 4.3A1.3 1.3 0 0 1 3.3 3h3l1.3 1.5h5.1A1.3 1.3 0 0 1 14 5.8v6.2a1.3 1.3 0 0 1-1.3 1.3H3.3A1.3 1.3 0 0 1 2 12V4.3Z" />
      </svg>
    );
  }
  if (kind === "tasks") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.2" y="2.4" width="11.6" height="11.2" rx="2.2" />
        <path d="m5.2 8 1.9 1.9 3.7-3.8" />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.2" y="2.2" width="5" height="5" rx="1.2" />
      <rect x="8.8" y="2.2" width="5" height="5" rx="1.2" />
      <rect x="2.2" y="8.8" width="5" height="5" rx="1.2" />
      <path d="M11.3 9.2v4.2M9.2 11.3h4.2" />
    </svg>
  );
}

function CoreConceptsPanel({
  completedExploreIds,
  liveLauncherCombo,
  onExploreAction,
}: {
  completedExploreIds: readonly WorkspaceExploreStepId[];
  liveLauncherCombo: KeyComboDisplay;
  onExploreAction?: (stepId: WorkspaceExploreStepId) => void;
}) {
  const { tr } = useI18n();

  const pillars = [
    {
      kind: "partners" as const,
      name: tr("伙伴", "Partner"),
      tagline: tr("唯一专属的 AI 搭档", "Your dedicated AI partner"),
      detail: tr(
        "平时直接对话，持续记住你的习惯与工作方式；按空间切换引擎与上下文，也可接入飞书/微信等外部渠道。",
        "Chat directly anytime and build shared memory; switch runtimes and context per Space, or connect Feishu, WeChat, and other external channels.",
      ),
    },
    {
      kind: "projects" as const,
      name: tr("空间", "Spaces"),
      tagline: tr("记住规则的长期上下文", "Spaces with persistent context"),
      detail: tr(
        "独立绑定目录、AGENTS.md 与资料库 Wiki。空间内的任务共享背景与参考资料，不必重复交代。",
        "Link a folder, AGENTS.md, and Wiki so every task inside shares the same ground rules and references.",
      ),
    },
    {
      kind: "tasks" as const,
      name: tr("任务", "Tasks"),
      tagline: tr("后台追踪与审批交付", "Tracked deliverables & approvals"),
      detail: tr(
        "复杂事项转到这里后台推进：支持多引擎自由切换与自动接力、查看执行轨迹，关键操作先等你确认。",
        "Hand off multi-step work for background execution, multi-engine switching and automatic handoff, traceable logs, and approval gates.",
      ),
    },
    {
      kind: "tools" as const,
      name: tr("工具", "Tools"),
      tagline: tr("0-Token 可复用界面", "Reusable 0-Token local UI"),
      detail: tr(
        "Keyline 招牌特色：把高频清单、表单、看板做成纯本地小工具，下次打开直接接着用。",
        "Keyline's signature workflow: save recurring checklists, forms, and boards as local tools you reopen without re-prompting.",
      ),
      featured: true,
    },
  ];

  const checklist: {
    id: WorkspaceExploreStepId;
    label: string;
    hint: string;
    actionLabel: string;
  }[] = [
    {
      id: "partner_chat",
      label: tr("和伙伴完成第一次对话", "Send your first message to a Partner"),
      hint: tr("体验直接提问与上下文理解", "Start a conversation"),
      actionLabel: tr("去聊聊", "Open Chat"),
    },
    {
      id: "tools_try",
      label: tr("体验 0-Token 小工具或快捷指令", "Try a 0-Token Micro-Tool or Quick Action"),
      hint: tr("让伙伴做一个可复用清单，或从广场安装", "Build one or install from Marketplace"),
      actionLabel: tr("去看看", "Open Tools"),
    },
    {
      id: "project_create",
      label: tr("创建第一个空间", "Create your first Space"),
      hint: tr("为长期事情沉淀目录、规则与资料库 Wiki", "Organize folders, rules, and Wiki context"),
      actionLabel: tr("去新建", "New Space"),
    },
    {
      id: "task_create",
      label: tr("派发第一项后台任务", "Dispatch your first background Task"),
      hint: tr("把多步事项交给任务盘面追踪交付", "Track progress and approvals"),
      actionLabel: tr("去派任务", "New Task"),
    },
    {
      id: "desktop_entry",
      label: tr("试一次桌面随手呼出", "Try summoning Keyline over another app"),
      hint: tr("任意软件上方呼出浮窗闪派或右键随境", "Use Quick Dispatch or Context Panel"),
      actionLabel: tr("看呼出方式", "See How"),
    },
  ];

  const doneCount = checklist.filter((item) => completedExploreIds.includes(item.id)).length;

  return (
    <div className="qs-concepts">
      <div className="qs-pillars-grid" role="list" aria-label={tr("Keyline 四个核心概念", "Keyline four core concepts")}>
        {pillars.map((pillar) => (
          <div
            key={pillar.kind}
            className="qs-pillar-card"
            data-featured={pillar.featured || undefined}
            role="listitem"
          >
            <div className="qs-pillar-head">
              <span className="qs-pillar-icon"><PillarIcon kind={pillar.kind} /></span>
              <span className="qs-pillar-titles">
                <strong className="qs-pillar-name">{pillar.name}</strong>
                <span className="qs-pillar-tag">{pillar.tagline}</span>
              </span>
            </div>
            <p className="qs-pillar-desc">{pillar.detail}</p>
          </div>
        ))}
      </div>

      <div className="qs-flow-ribbon">
        <span className="qs-flow-label">{tr("一句话串起来", "How they connect")}</span>
        <span className="qs-flow-text">
          {tr(
            "桌面随时呼出 → 找「伙伴」推进 → 长期沉淀进「空间」与「任务」→ 高频结果做成「工具」持续复用",
            "Summon anywhere → work with your Partner → anchor context in Spaces & Tasks → reuse outcomes as 0-Token Tools",
          )}
        </span>
        <KeyCombo combo={liveLauncherCombo} />
      </div>

      <section className="qs-explore-section" aria-label={tr("上手探索清单", "Exploration checklist")}>
        <div className="qs-explore-head">
          <span className="qs-explore-title">
            {tr("上手探索", "Getting Started")}
            <span className="qs-explore-count">{doneCount} / {checklist.length}</span>
          </span>
          <span className="qs-explore-note">
            {tr("平时用到会自动点亮，按自己节奏体验即可", "Checks off automatically as you use Keyline")}
          </span>
        </div>
        <div className="qs-explore-list">
          {checklist.map((item) => {
            const done = completedExploreIds.includes(item.id);
            return (
              <div key={item.id} className="qs-explore-row" data-done={done || undefined}>
                <span className="qs-explore-check" data-done={done || undefined} aria-hidden="true">
                  {done && <CheckMark />}
                </span>
                <span className="qs-explore-copy">
                  <span className="qs-explore-label">{item.label}</span>
                  <span className="qs-explore-hint">{item.hint}</span>
                </span>
                {onExploreAction && (
                  <button
                    type="button"
                    className="qs-explore-action"
                    onClick={() => onExploreAction(item.id)}
                  >
                    {done ? tr("查看", "View") : item.actionLabel}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

/* ============================================================================
   Quiet 1-Row Sidebar Exploration Pill (Zero Blocking, 1-Click Dismiss)
   ============================================================================ */

export function SidebarExploreStrip({
  done,
  total,
  onOpen,
  onDismiss,
}: {
  done: number;
  total: number;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const { tr } = useI18n();
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 1;
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - ratio);

  return (
    <div className="qs-sidebar-explore" role="region" aria-label={tr("上手探索进度", "Getting started progress")}>
      <button
        type="button"
        className="qs-sidebar-explore-btn"
        onClick={onOpen}
        title={tr("了解空间、任务、伙伴与工具（可随时收起）", "Explore Spaces, Tasks, Partner & Tools")}
      >
        <svg className="qs-sidebar-ring" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.6" />
          <circle
            cx="7"
            cy="7"
            r={radius}
            fill="none"
            stroke="var(--keyline-accent)"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 7 7)"
          />
        </svg>
        <span className="qs-sidebar-explore-label">{tr("认识 Keyline", "Explore Keyline")}</span>
        <span className="qs-sidebar-explore-count">{done}/{total}</span>
      </button>
      <button
        type="button"
        className="qs-sidebar-explore-dismiss"
        aria-label={tr("收起上手探索提示", "Hide getting started hint")}
        title={tr("收起（可随时在「指南」中查看）", "Hide (reopen anytime in Guide)")}
        onClick={onDismiss}
      >
        ×
      </button>
    </div>
  );
}

/* ============================================================================
   Inline Empty-State Overview Card (Quiet, Zero Surprise Jumps)
   ============================================================================ */

export function QuickStartGuideCard({
  onDismiss,
  onOpenConcepts,
  onOpenGuide,
  onOpenShortcuts,
  onStartTour,
  onCreateProject,
  onOpenTools,
}: {
  onDismiss: () => void;
  onOpenConcepts?: () => void;
  onOpenGuide: (stepId?: QuickStartStepId) => void;
  onOpenShortcuts: () => void;
  onStartTour?: () => void;
  onCreateProject?: () => void;
  onOpenTools?: () => void;
}) {
  const { tr } = useI18n();
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || navigator.platform.toLowerCase().includes("mac");
  const live = useLiveShortcuts(true, isMac);

  const cards = [
    {
      id: "projects",
      title: tr("用空间沉淀上下文", "Anchor Context in Spaces"),
      desc: tr("绑定目录与资料库 Wiki，空间内的任务自动记住规则", "Link folders & Wiki so tasks never forget rules"),
      badge: tr("空间", "Space"),
      onClick: () => (onCreateProject ? onCreateProject() : onOpenConcepts?.()),
    },
    {
      id: "tools",
      title: tr("把高频成果做成小工具", "Save Reusable 0-Token Tools"),
      desc: tr("清单、表单与面板沉淀进工具台，下次打开直接接着用", "Turn recurring checklists & panels into local tools"),
      badge: tr("工具", "Tool"),
      onClick: () => (onOpenTools ? onOpenTools() : onOpenConcepts?.()),
    },
    {
      id: "flash_launcher",
      title: tr("桌面任意界面呼出闪派", "Summon Quick Dispatch"),
      desc: tr("不用切回窗口，在任意软件上方随时提问或派任务", "Ask Partners or dispatch tasks over any desktop app"),
      combo: live.launcherCombo,
      onClick: () => onOpenGuide("flash_launcher"),
    },
    {
      id: "composer_syntax",
      title: tr("对话符号与随境菜单", "Triggers & Context Panel"),
      desc: tr("输入 / @ $ 调指令引用技能，或选中文字长按右键", "Use / @ $ in chat, or hold right-click on selections"),
      combo: { keys: ["/", "@", "$"] } as KeyComboDisplay,
      sequence: true,
      onClick: () => onOpenGuide("composer_syntax"),
    },
  ];

  return (
    <div className="qs-inline-card" role="region" aria-label={tr("快速认识 Keyline", "Get to know Keyline")}>
      <div className="qs-inline-head">
        <span className="qs-inline-title">{tr("快速认识 Keyline", "Get to know Keyline")}</span>
        <div className="qs-inline-actions">
          {onStartTour && (
            <Button variant="text" size="small" onClick={onStartTour}>
              {tr("定位导览", "Tour")}
            </Button>
          )}
          {onOpenConcepts && (
            <Button variant="text" size="small" onClick={onOpenConcepts}>
              {tr("核心概念", "Concepts")}
            </Button>
          )}
          <Button variant="text" size="small" onClick={onOpenShortcuts}>
            {tr("快捷键", "Hotkeys")}
          </Button>
          <Button variant="text" size="small" onClick={onDismiss}>
            {tr("收起", "Hide")}
          </Button>
        </div>
      </div>

      <div className="qs-inline-grid">
        {cards.map((card) => (
          <button
            key={card.id}
            type="button"
            className="qs-inline-item"
            onClick={card.onClick}
          >
            <div className="qs-inline-item-top">
              <span className="qs-inline-item-title">{card.title}</span>
              {card.combo ? (
                <KeyCombo combo={card.combo} sequence={card.sequence} />
              ) : (
                <span className="qs-inline-badge">{card.badge}</span>
              )}
            </div>
            <span className="qs-inline-item-desc">{card.desc}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/* ============================================================================
   Unified Guide Modal (Core Concepts + Desktop Entry + Shortcut Sheet)
   ============================================================================ */

const GUIDE_TAB_ORDER: readonly GuideModalTab[] = ["concepts", "quickstart", "shortcuts"];

export function QuickStartGuideModal({
  open,
  activeTab,
  onTabChange,
  initialStep = "flash_launcher",
  state,
  completedExploreIds = [],
  onClose,
  onOpenShortcutSettings,
  onOpenContextSettings,
  onStartTour,
  onExploreAction,
}: {
  open: boolean;
  activeTab: GuideModalTab;
  onTabChange: (tab: GuideModalTab) => void;
  initialStep?: QuickStartStepId;
  state: QuickStartGuideState;
  completedExploreIds?: readonly WorkspaceExploreStepId[];
  onClose: () => void;
  onOpenShortcutSettings: () => void;
  onOpenContextSettings: () => void;
  onStartTour?: () => void;
  onExploreAction?: (stepId: WorkspaceExploreStepId) => void;
}) {
  const { tr } = useI18n();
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
      title={tr("使用指南", "User Guide")}
      aria-describedby=""
      description={open ? (
        <SegmentedCapsule
          role="tablist"
          aria-label={tr("使用指南分区", "User guide sections")}
          className="qs-modal-tabs"
          onKeyDown={(event) => {
            const idx = GUIDE_TAB_ORDER.indexOf(activeTab);
            if (event.key === "ArrowRight") {
              event.preventDefault();
              onTabChange(GUIDE_TAB_ORDER[(idx + 1) % GUIDE_TAB_ORDER.length]!);
            } else if (event.key === "ArrowLeft") {
              event.preventDefault();
              onTabChange(GUIDE_TAB_ORDER[(idx - 1 + GUIDE_TAB_ORDER.length) % GUIDE_TAB_ORDER.length]!);
            }
          }}
        >
          <Button
            role="tab"
            variant="capsule"
            tabIndex={activeTab === "concepts" ? 0 : -1}
            aria-selected={activeTab === "concepts"}
            onClick={() => onTabChange("concepts")}
          >
            {tr("核心概念", "Core Concepts")}
          </Button>
          <Button
            role="tab"
            variant="capsule"
            tabIndex={activeTab === "quickstart" ? 0 : -1}
            aria-selected={activeTab === "quickstart"}
            onClick={() => onTabChange("quickstart")}
          >
            {tr("桌面入口", "Desktop Entry")}
          </Button>
          <Button
            role="tab"
            variant="capsule"
            tabIndex={activeTab === "shortcuts" ? 0 : -1}
            aria-selected={activeTab === "shortcuts"}
            onClick={() => onTabChange("shortcuts")}
          >
            {tr("快捷键", "Hotkeys")}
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
            {activeTab === "concepts" ? (
              onStartTour ? (
                <Button
                  variant="text"
                  size="small"
                  onClick={() => {
                    onClose();
                    onStartTour();
                  }}
                >
                  {tr("在界面上指给我看（30 秒）→", "30s Sidebar Tour →")}
                </Button>
              ) : null
            ) : activeTab === "shortcuts" ? (
              <Button
                variant="text"
                size="small"
                onClick={() => {
                  onClose();
                  onOpenShortcutSettings();
                }}
              >
                {tr("自定义全局快捷键 →", "Customize Global Hotkeys →")}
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
                  {tr("上一项", "Previous")}
                </Button>
                <Button
                  variant="text"
                  size="small"
                  disabled={!hasNext}
                  onClick={() => setSelectedStepId(steps[currentIdx + 1].id)}
                >
                  {tr("下一项", "Next")}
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
            {tr("知道了", "Got it")}
          </Button>
        </div>
      )}
    >
      {open && (
        activeTab === "concepts" ? (
          <CoreConceptsPanel
            completedExploreIds={completedExploreIds}
            liveLauncherCombo={live.launcherCombo}
            onExploreAction={onExploreAction ? (stepId) => {
              onClose();
              onExploreAction(stepId);
            } : undefined}
          />
        ) : activeTab === "quickstart" ? (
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
