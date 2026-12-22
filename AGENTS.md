# agent-delegate 开发约定

本文件对在本仓库工作的编码 agent（pi、Claude Code 等）生效，是本仓库工作区管理、查阅前同步与只读审查的唯一权威规则。开始任务前先读完本文件。

## 任务分流总览

| 任务场景 | 入口方式 | 落点与原则 |
|---|---|---|
| 修改代码/文档、新增文件、提交或开分支 | `pnpm worktree <type>/<slug>` | 基于最新 `<baseRemote>/main` 建独立开发 worktree，默认安装依赖；全流程在该 worktree 内完成 |
| 只读：单文件/少量文件查阅、关键词检索 | 先 `git fetch <baseRemote> main`，再 `git show` / `git grep` | 不切分支、不动主目录，直接读取 `<baseRemote>/main` |
| 只读：全库搜索、架构分析（默认主干） | `pnpm worktree --readonly [--install]` | 主目录为干净且可 `--ff-only` 快进的 `main` 时直接快进并在主目录读取；否则不动主目录，使用受管常驻镜像 `ad-worktrees/_readonly-main` |
| 只读：PR / 远端分支 / 本地分支 / tag / commit 审核 | 轻量看 diff 用 `git diff`/`git show`；完整浏览用 `pnpm worktree --review <target> [--install]` | 临时 detached worktree `ad-worktrees/review-*`，默认跳过安装，严格只读，审完可 `--remove` 清理 |
| 明确分析本地未提交改动或指定本地分支 | 直接读取目标工作区 | 在结论中明确区分本地改动与 `<baseRemote>/main` 基线 |

**基线 remote 解析**：存在 `upstream` 时优先选 `upstream`（适配 fork + upstream 拓扑），否则回退 `origin`。所有只读命令仅执行 `fetch`，绝不 `push`；建树命令也只 `fetch` 并检查同名分支冲突，不自动推送修改 fork 的 `main`。

## 修改类任务的 worktree 规则

- **必须先建 worktree**：凡是需要修改仓库文件、新增代码、创建提交或开分支的任务，**动手前**先基于最新 `<baseRemote>/main` 建立独立 worktree；之后所有读写、构建、测试和 git 操作都在该 worktree 内执行（使用绝对路径，或每条命令先 `cd <worktree>`）。
- **不动主 clone**：主 clone 可能停在其它开发分支并有未提交改动（例如 `feat/ui-refactor`）；保持主 clone 原样，不为建树切换分支、reset、clean 或 stash。
- **建树命令**（任意目录可执行，脚本自动定位主仓库）：
  ```bash
  pnpm worktree <type>/<slug>
  # 等价：node scripts/worktree.mjs <type>/<slug>
  ```
  - `type`：`feat` | `fix` | `refactor` | `perf` | `docs` | `test` | `chore` | `build` | `ci`
  - `slug`：小写英文/数字，用 `-` 连接（例如 `feat/worktree-flow`）
  - 脚本自动拉取 `<baseRemote>/main`，检查本地及 `<baseRemote>` / `origin` 同名分支冲突，在 `<仓库上级目录>/ad-worktrees/<type>-<slug>` 创建分支并运行 `pnpm install --frozen-lockfile`，随后输出 worktree 绝对路径、分支名和基线 SHA。
  - 脚本失败（拉取失败、分支或目录冲突、安装失败）时如实汇报，不绕过脚本在脏目录中修改。
- **防嵌套**：当前所在目录已处于本仓库的开发 linked worktree（`git rev-parse --git-dir` 与 `--git-common-dir` 不同，且非 `_readonly-main` / `review-*` 只读镜像）时，不再嵌套建新开发 worktree，直接在当前开发 worktree 工作；若当前位于 `_readonly-main` 或 `review-*` 只读目录，则可正常调用 `pnpm worktree <type>/<slug>` 开启新开发 worktree（切勿在只读目录内修改代码）。
- **交付与主动询问清理**：完成任务后报告 worktree 路径、分支名与基线 SHA；交付结果（改动完成、测试结束、无后续待办）时，必须附问：“是否清理这个 worktree（<路径>，分支 <分支名>）？”
  - 用户同意：运行 `pnpm worktree --remove <type>/<slug>`。脚本会核验受管路径、分支匹配与工作区干净，并按四层判定分支是否已合入 `<baseRemote>/main`（常规合并/快进 → Rebase/Cherry-pick → 纯 Git Squash Merge → 冲突解决型 GitHub Squash Merge 的可选 `gh` PR 校验，确认本地无 PR 外额外提交）。
  - 脚本拒绝时如实说明原因并保留现场，不用 `--force` 或手动 `rm` / `branch -D` 绕过。
  - 用户不同意时保留 worktree，并告知路径与分支。

## 只读查阅与代码审核规则（查阅前同步）

即使是回答问题、调研架构或 Code Review，查阅代码和文档前都必须先确认所读版本，不得把停在开发分支或脏状态的主目录当作最新主干。

1. **同步频次**：
   - 每个会话首次查阅仓库代码或文档前拉取一次最新目标 ref；
   - 收到 PR 新 push 更新，或需要按最新代码重新判断时，再次拉取并核对 SHA；
   - 用户明确指定历史 tag 或 commit SHA 时，严格保持该指定版本，不升新。
2. **默认主干读取（`--readonly`）**：
   - 单文件或少量文件查阅：先 `git fetch <baseRemote> main`，再使用 `git show <baseRemote>/main:<path>` 或 `git grep <pattern> <baseRemote>/main`。
   - 全库搜索或跨文件架构分析：运行 `pnpm worktree --readonly`（需要跑构建、类型检查或测试时加 `--install`）。
     - 若主目录恰好停在干净且可 `--ff-only` 快进的 `main`，脚本直接快进主目录并返回主目录路径（零额外 worktree）；
     - 若主目录不在 `main`、工作区有未提交改动或本地 `main` 已分叉，脚本保持主目录不动，并在 `ad-worktrees/_readonly-main` 创建或更新受管 detached 只读镜像。
   - `--readonly` 与 `--review` 允许在主 clone 或任意 linked worktree 中执行。
3. **PR / 分支 / tag / commit 审核（`--review`）**：
   - 轻量 diff 核查可直接用 `git diff` / `git show`；需要跨文件浏览、全文搜索或运行检查时执行：
     ```bash
     pnpm worktree --review <target> [--install]
     ```
   - `<target>` 支持 GitHub PR（`#123`、`pr/123`、`pr:123`、PR URL）、显式远端分支（`<remote>/<branch>`）、分支名（优先对齐 `<baseRemote>` 远端最新，远端不存在时回退 `local:<branch>`）、tag 与 commit SHA。
   - 默认跳过 `pnpm install`（按需加 `--install`）；PR 有新 push 时重跑同一命令即可原地更新干净的 `review-pr-<N>` 目录。
   - 审查只读边界：**Code Review 仅向用户输出审查结论，不修改代码、不提交、不推送，也不擅自代发 PR 评论。**
4. **保留本地工作**：不为查阅或审查执行 `reset`、`clean`、自动 `stash` 或强切分支；读取目录前核对实际 `HEAD` 与目标 commit。
5. **版本交代义务**：所有只读分析与审查结论必须注明依据的 `ref` 和 `commit SHA`。拉取失败时，必须明示失败原因与当前可用本地版本，并将结论明确标为**“基于本地快照”**，不得表述为最新代码。
6. **只读/审查 worktree 清理**：
   - 临时 `review-*` 审查结束后，主动询问用户是否运行 `pnpm worktree --remove review-<...>` 清理；
   - `_readonly-main` 作为常驻只读镜像默认保留复用；用户要求时可运行 `pnpm worktree --remove _readonly-main` 安全移除。

完成标准：目标 ref 已拉取且实际读取内容对应已确认的 commit SHA（拉取失败时已明确标注本地快照），结论中附带 `ref + commit SHA`，且本地工作区未被破坏。

## 常用命令与 Skill 发现

- 列出所有 worktree 及角色分类：`pnpm worktree --list`（标出 `[main-clone]` / `[readonly-mirror]` / `[review]` / `[dev]` / `[other]`）
- 安装依赖：`pnpm install --frozen-lockfile`
- 构建：`pnpm -r build`
- 类型检查：`pnpm -r typecheck`
- 测试：`pnpm -r test`（worktree 脚本单测：`pnpm run test:worktree`）
- Skill 入口：项目技能位于 `.agents/skills/`，并通过 Git 符号链接 `.claude/skills -> ../.agents/skills` 供 Claude Code 等工具自动发现。若 Windows 环境因 `core.symlinks=false` 将 `.claude/skills` 检出为普通文本文件，可在启用 Windows 开发者模式（或管理员终端）后依次执行 `git config core.symlinks true` 与 `git checkout -- .claude/skills` 恢复符号链接。
- 其它工程约束（纯 TypeScript pnpm monorepo、零 node-gyp、零原生二进制插件等）见 `README.md`、`SPEC.md`、`GLOSSARY.md` 与 `docs/adr/`。
