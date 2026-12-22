---
name: dev-worktree
description: agent-delegate 仓库的 worktree 分流、查阅前同步与只读审查工作流。在 agent-delegate 执行以下任一任务时使用：(1) 修改文件/写代码/提交/开分支（pnpm worktree <type>/<slug>）；(2) 只读代码分析/全库搜索/架构调研（git show/grep 或 pnpm worktree --readonly）；(3) PR/分支/tag/commit 代码审核（pnpm worktree --review <target>）；(4) 列出或安全清理 worktree（--list / --remove）。
---

# dev-worktree

完整规则与安全约束以根目录 [`AGENTS.md`](../../../AGENTS.md) 为唯一权威；本 skill 提供执行分流与检查点。

## 1. 按任务类型分流

1. **修改文件 / 写代码 / 提交 / 开分支**：
   - 先建独立开发 worktree（当前已是本仓库开发 linked worktree 时不嵌套创建，直接原地工作；若当前位于 `_readonly-main` 或 `review-*` 只读目录，可正常调用本命令新开开发 worktree，切勿在只读目录修改代码；不动主 clone）：
     ```bash
     pnpm worktree <type>/<slug>
     ```
     `type`：`feat` | `fix` | `refactor` | `perf` | `docs` | `test` | `chore` | `build` | `ci`；`slug`：小写英文/数字用 `-` 连接。
   - 后续所有读写、构建、测试与 git 操作均在输出的新 worktree 绝对路径内完成。
2. **只读查阅 / 全库搜索 / 架构分析（默认主干）**：
   - 会话首次查阅前拉取 `<baseRemote>/main`（优先 `upstream`，否则 `origin`）。
   - 单文件/少量文件：fetch 后用 `git show <baseRemote>/main:<path>` 或 `git grep`。
   - 全库搜索/跨文件分析：运行 `pnpm worktree --readonly`（需要构建/测试时加 `--install`）。主目录为干净可快进 `main` 时直接快进主目录读取（零新 worktree）；否则不动主目录，读取受管镜像 `ad-worktrees/_readonly-main`。
3. **PR / 分支 / tag / commit 代码审核**：
   - 轻量 diff 用 `git diff`/`git show`；需完整浏览或跑检查用：
     ```bash
     pnpm worktree --review <target> [--install]
     ```
     支持 `#123`、`pr/123`、`pr:123`、PR URL、`<remote>/<branch>`、分支名、tag、commit SHA。PR 有新 push 或需按最新代码重判时重跑同一命令原地更新；历史 tag/commit 保持原版本不升新。
   - **审查红线**：仅输出审查结论给用户，不修改代码、不提交、不推送，不擅自代发 PR 评论。
4. **显式分析本地未提交改动或指定本地分支**：
   - 直接读目标工作区，并在结论中区分本地改动与 `<baseRemote>/main` 基线。

## 2. 必须核对的检查点

- **零破坏**：不为查阅或审查执行 `reset`、`clean`、自动 `stash` 或强切分支；脚本失败时如实汇报，不绕过安全检查。
- **版本交代**：所有只读分析与审查结论必须注明依据的 `ref` 与 `commit SHA`；拉取失败时说明原因与可用本地版本，并将结论标为“基于本地快照”。
- **交付与清理**：
  - 开发任务结束：报告 worktree 路径、分支名、基线 SHA，并主动询问是否运行 `pnpm worktree --remove <type>/<slug>` 清理（支持常规合并、Rebase/Cherry-pick、Squash 与可选 `gh` PR 校验；脚本拒绝时如实说明并保留现场）。
  - 临时 `review-*` 审查结束：主动询问是否运行 `pnpm worktree --remove review-<...>` 清理（`_readonly-main` 默认保留复用，按需也可 `--remove _readonly-main`）。
  - 查看全部 worktree 及角色：`pnpm worktree --list`。
