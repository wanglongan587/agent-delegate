# 采用 Detached HEAD 15 槽位滚动工作树、四作用域审阅与非 Git 文件夹轻量快照

- **Status**: Accepted (refines [ADR 0004](./0004-two-tier-git-worktrees-with-planner-integration-branch.md) & supersedes [ADR 0007](./0007-v4-windows-desktop-unified-workbench.md) §4)
- **Date**: 2026-06-01
<!-- @symbols: ../../packages/daemon/src/application/plans/worktree-snapshot-service.ts#WorktreeSnapshotService,DEFAULT_WORKTREE_MAX_SLOTS -->
<!-- @symbols: ../../packages/daemon/src/application/plans/folder-snapshot-service.ts#FolderSnapshotService -->

## Context

传统具名本地分支 Worktree 在高频并行任务下易触发 Git 同分支检出锁冲突并遗留大量临时分支；此外，非 Git 本地办公文件夹同样需要版本对比与安全回退能力。

## Decision

1. **Detached HEAD + 15 槽位滚动保留**：集成工作树与子任务工作树默认以 Detached HEAD 检出，按 `.worktreeinclude` 同步必要本地未跟踪配置；已完成工作树按 LRU 保留最近 15 个槽位（活跃运行与置顶会话受保护），淘汰前写入 `refs/delegate/snapshots/<id>` 轻量引用以支持恢复。
2. **审阅决策与物理磁盘还原严格解耦**：支持 `all_plan`、`subtask`、`last_turn`、`working_tree` 多作用域查看；计划全宽审阅的「接受 / 拒绝」纯属合入前可逆决策状态机（不删集成树文件），而工作区「还原 / 还原此块」属带 `expectedSha` 冲突校验与反悔快照的真实磁盘写操作。
3. **非 Git 办公目录（`kind: 'folder'`）一等支持**：在 `<stateDir>/folder-snapshots/` 下捕获回合前文件快照并采用去 Git 化领域词表，绝不在用户办公目录伪造隐藏 `.git` 仓库。

## Consequences

- 根除了本地分支污染与审阅/物理还原语义混淆，同时将受控修订体验扩展至普通本地目录。
