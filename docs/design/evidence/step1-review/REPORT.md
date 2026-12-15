# Step 1 中断后核查 · 2026-12-13

**结论**　第一版原语已落盘，现状可编译。新版 Step 1 仍未通过验收。下一项为 **1B-1 输入区溢出修正**，收到该批授权才改代码。本文记录 1A 的源码和自动化核查结果，剩余实机项目见下表。不能从现存文件确定 Antigravity 会话最后执行的指令或额度耗尽的精确时刻。

## 可复用的基线

- HEAD 为 `10f4f32`，基线包含工作树中未提交和未跟踪的 Web 文件。仅签出该提交会丢失本次要接续的原语。复核时 Web 源码下 13 个已跟踪文件有修改，另有 14 个未跟踪文件。
- `components/ui/index.ts` 已导出契约 4.2 的十个原语。`main.tsx` 已挂载预览，`tokens.css`、`primitives.css` 和 `step1-primitives.test.tsx` 均在。现有业务输入框尚未接入 ComposerShell，属于 2B-1。
- [旧证据](../step1-primitives/) 有 8 张 PNG 和 [探针报告](../step1-primitives/optical-probe-step1.json) 的 10 条状态记录。Drawer 与 Modal 有探针项，目录中无同名截图。旧探针记录了预览按钮和上下边栏的部分几何数据，主应用记录了挂载和命令面板检查。未找到此前新版 1A 的报告或 1B 修复记录。
- 2026-12-13 在项目根目录运行 `pnpm --filter @agent-delegate/web run typecheck` 通过，`pnpm --filter @agent-delegate/web test` 构建成功，65 套 243 项通过，失败和跳过均为 0。Node v24.18.0，pnpm 11.10.0。测试数量供定位版本，后续新增用例无需保持这个数字。
- 核查时 SHA-256 前 12 位为 ComposerShell.tsx `FBDAF49B5033`、tokens.css `F97D2647D9F9`、primitives.css `4BEB33EEE11E`、step1-primitives.test.tsx `7AEA086BF897`。若已改变，只重核受影响的项，勿还原文件。

## 复现和归属

| 证据 | 本轮结果 | 接续动作 |
| --- | --- | --- |
| [ComposerShell](../../../../packages/web/src/client/components/ui/ComposerShell.tsx) 及 [测试](../../../../packages/web/src/step1-primitives.test.tsx#L293) | 本轮在 Web 构建产物上用 React renderToStaticMarkup 分别传左侧三个或四个按钮，右侧固定 STOP。两次都只渲染 A1、A2、A3、STOP。旧测试明确断言 A4 不出现。 | 1B-1 先补失败用例，确保动作可执行。当前预览用两项选择器和只读分支，并未覆盖五个动作。 |
| [输入区样式](../../../../packages/web/src/client/styles/primitives.css#L373) | 左槽有 overflow: hidden，窄窗下能否看到并聚焦所有操作尚未实测。 | 1B-1 实测窄窗。不能只查 DOM 数量。 |
| [主题变量](../../../../packages/web/src/client/styles/tokens.css) | 下表为基于 CSS 值的合成计算。预览有弱文字、输入框提示、执行统计等真实文本用途。 | 1B-2 按具体选择器测量修正前后，复查 hover、选中及焦点。 |
| 快捷键、浮层与流式布局 | 已有部分模拟组字、Tab 和方向键测试。未在本轮打开浏览器，无法确认真实中文输入法、嵌套 Esc、滚动、缩放和主应用兼容。 | 1C 逐项补证。已复现的共享层回归单列返工。业务输入与导航问题分别交 2B-1、2A-1。 |

## 基础色对比度估算

使用源码 RGBA 在背景上逐通道合成，取整至 8 位，线性化 sRGB 后计算相对亮度比。数值保留三位，比较时用未舍入结果。未计父级透明度、叠加背景和浏览器最终级联，不能替代实机测量。

| 主题 | 表面 | text-muted | text-secondary | border-focus |
| --- | --- | ---: | ---: | ---: |
| 暗 | Canvas | 3.264 | 6.875 | 5.674 |
| 暗 | Sidebar | 3.319 | 6.751 | 5.654 |
| 暗 | Surface | 3.339 | 6.633 | 5.567 |
| 暗 | Overlay | 3.291 | 6.303 | 5.368 |
| 亮 | Canvas | 2.470 | 4.545 | 4.249 |
| 亮 | Sidebar | 2.440 | 4.494 | 4.199 |
| 亮 | Surface | 2.467 | 4.612 | 4.296 |
| 亮 | Overlay | 2.467 | 4.612 | 4.296 |

按契约 4.2，弱文字在八组背景都低于可读小字目标。亮色侧栏次级文字接近临界值，须实测。焦点基础色估算达到目标，仍需检查实际焦点是否被裁切或遮挡。
