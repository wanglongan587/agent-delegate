# 采用「集成分支 + 子任务」双层 Git Worktree 自动汇流与双重路径边界校验

- **Status**: Accepted (refined by [ADR 0011](./0011-detached-worktree-slots-and-non-git-folder-snapshots.md))
- **Date**: 2026-03-01
<!-- @symbols: ../../packages/daemon/src/adapters/git-overlay/worktree-manager.ts#WorktreeManager -->
<!-- @symbols: ../../packages/daemon/src/domain/allow-paths/path-policy.ts#checkPathsAgainstAllowPaths -->

对于绑定 Git 仓库的执行计划，放弃 `v1.0.0` 单层散装分支（跑完 N 个任务留 N 个分支由用户手动合并）以及单工作区排队串行修改的做法，改为**双层 Git Worktree 拓扑**：立项时先从基线切出独立的**集成工作树（Integration Worktree）**（若主目录存在未提交改动，支持无损提取脏改动快照作为集成分支起点而不触碰主目录），再从集成分支为每个并行子任务切出独立的**子任务工作树（Subtask Worktree）**；子任务经规划者审查通过后合入集成工作树完成整体联调，最终仅向用户呈现一份干净的总 Diff 一键合回主分支，并自动回收历史临时工作树。

把多分支合流与联调前移到集成工作树内由规划者闭环完成，才能让“并行派多个执行者干活”真正省心而非给用户制造合并地狱；同时，对每个子任务实施**「运行期权限拦截 + 合入前 Git 变更集硬校验」双重 `allow-path` 守卫**，确保即便底层 CLI 内部工具绕过了软拦截，越界文件也绝无可能混入集成分支。
