# Keyline

一个原生桌面启动器原型，基于 Tauri 2、React 和 TypeScript。安装后从菜单栏或系统托盘退出。

1. macOS 双击 **Command**，Windows 按 **Ctrl + Shift + Space**。在「设置 → 快捷键」点「编辑」，可以选择预设或录入自己的组合键。
2. 输入应用名、英文名或首字母。用 **↑ / ↓** 选择，用 **Enter** 打开。
3. 按 **Esc** 关闭面板，并把键盘焦点交还给唤出前的应用或窗口。

点击窗口外会暂时隐藏面板。再次唤出时会回到刚才的搜索结果或扩展页面。

macOS 的双击手势需要辅助功能或输入监控权限。监听就绪前，「快捷键」页会显示当前可用的备用组合键。

应用列表在每次进程启动时读取。macOS 会读取用户和系统的 Applications 目录中的应用。Windows 会读取当前用户及所有用户的开始菜单快捷方式，并通过 Windows 自带的 Get-StartApps 补充注册应用。搜索在本机完成。

## 窗口外观

macOS 26 及以上使用 AppKit 的 `NSGlassEffectView` 提供原生 Liquid Glass 背景，React 界面保持透明，随系统明暗模式变化。更早的 macOS 使用 `NSVisualEffectView`。玻璃层和内容层使用同一圆角裁剪。主面板的原生阴影模糊半径为 30 pt、不透明度为 16%，透明边距用于容纳柔和的扩散。Windows 使用相同布局和系统明暗配色。主面板和随境面板支持开关动效，遵循系统的减少动态效果设置。

拖动主面板上方或底部的空白区域可以移动，拖动右下角可以调整大小。Keyline 会记住主窗口的位置和大小。

## 导入扩展

在「管理 → 扩展与数据」选择包含 `keyline-extension.json` 的扩展包目录。计算与换算、剪贴板历史、图片工作台、JSON 查看器、本地文件、二维码、笔记和翻译在同级独立项目中，分别运行 `npm run build` 后导入 `dist/`。

Keyline 扩展可在清单的 `icon` 字段填入包根目录里的 PNG 文件名，例如 `"icon": "icon.png"`。请把图片一起放进构建产物。支持最大 512×512 像素、512 KiB 的静态 PNG。图标用于主面板、随境操作和扩展管理，省略时使用默认图标。只修改图标的扩展可重新导入同一 ID，原有启用状态会保留。

### 自绘扩展

使用 `schemaVersion: 2`，在清单里填写 `"tool": { "type": "custom", "entry": "index.html", "toolbar": "toolbar.html" }`。Keyline 渲染标题栏的返回按钮、标题和随境面板中的「在主面板打开」。扩展以 `entry` 渲染正文，以可选的 `toolbar` 渲染右侧操作区。工具栏按内容尺寸布局，主面板标题栏的空白可用于拖动窗口。

把 HTML、外部脚本、样式和本地资源放进同一个 `dist/` 目录，通过「导入扩展」安装。同 ID 可重新导入更新。正文和工具栏各自在隔离框架中加载扩展包内资源。两者通过 `keyline.messages` 交换 JSON 数据，例如点击工具栏按钮后在正文切换视图。文件选择器放在实际接收点击的页面中。

`packages/sdk` 提供 `@keyline/sdk`，包括启动输入、随境上下文、正文和工具区通信、返回以及剪贴板写入。插件声明 `clipboard.writeText` 后，可调用 `await keyline.clipboard.writeText(text)`。`packages/ui` 提供可选的 `@keyline/ui` React 组件和样式。两份包都可用 `npm pack` 打包后安装到独立项目。

### Raycast 兼容扩展

导入时会读取 `package.json` 中扩展或命令的 `icon`，并从 `assets/` 加载受支持的 PNG。命令图标优先，其次是扩展图标。

1. 在「管理 → 扩展与数据」点 **导入扩展**。选中可信的源码目录，目录根部需要有 Raycast 格式的 `package.json` 和 `src`。
2. 选择 [UUID Generator 样例](examples/uuid-generator)，搜索 **Generate UUIDs**，按 **Enter** 生成并复制一个 UUID。可以点「参数」一次生成多个 UUID。
3. 搜索 **View History**，按 **Enter** 查看历史。历史页支持搜索 UUID，**↑ / ↓** 选择、**Enter** 复制当前记录，通知显示在面板内。
4. 点右下角「操作」，可以复制全部记录、删除选中记录或清空历史。清空前会显示扩展原有的确认对话框。删除快捷键是 **Ctrl + X**，清空快捷键是 **Ctrl + Shift + X**。
5. **Esc** 从历史页返回命令搜索。重新打开或重启 Keyline，会加载已经保存的历史。

样例来自 [Raycast 扩展仓库的固定提交](https://github.com/raycast/extensions/tree/38a52f4dfdd577222780d4071a9648b07f07f178/extensions/uuid-generator)。可用 `npm run test:compat` 验证未修改的生成及历史视图源码、剪贴板返回值、跨进程历史、删除、清空确认和无效参数。

扩展导入后，源码快照位于 Keyline 应用数据目录的 `raycast-extensions/`，历史位于 `raycast-storage/uuid-generator.json` 的 `uuidHistory`。macOS 的应用数据目录是 `~/Library/Application Support/dev.keyline.launcher/`，Windows 是 `%APPDATA%\dev.keyline.launcher\`。

这一版支持声明了当前平台的 `no-view` 命令和基本 `List` 类型的 `view` 命令。支持文本参数、清单中的默认偏好、`Clipboard.copy`、`LocalStorage`、`showHUD`、基础 Toast，以及 `List.Item` 的文字、日期附件、`ActionPanel`、`Action`、`Action.CopyToClipboard` 和 `confirmAlert`。内置了样例所需的 React 和 npm 依赖。

视图会话使用同一个 React renderer 执行扩展组件与 hooks。查看、复制和删除在同一个扩展进程内完成，宿主检查版本后保存数据，返回搜索或关闭面板时回收进程。当前兼容范围以本地列表和记录操作为主，其他视图组件及实时更新、远程异步数据和自定义搜索尚待适配。导入请使用信任的源码。运行子进程和 Node 权限限制无法替代系统沙箱。

## 扩展管理

从主面板底部的「Keyline」菜单，或菜单栏、系统托盘，打开「扩展管理」。在独立窗口的左栏选择扩展，右侧可以查看存储内容、启用或停用扩展、删除指定键或清空数据。窗口也提供导入和卸载。卸载后还可以在这里查看和删除已有数据。

## 随境面板

在文字、文档、文件或链接上长按鼠标右键。随境面板的可见左上角对齐鼠标指针，靠近屏幕边缘时会调整位置以完整显示。面板显示与来源应用、指针所在区域和选区对应的操作。可以在「管理 → 随境面板」查看手势状态和关闭手势。macOS 的系统权限在同一页打开。选区需要应用通过 macOS 辅助功能或 Windows UI Automation 提供。

主面板和随境面板共用计分规则与本机偏好。同类输入匹配到同一组动作时，两处的成功选择会累积到一起。随境面板还会参考来源应用，主面板在同等匹配程度的结果间应用偏好。主动选择的权重高于直接回车，开始选择后到达的候选会追加到各自分组的末尾。本机只保存用于排序的场景和命令标识、权重及时间。

扩展可以在 `package.json` 的单个命令下添加 `keylineContext`。例如，一个接收所选文本的命令可以声明：

```json
{
  "name": "process-text",
  "title": "处理所选文字",
  "mode": "no-view",
  "arguments": [{ "name": "text", "type": "text", "required": true }],
  "keylineContext": {
    "regions": ["text", "document"],
    "selectionArgument": "text"
  }
}
```

`appIds`、`regions` 和 `roles` 可以限定应用 ID、区域或系统控件角色。macOS 应用 ID 使用 bundle ID，例如 `com.apple.Safari`。Windows 使用可执行文件名，例如 `notepad.exe`。同一字段内任一值匹配即可，声明的字段需同时匹配。区域值包括 `text`、`document`、`image`、`file`、`link` 和 `app`。`targetKinds` 可以限定指针下的对象类型，`windowTitleContains` 可以按窗口标题的片段匹配。`requiresSelection` 可以要求存在文字选区。`selectionArgument` 把选中文字传给已声明的文本参数。只有声明 `selectionArgument` 或 `includeSelection: true` 的命令会收到 `launchContext.selectedText`。这些是 Keyline 的清单字段。

`selectionContains` 可以按所选文字匹配命令。例如 `["https://", "http://"]` 表示选区包含任一字符串时显示该操作。匹配忽略大小写，并在 Keyline 宿主内完成。

随境面板和扩展共用一份 `DesktopContext`。它包含来源应用（`appId`、`appName`）、区域和角色（`region`、`role`）、所选文字（`selectedText`），以及可选的 `window`、`target` 和 `page`。窗口包含标题、可用的窗口标识，以及有限的辅助功能元素摘要。目标包含类型、角色、可用名称和链接。网页包含浏览器通过辅助功能公开的标题或 URL。实际字段由应用和系统提供，缺失时可按未知处理。导入的 Raycast 扩展可用 `includeContext: true` 请求把窗口、目标和网页字段带入 `launchContext`，选中文字沿用原有的单独声明。

## AI 翻译

导入独立的翻译扩展 `Keyline-Translation/dist/`。

在「设置 → AI 服务」选择 OpenAI、Anthropic、Google、DeepSeek 或自定义 OpenAI 兼容服务，填写默认模型和服务要求的 API 密钥。密钥保存在 macOS 钥匙串或 Windows 凭据管理器。模型调用由 [Vercel AI SDK](https://ai-sdk.dev/docs/foundations/providers-and-models) 的厂商适配器执行。

主语言默认是简体中文，可以在「AI 服务」里修改。在主面板打开「翻译」，左栏自动识别原文语言，右上角可切换目标语言。点「翻译」后在右栏看结果，切换目标语言会重新翻译上一次提交的原文。把外语贴到主面板搜索框，打开出现的「翻译」扩展即可自动翻译预填的文字。随境面板的「翻译所选文字」使用默认目标语言，两处都可以复制译文。语言识别在本机完成，执行翻译时才把原文交给所选服务。

「翻译记录」可重新打开过往原文和译文。每次翻译成功都会新增记录，包括直接复用缓存时。使用「重新翻译」会请求 AI 服务，再更新缓存。缓存和记录都保存在本机。

## Agent

在主面板按 **Tab** 或点击搜索框右侧的「Agent」可直接打开对话。搜索框里的文字或图片会带入同一份草稿。随境面板也可以交接选中的内容。「Keyline → Agent」可直接打开对话。点「发送」后才写入对话记录，生成过程中可以停止。

Agent 与其他 AI 功能共用「AI 服务」里的连接和系统凭据。在「Agent 设置」可以指定模型，留空时使用「AI 服务」里的默认模型。使用 DeepSeek 服务时，也可以在「Agent 设置」管理联网搜索。Agent 在本机保存对话、附件和产物，重启后可以继续原对话，已中断的任务会保留完成部分。

Agent 使用一条持续对话。当前任务保留本轮对话和工具结果，历史优先使用近期原文，较早的任务可按预算使用检查点。长期记忆保存用户已经确定、未来仍适用的偏好和约定。

点输入框下方的「重新开始」会在对话流里插入带时间的分隔线，之前的消息和产物仍可向上翻看。之后的回复以分隔线之后的内容为上下文，已保存的长期记忆继续适用。需要接着做以前的事时，可以直接请 Agent 查找历史消息或文件。

文字回复完成后，Agent 会用同一配置模型做一次有时限的记忆整理。从本轮用户原话和紧邻对话辨别新约定、临时例外和更正，再校验范围、版本和引用后写入。适用范围分全局、主题、项目和任务，由用户的约定决定。Agent 右上角「记忆」可以查看分组并忘记，也可在对话里直接请求更改。更新或忘记后，使用旧值的历史会退出后续模型上下文。

启用新版 JSON 查看器后，Agent 可以调用原有解析逻辑整理 JSON，并把生成的文件留在对话里。已有安装可通过「扩展管理」重新导入新版 JSON 查看器构建目录。

Agent 每轮可直接使用扩展查询、附件读取、记忆检索和查看。开启联网后，搜索和网页读取也可直接使用。需要使用扩展时，Agent 可以先查询已启用的扩展，再按 ID 加载其中一个扩展的命令。用户要求列出所有可用工具时，Agent 提供按扩展分组的完整目录文件。

扩展页面和 Agent 共用 Keyline 的扩展命令。扩展在 schema 2 清单中声明 `commands`，页面通过 `keyline.commands.run` 执行。Agent 也能复用选定扩展的匹配结果，或把输入交给需要交互的插件页面。协议见 [Keyline SDK](packages/sdk/README.md#扩展命令)。

## JSON 查看器

导入后搜索「JSON 查看器」，或把 JSON 对象或数组粘贴到主面板搜索框。查看器默认显示格式化结果，底栏可以切换到原始输入、树形查看、压缩、序列化或展开嵌套 JSON 字符串。输入出错时会显示可恢复的预览，并可跳到原文对应位置。查看和转换均在本机完成。

## 剪贴板历史

导入 `Keyline-Clipboard/dist/` 后，扩展启用期间默认在后台记录新复制的文字和图片。打开「剪贴板历史」可以搜索、预览、复制和删除本机记录。暂停后仍可使用已保存的内容，暂停状态会保留到下次启动。

## 二维码

导入 `Keyline-QR-Code/dist/`，打开「二维码」。输入文字或网址生成二维码并保存 PNG，或切到「识别」选择图片或粘贴截图，复制识别出的文字。生成和识别均在本机完成。

## 项目结构

| 目录 | 职责 |
| --- | --- |
| `src/app/` | WebView 入口和窗口事件 |
| `src/panels/` | 主面板和随境面板的布局、导航与命令呈现 |
| `src/settings/` | 应用设置、扩展管理和数据查看 |
| `src/shared/` | 共享焦点样式、面板样式、搜索和语言偏好 |
| `src/extensions/` | 扩展约定、注册和宿主能力接口 |
| `src/extensions/raycast/` | 导入的 Raycast 扩展在界面中的视图和会话 |
| `src-tauri/src/`、`runtime/` | 原生宿主、系统能力和 Node 服务 |

Keyline 扩展用一份 `keyline-extension.json` 声明可用入口、能力和匹配脚本。宿主管理启用状态、权限、凭据和通用存储。扩展负责匹配规则、业务和结果页。

扩展视图的标题栏由 Keyline 绘制左侧的返回按钮和标题。工具视图可在右侧提供页面操作、选择器或状态，正文使用各自的布局。

扩展用 `matcher` 注册一个回调，接收主面板的 `SearchContext` 或随境面板的 `DesktopContext`。Keyline 并行调度和取消过期查询，呈现命令标题、提供者和回车动作。随境结果页打开到主面板时，宿主移交同一份输入和页面捕获的状态。接口见 [Keyline SDK](packages/sdk/README.md)。

运行 `node examples/text-count/build.mjs`，导入 [文字统计示例](examples/text-count) 的 `dist/`，即可在主面板输入 `stats hello` 查看统计。选中文字时可以在随境打开同一个结果页，填备注并保存，然后用右上角按钮移交到主面板。

## 开发与构建

Keyline 本体的 Node 服务由 Rust 在首次请求时启动，在应用退出时回收。Raycast 兼容命令使用同一份 Node 可执行文件，按扩展启动独立进程。`no-view` 命令执行完成后回收进程，`view` 命令在视图打开期间保留进程。Keyline 自绘扩展在系统 WebView 的隔离框架中运行。

需要 Node.js 22（22.19 或更新）和 Rust 1.97。macOS 需要 Xcode Command Line Tools。Windows 需要 Microsoft C++ Build Tools 的 “Desktop development with C++” 工作负载和 Edge WebView2 Runtime。参见 [Tauri 环境要求](https://v2.tauri.app/start/prerequisites/)。准备构建时需要 `curl` 和 `tar`，用来下载和校验各架构的官方 Node.js 运行时。应用包自带该运行时。

`npm run test:agent` 使用本机模拟模型端点验证 Agent 的流式回复、取消、工具和上下文预算。

```sh
npm ci
npm run tauri -- dev
```

### macOS 原生调试

涉及随境面板、系统快捷键或选区读取时，在 `dev` 分支的 worktree 构建固定签名的开发版：

```sh
npm run dev:mac
```

命令会增量构建、用本机钥匙串的 Apple Development 身份签名，并重启 `~/Applications/Keyline Dev.app`。首次在「系统设置 → 隐私与安全性 → 辅助功能」添加并启用这份开发包。后续修改代码后重跑同一条命令，新包通过旧包的签名要求校验后才会替换。开发版独立保存扩展、数据和 AI 密钥。运行日志在 `src-tauri/target/keyline-dev.log`。

每次更新 `dev` 后，运行该命令同步共用预览。构建会核对 `dev` 源码，并将源码版本和 Agent 运行时校验值写入签名包。用 `npm run dev:mac -- --check` 可单独核对已安装开发版。

本机有多个 Apple Development 身份时，初次构建可通过 `KEYLINE_DEV_SIGNING_IDENTITY` 指定证书名称或指纹。只更新开发包时，运行 `npm run dev:mac -- --no-open`。需要前端热更新时，仍可运行 `npm run tauri -- dev`。

开发版启动时也支持用 `--import-extension <目录>` 导入本地扩展目录。可重复指定多个目录，使用与文件夹选择器相同的注册逻辑。

### 打包

生成当前 Mac 架构的一次性测试包：

```sh
APPLE_SIGNING_IDENTITY=- npm run tauri -- build --bundles app
```

生成适用 Apple Silicon 和 Intel 的通用 .app：

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
APPLE_SIGNING_IDENTITY=- npm run tauri -- build --target universal-apple-darwin --bundles app
```

在 Windows 上生成 NSIS 安装包：

```powershell
npm run tauri -- build --bundles nsis
```

安装包在 `src-tauri/target` 的 release/bundle 目录中。如快捷键已被另一个程序占用，仍可从菜单栏或系统托盘打开面板。

#### 可选的随应用分发扩展

Hosts 是独立安装的 macOS 扩展。在扩展管理中导入 `Keyline-Hosts` 的 `dist/` 可以安装或更新，已有方案由相同的扩展 ID 继续访问。Keyline 的 macOS 安装包提供签名的系统写入助手。查阅系统 hosts 和编辑方案无需授权，首次应用要在「系统设置 → 通用 → 登录项与扩展」授权助手。写入和恢复均需通过 Keyline 的原生对话框确认。停用或卸载插件会注销助手。助手保存在上一次成功应用前的文件备份，供恢复操作使用。原生授权与写入需在已签名的 app 中验证，正式分发包需使用 Developer ID 签名并通过 Apple 公证。

其他扩展可从独立项目构建后放进同一安装包。以下命令在 Keyline 项目根目录运行，各扩展的 `dist/` 需先按各自项目的说明构建。

```sh
npm run stage:extensions -- \
  ../Keyline-Calculator/dist ../Keyline-Clipboard/dist \
  ../Keyline-Image-Studio/dist ../Keyline-JSON-Viewer/dist \
  ../Keyline-Local-Files/dist ../Keyline-QR-Code/dist \
  ../Keyline-Note/dist ../Keyline-Translation/dist

npm run tauri -- build --bundles app --config src-tauri/tauri.bundled-extensions.conf.json
```

Windows 构建使用同一份配置，把 `--bundles app` 换为 `--bundles nsis`。只有加入这份配置才会把暂存的扩展目录复制进应用资源。应用首次看到资源中的新 ID 时，通过和手动导入相同的清单校验与隔离机制安装。

用户已经安装的同 ID 扩展会保留原版本和数据。安装记录独立保留，因此停用或卸载随应用提供的扩展后，应用重启时会尊重该操作。各选定扩展有声明的能力，例如剪贴板采集，并与通过扩展管理器手动安装后的行为一致。可以改用「导入扩展」单独安装或更新这些项目。

## 手工验收

| 场景 | 预期 |
| --- | --- |
| 从文本编辑器按唤出快捷键并立即打字 | 面板打开，第一段输入出现在搜索框 |
| 在「设置 → 快捷键」点「编辑」，录入组合键并保存 | 新快捷键可以唤出面板 |
| 搜索或打开扩展后点击窗口外，再用快捷键唤出 | 回到刚才的搜索结果或扩展页面 |
| 拖动窗口并调整大小，隐藏后再次唤出 | 面板保留调整后的位置和大小 |
| 搜索一个已安装的应用，用上下键选择，再按 Enter | 打开选中的应用，面板隐藏 |
| 从文本编辑器唤出并搜索，按 Esc 后继续输入 | 面板关闭，文本输入回到原来的窗口 |
| 用中文输入法在面板输入 | 第一次 Enter 提交候选词，再按 Enter 执行选中的结果 |
