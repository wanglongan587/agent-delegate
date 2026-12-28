# `daemon/src/adapters/supervisor`

<!-- @symbols: ./process-supervisor.ts#ProcessSupervisor,DEFAULT_STOP_GRACE_MS -->

## 职责

- 统一管理托管子进程的派生、stdout/stderr 行帧流控、超时中止与宽限期后的跨平台进程树回收（POSIX 进程组 / Windows `taskkill`）。
- 确保异常退出与取消信号下的资源闭环回收。

## 非职责

- 不解析特定 CLI 驱动协议（如 Claude/Codex/Pi/OpenCode JSON 事件流）。
- 不横向依赖其他 `adapters/*`，不反向依赖 `application/`、`transport/` 或 `cli/`。

## 核心不变量

- 中止或销毁句柄时必须回收子进程及其分离的孙进程树，不留孤儿进程。
- 行帧读取具备超长行保护，防止无界缓冲耗尽守护进程内存。
- 派生过程遵循 `shell: false` 与环境令牌最小暴露原则。
