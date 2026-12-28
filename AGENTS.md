# agent-delegate 编码 Agent 核心约定

本文件是所有编码 Agent 的全局入口地图。详细设计按需查阅索引文档，严禁猜测跨层边界。

## 1. 权威导航地图（Progressive Disclosure）

- 顶层架构、分层方向与包职责：[`ARCHITECTURE.md`](./ARCHITECTURE.md)
- 领域统一语言与禁用旧词表（命名必查）：[`GLOSSARY.md`](./GLOSSARY.md)
- 系统设计规格、增删功能清单与测试指南：[`docs/README.md`](./docs/README.md)
- 增删 HTTP/WS/MCP/Driver/Web Feature 必读清单：[`docs/development/changing-the-code.md`](./docs/development/changing-the-code.md)
- 架构决策记录（MADR）：[`docs/adr/`](./docs/adr/)

## 2. 工作区分流（详细流程调用 `.agents/skills/dev-worktree/SKILL.md`）

- **写代码/改文档/开分支**：动手前必须运行 `pnpm worktree <type>/<slug>` 在受管 worktree 中开发，**严禁触碰主 clone**。
- **只读分析/全库检索**：先同步远端基线，运行 `pnpm worktree --readonly [--install]`，结论必须注明 `ref + commit SHA`。
- **PR/分支审查**：运行 `pnpm worktree --review <target>`，严格只读，不修改、不提交、不代发评论。
- **交付询问清理**：改动与验证完成后报告 worktree 路径、分支与基线 SHA，并主动询问是否运行 `pnpm worktree --remove <type>/<slug>` 清理。

## 3. 架构与工程不可推断红线（硬门禁兜底）

- **零原生二进制**：Node 环境要求 `>=22.19.0`（使用内置 `node:sqlite` WAL）；严禁引入任何含 `*.node`、`binding.gyp` 或预编译平台二进制的 npm 依赖（如 `knip`、`vitest`、`eslint-plugin-import-x`、`lefthook`、`better-sqlite3`）。
- **单向分层与零兼容壳**：严格遵守 `ARCHITECTURE.md` 与 `.depcruise.cjs` 的单向依赖规则（`daemon`: `transport -> application -> ports -> domain`；`web`: `app -> features -> shared`，跨 Feature 仅可引用 `interface.json` 声明符号）。删除或重命名模块时同一 PR 一次性改完所有调用方与测试，**严禁保留 `export *` 转发壳或双轨兼容垫片**。
- **文件体量与命名**：生产文件目标 ≤500 行、硬上限 **800 行**（含 `.ts/.tsx/.mjs/.css/.rs`）；严禁以里程碑/批次/工单号（`m5-*`、`v4-*`、`fix-b*`、`wave-*`、`step*`）命名任何源码或测试文件；CSS 必须归入 `@layer`，严禁新建 `fix-*.css` 或使用 `!important`。
- **仓库零过程垃圾**：严禁向主仓提交实施计划、修复/验收报告（`*-REPORT.md`、`*-ACCEPTANCE.md`）、测量 JSON、截图（`evidence/`）或构建产物；此类记录一律写入 GitHub Issue / PR 描述或 CI Artifacts。

## 4. 验证命令与交付完成标准（Definition of Done）

- 单包快速迭代：`pnpm --filter @agent-delegate/<pkg> test`
- 提交前必跑快速全检：`pnpm check`（含 lint、typecheck、体量棘轮、依赖边界、卫生、文档、契约与 clean-stderr 单测）
- 跨层或运行时变更必跑：`pnpm check:full`
- **PR 准入**：非生成代码净增建议 ≤400 行（重构与新功能分拆为先后 PR）；测试锚定公共行为契约边界（严禁 `readFileSync` 正则匹配源码/CSS），运行期 `stderr` 零告警，附红→绿执行证据且变异得分不下降；行为变更在同一 PR 同步更新中文文档或新增 MADR；棘轮基线只减不增。
