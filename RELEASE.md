# Keyline 桌面正式发布

## 1. 固定发布提交

在发布 PR 中同步递增桌面端、安装助手和客户端版本。macOS、Windows 两项必检都通过后，压缩合入 `main`，再将 `main` 合回 `dev`。以下命令在 Mac 上的干净、独立检出中执行，且须使用与 CI 一致的 **Node.js 22.x（≥ 22.19.0）**（`release-preflight.mjs` 与 `release-macos.mjs` 会强校验基线，并自动剥离宿主透传的 `npm_config_*` 与 `KEYLINE_*`）。将 `PR` 设为已合并的发布 PR 编号，`NOTES` 设为发行说明文件路径。沿用[构建环境](README.md#环境要求)和[签名配置](installer/README.md#macos)，准备好 GitHub CLI。

若本次改动涉及 `src-tauri/` 或 `installer/` 原生代码，提 PR / 合入 `main` 前先在本地执行一次原生前置门禁（自动完成分层边界校验、本机 Rust 检查与单测、macOS → Windows `x86_64-pc-windows-msvc` 零警告交叉检查及无头回归子集，避免推送后才在 Windows CI 或无头环境被打回；macOS 交叉检查需本机具备 `rustup target add x86_64-pc-windows-msvc`、`brew install llvm` 与 `cargo install cargo-xwin` 以编译 `ring` 的 Windows C 依赖）：

```sh
npm run check:native
# 仅在 src-tauri/ 或 installer/ 有改动时执行：
npm run check:native -- --changed-only --base origin/main
```

```sh
set -eu
git fetch origin main
SHA="$(gh pr view "$PR" --json mergeCommit --jq .mergeCommit.oid)"
test "$SHA" = "$(git rev-parse HEAD)"
test "$SHA" = "$(git rev-parse origin/main)"
test -z "$(git status --porcelain)"
TAG="v$(node -p 'require("./package.json").version')"
ASSETS="$PWD/installer/macos/target"
```

后续步骤都使用这个 40 位 SHA。若主分支在发版期间推进，发布命令会停止，请先核对新增提交和发布范围。

## 2. 并行构建和验收

`main` 上稳定版本号递增时，[主分支 CI](.github/workflows/ci.yml) 会将 Windows 回归分片、类型检查、Rust/安装助手检查与 `windows (release)` 安装包构建并行执行；`windows (release)` 独立完成干净前端与运行时封存、构建 NSIS、在一次性环境验证安装、启动、模拟登录、对话和卸载并上传通过验收的 EXE，`Verify (windows-latest)` 对全部通道统一把关。无需再触发 Windows 构建。

同时在本机执行以下命令。每个版本使用独立、干净的产物目录，避免混入旧版文件。两个 Mac 架构共用一次前端构建和一轮 Node 回归，分别校验运行时、编译本体，再并行签名和公证。脚本从最终 ZIP 验证签名、公证票据、Gatekeeper、隔离安装和替换、Agent 启动及运行时一致性。

```sh
npm ci
npm run release:mac -- --commit "$SHA"
CI_RUN="$(gh run list --workflow ci.yml --event push --branch main --commit "$SHA" --limit 1 --json databaseId --jq '.[0].databaseId // empty')"
test -n "$CI_RUN"
gh run watch "$CI_RUN" --exit-status
npm run release:windows -- --run "$CI_RUN" --commit "$SHA" --assets "$ASSETS"
(cd "$ASSETS" && shasum -a 256 -c SHA256SUMS.txt)
```

确认主分支 macOS 和 Windows 检查都成功。若仅 macOS 失败而 Windows 安装包已在先前 attempt 通过实机验收并上传，直接 `gh run rerun "$CI_RUN" --failed` 重跑失败通道即可，收包与发布脚本会按提交 SHA、安装验收步骤与上传时间窗自动复用该 Windows 产物，无需补跑 `windows_only`。收包脚本核对 Mac 验收记录、Windows 工作流提交及安装验收、归档摘要，再提取 EXE 并生成校验清单。仅当主分支产物不可用且仍能构建同一 SHA 时，才用 `release.yml` 的 `windows_only` 补建。此时只替换收包命令的 `--run`，保留原 `CI_RUN` 供发布核对。

## 3. 创建草稿并发布

完成[实机验收](installer/README.md#正式分发前的实机验收)。只上传以下四个文件。`keyline-macos-verification.json` 和 `keyline-windows-verification.json` 随安装包留在本地供核对，不上传。保留草稿直至直传校验完成。

```sh
gh release create "$TAG" --draft --target "$SHA" --title "Keyline $TAG" --notes-file "$NOTES" \
  "$ASSETS/Keyline-Setup-aarch64-apple-darwin.zip" \
  "$ASSETS/Keyline-Setup-x86_64-apple-darwin.zip" \
  "$ASSETS/Keyline-Setup-x86_64-pc-windows-msvc.exe" \
  "$ASSETS/SHA256SUMS.txt"
DRAFT_ID="$(gh release view "$TAG" --json isDraft,databaseId --jq 'select(.isDraft) | .databaseId')"
test -n "$DRAFT_ID"
```

将 `CLOUD` 设为已配置发布环境的私有 Keyline-Cloud 检出目录。以下命令会**公开正式版**。它先核对双平台 CI、提交、版本和草稿附件，再由本机直传 OSS 并回读。通过后发布 GitHub Latest、核对标签、切换官网并下载四个文件校验。

```sh
cd "$CLOUD"
npm run release:desktop -- --publish "$DRAFT_ID" --ci-run "$CI_RUN" --commit "$SHA" --tag "$TAG" --assets "$ASSETS"
```

最后从[官网下载页](https://keyline.iheytang.com/#download)逐个点击三种安装包，核对文件名和 SHA-256。若 GitHub 已公开而镜像切换失败，使用同一批文件和 `--sync --commit "$SHA" --tag "$TAG" --assets "$ASSETS"` 恢复。仅复核时把 `--sync` 换成 `--verify`。已发布的版本不可换包。
