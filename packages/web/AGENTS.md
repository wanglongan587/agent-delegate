# Web 前端工作台模块约定

本包承载 React 19 + Zustand + `esbuild-wasm` + 原生 CSS `@layer` 工作台前端。所有修改受 `pnpm check` 硬门禁约束：

## 1. `happy-dom` + React 19 洁净标准错误（Clean-Stderr）门禁

- 单测运行在 `run-with-clean-stderr.mjs` 包装下（含子 worker `stderr-mirror-reporter` 转发）：任何缺失 `key`、未包裹 `act(...)` 的状态更新或未捕获 Promise 告警写入 `stderr` 均直接判测试失败。
- **硬规则**：测试中直接写外部 Zustand Store（`store.setState(...)`）、触发 WebSocket 帧回调或推进异步微任务/定时器时，**必须包裹在 `await act(async () => { ... })` 内**，严禁拦截或吞掉 `console.error`。

## 2. 行为契约测试（严禁读取源码/CSS 文本正则断言）

- 严禁在 `*.test.ts(x)` 中调用 `readFileSync` 读取 `.ts/.tsx/.css` 源码做字符串或正则匹配；静态样式与依赖边界交由 Stylelint / ESLint / `check-feature-interfaces` 守护，单测一律通过类型化客户端与 DOM 交互验证用户可观测行为。

## 3. 样式与键盘交互红线

- 样式统一归入 CSS `@layer`，严禁新建 `fix-*.css`、使用 `!important`、使用任何渐变、裸 `px` 圆角或 `< 13px` 字号。
- 键盘快捷键与输入框提交必须遵守中文 IME 组合期护栏（`isComposing || keyCode === 229` 静默放行），所有浮层必须接入统一 LIFO 层栈保证 `Esc` 逐层后开先关并归还焦点。
