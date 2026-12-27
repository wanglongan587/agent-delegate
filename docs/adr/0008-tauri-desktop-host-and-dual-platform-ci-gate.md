# 采用 Tauri 2 原生桌面宿主托管便携 Node 守护进程并启用 Linux/Windows 双平台 `ci-ok` 门禁

- **Status**: Accepted (supersedes [ADR 0006](./0006-zero-native-workbench-and-runtime-refinements.md) §5(1–2) & [ADR 0007](./0007-v4-windows-desktop-unified-workbench.md) §1)
- **Date**: 2026-06-01
<!-- @symbols: ../../packages/desktop/scripts/bundle-portable-node.mjs#bundlePortableNode -->
<!-- @symbols: ../../packages/desktop/src-tauri/src/lib.rs#run -->

## Context

在早期 v0.1 阶段，前端工作台仅通过浏览器标签页加 `#token=` URL 片段访问，且 CI 自动化仅覆盖 Ubuntu Linux，导致桌面单实例唤起、原生目录拾取、系统托盘常驻以及 Windows 下的进程树回收与路径规范化缺少持续门禁保护。

## Decision

1. **Tauri 2 原生桌面宿主（`packages/desktop`）**：采用 Tauri 2（Windows Edge WebView2 + 轻量 Rust 外壳）作为一等公民交付载体，不将后端重写为 Rust，而是由 Rust 外壳托管便携版 Node.js (`>=22.19.0`) 运行时启动 `@agent-delegate/daemon`（`daemon serve --port 0`），通过 IPC 注入 Loopback 端口与鉴权令牌，并提供单实例文件锁、窗口枚举唤醒、系统托盘退出回收子进程树与白名单外部编辑器唤起。
2. **便携运行时零污染硬断言**：桌面打包脚本 `packages/desktop/scripts/bundle-portable-node.mjs` 对 `staging/runtime` 执行零 `*.node`、`binding.gyp`、符号链接、`*.test.*`、`*fixture*`、`*.map` 硬校验。
3. **双平台唯一聚合门禁 `ci-ok`**：GitHub Actions 同时运行 `ubuntu-24.04`（含隔离 `$RUNNER_TEMP` Playwright 浏览器韧性冒烟）与 `windows-latest`（含 Tauri `cargo check`、便携打包校验与跨平台 E2E），连同 `pr-size-gate` 汇聚为唯一必过状态检查 `ci-ok`。

## Consequences

- `packages/{shared,daemon,web}` 继续严守 [ADR 0001](./0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md) 零原生二进制红线；Rust 编译链严格收敛于 `packages/desktop/src-tauri/`。
- 保留 11 条薄 CLI 命令与静态 SPA 托管供自动化回归与无头环境复用。
