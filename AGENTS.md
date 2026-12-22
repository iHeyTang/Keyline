# Keyline 开发流程

- 功能和修复都从本仓库最新的 `dev` 创建 `feat/<任务名>` 分支，在独立的 Git worktree 中开发。跨仓库任务在每个涉及的仓库分别执行。
- 开发完成后直接合入各自的 `dev`，在合并后的版本上构建并测试。记录验证结果。
- 只有用户主动要求合入 `main` 时，才把 `dev` 中已验证的改动压缩为一个提交并入各自的 `main`。保留 `main` 既有历史，再将 `main` 合回 `dev`，使下次压缩从同一基线开始。
- `iHeyTang/Keyline` 已获仓库级授权的新 Issue 自动维护，从公开 `origin/main` 建独立 `feat/issue-<编号>-<标识>` worktree，向 `main` 提单 Issue PR。通过定向回归和 macOS、Windows 必检后按已验证提交合并，回读完成回复后关单，并登记本地 `dev` 回流。正式安装包继续单独发布。
- 共用的 `~/Applications/Keyline Dev.app` 只从 `dev` worktree 更新。每次更新 `dev` 源码后，在该 worktree 运行 `npm run dev:mac` 构建、安装并核对预览。功能分支按各自的方式调试，保留共用预览给 `dev`。
- **本地存盘与兼容迁移纪律**：所有 SQLite 结构变更（加列、表重建、索引变更）与历史数据清洗必须统一注册在 `packages/agent/migrations/registry.ts` 并递增 `LATEST_LOCAL_SCHEMA_VERSION`；禁止在各子 Store 的 `initialize()` 中写 `ALTER TABLE`、表重建或手写 `BEGIN/COMMIT`。子 Store `initialize()` 只负责创建最新结构的表与索引；每次新增迁移必须通过 `packages/agent/migrations.test.mjs` 的老库启动门禁测试。
- **跨端与云端兼容纪律**：HTTP/WS/工作台投影协议遵循加法演进（新字段可选、不删旧字段、忽略未知事件）；客户端与云端交互通过统一能力协商与 `X-Keyline-*` 版本头处理降级/强升；多设备同步实体通过 `sync-compat.ts` 保留未知字段并校验 `minReaderVersion`。
