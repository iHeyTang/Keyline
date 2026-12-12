import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import {
  formatAcceleratorTokens,
  formatLauncherBindingTokens,
  formatPttKeyLabel,
} from "../shared/quick-start-guide";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import "./quick-start.css";

type LauncherBinding = { kind: "doubleCommand" } | { kind: "chord"; accelerator: string };

interface LiveShortcutInfo {
  launcherTokens: string[];
  screenshotTokens: string[] | null;
  clipboardTokens: string[] | null;
  pttLabel: string | null;
  contextEnabled: boolean;
  contextHoldMs: number;
}

function KeyCapGroup({ keys }: { keys: readonly string[] }) {
  return (
    <span className="qs-kbd-group" aria-label={keys.join(" + ")}>
      {keys.map((key, idx) => (
        <kbd key={`${key}-${idx}`} className="qs-kbd">
          {key}
        </kbd>
      ))}
    </span>
  );
}

export function ShortcutCheatsheetModal({
  open,
  onClose,
  onOpenShortcutSettings,
  onOpenQuickStart,
}: {
  open: boolean;
  onClose: () => void;
  onOpenShortcutSettings: () => void;
  onOpenQuickStart: () => void;
}) {
  const caps = usePlatformCapabilities();
  const isMac = caps.platform === "macos" || navigator.platform.toLowerCase().includes("mac");
  const mod = isMac ? "⌘" : "Ctrl";

  const [live, setLive] = useState<LiveShortcutInfo>(() => ({
    launcherTokens: isMac ? ["双击 ⌘"] : ["Ctrl", "Shift", "空格"],
    screenshotTokens: isMac ? ["⇧", "⌥", "A"] : ["Ctrl", "Shift", "A"],
    clipboardTokens: null,
    pttLabel: isMac ? "按住 右 ⌥ Option" : null,
    contextEnabled: true,
    contextHoldMs: 200,
  }));

  useEffect(() => {
    if (!open || !isTauri()) return;
    let active = true;
    void Promise.all([
      invoke<{ binding: LauncherBinding }>("launcher_shortcut_settings").catch(() => null),
      invoke<{ enabled: boolean; accelerator: string }>("screenshot_shortcut_settings").catch(() => null),
      invoke<{ enabled: boolean; key: string; supported: boolean }>("ptt_shortcut_settings").catch(() => null),
      invoke<{ enabled: boolean; holdDurationMs: number }>("context_permission_status").catch(() => null),
      invoke<{ enabled: boolean; accelerator: string }>("clipboard_shortcut_settings").catch(() => null),
    ]).then(([launcher, shot, ptt, ctx, clip]) => {
      if (!active) return;
      setLive({
        launcherTokens: formatLauncherBindingTokens(launcher?.binding, isMac),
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
        pttLabel:
          ptt && ptt.supported && ptt.enabled
            ? `按住 ${formatPttKeyLabel(ptt.key)}`
            : null,
        contextEnabled: ctx ? ctx.enabled : true,
        contextHoldMs: ctx?.holdDurationMs ?? 200,
      });
    });
    return () => {
      active = false;
    };
  }, [isMac, open]);

  return (
    <Modal
      open={open}
      title="快捷键与玩法速查"
      description="所有全局热键均实时同步自你的当前设置，随时按快捷键直达常用入口。"
      className="qs-cheatsheet-modal"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      actions={(
        <div className="qs-cheatsheet-foot">
          <div className="qs-cheatsheet-foot-left">
            <Button
              variant="text"
              size="small"
              onClick={() => {
                onClose();
                onOpenQuickStart();
              }}
            >
              3 分钟上手指南
            </Button>
            <Button
              variant="text"
              size="small"
              onClick={() => {
                onClose();
                onOpenShortcutSettings();
              }}
            >
              自定义快捷键 →
            </Button>
          </div>
          <Button variant="filled" size="small" onClick={onClose}>
            知道了
          </Button>
        </div>
      )}
    >
      <div className="qs-cheatsheet-grid">
        <section className="qs-cheatsheet-section" aria-label="全局入口">
          <h3 className="qs-cheatsheet-section-title">全局入口（桌面任意位置可用）</h3>
          <div className="qs-cheatsheet-list">
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">浮窗闪派</div>
                <div className="qs-cheatsheet-row-hint">搜应用/文件、速算换算、随时快问或派任务</div>
              </div>
              <KeyCapGroup keys={live.launcherTokens} />
            </div>

            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">右键随境面板</div>
                <div className="qs-cheatsheet-row-hint">
                  {live.contextEnabled
                    ? `选中文字/文件/图片后长按右键约 ${live.contextHoldMs}ms`
                    : "当前已关闭，可在「设置 → 闪派」开启"}
                </div>
              </div>
              <KeyCapGroup keys={live.contextEnabled ? ["长按右键"] : ["已停用"]} />
            </div>

            {caps.screenshotOverlay && (
              <div className="qs-cheatsheet-row">
                <div className="qs-cheatsheet-row-copy">
                  <div className="qs-cheatsheet-row-label">框选截屏闪派</div>
                  <div className="qs-cheatsheet-row-hint">截屏识字、翻译、轻量批注打码或屏幕贴图</div>
                </div>
                <KeyCapGroup keys={live.screenshotTokens ?? ["已停用"]} />
              </div>
            )}

            {live.clipboardTokens && (
              <div className="qs-cheatsheet-row">
                <div className="qs-cheatsheet-row-copy">
                  <div className="qs-cheatsheet-row-label">剪贴板历史</div>
                  <div className="qs-cheatsheet-row-hint">快速搜索、置顶并一键粘贴回原窗口</div>
                </div>
                <KeyCapGroup keys={live.clipboardTokens} />
              </div>
            )}

            {isMac && (
              <div className="qs-cheatsheet-row">
                <div className="qs-cheatsheet-row-copy">
                  <div className="qs-cheatsheet-row-label">全局语音快说</div>
                  <div className="qs-cheatsheet-row-hint">按住说话，松手自动转文字派给伙伴</div>
                </div>
                <KeyCapGroup keys={[live.pttLabel ?? "未开启"]} />
              </div>
            )}
          </div>
        </section>

        <section className="qs-cheatsheet-section" aria-label="工作台导航">
          <h3 className="qs-cheatsheet-section-title">工作台导航</h3>
          <div className="qs-cheatsheet-list">
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">全局搜索与命令面板</div>
                <div className="qs-cheatsheet-row-hint">搜任务、对话、记忆、项目 Wiki 与所有操作</div>
              </div>
              <KeyCapGroup keys={[mod, "K"]} />
            </div>
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">切换到任务工作台</div>
                <div className="qs-cheatsheet-row-hint">待我处理、推进中任务、项目与自动化</div>
              </div>
              <KeyCapGroup keys={[mod, "1"]} />
            </div>
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">切换到伙伴对话</div>
                <div className="qs-cheatsheet-row-hint">与伙伴一对一沟通或配置能力</div>
              </div>
              <KeyCapGroup keys={[mod, "2"]} />
            </div>
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">切换到工具与快捷指令</div>
                <div className="qs-cheatsheet-row-hint">0-Token 本地微工具与常用 `/` 指令</div>
              </div>
              <KeyCapGroup keys={[mod, "3"]} />
            </div>
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">切换组织 / 打开设置 / 本速查卡</div>
              </div>
              <KeyCapGroup keys={[`${mod}⇧O`, `${mod},`, `${mod}/`]} />
            </div>
          </div>
        </section>

        <section className="qs-cheatsheet-section" aria-label="对话输入妙用">
          <h3 className="qs-cheatsheet-section-title">对话输入框语法</h3>
          <div className="qs-cheatsheet-list">
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">调用快捷指令与内置模式</div>
                <div className="qs-cheatsheet-row-hint">如 `/plan` 规划、`/review` 审查、`/summarize` 总结</div>
              </div>
              <KeyCapGroup keys={["/"]} />
            </div>
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">精准挂载上下文</div>
                <div className="qs-cheatsheet-row-hint">引用工作区文件、伙伴、已打开网页 `@tab` 与剪贴板</div>
              </div>
              <KeyCapGroup keys={["@"]} />
            </div>
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">显式指定技能执行</div>
                <div className="qs-cheatsheet-row-hint">直接按名称唤起已启用的 SKILL 方法论</div>
              </div>
              <KeyCapGroup keys={["$"]} />
            </div>
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">发送消息 / 换行</div>
              </div>
              <KeyCapGroup keys={["↵", "⇧↵"]} />
            </div>
          </div>
        </section>

        <section className="qs-cheatsheet-section" aria-label="浏览器与独立窗">
          <h3 className="qs-cheatsheet-section-title">内置浏览器与小工具</h3>
          <div className="qs-cheatsheet-list">
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">后退 / 前进 / 刷新网页</div>
                <div className="qs-cheatsheet-row-hint">内置浏览器中按任务自动隔离标签页</div>
              </div>
              <KeyCapGroup keys={[`${mod}[`, `${mod}]`, `${mod}R`]} />
            </div>
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">截屏批注 / 打码 / 贴图</div>
                <div className="qs-cheatsheet-row-hint">截屏选区后按 R 红框、A 箭头、M 马赛克、P 钉在屏幕</div>
              </div>
              <KeyCapGroup keys={["R", "A", "M", "P"]} />
            </div>
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">轮切独立置顶小窗</div>
                <div className="qs-cheatsheet-row-hint">在多个微工具或屏幕贴图小窗间快速切换</div>
              </div>
              <KeyCapGroup keys={[mod, "`"]} />
            </div>
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">桌宠一键投喂</div>
                <div className="qs-cheatsheet-row-hint">把任意文件、图片或文字直接拖到桌面宠物上处理</div>
              </div>
              <KeyCapGroup keys={["拖拽"]} />
            </div>
            <div className="qs-cheatsheet-row">
              <div className="qs-cheatsheet-row-copy">
                <div className="qs-cheatsheet-row-label">关闭浮层 / 取消截屏</div>
              </div>
              <KeyCapGroup keys={["Esc"]} />
            </div>
          </div>
        </section>
      </div>
    </Modal>
  );
}
