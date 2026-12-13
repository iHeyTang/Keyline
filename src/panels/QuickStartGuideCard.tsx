import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, Modal, SegmentedCapsule } from "../../packages/ui/index.js";
import {
  computeQuickStartProgress,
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
}

function useLiveShortcuts(active: boolean, isMac: boolean): LiveShortcutInfo {
  const [live, setLive] = useState<LiveShortcutInfo>(() => ({
    launcherCombo: isMac ? { prefix: "双击", keys: ["⌘"] } : { keys: ["Ctrl", "Shift", "空格"] },
    screenshotTokens: isMac ? ["⇧", "⌥", "A"] : ["Ctrl", "Shift", "A"],
    clipboardTokens: null,
    pttKeyCap: isMac ? "右 ⌥" : null,
    contextEnabled: true,
    contextReady: true,
  }));

  useEffect(() => {
    if (!active || !isTauri()) return;
    let mounted = true;
    void Promise.all([
      invoke<{ binding: LauncherBinding }>("launcher_shortcut_settings").catch(() => null),
      invoke<{ enabled: boolean; accelerator: string }>("screenshot_shortcut_settings").catch(() => null),
      invoke<{ enabled: boolean; key: string; supported: boolean }>("ptt_shortcut_settings").catch(() => null),
      invoke<{ enabled: boolean; accessibility: boolean; inputMonitoring: boolean }>("context_permission_status").catch(() => null),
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
  inactiveLabel,
}: {
  combo?: KeyComboDisplay | null;
  sequence?: boolean;
  inactiveLabel?: string;
}) {
  if (!combo || combo.keys.length === 0) {
    return inactiveLabel ? <span className="qs-key-muted">{inactiveLabel}</span> : null;
  }
  const ariaLabel = [combo.prefix, combo.keys.join(" + ")].filter(Boolean).join(" ");
  return (
    <span className="qs-key-group" data-sequence={sequence || undefined} aria-label={ariaLabel}>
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
    <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m3.2 8.4 3.1 3.1 6.5-6.8" />
    </svg>
  );
}

function StepIcon({ kind }: { kind: QuickStartStepId }) {
  if (kind === "flash_launcher") {
    return (
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M11.2 2.5 4.8 11h4.9l-1 6.5L15.2 9h-4.9l.9-6.5Z" />
      </svg>
    );
  }
  if (kind === "screenshot_ask") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.5 5.2V3.8A1.3 1.3 0 0 1 3.8 2.5h1.4M10.8 2.5h1.4a1.3 1.3 0 0 1 1.3 1.3v1.4M13.5 10.8v1.4a1.3 1.3 0 0 1-1.3 1.3h-1.4M5.2 13.5H3.8a1.3 1.3 0 0 1-1.3-1.3v-1.4" />
        <rect x="5.2" y="5.2" width="5.6" height="5.6" rx="1" />
      </svg>
    );
  }
  if (kind === "context_menu") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3.2 2.6 7 13.2l1.7-3.7 3.7-1.7L3.2 2.6Z" />
        <path d="m9.8 9.8 3 3" />
      </svg>
    );
  }
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.6 12.8 10.4 3.2" />
      <path d="M2.8 5.5 1.4 8l1.4 2.5M13.2 5.5 14.6 8l-1.4 2.5" />
    </svg>
  );
}

interface PillarSpec {
  id: QuickStartStepId;
  title: string;
  summary: string;
  combo: KeyComboDisplay;
  sequence?: boolean;
  actionLabel: string;
  onAction: () => void;
}

function QuickStartContent({
  state,
  live,
  isMac,
  onToggleStep,
  onMarkStepDone,
  onOpenComposer,
  onOpenContextSettings,
}: {
  state: QuickStartGuideState;
  live: LiveShortcutInfo;
  isMac: boolean;
  onToggleStep: (stepId: QuickStartStepId) => void;
  onMarkStepDone: (stepId: QuickStartStepId) => void;
  onOpenComposer: () => void;
  onOpenContextSettings: () => void;
}) {
  const caps = usePlatformCapabilities();
  const mod = isMac ? "⌘" : "Ctrl";
  const progress = useMemo(() => computeQuickStartProgress(state), [state]);
  const launcherDone = state.completedIds.includes("flash_launcher");

  const secondaryPillars = useMemo<PillarSpec[]>(() => [
    {
      id: "screenshot_ask",
      title: "框选截屏",
      summary: caps.screenshotOverlay
        ? "识字翻译、批注打码，或钉在屏幕"
        : "截图粘贴即可识字、翻译或排查",
      combo: {
        keys: caps.screenshotOverlay
          ? (live.screenshotTokens ?? (isMac ? ["⇧", "⌥", "A"] : ["Ctrl", "Shift", "A"]))
          : [mod, "V"],
      },
      actionLabel: caps.screenshotOverlay ? "试试" : "打开",
      onAction: () => {
        onMarkStepDone("screenshot_ask");
        if (isTauri()) {
          void invoke(caps.screenshotOverlay ? "trigger_screenshot_capture" : "trigger_launcher_open").catch(() => {});
        }
      },
    },
    {
      id: "context_menu",
      title: "右键随境",
      summary: live.contextReady
        ? "选中文字或文件，就地翻译与派活"
        : "开启辅助功能后，随选随处理",
      combo: { prefix: "长按", keys: ["右键"] },
      actionLabel: live.contextReady ? "设置" : "去授权",
      onAction: () => {
        onOpenContextSettings();
      },
    },
    {
      id: "composer_syntax",
      title: "对话指令",
      summary: "调指令、引文件网页，或唤起技能",
      combo: { keys: ["/", "@", "$"] },
      sequence: true,
      actionLabel: "去对话",
      onAction: () => {
        onMarkStepDone("composer_syntax");
        onOpenComposer();
      },
    },
  ], [caps.screenshotOverlay, isMac, live.contextReady, live.screenshotTokens, mod, onMarkStepDone, onOpenComposer, onOpenContextSettings]);

  const handleTryLauncher = () => {
    onMarkStepDone("flash_launcher");
    if (isTauri()) {
      void invoke("trigger_launcher_open").catch(() => {});
    }
  };

  return (
    <div className="qs-start-body">
      {/* #1 Core Focus — Unmistakable Primary Entry */}
      <section className="qs-hero" data-done={launcherDone || undefined} aria-label="核心入口：浮窗闪派">
        <div className="qs-hero-lead">
          <div className="qs-hero-icon" aria-hidden="true">
            <StepIcon kind="flash_launcher" />
          </div>
          <div className="qs-hero-copy">
            <div className="qs-hero-meta">
              <span className="qs-hero-eyebrow">最常用 · 核心入口</span>
              {launcherDone && (
                <button
                  type="button"
                  className="qs-done-pill"
                  data-done="true"
                  aria-pressed={true}
                  aria-label="取消标记「浮窗闪派」"
                  onClick={() => onToggleStep("flash_launcher")}
                >
                  <CheckMark />
                  <span>已体验</span>
                </button>
              )}
            </div>
            <div className="qs-hero-title-row">
              <h3 className="qs-hero-title">浮窗闪派</h3>
              <KeyCombo combo={live.launcherCombo} />
            </div>
            <p className="qs-hero-desc">
              桌面任意位置一键呼出 — 搜应用与文件、本地速算，或随时给伙伴派活。
            </p>
          </div>
        </div>

        <div className="qs-hero-cta">
          <Button
            variant={launcherDone ? "capsule" : "filled"}
            size="small"
            onClick={handleTryLauncher}
          >
            {launcherDone ? "再试一次" : "立即试试"}
          </Button>
        </div>
      </section>

      {/* Secondary 3 Everyday Tricks */}
      <div className="qs-section-bar">
        <span className="qs-section-label">顺手三招</span>
        <span className="qs-section-progress" aria-label={`已体验 ${progress.done} / ${progress.total}`}>
          {progress.allDone ? "全部已掌握" : `已体验 ${progress.done} / ${progress.total}`}
        </span>
      </div>

      <div className="qs-pillars">
        {secondaryPillars.map((pillar) => {
          const done = state.completedIds.includes(pillar.id);
          return (
            <article key={pillar.id} className="qs-pillar" data-done={done || undefined}>
              <div className="qs-pillar-top">
                <span className="qs-pillar-icon" aria-hidden="true">
                  <StepIcon kind={pillar.id} />
                </span>
                <button
                  type="button"
                  className="qs-pillar-check"
                  data-done={done || undefined}
                  aria-pressed={done}
                  aria-label={done ? `取消标记「${pillar.title}」` : `标记「${pillar.title}」已体验`}
                  onClick={() => onToggleStep(pillar.id)}
                >
                  {done && <CheckMark />}
                </button>
              </div>

              <div className="qs-pillar-copy">
                <h4 className="qs-pillar-title">{pillar.title}</h4>
                <p className="qs-pillar-desc">{pillar.summary}</p>
              </div>

              <div className="qs-pillar-foot">
                <KeyCombo combo={pillar.combo} sequence={pillar.sequence} />
                <button type="button" className="qs-pillar-action" onClick={pillar.onAction}>
                  <span>{pillar.actionLabel}</span>
                  <span aria-hidden="true">›</span>
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}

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

export function QuickStartGuideCard({
  state,
  onToggleStep,
  onMarkStepDone,
  onDismiss,
  onOpenShortcuts,
  onOpenComposer,
  onOpenContextSettings,
}: {
  state: QuickStartGuideState;
  onToggleStep: (stepId: QuickStartStepId) => void;
  onMarkStepDone: (stepId: QuickStartStepId) => void;
  onDismiss: () => void;
  onOpenShortcuts: () => void;
  onOpenComposer: () => void;
  onOpenContextSettings: () => void;
}) {
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || navigator.platform.toLowerCase().includes("mac");
  const live = useLiveShortcuts(true, isMac);

  return (
    <div className="qs-inline-card" role="region" aria-label="快速上手指南">
      <div className="qs-inline-head">
        <span className="qs-inline-title">快速上手</span>
        <div className="qs-inline-actions">
          <Button variant="text" size="small" onClick={onOpenShortcuts}>
            全部快捷键
          </Button>
          <Button variant="text" size="small" onClick={onDismiss}>
            收起
          </Button>
        </div>
      </div>

      <QuickStartContent
        state={state}
        live={live}
        isMac={isMac}
        onToggleStep={onToggleStep}
        onMarkStepDone={onMarkStepDone}
        onOpenComposer={onOpenComposer}
        onOpenContextSettings={onOpenContextSettings}
      />
    </div>
  );
}

export function QuickStartGuideModal({
  open,
  activeTab,
  onTabChange,
  state,
  onClose,
  onToggleStep,
  onMarkStepDone,
  onOpenShortcutSettings,
  onOpenComposer,
  onOpenContextSettings,
}: {
  open: boolean;
  activeTab: GuideModalTab;
  onTabChange: (tab: GuideModalTab) => void;
  state: QuickStartGuideState;
  onClose: () => void;
  onToggleStep: (stepId: QuickStartStepId) => void;
  onMarkStepDone: (stepId: QuickStartStepId) => void;
  onOpenShortcutSettings: () => void;
  onOpenComposer: () => void;
  onOpenContextSettings: () => void;
}) {
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || navigator.platform.toLowerCase().includes("mac");
  const mod = isMac ? "⌘" : "Ctrl";
  const live = useLiveShortcuts(open, isMac);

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
              <span className="qs-modal-foot-hint">
                随时按 <KeyCombo combo={{ keys: [mod, "/"] }} /> 唤出本指南
              </span>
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
          <QuickStartContent
            state={state}
            live={live}
            isMac={isMac}
            onToggleStep={onToggleStep}
            onMarkStepDone={onMarkStepDone}
            onOpenComposer={() => {
              onClose();
              onOpenComposer();
            }}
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
