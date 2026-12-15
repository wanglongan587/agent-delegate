# Step 1B-2 交付报告（R3 返工完成）· 文字对比度与叠层焦点

**结论**：在首轮（R1）全部对比度达标（Codex 复算确认暗/亮 60 项文字最小值 `4.6941 / 4.6938`、11 项焦点最小值 `5.6286 / 5.1321`）的基础上，结合本轮 `1F` 共享层独立修复（见 [../ui-1f/REPORT.md](../ui-1f/REPORT.md)）与父任务范围的层级/预览宿主修正，彻底关闭 `REVIEW.md` **A-01** 与 **A-02**。

- **历史轮次归档（未覆盖旧图与旧数据）**：
  - 首轮对比度基线与实机验收报告：[r1/REPORT.md](r1/REPORT.md)（含改前/改后测量 [before-measurements.json](before-measurements.json) / [after-measurements.json](after-measurements.json) 与 12 张前后截图）
  - 第二轮阻塞与 8 项失败复现报告：[r2/REPORT.md](r2/REPORT.md)（含 [rework-r2-failing-tests.txt](rework-r2-failing-tests.txt)）
  - `1F` 共享层独立修复验收报告：[../ui-1f/REPORT.md](../ui-1f/REPORT.md)（含 [../ui-1f/focus-trace.json](../ui-1f/focus-trace.json) 与 3 张叠层焦点实拍）

---

## 一、旧入口、新行为与调用关系

1. **可读性与焦点对比度（R1 已固守，未回退）**
   - 保持 `tokens.css` 暗/亮四表面三阶文字与焦点色值未变动（`--text-primary` / `--text-secondary` / `--text-muted` 均严格 `>= 4.5:1` 未四舍五入，保留三级层级差与禁用区分；`--border-focus` 均 `>= 3.0:1`）。
   - 保持 `primitives.css` 输入舱 `:focus-within`、命令面板输入框与条目 `:focus-visible` 及 `@media (prefers-reduced-motion: reduce)` 规则。
2. **静态视觉层级与预览宿主（父任务 `1B-2` 范围）**
   - `tokens.css`：新增 `--z-command: 80`（严格高于 `--z-floating: 70` > `--z-drawer: 60` > `--z-modal: 50`）。
   - `primitives.css`：`.ui-command-backdrop, .palette-overlay` 改用 `var(--z-command)`。
   - `KitchenSinkPreview.tsx`：`useCallback` 稳定 `closeCommand`/`closeModal`/`closeDrawer`/`selectCommand`；`Ctrl+K` 补齐 `isComposing || keyCode === 229` 守卫；对齐 `<CommandDialog>` DOM 顺序；抽屉内两条 `ExecutionSpine` 提供非首项真实可聚焦交互。
3. **共享层打开顺序叠层与焦点/指针隔离（已完成 `1F` 独立验收，未再改动）**
   - `dialog-a11y.ts`、`CommandDialog.tsx`、`Popover.tsx`、`PillSelect.tsx` 统一接入按所属 `Document` 与实际打开顺序管理的共享叠层栈；仅顶层活动层处理 `Escape`/`Tab`/`mousedown`；面板外方向键与 `Enter` 绝不导航或触发 `onSelectItem`；`useDialogAccessibility` 解耦 `onClose` 依赖与生命周期；归还焦点至仍有效原控件或回退至下一活动层。

---

## 二、改动文件与归属核验

| 文件 | 改动摘要 | 归属 |
| --- | --- | --- |
| `packages/web/src/client/styles/tokens.css` | R1 暗/亮对比度与焦点 token + R2 新增 `--z-command: 80` | `1B-2` |
| `packages/web/src/client/styles/primitives.css` | R1 焦点与降动效规则 + R2 `.ui-command-backdrop` 使用 `var(--z-command)` | `1B-2` |
| `packages/web/src/client/components/ui/KitchenSinkPreview.tsx` | R1 注释示例 + R2 稳定回调、IME 守卫、抽屉非首项控件 | `1B-2` |
| `packages/web/src/step1-primitives.test.tsx` | R1 合成对比度回归 + R2 新增 10 项 A-01/A-02 宿主/共享原语测试（1F 期间原文保持不变） | `1B-2` 测试 |
| `packages/web/src/step1-overlay-focus.test.tsx` | 新增 4 项 StrictMode、动态 `z-index`、三层叠放、全键面板外守卫与失效触发器回退测试 | `1B-2` 测试 |
| `packages/web/src/client/components/ui/{dialog-a11y.ts,CommandDialog.tsx,Popover.tsx,PillSelect.tsx}` | 已由 `1F` 独立通过并锁入基线，本阶段未做任何二次修改 | `1F`（已过门禁） |

---

## 三、验证记录（自动化 vs 实机分开说明）

### 3.1 自动化测试（Node / happy-dom）
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **PASS (exit 0)**
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **67 Suites, 260 Tests: 260 Pass, 0 Fail, 0 Skipped, 0 Cancelled**（其中 `step1-primitives.test.tsx` 19/19 全绿，`step1-overlay-focus.test.tsx` 4/4 全绿）
- `node docs/design/execution/focus-repair.mjs pass` → **PASS**（已写入 `STATE.json` `proofs["1F"]`）

### 3.2 真实浏览器实测（Chromium 147.0.7727.15，Playwright）
- **对比度全表**：沿用已由 Codex 复算通过的 [before-measurements.json](before-measurements.json) 与 [after-measurements.json](after-measurements.json)（颜色 token 与 R1 一致，已通过 [r3-after-verify.json](r3-after-verify.json) 实机抽检确认）。
- **R3 叠层焦点与 1B-1 主操作遮挡复测**：运行 `node .scratch/probe-1b2-r3.mjs`，在 Dark 与 Light 主题下验证 `ComposerShell` 溢出菜单不遮挡右侧「停止」按钮、`Ctrl+K` 后 `CommandDialog(z=80)` 覆盖 `Popover(z=70)` 且焦点框完整可见、两次原生 `Escape` 依次退回至「更多输入区操作」，实机数据见 [r3-after-verify.json](r3-after-verify.json)，截图见 [r3-stacked-focus-dark.png](r3-stacked-focus-dark.png) 与 [r3-stacked-focus-light.png](r3-stacked-focus-light.png)。
- **主应用 `/` 明暗对比与焦点检查**：首轮已拍 [after-main-app-dark.png](after-main-app-dark.png) 与 [after-main-app-light.png](after-main-app-light.png)；完整主应用隔离 daemon 实机复验将在下一步 `1C` 重新执行并留存全新截图与探针。

---

## 四、未测项说明

- 操作系统原生中文输入法（Windows IME 候选态）未在实机人工输入验证，仅覆盖模拟 `isComposing: true` 键盘事件。
- 窄窗（`1023px`）、200% 缩放与隔离 daemon 主应用运行/完成全路径交由下一步 `1C` 独立复验。

---

GATE: PASS
PROOF: before-measurements.json
PROOF: after-measurements.json
PROOF: r3-after-verify.json
PROOF: before-preview-dark.png
PROOF: before-preview-light.png
PROOF: after-preview-dark.png
PROOF: after-preview-light.png
PROOF: after-command-dark.png
PROOF: after-command-light.png
PROOF: after-focus-dark.png
PROOF: after-focus-light.png
PROOF: after-code-and-split-dark.png
PROOF: after-code-and-split-light.png
PROOF: after-main-app-dark.png
PROOF: after-main-app-light.png
PROOF: r3-stacked-focus-dark.png
PROOF: r3-stacked-focus-light.png
