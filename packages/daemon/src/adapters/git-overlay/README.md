# `daemon/src/adapters/git-overlay`

<!-- @symbols: ./session-overlay.ts#SessionOverlay -->

## 职责

- 在 `<stateDir>/sessions/` 下构建与清理零污染 `SessionOverlay` 配置叠加层，并安全挂载技能目录（Windows Junction / POSIX symlink）。
- 执行 Git 目录与配置指纹审计、`.git/config`/alternates/symref 安全检查及净化环境下的 Git 子进程执行。

## 非职责

- 不向用户目标仓库写入 `.mcp.json`、临时配置或隐藏提交。
- 不横向依赖 `drivers/`、`sqlite/`、`supervisor/` 或 `bus/`，不反向依赖 `application/` 或 `transport/`。

## 核心不变量

- 派生 Git 子进程必须通过共享 `buildScrubbedEnv` 剥离 `MSYSTEM`、`GIT_*`、`DAEMON_TOKEN` 与 `AGENT_DELEGATE_*`。
- Windows 平台删除技能挂载点必须避免跟随 Junction 误删目标源文件；细节见 [`./AGENTS.md`](./AGENTS.md)。
- 符号链接/重解析点与异常 HEAD 必须严格 fail-closed。
