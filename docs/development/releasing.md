# 桌面端打包、合入与发布指南

本文档定义 `agent-delegate` 的主干合入准入、Tauri 2 Windows 便携桌面安装包构建校验与发布前真机核验流程。

---

## 1. 分支保护与 `ci-ok` 合入准入

1. **受管 Worktree 与 Small CLs 纪律**：
   - 所有变更均在 `pnpm worktree <type>/<slug>` 创建的独立分支上开发，禁止直接向 `main` 推送提交。
   - `tooling/checks/check-pr-size.mjs` 在 PR 阶段自动统计非生成代码改动量（排除 `pnpm-lock.yaml` 与 `tooling/checks/*baseline*.json`）：净变动 `> 400` 行输出拆分预警，`> 1,500` 行除非带有维护者显式审批的 `large-change-approved` 标签否则直接阻断。
2. **唯一必过聚合门禁 `ci-ok`**：
   - `.github/workflows/ci.yml` 并行执行 `pr-size-gate`、`linux`（Ubuntu 24.04：零 `.node` 扫描、`pnpm check`、全量单测、Wave 1/2 E2E、隔离 `$RUNNER_TEMP` Playwright 浏览器韧性冒烟）与 `windows`（`windows-latest`：零 `.node` 扫描、`pnpm check`、Tauri `cargo check`、便携运行时纯净打包断言、跨平台 Wave 1/2 E2E 与韧性回归），最终汇聚为唯一状态检查 **`ci-ok`**，通过后采用 Squash Merge 合入并执行 `pnpm worktree --remove <type>/<slug>` 清理工作树。

---

## 2. Tauri 2 Windows 桌面端构建与便携运行时纯净校验

`packages/desktop` 采用 Tauri 2（Edge WebView2 + Rust 轻量宿主外壳）托管便携版 Node.js 22+ 运行时、编译后 `@agent-delegate/daemon` 与 `@agent-delegate/web` 静态资源：

```bash
# 1. 构建全工作区生产产物（仅输出至各包 dist/，不含任何测试代码）
pnpm -r build

# 2. 校验 Tauri 清单、图标梯队与 Rust 外壳编译
node packages/desktop/scripts/verify-desktop-manifest.mjs
cargo check --manifest-path packages/desktop/src-tauri/Cargo.toml

# 3. 组装便携 Node 运行时并执行纯净度硬断言
node packages/desktop/scripts/bundle-portable-node.mjs

# 4. 构建 Windows 原生桌面安装包（NSIS / MSI）
pnpm desktop:build
```

**运行时纯净度硬红线**（由 `bundle-portable-node.mjs` 中的 `assertCleanRuntimeTree()` 强制执行）：

- `packages/desktop/staging/runtime` 内**严禁出现任何 `*.node`、`binding.gyp`、符号链接、`*.test.*`、`*.spec.*`、`*fixture*`、`*test-harness*`、`*.map` 或 `*.tsbuildinfo` 文件**；一旦检出任何一项，打包脚本立即非零退出阻断发布。

---

### Windows 覆盖安装与启动恢复

桌面端持有单实例锁后，检查同一数据目录的旧后台进程。仅在进程来自本安装目录的便携 Node、父进程已退出、PID / 端口 / 启动时间匹配且鉴权健康检查通过时，才检查活动任务和计划。确认空闲后通过正常关闭接口退出旧进程，等待退出后再启动新版。普通 CLI 重复启动仍会被拒绝。

Windows 桌面端用 Job Object 托管新后台进程树。关闭窗口会隐藏到托盘，选择「彻底退出」会正常关闭后台服务。宿主被强制终止时，系统回收进程树。启动失败时，错误对话框会显示原因和日志路径（默认 `%USERPROFILE%\.local\state\agent-delegate-v2\logs\desktop-daemon.log`）。

覆盖安装回归时，检查旧后台 PID 已退出、新后台健康、工作台能加载原有数据。用独立测试目录验证强制终止宿主后后台随之退出，再次启动可正常打开工作台。

## 3. 发布前本机真 CLI 闭环冒烟核验

在打 Tag 发布桌面安装包前，应在安装并登录了真实本地编程 CLI 的机器上运行零污染真机冒烟脚本（使用临时隔离 `stateDir` 与临时 Git 仓库，绝不触碰用户日常状态目录）：

```bash
# 全量验证本机已就绪的 CLI 引擎（未安装或未登录引擎会清晰标记 SKIP）
node --disable-warning=ExperimentalWarning scripts/real-cli-smoke.mjs

# 按需指定单个或多个引擎深测（覆盖 doctor 探测、流式思考、常驻池复用、权限挂起审批与双层 Worktree 交付）
node --disable-warning=ExperimentalWarning scripts/real-cli-smoke.mjs --adapter claude-code --adapter codex
```

确认真机冒烟与桌面安装包冷启动、单实例唤醒、系统托盘退出回收子进程树全部无误后，方可创建正式版本 Tag 发布。
