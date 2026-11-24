# Keyline 开发流程

- 每项后续开发都从目标主分支创建独立的任务分支和 Git worktree，在任务 worktree 内修改和验证。涉及多个仓库时，各仓库使用各自的任务分支和 worktree。
- 提交核对时，提供变更范围、验证结果和对应分支。用户明确确认后，再整理任务分支上的开发提交，将临时提交和修正合并成便于审查的功能提交，然后并入主分支。保留主分支已有历史。
- macOS 构建从本体检出的同级 `Keyline-Hosts` 读取扩展。需要构建本体的任务在同一目录下准备对应的 Hosts 检出。
- 共用的 `~/Applications/Keyline Dev.app` 只从 `dev` worktree 更新。每次更新 `dev` 源码后，在该 worktree 运行 `npm run dev:mac` 构建、安装并核对预览。功能分支按各自的方式调试，保留共用预览给 `dev`。
