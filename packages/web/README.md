# `@agent-delegate/web`

<!-- @symbols: ./src/index.ts#WEB_PACKAGE_VERSION,createInitialCursorStreamState,buildWsAuthFrame -->

## 职责

- 承载 React 19 + Zustand + 原生 CSS `@layer` 工作台前端界面与游标重放 WebSocket 客户端协议封装。
- 以 `shared -> features -> app` 单向 Feature-Sliced 架构组织收件箱、对话流、证据台审阅、圆桌、名册与设置视图。

## 非职责

- 不直接访问本机文件系统、SQLite、子进程或 `packages/daemon` 内部模块。
- 不使用 CSS `!important`、`fix-*.css` 补丁样式表或 `font-smoothing`。

## 核心不变量

- 跨 Feature 生产代码仅允许导入目标切片 `interface.json` 声明的公共符号。
- 样式严格归入 `@layer reset, tokens, base, ui, features, utilities;`。
- 组件测试必须通过 Clean-Stderr（零 React warning / 未包裹 `act(...)`）。
