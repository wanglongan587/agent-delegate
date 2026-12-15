# Step 1B-1 进度断点（ComposerShell 超额操作溢出修复）

- **启动时间**：2026-12-13
- **当前状态**：已完成全部 5 个节点，已生成交付报告 `docs/design/evidence/ui-1b-1/REPORT.md`，等待人工审核放行（未进入 1B-2 或 Step 2）。
- **基线提交**：`10f4f32`（保留现有工作树 13 个已跟踪改动和原有未跟踪文件，未清理、未回退、未提交）
- **文件校验对比（SHA-256 前 12 位）**：
  - `packages/web/src/client/components/ui/ComposerShell.tsx`: `FBDAF49B5033` -> `DA0316E44595`
  - `packages/web/src/client/components/ui/KitchenSinkPreview.tsx`: 已更新 -> `D23E9F27ECA7`
  - `packages/web/src/client/styles/primitives.css`: `4BEB33EEE11E` -> `B63A2B017CE6`
  - `packages/web/src/step1-primitives.test.tsx`: `7AEA086BF897` -> `C4E0302B1106`
  - `packages/web/src/client/styles/tokens.css`: `F97D2647D9F9`（未修改）

## 进度节点

- [x] 缺陷复现（旧实现实证 + 修改前截图/探针）
- [x] 失败测试建立（基于旧实现跑出捕获 A4 丢失的失败用例）
- [x] 原语修复（ComposerShell 动作优先级/溢出入口/固定主操作/只读元数据/样式去裁切 + 预览示例）
- [x] 自动化测试（行为测试补全 + `typecheck` + `test`）
- [x] 实机验证（Chromium 实测桌面/窄窗/鼠标/键盘/Esc/长名/发送转停止 + 修改后截图）

## 各节点完成摘要

1. **缺陷复现**：旧实现 SSR 复现左侧 `[A1, A2, A3, A4]` + 右侧 `停止` 丢弃 `A4`（`hasA4: false`）；旧预览 `before-probe.json` 确认只读分支 `worktree/step1` 被误计入 `data-anchor-count="4"`，且 `.ui-composer-shell__anchors-left` 使用了 `overflow: hidden`。
2. **失败测试建立**：替换 `step1-primitives.test.tsx` 中断言 `A4` 消失的旧用例，在旧实现上执行 `node --test packages/web/dist/step1-primitives.test.js`，按预期失败（`AssertionError: null !== '2'`）。
3. **原语修复**：
   - `ComposerShell.tsx`：新增结构化 `actions`（`priority: 'high' | 'normal' | 'low' | 'overflow'`）、`overflowActions`、`primaryAction`、`readonlyMeta`、`onBudgetOverflow`；复用 `Popover` 实现「更多」菜单；兼容旧 `primaryAnchorsLeft`/`primaryAnchorsRight` 且移除静默 `slice` 截断；实现反嵌套包装作弊计数、`React.memo`/`forwardRef` 组件名递归解析与只读节点排除；修正 `Popover` 仅按 `trigger` 计预算（不误计隐藏弹层子按钮）、自定义组件 `primaryAction` 强制计 `>= 1` 且固定最右不被挤出、无溢出时不提前扣减右侧预算、降级 `renderInline` 无 `renderOverflow`/`onSelect` 时自动回退渲染原控件、`onBudgetOverflow.overflowedCount` 精确对应预算降级项数量（不混入显式 `overflowActions`）、旧槽位 `role="menuitem"`/`menuitemcheckbox`/`menuitemradio` 的键盘激活与点击关闭、`renderOverflow` 自定义项 `data-composer-action-id` 与文本输入 `Home`/`End` 保护、以及嵌套 `PillSelect`/`Popover` 的 `defaultPrevented` / Portal 隔离与双层 `Esc` 逐层退出。
   - `primitives.css`：仅修改输入区规则，将 `.ui-composer-shell__anchors-left` 由 `overflow: hidden` 改为 `overflow: visible` + `flex-wrap: wrap`，补充动作按钮、溢出菜单项、只读元数据防溢出省略及溢出菜单内嵌套 `PillSelect` 撑宽样式，严守零硬编码色值与 `120–150ms` 过渡约束。
   - `KitchenSinkPreview.tsx`：升级正常四项示例（含长模型名与只读分支），新增五动作溢出示例与实时调用计数读数。
4. **自动化测试**：仓库根运行 `pnpm --filter @agent-delegate/web run typecheck` 通过；`pnpm --filter @agent-delegate/web test` 构建成功，**65 Suites / 245 Tests 全部通过（0 失败 / 0 跳过）**。
5. **实机验证**：基于当前最终构建产物，在隔离静态 HTTP 服务上用 headless Chromium（Playwright · `Chromium 159.0.8154.6`）实测 `/?ui-preview=1`（Dark 与 Light 双主题 `1440×900`、`1023×900`、`420×900`），零 `pageerror`/`console.error`；双主题均独立实测鼠标点击 A4/A3 各仅调用 1 次、键盘 `Enter`（`A4:2`）与 `Space`（`A4:3`）激活 A4 各仅调用 1 次且无 `Space` 抬起反弹、`Esc` 焦点归还触发器、`发送 -> 停止` 按钮宽与底栏高位移均为 `0px`、窄窗零裁切且全部按钮可聚焦（`420px` 下打开菜单触发 A4 -> `A4:1`）；完整数据与源码校验值已落盘至 `after-probe.json`，6 张 `after-*.png` 截图已同步刷新（历史 `before-*` 证据完整保留）。

## 未完成事项与下一步

- **本批（1B-1）无未完成事项**。
- **下一步**：停止并等待人工审核 `docs/design/evidence/ui-1b-1/REPORT.md`，放行后再开启 Step 1B-2（文字与焦点）。
