# Keyline 开发流程

- 功能和修复都从本仓库最新的 `dev` 创建 `feat/<任务名>` 分支，在独立的 Git worktree 中开发。跨仓库任务在每个涉及的仓库分别执行。
- 开发完成后直接合入各自的 `dev`，在合并后的版本上构建并测试。记录验证结果。
- 只有用户主动要求合入 `main` 时，才把 `dev` 中已验证的改动压缩为一个提交并入各自的 `main`。保留 `main` 既有历史，再将 `main` 合回 `dev`，使下次压缩从同一基线开始。
- 共用的 `~/Applications/Keyline Dev.app` 只从 `dev` worktree 更新。每次更新 `dev` 源码后，在该 worktree 运行 `npm run dev:mac` 构建、安装并核对预览。功能分支按各自的方式调试，保留共用预览给 `dev`。
