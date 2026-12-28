# `@agent-delegate/daemon`

<!-- @symbols: ./src/index.ts#StateRootSecurityError,assertPathContained -->

## 职责

- 提供本地优先 Loopback 守护进程（HTTP/WS/`/mcp`/可选独立移动端 HTTPS 审批面）、SQLite WAL 仓储、进程树监管与五类 CLI 驱动。
- 维护双层 Git Worktree 交付闭环、零污染 `SessionOverlay` 与薄 CLI 客户端命令。

## 非职责

- 不承载 React 界面渲染或 Tauri 原生窗口/托盘外壳逻辑。
- 不在生产 `dist/` 中混入测试文件、fake CLI 桩或 `@agent-delegate/test-kit`。

## 核心不变量

- 遵循 7 层六边形单向依赖（`domain -> ports -> application -> adapters -> transport -> composition -> cli`）及横切目录 `config/`、`security/`，SCC 恒为 1。
- 零原生二进制（Node `>= 22.19.0` 内置 `node:sqlite` WAL）。
- 所有子进程派生必须经过 `buildScrubbedEnv` 净化环境令牌与 `MSYSTEM`/`GIT_*`。
