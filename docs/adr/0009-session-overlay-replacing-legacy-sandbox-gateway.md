# 以运行态配置叠加层 `SessionOverlay` 彻底取代旧 `sandbox/` 权限网关并实施幂等状态迁移

- **Status**: Accepted (supersedes [ADR 0003](./0003-bidirectional-cli-drivers-and-external-sandbox-injection.md) sandbox naming & [ADR 0007](./0007-v4-windows-desktop-unified-workbench.md) §2)
- **Date**: 2026-06-01
<!-- @symbols: ../../packages/daemon/src/adapters/git-overlay/session-overlay.ts#SessionOverlay -->
<!-- @symbols: ../../packages/daemon/src/adapters/drivers/core/permission-broker.ts#PermissionBroker -->

## Context

早期版本在 Daemon 内自研了 POSIX 词法/路径拦截网关 `trust-guard.ts` 并将外部配置目录命名为 `<stateDir>/sandboxes/`。在 Windows 原生路径与 PowerShell/cmd 场景下，手写 POSIX Shell 解析器易产生误判且与各 CLI 原生权限机制重复，同时“沙箱”术语易令用户误以为具备内核级容器隔离。

## Decision

1. **聚焦零污染配置叠加（`SessionOverlay`）**：统一在 `<stateDir>/sessions/<sessionId>/` 下按会话组装人设、记忆、MCP 配置与只读技能挂载（Windows NTFS Junction / POSIX Symlink），通过 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`OPENCODE_CONFIG_DIR`、`PI_CODING_AGENT_DIR` 隔离注入，实现业务仓库 100% 零文件污染。
2. **三层真实安全边界**：移除自研 `trust-guard.ts` 兼容层，改由「Git Worktree / 文件夹快照物理隔离 + CLI 原生审批桥接（`PermissionBroker`）+ 回合后 `allow-paths` 与重解析点逃逸硬校验」构成闭环；界面与文档统一淘汰“沙箱”表述。
3. **零兼容壳与启动期幂等迁移**：彻底清除历史 `sandbox/` 转发壳引用，并在守护进程初始化阶段检测旧 `<stateDir>/sandboxes/<id>` 目录、幂等平滑迁移至 `sessions/<id>`。

## Consequences

- 消除了双轨 `rootKind: 'sandboxes' | 'sessions'` 分支复杂度，同时保障存量本机会话状态升级零丢失。
