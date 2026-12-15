# Step 1B-1 交付报告 · ComposerShell 超额操作溢出修复

**结论**：已完成 `ComposerShell` 超额操作静默截断修复、边界缺陷加固、样式去裁切改造、预览示例补齐、自动化行为测试及隔离环境 Chromium 实机验证。全量类型检查与 Web 测试（**65 Suites / 245 Tests**）全部通过。本轮严格限定在授权范围内，未修改业务输入框、Store、全局 Token 或其他原语，现停止并等待审核放行。

---

## 一、修改文件清单（严格限定在 1B-1 白名单）

| 文件 | 变更摘要 | SHA-256 前 12 位（改前 → 改后） |
| --- | --- | --- |
| [ComposerShell.tsx](../../../../packages/web/src/client/components/ui/ComposerShell.tsx) | 移除 `slice` 静默截断；新增结构化动作优先级（`actions` / `priority` / `overflowActions`）、固定主操作（`primaryAction`，强制计 `>= 1` 且最右固定）、只读元数据（`readonlyMeta`）、契约越界报告（`onBudgetOverflow`，`overflowedCount` 仅计因越界降级的动作并排除显式 `overflowActions`）；复用 `Popover` 提供鼠标/键盘可达的「更多」溢出菜单并避免双触发；修正内联 `Popover` 仅按 `trigger` 计预算、`React.memo`/`forwardRef` 组件名递归识别、降级 `renderInline` 控件自动保留可用性、旧槽位 `role="menuitem"`/`menuitemcheckbox`/`menuitemradio` 键盘激活与点击关闭、`renderOverflow` 的 `data-composer-action-id` 与 `<input>` `Home`/`End` 保护、以及嵌套 `PillSelect`/`Popover` 的 `defaultPrevented`/Portal 隔离与双层 `Esc`；兼容旧 `primaryAnchorsLeft`/`primaryAnchorsRight` 槽位并提供溢出兜底与反嵌套包裹计数；只读节点不计入动作预算。 | `FBDAF49B5033` → `DA0316E44595` |
| [primitives.css](../../../../packages/web/src/client/styles/primitives.css) | 仅修改输入区（Section 5）规则：移除 `.ui-composer-shell__anchors-left` 的 `overflow: hidden`，改为 `overflow: visible` + `flex-wrap: wrap` 防止窄窗裁切控件与焦点环；新增动作按钮、溢出触发器、只读元数据防溢出省略、无边框菜单项及溢出内 `PillSelect` 撑宽样式（保持零硬编码色值、同心圆角、`120ms` 过渡、闭合边框深度 `<= 2`）。 | `4BEB33EEE11E` → `B63A2B017CE6` |
| [KitchenSinkPreview.tsx](../../../../packages/web/src/client/components/ui/KitchenSinkPreview.tsx) | 正常四项预览迁移至结构化接口并补充超长模型名选项与只读分支；新增五动作溢出示例（`A1`、`A2`、`更多(A3/A4)`、`停止` + 只读分支）与实时调用计数读数，便于人工和实机核验。 | 已更新 → `D23E9F27ECA7` |
| [step1-primitives.test.tsx](../../../../packages/web/src/step1-primitives.test.tsx) | 替换旧的“断言 A4 消失”测试；补充旧槽位五动作溢出、结构化优先级排序、显式溢出与混合溢出 `onBudgetOverflow` 计数一致性、只读分支不计动作、反多按钮嵌套包裹计数、`React.memo(Button)` 交互计数、内联 `Popover` 触发器计数、`renderInline` 降级保留、`renderOverflow` `data-composer-action-id` 与 `<input>` `Home`/`End` 保护、旧槽位 `role="menuitem"`/`menuitemcheckbox` 键盘激活与点击关闭、自定义 `primaryAction` 固定、嵌套 `PillSelect`/`Popover` 双层 `Esc` 与 Portal/`defaultPrevented` 隔离、鼠标/键盘单次触发、`Esc` 焦点归还、IME 组字保护、禁用态保护、`发送 -> 停止`、`overflow: hidden` CSS 回归及预览页集成测试。 | `7AEA086BF897` → `C4E0302B1106` |

- **未触碰确认**：`tokens.css`（`F97D2647D9F9`）、`Popover.tsx`、`index.ts` 及全部 13 个已有跟踪改动文件均保持原样；未修改任何业务组件或 Store；未清理、回退或提交工作树。

---

## 二、接口示例（无业务词依赖，兼容旧调用方）

```tsx
<ComposerShell
  streaming={isStreaming}
  actions={[
    { id: 'a1', label: 'A1 · 超长名称首选控制项', priority: 'high', onSelect: onA1 },
    { id: 'a2', label: 'A2', priority: 'high', onSelect: onA2 },
    { id: 'a3', label: 'A3', priority: 'normal', onSelect: onA3 },
    { id: 'a4', label: 'A4', priority: 'low', onSelect: onA4 },
  ]}
  // 也支持 overflowActions={[...]} 显式声明常驻于「更多」菜单的项
  readonlyMeta={<span>worktree/step1</span>} // 只读信息不计入 4 动作预算
  primaryAction={<Button className="ui-composer-shell__cta">{isStreaming ? '停止' : '发送'}</Button>}
  onBudgetOverflow={(report) => {
    // { budget: 4, totalActions: 5, visiblePersistentActions: 4, overflowedCount: 2, overflowedIds: ['a3', 'a4'], mode: 'actions' }
  }}
>
  <textarea value={draft} onChange={onChange} />
</ComposerShell>
```

- **动作预算规则**：常驻可见交互目标上限默认为 `4`（`maxPersistentActions`）。当动作总数 `<= 4` 时不显示「更多」；当超过 `4`（或存在显式 `overflowActions`）时，固定右侧主操作（如 `停止`）并预留 1 个预算给「更多」触发器，其余低优先级或尾部动作统一进入 `Popover` 菜单，绝不静默丢弃。
- **旧调用方兼容**：继续传入 `primaryAnchorsLeft` / `primaryAnchorsRight` 时，只读元素（如 `<span>` 分支标）自动排除在预算外；若交互目标超额或被包裹在单个 `<div>` 内试图规避计数，同样报告越界并将超额项转入「更多」兜底菜单。

---

## 三、验证证据（严格区分自动化与实机）

### 3.1 修改前缺陷复现与失败测试（自动化）

1. **旧实现复现**（[before-probe.json](before-probe.json)）：
   - 对旧 `ComposerShell` 传左侧 `[A1, A2, A3, A4]` + 右侧 `停止`：`hasA1: true, hasA2: true, hasA3: true, hasA4: false, hasStop: true, hasMore: false`（确认 A4 静默消失）。
   - 旧预览 DOM 探针：`data-anchor-count="4"`（把只读 `worktree/step1` 误计为动作），`.ui-composer-shell__anchors-left` 为 `overflow: hidden`。
   - 修改前截图：[before-composer-desktop.png](before-composer-desktop.png)、[before-composer-narrow-420.png](before-composer-narrow-420.png)。
2. **旧实现运行新行为测试（预期失败）**：
   - 命令：`pnpm --filter @agent-delegate/web run build; node --test packages/web/dist/step1-primitives.test.js`
   - 摘要：`6 tests / 5 pass / 1 fail`
   - 失败片段：`ExecutionSpine formats durations accurately and ComposerShell keeps <= 4 visible persistent actions without dropping overflowed items` → `AssertionError [ERR_ASSERTION]: null !== '2'`（旧实现无溢出菜单与溢出计数）。

### 3.2 修复后自动化验证（Node + happy-dom）

从仓库根目录执行：

1. `pnpm --filter @agent-delegate/web run typecheck` → **通过（exit 0）**
2. `pnpm --filter @agent-delegate/web test` → **构建成功，65 Suites / 245 Tests 全部通过，0 失败，0 跳过**（较基线 243 Tests 新增 2 项行为回归测试并重写五动作溢出行为测试）。

自动化覆盖点：`primaryAnchorsLeft/Right` 五动作溢出（鼠标/键盘打开并触发 A4 各仅调用 1 次、A3 可达、停止可见、`Esc` 焦点归还）、`actions` 优先级排序（`high` 留底栏、`normal/low` 入溢出）、`onBudgetOverflow` 契约报告（含混合显式 `overflowActions` 时 `overflowedCount` 精确排除显式溢出项）、`overflowActions` 预算内零越界、只读分支不计动作、单 `<div>` 包多按钮反作弊、`React.memo(Button)` 交互计数、内联 `Popover` 仅按 `trigger` 计预算与双按钮触发器反作弊、`renderInline` 降级控件在溢出菜单继续可用、`renderOverflow` `data-composer-action-id` 与文本输入 `Home`/`End` 保护、旧槽位 `role="menuitem"`/`menuitemcheckbox` 键盘激活与点击关闭、自定义组件 `primaryAction` 强制计 1 且固定最右、预算内右槽无误溢出、嵌套 `PillSelect`/`Popover` 的 `ArrowDown` 防抢焦 + 双层 `Esc` 逐层退出 + Portal 点击隔离、旧按钮自带 `onKeyDown` 防双触发、`Send -> Stop` 切换、禁用态保护、IME `isComposing` 保护、`primitives.css` 无 `overflow: hidden` 及零硬编码色值/120–150ms 边界、`KitchenSinkPreview` 挂载交互。

### 3.3 修复后实机验证（Headless Chromium `159.0.8154.6` · Playwright，隔离静态预览服务 `/?ui-preview=1`）

探针数据见 [after-probe.json](after-probe.json)（基于最终构建产物生成，内含源码 SHA-256 校验值、`desktopDark` 与 `desktopLight` 完整双主题交互及窄窗探针），页面零 `pageerror`、零 `console.error`：

| 检查项 | 实机结果 | 证据文件 |
| --- | --- | --- |
| 桌面暗色 / 亮色（`1440×900`）正常四项 + 只读分支 | `data-anchor-count="4"`、`data-overflow-count="0"`、无「更多」按钮，`worktree/step1` 只读可见；选中超长模型名 `Claude Opus 4.5 · 超长上下文与代码审阅专用配置名称` 后省略截断且不挤出/裁切相邻控件（Dark 与 Light 双主题实测一致）。 | [after-composer-desktop-dark.png](after-composer-desktop-dark.png)、[after-composer-overflow-menu-dark.png](after-composer-overflow-menu-dark.png)、[after-composer-desktop-light.png](after-composer-desktop-light.png) |
| 桌面五动作溢出：鼠标打开「更多」触发 A4 / A3 | 底栏固定显示 `A1 · 超长名称首选控制项示例`、`A2`、`更多`、`停止`（4 项）+ 只读 `worktree/step1-overflow`；打开「更多」后 `A3`/`A4` 均在视口内可见且 `停止` 仍可见；鼠标点击 A4 → `A4:1`（单次），点击 A3 → `A3:1`（单次）（Dark 与 Light 双主题均独立实测通过）。 | [after-composer-overflow-menu-dark.png](after-composer-overflow-menu-dark.png)、[after-composer-desktop-light.png](after-composer-desktop-light.png)、[after-probe.json](after-probe.json) |
| 桌面五动作溢出：键盘打开「更多」触发 A4 + `Esc` 回焦点（Dark & Light 双主题） | 聚焦「更多」按 `Enter` 打开并聚焦首项 `a3` → `ArrowDown` 移至 `a4` → `Enter` 激活后 `A4:2`；再按 `Space` 打开 → `ArrowDown` → `Space` 激活后 `A4:3`（**均仅递增 1，无原生 click 重复触发且无 `Space` 抬起反弹**），菜单关闭且焦点回触发器；再按 `ArrowDown` 打开后按 `Escape`，菜单关闭且 `document.activeElement` 精确回到「更多」触发器。Dark（`desktopDark`）与 Light（`desktopLight`）双主题均完整独立实测落盘。 | [after-probe.json](after-probe.json) |
| `发送 -> 停止` 几何稳定性 | Dark 与 Light 双主题切换前后主按钮宽 `72px -> 72px`（`delta = 0px`），底栏高度 `28px -> 28px`（`delta = 0px`）；溢出示例点击 `停止` 计数递增（`主操作:1`）且常驻右侧。 | [after-probe.json](after-probe.json) |
| 窄窗（`1023×900` 与 `420×900`）防裁切与聚焦 | `.ui-composer-shell__anchors-left` 计算样式为 `overflow: visible`，两档窄窗下全部可见按钮 `clippedLeft/clippedRight === false`、`inViewport === true`、`focus()` 全部成功；`420px` 宽下打开「更多」`Popover` 位于视口内（`left: 23, right: 259, top: 404, bottom: 476`），`停止` 始终固定在右下角且点击 A4 生效（`A4:1`）。 | [after-composer-narrow-1023.png](after-composer-narrow-1023.png)、[after-composer-narrow-420.png](after-composer-narrow-420.png)、[after-composer-narrow-420-menu.png](after-composer-narrow-420-menu.png) |

---

## 四、未测事项与剩余风险

1. **业务输入框尚未接入（归属 Step 2B-1）**：当前仅 `KitchenSinkPreview` 使用 `ComposerShell`，业务页 `UnifiedComposer.tsx` 的排队/插话/群聊点名与停止确认将在 2B-1 接入并单独验证。
2. **文字与焦点对比度数值调整（归属 Step 1B-2）**：本轮严守白名单未改 `tokens.css`，亮/暗主题 `--text-muted` 对比度及焦点环实测留待 1B-2。
3. **未实测环境项（归属 Step 1C）**：真实系统中文输入法（非模拟 `isComposing`）、浏览器 `200%` 缩放与主应用 `/` 兼容全路径留待 1C；嵌套 `PillSelect`/`Popover` 双层 `Esc` 与 `ArrowDown` 防抢焦已在 `happy-dom` 自动化测试中完整实跑验证，尚未在真实浏览器 `/?ui-preview=1` 中另设嵌套预览项复测。
4. **旧槽位自定义复合组件计数边界**：对于无显式交互 props（如不带 `onClick`/`onChange`、靠内部 hook 或 Context 绑定点击事件）的自定义 React 组件，若直接走旧 `primaryAnchorsLeft` 槽位，静态元素树无法在挂载前推断其内部含多个可点击按钮；推荐在 2B-1 中统一使用结构化 `actions` 接口。

---

**本轮到此停止，等待人工审核放行后再进入 Step 1B-2。**
