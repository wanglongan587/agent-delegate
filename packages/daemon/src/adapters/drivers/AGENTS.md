# 外部 CLI 驱动适配层约定

本目录承载 5 类本地 CLI（`claude-code`、`codex`、`opencode`、`pi`、`antigravity`）的双向协议控制、事件归一化与常驻进程池。

## 1. Windows `.cmd` Shim 无 Shell 派生与进程树回收

- Windows 下 npm 全局 CLI 为 `.cmd` 批处理包装器；Node 22+ 直接 `spawn('*.cmd')`（`shell: false`）会抛 `EINVAL`，而开启 `shell: true` 会触发 `DEP0190` 参数拼接注入风险与孤儿孙进程泄漏。
- **硬规则**：统一通过 `ProcessSupervisor` / `resolveSpawnTarget` 解析底层 Node 入口或安全托管派生，终止时在 Windows 走进程树强杀（`taskkill /PID <pid> /T /F`），在 POSIX 走进程组 / `subreaper` 回收。

## 2. 外部会话配置隔离与凭据脱敏（业务目录零污染）

- 严禁向用户业务仓库或 Worktree 写入临时 `CLAUDE.md`、`AGENTS.md`、`.mcp.json` 或技能文件。
- 必须通过隔离环境变量（`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`OPENCODE_CONFIG_DIR`、`PI_CODING_AGENT_DIR`）将配置指向 `<stateDir>/sessions/<sessionId>/`，并从子进程环境剥离主 `DAEMON_TOKEN` 与 `AGENT_DELEGATE_L2_API_KEY`。

## 3. 守护进程重启后的运行终态懒重建

- 内存活跃运行表在 Daemon 重启后为空；历史查询（`DriverRunService.get(runId)`）必须从 SQLite `events_log` 与 `process_runs`（兼容常驻池 `_appsrv` / `_serve` 后缀记录）懒重建终态与 `RawLogPointer`，严禁误判为 `404`。
