# @keyline/ui

可选的 Keyline 组件和样式。使用 React 组件时，页面项目需要安装 React 18 或 19。

## 插件设计变量（Design tokens）

自定义页面按用途使用下列 CSS 变量。宿主会把当前版本的 `tokens.css` 提供给每个插件页面。独立预览或兼容旧宿主时，在插件样式入口导入 `@keyline/ui/tokens.css` 即可。公共卡片、列表和按钮样式已包含这些默认值。

| 用途 | 圆角 | 底色 |
| --- | --- | --- |
| 内容卡片、分组容器 | `--keyline-radius-surface` | `--keyline-surface-card` |
| 编辑区、需要突出的一层 | `--keyline-radius-surface` | `--keyline-surface-editor` |
| 菜单和对话框 | `--keyline-radius-overlay` | 使用对应浮层组件的底色 |
| 小控件、胶囊按钮 | `--keyline-radius-control`、`--keyline-radius-pill` | `--keyline-surface-control`；选中态使用 `--keyline-state-selected` |

正文与辅助文字使用 `--keyline-text-primary` 和 `--keyline-text-secondary`。编辑区边线及平铺区域的分隔线使用 `--keyline-surface-border`。表面填色自带透明度，文字、光标及图片仍以自身的颜色绘制。

优先使用已经封装的组件。React 页面可直接使用 `TextField`、`Card`、`Button`、`Popover` 和 `Modal`。原生 HTML 导入 `@keyline/ui/controls.css` 后可使用同一套外观。

| 控件 | 原生 HTML 样式 |
| --- | --- |
| 开关 | React 的 `Switch` 或 `<input type="checkbox" role="switch" class="keyline-switch">` |
| 输入框、带图标的搜索栏 | `keyline-input`，可以放在输入元素或包住输入的标签上 |
| 多行编辑区容器 | `keyline-editor-surface` |
| 弹出面板、系统对话框 | `keyline-popover-surface`、`keyline-dialog-surface` |
| 错误提示、删除操作 | `keyline-error-text`、`keyline-button[data-destructive]` |

文字使用 `--keyline-font-sans` 或 `--keyline-font-mono`；字号从 `--keyline-font-size-micro` 到 `--keyline-font-size-heading`。常规和长文行高分别使用 `--keyline-line-height-body` 和 `--keyline-line-height-reading`。自绘交互使用 `--keyline-state-hover`、`--keyline-state-selected` 和 `--keyline-state-focus`。键盘聚焦时用底色或文字下划线提示位置，输入框保留光标。控件和外层容器都不要添加聚焦描边或环形阴影。选中态和错误提示独立保留。语义色入口为 `--keyline-status-error`、`--keyline-status-destructive`、`--keyline-status-warning`、`--keyline-status-success`、`--keyline-status-info` 和 `--keyline-status-purple`。

控件内边距和间距使用 `--keyline-space-2` 到 `--keyline-space-24` 的间距刻度。字重按 `regular`、`medium`、`semibold`、`bold` 四级取用。带语法叠层的编辑器可用 `--keyline-text-selection` 绘制选区。

公共材质只在 `packages/ui/tokens.css` 调整。显式的 `data-keyline-appearance` 决定明暗外观，单独预览时跟随系统。插件负责布局、内边距和内容专用颜色，例如差异标记、图片画布或二维码留白。

## 引入组件

```tsx
import { Button, ShortcutKeys, Toolbar } from "@keyline/ui";
import "@keyline/ui/styles.css";

export function ResultTools({ onCopy }: { onCopy: () => void }) {
  return (
    <Toolbar aria-label="结果操作">
      <Button variant="capsule" onClick={onCopy}>复制</Button>
      <ShortcutKeys keys={["⌘", "C"]} />
    </Toolbar>
  );
}
```

`ShortcutKeys` 负责显示快捷键。快捷键组合和执行行为由页面定义。

原生页面可以引入 `@keyline/ui/shortcut-keys.css`，把键名放在键帽内，例如 `<kbd class="keyline-keycap">Enter</kbd>`。

## 按钮

`Button` 接受原生按钮属性和 `ref`。默认使用 `capsule`，可按操作的层级选择其他样式。

导航到已有地址时，可以用 `<Button as="a" href={url}>` 保留原生链接语义和相同的按钮外观。

| `variant` | 使用场景 |
| --- | --- |
| `capsule` | 工具栏、底部操作和分段切换 |
| `filled` | 需要明确识别的主操作，例如发送和停止 |
| `text` | 重试、取消等辅助操作 |
| `glass` | 回到底部、导入等需要独立玻璃底的操作 |

`iconOnly` 使用圆形按钮，需通过 `aria-label` 提供名称。默认直径为 28px，实底样式为 30px。可用 `size="small"` 或 `size="large"` 选择 20px 或 34px。

原生 HTML 页面可以引入 `@keyline/ui/button.css`，使用 `<button class="keyline-button" data-variant="capsule" type="button">`。图标按钮使用 `data-icon-only="true"`，尺寸通过 `data-size` 指定。

## 复选框

引入 `@keyline/ui/checkbox.css` 或 `@keyline/ui/styles.css`，在原生复选框上使用 `.keyline-checkbox`。样式跟随 Keyline 的明暗外观，支持原生禁用、半选和焦点状态。

```html
<label><input class="keyline-checkbox" type="checkbox" checked> 只看差异</label>
```

用 `input.indeterminate` 设置半选状态。React 页面可直接给原生 `input` 设置 `className="keyline-checkbox"`。

## 模态框

`Modal` 使用原生 `dialog`，接收标题、说明、正文和 `actions`。通过 `open` 控制开关，按 Esc 会调用 `onCancel`。

`ConfirmModal` 基于 `Modal`，提供独立的实底确认按钮和文字取消按钮。打开时聚焦取消，`busy` 为真时禁用两项操作。页面负责在确认完成后关闭。

```tsx
import { ConfirmModal } from "@keyline/ui";
import "@keyline/ui/modal.css";

<ConfirmModal
  open={open}
  title="保存改动？"
  description="将当前内容写入文档。"
  confirmLabel="保存"
  busy={saving}
  onConfirm={save}
  onCancel={() => setOpen(false)}
/>
```

原生 HTML 页面可以从 `@keyline/ui/modal` 导入 `createModal` 或 `createConfirmModal`。两者都使用 `@keyline/ui/modal.css`。将返回的 `dialog` 插入页面后调用 `showModal()`，通过 `close()` 关闭。

```js
import { createConfirmModal } from "@keyline/ui/modal";
import "@keyline/ui/modal.css";

const { dialog, confirmButton, cancelButton } = createConfirmModal({
  title: "保存改动？",
  confirmLabel: "保存",
  onConfirm: () => {
    saveDraft();
    dialog.close();
  },
});
document.body.append(dialog);
dialog.showModal();
```

异步执行期间可禁用 `confirmButton` 和 `cancelButton`，取消按钮禁用时也会阻止 Esc 关闭。可传入 `content` 添加正文节点。

## 半透明卡片

`Card` 用半透明底色组织内容，透出 Keyline 窗口的玻璃背景。嵌套时内层自动使用更明显的底色。设置 `layer="raised"` 可选用较明显的底色，`layer="base"` 可指定基础底色。

```tsx
import { Card } from "@keyline/ui";
import "@keyline/ui/card.css";

<Card>
  <h2>输入示例</h2>
  <Card>10 mm in cm</Card>
</Card>
```

HTML 页面可直接用 `.keyline-card` 配合 `data-card-layer="raised"` 或 `data-card-layer="base"`。内边距和圆角可通过 `--keyline-card-padding` 与 `--keyline-card-radius` 调整，卡片外观跟随 Keyline 或系统。

## 玻璃胶囊

`ActionCapsule` 为一组并排操作提供与 Keyline 主面板一致的玻璃底。容器和按钮都接受原生属性和 `ref`，按钮支持 `disabled`、`aria-pressed`、`aria-selected` 与 `aria-expanded` 状态。

```tsx
import { ActionCapsule, Button, ShortcutKeys } from "@keyline/ui";
import "@keyline/ui/styles.css";

<ActionCapsule role="group" aria-label="结果操作">
  <Button variant="capsule" onClick={onCopy}>
    复制 <ShortcutKeys keys={["↵"]} aria-hidden />
  </Button>
</ActionCapsule>
```

原生 HTML 项目可引入 `@keyline/ui/capsule.css`。容器使用 `.keyline-action-capsule`，按钮使用 `.keyline-button` 和 `data-variant="capsule"`，原生下拉框使用 `<select class="keyline-select">`。

React 项目可使用 `CapsuleSelect`。它接受原生下拉选择器的属性，额外的 `selectedLabel` 让宽度随当前选项的文字调整。

在设置行和工具栏中可使用 `variant="compact"`，显示带圆形箭头的紧凑选择器。悬停和键盘焦点覆盖整个选择区域。

胶囊会跟随 SDK 同步的外观或系统外观，可通过 `--keyline-capsule-*` 变量定制。位置和快捷键行为由页面定义。

## 滑动分段控件

`SegmentedCapsule` 适合一组只能选中一项的按钮。通过 `aria-pressed` 或选项卡的 `aria-selected` 标记选中项，高亮会跟随移动，并按按钮宽度伸缩。选中状态及其对应的业务行为由页面控制。

```tsx
import { Button, SegmentedCapsule } from "@keyline/ui";
import "@keyline/ui/styles.css";

<SegmentedCapsule aria-label="输出方式">
  {modes.map(({ value, label }) => (
    <Button key={value} variant="capsule" aria-pressed={mode === value} onClick={() => setMode(value)}>
      {label}
    </Button>
  ))}
</SegmentedCapsule>
```

纯 HTML 页面可以引入 `@keyline/ui/segmented-capsule.css`。给容器添加 `.keyline-action-capsule.keyline-segmented-capsule`，以 `data-variant="capsule"` 的共享按钮作直接子元素。调用 `attachSegmentedCapsule(group)` 后更新按钮的 ARIA 状态即可切换高亮，卸载时调用它返回的清理函数。

```ts
import { attachSegmentedCapsule } from "@keyline/ui/segmented-capsule";
import "@keyline/ui/segmented-capsule.css";

const detach = attachSegmentedCapsule(group);
```

## 纵向选择列表

`SelectionList` 适用于侧边栏里的一组选项，可用 `SelectionListGroup` 分组。`SelectionListItem` 接受原生按钮属性，用 `aria-pressed` 标记当前项并直接显示选中背景。列表内支持上下方向键、Home 和 End，并跳过禁用项。

```tsx
import { SelectionList, SelectionListGroup, SelectionListItem } from "@keyline/ui";
import "@keyline/ui/styles.css";

<SelectionList aria-label="处理方式">
  {groups.map(({ label, options }) => (
    <SelectionListGroup key={label} aria-label={label}>
      {options.map(({ value, title }) => (
        <SelectionListItem key={value} aria-pressed={selected === value} onClick={() => setSelected(value)}>
          {title}
        </SelectionListItem>
      ))}
    </SelectionListGroup>
  ))}
</SelectionList>
```

HTML 页面可以引入 `@keyline/ui/selection-list.css`，给列表、分组、按钮分别使用 `.keyline-selection-list`、`.keyline-selection-list-group` 和 `.keyline-selection-list-item`，再调用 `attachSelectionList(list)`（从 `@keyline/ui/selection-list` 导入）。按钮可以放在分组下，也可以直接放在列表下。选中后的操作由页面实现。卸载时调用返回的清理函数。用 `--keyline-selection-list-*` 变量调整尺寸和材质。

## Popover 和菜单

`Popover` 可承载任意内容。通过 `anchor` 提供锚点，`open` 控制开合，`onDismiss` 处理点击外部或 Esc。`placement` 支持 `up`、`down`，`align` 支持 `start`、`end`。宽度、间距和材质可以通过 `--keyline-popover-*` 变量调整。

`Menu` 在 `Popover` 上实现分组选项、方向键导航和焦点恢复。用 `renderAnchor` 接入自己的按钮。两者共用开合动画并遵循系统的减少动态效果偏好。

```tsx
import { Button, Menu } from "@keyline/ui";
import "@keyline/ui/styles.css";

<Menu
  label="结果操作"
  open={open}
  onOpenChange={setOpen}
  placement="up"
  align="end"
  groups={[{ actions: [{ title: "复制", onSelect: onCopy }] }]}
  renderAnchor={(props) => <Button {...props} variant="capsule">操作</Button>}
/>
```

## Tooltip

`Tooltip` 在鼠标悬停或键盘聚焦时显示简短说明，按 Esc 可收起。通过 `renderAnchor` 把描述关联到可聚焦的元素。默认优先显示在触发元素下方，可用 `placement="up"` 改为优先显示在上方。空间不足时会尝试在另一侧显示。

悬停触发延迟通过 `delay` 控制：
- `"default"`（默认，380ms）：纯图标操作按钮；从一个已打开的提示连续滑向相邻图标时实时衔接。
- `"instant"`（0ms）：说明图标（`i`）、色块等以悬停阅读为主的触发器。
- `"slow"`（550ms）：已有文字标签的按钮或引用胶囊的补充说明。
- 也可传入毫秒数字自定义延迟。

```tsx
import { Button, Tooltip } from "@keyline/ui";
import "@keyline/ui/styles.css";

<Tooltip
  content="从系统重新读取当前文件。"
  renderAnchor={(props) => <Button {...props} onClick={onRefresh}>刷新</Button>}
/>
```

原生 HTML 页面可使用同一套样式和交互。给说明设置唯一的 ID，再用 `aria-describedby` 将它与触发元素关联。

```html
<span class="keyline-tooltip-anchor" data-placement="down">
  <button type="button" aria-describedby="refresh-tip">刷新</button>
  <span id="refresh-tip" class="keyline-tooltip" role="tooltip">从系统重新读取当前文件。</span>
</span>
```

```js
import "@keyline/ui/tooltip.css";
import { attachTooltip } from "@keyline/ui/tooltip";

const anchor = document.querySelector(".keyline-tooltip-anchor");
const detach = attachTooltip(anchor);
```

移除触发元素时调用 `detach()`。
