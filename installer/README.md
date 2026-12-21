# Keyline 安装引导

安装助手和工作台共用 Mallow 图标。两端用 `scripts/installer-ui.mjs` 生成离线页面，安装指令只通过平台桥传递，页面不读取文件或执行命令。原生宿主确认完成后才显示「打开 Keyline」，首次启动继续使用本体的组织和伙伴引导。

## 本地验证

| 平台 | 命令 | 覆盖范围 |
| --- | --- | --- |
| 通用 | `node --test scripts/installer.test.mjs` | 校验离线页面、资源、脚本策略与构建配置。装有 makensis 时用空载荷验证安装钩子。 |
| Mac | `npm run installer:mac -- --check --target=universal-apple-darwin` | 编译两种架构，验证临时应用目录中的复制、替换和取消。使用注入的签名校验器。 |
| Mac | `bash installer/macos/test-window.sh` | 在图形会话中加载实际的 AppKit 和 WKWebView 窗口，验证页面和系统按钮、事件、锁定和错误恢复。 |
| Windows | `npm run installer:windows -- --check` | 生成内联页面并检查引导程序，默认目标 x86_64-pc-windows-msvc。支持已安装该 Rust target 的 Mac 交叉检查。 |
| Windows | `cargo test --locked --manifest-path installer/windows/Cargo.toml` | 检查目录、静默参数、进度、进程退出及不完整安装。在 Windows 上另测系统调用。 |

这些检查不触发正式签名或分发。日常 `npm run dev:mac` 继续只更新 Keyline Dev。

## macOS

分发入口是 `Keyline-Setup-<目标架构>.zip`。解压打开 `Install Keyline.app`，将左侧图标拖入「应用程序」，也可点击或按回车。沉浸式标题栏和窗口按钮由 AppKit 提供。安装先校验内嵌应用和已有目标的 Developer ID、团队与应用标识，再复制到同卷的私有临时目录，复核副本并原子替换。现有应用须退出，覆盖前要确认。无权写入公共目录时可以改装到当前用户的 Applications 文件夹。不会改写 Application Support。

首次下载选 Setup ZIP。发布时对 Apple Silicon 和 Intel 分别构建。Tauri 先生成未签名的本体。发行脚本单独给内嵌 Node 加上 V8 需要的 JIT 权限，再签本体并用临时数据目录验证 Agent 能返回会话快照。本体通过公证后嵌入助手的 `Contents/Helpers/Keyline.app`，助手再单独签名、公证、装订票据并通过 Gatekeeper 校验。

仅在正式分发时执行以下命令。使用 Never Forget 团队 HXTY9H2826 的 Developer ID Application，配置 `APPLE_SIGNING_IDENTITY`、`APPLE_TEAM_ID` 和钥匙串中的 `APPLE_NOTARY_PROFILE`，或沿用 CI 的 `APPLE_ID` 与 `APPLE_PASSWORD`。可通过 `KEYLINE_SIGNING_KEYCHAIN` 指定签名钥匙串。对 Intel 将目标换为 `x86_64-apple-darwin`。

```sh
target=aarch64-apple-darwin
npm run tauri -- build --ci --no-sign --target "$target" --bundles app
npm run installer:mac -- --sign-app --target="$target"
npm run installer:mac -- --target="$target"
```

默认读取 `src-tauri/target/<target>/release/bundle/macos/Keyline.app`，也支持 `CARGO_TARGET_DIR` 或 `--app=<已有本体路径>`。后两条命令分别提交本体和助手给 Apple 公证。助手拒绝临时签名、开发签名或其他团队的本体。

## Windows

`npm run tauri -- build --target x86_64-pc-windows-msvc --bundles nsis` 会先编译安装引导，并通过 `tauri.windows.conf.json` 把引导嵌入原安装 EXE。引导不随工作台常驻。已有安装、带参数的维护和静默安装走原始 NSIS 路径。WebView2 缺失或窗口初始化失败时退回原向导，沿用 Tauri 的 WebView2 安装流程。

首次安装默认写入当前用户的 LocalAppData 下的 Keyline 目录。可以选本地固定磁盘的全新或空的 Keyline 目录，选择父目录时自动补上 Keyline。当前预检给最长的运行时资源留出路径长度，安装目录上限为 128 个 UTF-16 单元，至少预留 200 MiB。桌面快捷方式可选，开始菜单入口单独保留。

助手先校验父进程和目标位置，再把写盘交给原安装器的静默子进程。NSIS 统一处理文件、协议注册和卸载信息，界面按实际落盘阶段显示进度。写盘前可以取消。进入不可中断阶段后关闭和取消会锁定，避免强杀留下不完整的文件。子进程成功退出且主程序、Node、运行时入口及卸载器齐全后才能打开。

## 正式分发前的实机验收

官网通过 [最新正式版](https://github.com/iHeyTang/Keyline/releases/latest) 的固定文件名下载。后续版本必须保留 `Keyline-Setup-aarch64-apple-darwin.zip`、`Keyline-Setup-x86_64-apple-darwin.zip` 和 `Keyline-Setup-x86_64-pc-windows-msvc.exe`。先将三份文件上传同一版本的草稿并核对摘要，再将其设为 Latest。手动运行 Release 的 `windows_only` 模式时，从工作流产物取出 EXE，上传解压后的原文件。

- Mac 验证从下载目录启动公证后的助手、复制、已有版本替换、普通用户目录回退和首次启动。
- Windows 验证干净用户、WebView2 缺失回退、中文和空格路径、快捷方式、不同缩放比例、深链、更新与卸载。交叉检查无法覆盖真实系统安装行为。
