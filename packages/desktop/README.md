# `@agent-delegate/desktop`

<!-- @symbols: ./src-tauri/src/lib.rs#run -->
<!-- @symbols: ./src-tauri/src/instance_lock.rs#try_acquire,DesktopInstanceLock -->

## 职责

- 提供 Tauri 2 Windows 原生外壳：单实例锁、窗口唤醒、系统托盘生命周期与便携 Node 运行时托管。
- 通过 `scripts/bundle-portable-node.mjs` 打包与校验纯净的桌面发布运行时。

## 非职责

- 不复制守护进程业务编排、SQLite 状态机或前端 React 视图逻辑。
- 不将测试文件、source map 或 `test-kit` 打入 `staging/runtime`。

## 核心不变量

- Rust 源码通过 `cargo clippy --all-targets -- -D warnings` 与 `cargo test`。
- 打包产物 `staging/runtime` 对 `*.test.*`、`*fixture*` 与 `*.map` 保持零残留。
- 非测试 Rust 源码文件遵守 ≤800 行硬上限。
