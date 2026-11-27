# @keyline/sdk

Keyline 扩展页面通过这个包获取启动参数、写入系统剪贴板、导出文件和保存扩展记录。SDK 可以在任意浏览器框架中使用。

```ts
import { keyline } from "@keyline/sdk";

const launch = await keyline.ready();
console.log(launch.input, launch.layout, launch.surface);

export async function copyResult(result: string) {
  await keyline.clipboard.writeText(result);
}
```

- `ready()` 返回输入、视图布局、来源上下文、首选语言、视图状态、初始外观和当前页面区域。
- `clipboard.writeText()` 需要在扩展清单中声明 `clipboard.writeText` 能力。
- `clipboard.writeImage()` 需要声明 `clipboard.writeImage`。传入 `image/png` 类型的 `Blob`，上限为 64 MiB 和 16,777,216 像素。
- 同时声明 `clipboard.capture` 和 `records` 可在扩展启用期间记录新复制的文本和图片。文本记录为 `{kind:"clipboard.text",text}`，图片记录为 `{kind:"clipboard.image",width,height,bytes}` 并含 `png` 附件。通过 `clipboard.captureStatus()` 读取录制状态，`clipboard.setCaptureEnabled(enabled)` 暂停或恢复。把已有记录复制回系统剪贴板时可传入 `{capture:false}`，避免给本扩展新增记录。
- `records.subscribe(listener)` 在本扩展记录变更时调用监听函数，监听函数可以重新加载 `records.list()`。返回值用来取消订阅。
- `screen.pickColor()` 需要声明 `screen.pickColor`。macOS 打开系统取色器，选取后返回 sRGB HEX，取消返回 `null`。
- `files.save(name, data)` 需要在清单中声明 `files.save`。传入建议文件名和最大 96 MiB 的 `Blob`，由用户通过系统窗口选择保存位置。保存成功返回 `true`，取消返回 `false`，写入失败时抛错。
- `ai.generateText({ system, prompt })` 使用 Keyline 配置的模型生成文本。`ai.getConfigurationKey()` 返回当前模型配置的标识，可用于区分本地缓存。生成时可传入 `configurationKey`，以便在配置变更时重新获取标识。这两个方法都需要声明 `ai.generateText`。
- `navigation.back()` 返回 Keyline 的上一层。页面可通过取消 `Escape` 的默认行为，先关闭自己的浮层。
- `navigation.onCapture(handler)` 在正文中注册状态采集函数。用户从随境面板打开主面板时，Keyline 等待函数返回最多 512 KiB 的 JSON 状态，主面板通过 `ready()` 的 `state` 接收。原始选区继续通过 `context` 传递。该方法返回注销函数。

## 自绘视图

扩展清单的 `tool.entry` 加载正文。把扩展的操作控件放在正文中，并在页面里调用 `ready()` 连接 Keyline。Keyline 提供标题和导航。旧清单中的 `tool.toolbar` 会被忽略，正文仍可打开。

Keyline 的扩展页面默认关闭界面文本选择。输入框、可编辑内容和预格式化内容可以选中。其他需要复制的正文或结果可在容器上加 `data-keyline-selectable`。

## 扩展记录

从 SDK 0.3.0 起，自定义视图可以在扩展清单的 `capabilities` 中声明 `records`，使用 Keyline 管理的扩展私有记录。

```ts
const id = await keyline.records.create({ title: "处理结果" }, [{ key: "output-0", data: imageBlob }]);
const records = await keyline.records.list();
const bytes = await keyline.records.read(id, "output-0");
// 当用户选择删除这条记录时
await keyline.records.delete(id);
```

`create()` 接收最多 512 KiB 的 JSON 元数据和一组 `Blob` 附件。附件键在同一记录内唯一，可使用 1–64 个英文字母、数字、下划线或连字符。每份附件最多 96 MiB。元数据和附件全部写入后才显示记录，成功时返回记录 ID。

`list()` 按创建时间从新到旧返回 `{ id, createdAt, metadata }`，`createdAt` 为毫秒时间戳。`read()` 返回指定附件的二进制数据，`delete()` 删除记录及其附件。

## 本地文件

声明 `files.search` 后，可用 `keyline.localFiles.chooseFolder()` 让用户添加搜索目录。调用 `listFolders()` 读取已授权目录，`search(query)` 在这些目录内匹配文件名，`removeFolder(path)` 撤回对应目录的授权。不会读取其他扩展的搜索目录。

`open(path, mode)` 支持 `open`、`reveal`、`terminal` 和 `editor`。路径必须位于已授权目录内。

## macOS 系统工具

从 SDK 0.8.0 起，Keyline 主面板的扩展正文可以调用对应的系统工具接口。`mole.manage` 仅供 `keyline.mole` 使用，`homebrew.manage` 仅供 `keyline.homebrew` 使用。

- `keyline.mole.status()` 检测 Mole。`preview()` 返回清理预览和本次预览的令牌。`clean({ token })` 使用该令牌请求清理。
- SDK 0.9 新增 `keyline.mole.inspect({ view, path? })` 读取磁盘分析、系统状态和操作历史。`chooseFolder()` 为磁盘分析选择目录。`previewOptimization()` 返回系统优化的 dry run 输出。`open({ tool, mode })` 只接受宿主列出的 Mole 功能和运行模式，用于终端中的交互式预览、选择和确认。
- `keyline.mole.cleanupState()` 读取 Keyline 当前会话内的磁盘清理状态。重新打开插件时可恢复扫描进度、预览、结果或失败信息。过期预览保留内容，清理令牌随有效期失效。
- `taskInventory({ task })` 列出可选应用或安装包。`taskPreview({ task, target? })` 为卸载、安装包清理、产物清理或优化生成预览。持有有效预览令牌时可调用 `taskApply({ token })`，确认由 Keyline 宿主处理。
- `keyline.homebrew.status()` 返回 Homebrew 安装位置及选用的安装。`inventory({ installationId })` 返回已安装项和可更新项的 JSON 文本。`change({ installationId, operation, kind, name })` 请求安装、升级或卸载指定 formula 或 cask。
- 两个工具均通过 `install()` 请求打开安装流程。返回 `{ started: true }` 表示宿主已发起流程，之后可通过 `status()` 重新检测。用户取消时返回 `{ cancelled: true }`。

## 自定义匹配

在扩展清单中声明 `"matcher": "matcher.js"`。匹配脚本调用一次 `registerMatcher`。同一个回调处理主搜索和随境输入，通过 `request.kind` 区分 `"search"` 和 `"context"`，返回最多 20 条命令。没有匹配时返回空数组。

```js
registerMatcher((request) => {
  const input = request.kind === "search" ? request.input.query : request.input.selectedText;
  return input?.trim() === "2 + 2"
    ? [{ id: "sum", title: "4", action: { kind: "copy", text: "4" } }]
    : [];
});
```

命令的 `id` 在同批结果内唯一，可包含 1–64 个英文字母、数字、下划线或连字符。主面板和随境面板用它识别常用动作，同一种动作应保持相同的 `id`。用 `title` 和可选的 `detail` 描述结果，`enterLabel` 可设定主面板的回车提示。宿主显示提供该项的扩展名称。

- `{ kind: "open", layout?, state? }` 打开扩展结果页。`state` 通过 `launch.state` 交给页面。
- `{ kind: "copy", text, record? }` 需要 `clipboard.writeText`。同时声明 `records` 时可以附上记录元数据，成功复制后保存一次。
- `{ kind: "path", path, mode? }` 在已授权的目录中打开或定位文件，需要 `files.search`。

匹配函数在隔离的 Worker 中运行，支持异步返回。第二个参数的 `primaryLanguage` 来自宿主设置。声明 `records` 可调用 `host.records.list()`，声明 `files.search` 可调用 `host.localFiles.search(query)` 或 `listFolders()`。前缀、筛选和结果由扩展定义。

把匹配器依赖一起打包，文件大小上限为 2 MiB。TypeScript 项目可以用 `ExtensionMatcher` 检查回调。清单中的 `search` 可声明独立的手动打开入口，其中 `layout` 控制页面布局，`enterLabel` 提供菜单提示。

主搜索框提供 `SearchContext`，包含文字和可选的图片 `File`。随境菜单提供 `DesktopContext`。宿主能获取当前图片时，`selectedImage` 提供对应的 `File`。用户打开匹配项后，通过 `keyline.ready()` 获取 `launch.input`、`launch.searchContext` 或 `launch.context`。

SDK 会在 `<html>` 设置 `data-keyline-appearance="light"` 或 `"dark"`，并随宿主外观更新。

## 从插件打开 Agent

在清单声明 `agent.open` 后，插件页面可在用户点击时调用 `await keyline.agent.open({ prompt, label, context })`。宿主在主窗口打开可编辑的 Agent 草稿，把 `context`（最多 32 KiB 的 JSON）和真实扩展 ID 作为范围附件带过去，用户发送后 Agent 才开始处理。用 `label` 描述用户所选内容，`context` 可以包含只读命令名和筛选条件或已保存的范围 ID。

声明 `records` 的 Web 扩展命令可通过 `await host.records.list()` 读取本扩展的记录，用 `host.records.link(stableId)` 为结果生成原文链接。点击链接会打开对应的已启用扩展，并在 `keyline.ready()` 的 `state` 中传入 `{ kind: "record", id: stableId }`。请使用业务对象的稳定 ID，并在记录已删除时提示用户。

## 扩展命令

扩展在版本 2 清单中声明可选的 `commands: { version: 1, commands: [...] }`。每项包含 `id`、`label`、`description`、`entry`、`parameters` 和 `sideEffect`。参数采用单层 JSON Schema 对象，支持字符串、整数、数值和布尔值。声明 `required` 和 `additionalProperties: false`。

`entry` 是随扩展打包的独立 JavaScript 文件，将同步函数赋给 `globalThis.keylineCommand`。它接收参数对象，返回 `{ output, artifacts? }`。函数在独立的 QuickJS 环境里运行，序列化后的参数最多 64 KiB，结果最多 512 KiB。文本产物使用 `{ name, mimeType, text }`，支持 JSON、纯文本、CSV 和 Markdown。

扩展页面使用 `await keyline.commands.run(id, arguments)` 调用自己的命令。Agent 可以查询已启用的扩展，并按扩展 ID 加载所需的命令。页面和 Agent 通过同一执行器拿到结果。

`sideEffect: "none"` 适用于计算和本地文本转换。`sideEffect: "clipboard.writeText"` 同时需要已有的 `clipboard.writeText` 能力。函数可在结果中返回 `clipboardText`，宿主展示内容并在用户确认后写入。

使用 `runtime: "web"` 的命令在和扩展页面相同的隔离 WebView 环境中运行。脚本入口可提供异步函数 `keylineCommand(args, host)`，使用 Canvas、Blob 和包内编解码资源。声明 `attachments: ["image"]` 可将命令的字符串参数标记为图片引用。页面调用时传入 `File` 或 `Blob`，Agent 使用当前任务中可见的附件 ID。命令用 `await host.attachments.read(args.image)` 获取文件，可通过 `{ name, mimeType, data: blob }` 返回图片。输入和输出各最多 12 MiB。

声明 `ai.generateText` 的扩展可调用 `host.ai.generateText({ system, prompt, configurationKey? })` 每次运行最多一次。目标语言可读取 `host.primaryLanguage`。系统工具由本体提供已注册的服务，命令用 `service` 指定既有操作。安装、卸载和清理等操作使用 `sideEffect: "system.change"`，沿用服务自身的权限、预览和确认。

现有扩展也会自动进入 Agent 的扩展列表。Agent 可以读取标准匹配结果，或者把输入交给插件页面。需要交互的页面可用 `keyline.ready()` 接收文字和图片。


### 随境输入

在扩展清单的 `contextInputs` 数组声明匹配器和视图需要的字段。可选值为 `application`（应用标识和名称）、`location`（区域和角色）、`window`（窗口标识和标题）、`windowElements`、`target`、`page`、`selectedText`、`selectedImage`、`selectedFiles`（附件描述）和 `pointerColor`。缺省或空数组表示不需要随境数据；已有第三方随境扩展升级时请补上声明并重新导入。搜索入口独立于此设置。

每次随境手势只生成一份快照，各扩展只收到自己声明的字段。取不到的值可能为空。`pointerColor` 是触发点的 sRGB HEX；菜单命令可以设置 `swatch: "#3478F6"` 并复用 `copy` 操作。

`missingPermissions` 列出本次缺少授权的已声明字段。需要屏幕颜色时，匹配器可以返回 `{ kind: "requestContextAccess", input: "pointerColor" }`，由用户点击进入系统授权。
