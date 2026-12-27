# 优先对接各 CLI 原生双向控制协议，并通过外部私有沙箱实现零仓库污染注入

- **Status**: Accepted (partially superseded by [ADR 0009](./0009-session-overlay-replacing-legacy-sandbox-gateway.md))
- **Date**: 2026-03-01
<!-- @symbols: ../../packages/daemon/src/adapters/drivers/claude-code/claude-code-driver.ts#ClaudeCodeDriver -->
<!-- @symbols: ../../packages/daemon/src/adapters/drivers/codex/codex-driver.ts#CodexDriver -->
<!-- @symbols: ../../packages/daemon/src/adapters/drivers/opencode/opencode-driver.ts#OpenCodeDriver -->

`AgentDriver` 适配层不采用最省事的“每次发言重启单向 `exec` 子进程 + 往业务代码库临时写入 `CLAUDE.md` / `AGENTS.md`”方案，而是优先对接各 CLI 的**原生双向控制协议**（Claude Code `stream-json` + `--permission-prompt-tool`、Codex `app-server` JSON-RPC、OpenCode `serve` 会话 API，在驱动出口实时归一化为 `CanonicalAgentEvent`），同时将角色提示词、`SKILL.md` 软链与受控 MCP 配置组装在**应用私有状态目录下的会话沙箱**中，通过 CLI 原生隔离参数或环境变量挂载。

单向批处理模式无法在智能体尝试越界写文件或执行高危命令时真正挂起进程等待前端审批，只能事后失败重跑；而直接向用户仓库或工作树写入临时角色与技能文件，不仅会污染 `git status` 和误触发构建监听，更会导致同一个项目群聊中并发看代码的多个不同角色互相覆盖人设与技能。采用外部私有沙箱配合软链复用原厂登录凭据（如 `CODEX_HOME` 下的 `auth.json`），才能同时达成「复用订阅登录态 + 实时挂起弹窗审批 + 同仓库多角色并发不串味 + 业务目录零文件污染」。

## Consequences

- 各适配器需显式声明 `capabilities`（如是否支持运行中交互式审批、是否支持 HTTP/stdio MCP），对不支持运行中审批回调的 CLI（如当前 `Pi`）自动降级为启动期 `--tools` 参数硬限权加事后路径校验。
