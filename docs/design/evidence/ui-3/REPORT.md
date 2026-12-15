# Step 3 · C 批独立验收报告（Codex · 第二轮复核）

GATE: PASS

PROOF: screens-result.json
PROOF: writes-result.json
PROOF: paths-result.json
PROOF: contrast-probe.json
PROOF: ln-contrast-result.json
PROOF: boundary-1024-result.json
PROOF: focus-dialogs-result.json
PROOF: misc-result.json
PROOF: rerun-b-probe.json
PROOF: r2-boundary-result.json
PROOF: r2-contrast-probe.json
PROOF: r2-rerun-b-probe.json
PROOF: r2-mutation-check.txt
PROOF: 01-empty-dark-1440.png
PROOF: 01-empty-light-1440.png
PROOF: 02-execution-block-dark-1440.png
PROOF: 02-execution-block-light-1440.png
PROOF: 03-diff-code-dark-1440.png
PROOF: 03-diff-code-light-1440.png
PROOF: 04-roster-dark-1440.png
PROOF: 04-roster-light-1440.png
PROOF: 05-diff-1280x720-dark.png
PROOF: 06-diff-1024-dark.png
PROOF: 07-single-panel-1023-dark.png
PROOF: 08-roster-zoom200-dark.png
PROOF: 09-no-hover-dark.png
PROOF: 10-two-hunk-before-revert-dark.png
PROOF: 11-hunk1-reverted-hunk2-intact-dark.png
PROOF: 12-revert-409-conflict-dark.png
PROOF: 13-plan-decisions-gate-dark.png
PROOF: 14-merge-receipt-dialog-dark.png
PROOF: 15-snapshot-restore-confirm-dark.png
PROOF: 16-snapshot-restore-failure-dark.png
PROOF: 17-first-send-dark.png
PROOF: 18-stop-confirm-queue-dark.png
PROOF: 19-todo-cross-session-dark.png
PROOF: 20-unsaved-guard-dark.png
PROOF: 21-engine-recovery-dark.png
PROOF: 22-late-diff-race-dark.png
PROOF: 23-orphan-permission-dark.png
PROOF: 24-room-mention-dark.png
PROOF: 25-roster-save-failure-dark.png
PROOF: 26-merge-dialog-focus-dark.png
PROOF: 27-dark-1024-clipped-controls.png
PROOF: 28-light-1024-ok.png
PROOF: 29-maximized-dark.png
PROOF: 30-palette-todo-group-dark.png
PROOF: r2-dark-1023.png
PROOF: r2-dark-1024.png
PROOF: r2-dark-1060.png
PROOF: r2-dark-1319.png
PROOF: r2-dark-1320.png
PROOF: r2-light-1024.png

## 0. 基线与方法

- 基线 HEAD `10f4f3292a323dec96905af1f73e845e47fe0de8`，STATE 修订 63，批次 C · review。第一轮报告（修订 59，GATE: RETURN，唯一阻塞 C-01）归档至 [r1/REPORT.md](r1/REPORT.md)，第一轮全部截图与 JSON 原样保留（27/28 为 C-01 改前复现证据）。
- 本轮为 C-01 返工（1B-2 R4）后的复核。审核未改任何产品代码、测试、旧证据或设计基准；新增证据均为 r2- 前缀或新脚本。
- 环境：Windows / Chromium（本机 Playwright 缓存）/ 隔离 Wave2 daemon（`tests/e2e-wave2/harness/wave2-client.mjs`）/ 一次性 Git 仓库。未对用户仓库执行真实合入、放弃、恢复或授权。
- 方法分类：【静态】源码/diff/产物扫描；【自动化】typecheck + 全量 Web 测试 + 编译夹具内存探针 + 变异敏感性检查；【浏览器实测】隔离 daemon + Chromium 真实点击/按键/DOM 矩形；【未测】见 §6。
- 本轮复跑脚本：`boundary-r63.mjs`（8 宽度 × 双主题 + 1024 交互）、`contrast-r63.mjs`（对比度复测，场景与第一轮 contrast.mjs 逐行相同仅输出名不同）、`r2-mutation-check.mjs`（回归测试变异敏感性，内存中执行不触产品文件）。B 探针复用 `../review-b-r46/probe.mjs` 原版。

## 1. 范围与指纹核查【静态】

- 独立重算 STATE 登记的 101 个工作树指纹、9 个删除项、143 个证据指纹：全部一致，0 差异（`.scratch/review-c-r63/fingerprints.mjs`）。`git status --porcelain -uall` 排除 .scratch/证据/执行记录后 110 项全部在登记内，0 越界。`git diff --check` 通过。
- 修订 59 审核后的唯一增量为 1B-2 R4 登记的 2 个文件：`packages/web/src/client/styles/tokens.css`（布局变量移入裸 `:root`）与新增 `packages/web/src/step1-tokens-responsive.test.ts`（3 项回归）。与 STATE history 的 R4 pass 记录一致。
- `packages/daemon`、`packages/shared`、`scripts/ui-flow.mjs`、`focus-repair.mjs` 零改动；1F 四个共享原语（dialog-a11y/CommandDialog/Popover/PillSelect）指纹与 1F 交付后完全一致；`step1-primitives.test.tsx` SHA-256 前缀仍为 `7a8d3c68824a`（19 项原语测试原文保留）。
- 测试无 `.only`/`.skip`/todo。本轮无删除断言（增量仅新增测试文件）。
- 修复机制核对：tokens.css 顶部裸 `:root`（特异性 0,1,0）承载 `--stream-max-w/--topbar-h/--sidebar-w/--diffpane-w/interpolate-size`；两个主题限定块（`:root[data-theme='dark']`/`'light'`）零布局变量泄漏；`workbench.css:3009` `@media (max-width:1319px)` 裸 `:root` 覆盖按源码序在两种主题下同等生效。产物 CSS（`app-P4WDVVR6.css`）中裸块在 idx 0、媒体块在 idx 109661，顺序正确，媒体块后无布局变量重声明。
- 独立重建 exit 0；JS 产物哈希与第一轮一致（`app-NJCJT6NT.js`，本轮仅 CSS 变化），bundle 中 `ui-preview`/`KitchenSinkPreview`/`kitchen-sink-preview` 0 命中，`main.tsx` 无条件挂载 App —— 1R 生产入口守卫保持。

## 2. 自动化复跑【自动化】

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` exit 0。
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test`：**75 suites / 315 tests，0 fail / 0 skip / 0 todo / 0 cancelled**（日志 `.scratch/review-c-r63/test.log`）。含 C-01 回归套件 3/3（W3C 级联解析、happy-dom 双主题+未设属性 × 7 宽度计算样式、静态主题块布局变量守卫）。
- B 批探针原版复跑 → [r2-rerun-b-probe.json](r2-rerun-b-probe.json)：迟到 201 保稿、未知队列停止先确认且 abort 0 次、双击续跑仅 1 次请求、子任务 diff 真实请求且无效数据诚实报错、权限跨入口仅 1 次 POST 且 503 不复活、首 Esc 仅关命令面板、折叠 headline 保留待审阅对象、简报关闭不复活、abort_resume 如实回报 —— B-01..B-11 全部保持。
- **变异敏感性检查**（[r2-mutation-check.mjs](r2-mutation-check.mjs) / [输出](r2-mutation-check.txt)）：从编译后回归测试提取级联解析器，在内存中喂入复现 C-01 的变异 CSS（布局变量移回 `:root, :root[data-theme='dark']`）。当前结构解析 dark-1024 = 232px（绿）；变异结构 dark-1024 = 260px、light-1024 = 232px（红，且亮色正常的签名与原始缺陷完全一致）；静态守卫同样命中变异。证明回归测试真实 discriminating，非恒真断言，独立佐证开发端"先红后绿"声明。未修改任何产品文件。

## 3. C-01 关闭核验【浏览器实测】

`boundary-r63.mjs`（隔离 daemon + Chromium，双主题 × 1023/1024/1060/1100/1280/1319/1320/1440，共 16 组）→ [r2-boundary-result.json](r2-boundary-result.json)，`errors: []`，exit 0：

| 宽度 | 暗色变量 | 亮色变量 | 溢出 | 关闭/最大化/还原此块 |
| --- | --- | --- | --- | --- |
| 1023 | 232/390（单面板，center=0） | 同 | 0 | 全部屏内 |
| 1024 | **232/390** | 232/390 | **0** | 关闭 988..1016，全部屏内 |
| 1060 | **232/390** | 232/390 | **0** | 全部屏内 |
| 1100/1280/1319 | 232/390 | 232/390 | 0 | 全部屏内 |
| 1320/1440 | **260/460**（恢复） | 260/460 | 0 | 全部屏内 |

- 主题真实生效断言：每组 `data-theme` 与 `--bg-canvas`（暗 #0B0C0E / 亮 #FAFAFB）逐一核对，排除"假暗色"漏检。
- 1319/1320 断点对精确：1319 收至 232/390，1320 恢复 260/460，无中间态。
- 交互实测（dark-1024 与 light-1024）：点击 `#btn-wb-maximize` → is-maximized=1 → Esc → 0 → 点击 `#btn-wb-close` → is-collapsed=1，pageerror=0。改前"关闭按钮完全屏外（left 1029 ≥ 1024）"的缺陷签名消失。
- 与开发端 [r4-c01-boundary.json](../ui-1b-2/r4-c01-boundary.json) 逐宽度数值一致（独立探针、独立会话，非复用其输出）。
- 对比度复测 `contrast-r63.mjs` → [r2-contrast-probe.json](r2-contrast-probe.json)：暗色文字最小 5.4039、亮色 4.7928、焦点环 15.27/14.12，与第一轮逐值相同 —— 布局变量移动未触碰色彩 token，无对比度回归。
- 截图逐帧视觉核验（analyze_image）：[r2-dark-1024](r2-dark-1024.png)（关闭/最大化/还原此块完整，无溢出）、[r2-dark-1320](r2-dark-1320.png)（260/460 恢复，控件完整）、[r2-dark-1023](r2-dark-1023.png)（单面板+对话/变更分段，关闭完整）、开发端 [r4-c01-dark-1024](../ui-1b-2/r4-c01-dark-1024.png) 交叉核对一致。所见帧无裁切、无重叠、无钴蓝染色。

**结论：C-01 关闭。** 契约 4.3/4.4 与 A-04 的边界宽度控件可达性在暗色 1024–1319px 成立，亮色与 ≥1320px 行为不变。

## 4. 第一轮已验证项的保持依据

第一轮（修订 59）已对六条验收路径、真实块级还原/撤销、409、批量闸门、合入/放弃防重复、快照五字段确认与失败保留、危险对话框安全初始焦点、技能绑定重载持久化、对比度、1023 焦点、无悬停行操作、生产入口守卫做过完整独立实测（证据保留于本目录）。本轮增量仅 tokens.css 布局变量选择器归属 + 1 个测试文件，业务组件/Store/权限/审阅写入零改动（指纹证明）；全量 315 项测试、B 探针、边界探针、对比度复测与产物守卫共同覆盖该增量的回归面。第一轮证据未过期：源码指纹与其审核时一致（除上述 2 文件）。

## 5. 非阻塞观察（沿第一轮，不阻止放行）

1. Diff 统计三处出现（标题/页签/范围行），页签原始总量与工具栏排除被拒口径并排易误读，建议页签随决定口径或 tooltip。
2. 执行屏权限主按钮与停止按钮双实心焦点分居两决策区，轻度注意力竞争。
3. 409 时 toast 暂时遮挡面板内持久告警，建议堆叠避让。
4. 亮色文件/hunk 头条与代码区亮度差约 2–3%，靠细线分层，可再加强。
5. 1024 暗色中央标题截断有 title 全称（符合 4.4 长路径规则）；本轮视觉核验见面包屑末尾图标与统计徽标相邻较紧，不影响控件可达。
6. 子任务作用域下右栏页签标题仍为「全部更改」总量口径（B 批遗留观察），范围栏已明示子任务，建议后续随作用域命名。

## 6. 未测项与剩余风险（沿 A/B/C 批声明）

- 系统输入法候选窗（CDP 模拟组字）、macOS ⌘ 实键、浏览器原生 200% 缩放（CSS 视口等效）仍未独立实测。
- 真实外部引擎端到端、Tauri 壳、用户仓库真实合入/放弃/恢复未执行（禁止）；计划/快照/故障路径为路由模拟并已标注。
- 1024px 下手动拖拽外部分隔线至极限宽度后的内联 style.width 覆盖场景未测（属 RightWorkbench 拖拽逻辑，不在本次修复范围；开发端已声明）。
- 全帧像素级审计未做，几何以 DOM 矩形与探针为准；本轮 4 帧经视觉模型核验。

## 7. 结论

C-01 修复经独立浏览器复验关闭，回归测试具备变异敏感性，色彩/焦点/B 批行为/生产入口守卫无回归，范围与指纹零越界。C 批（2C-1a/2C-1b/2C-2/1R + 1B-2 R4）独立验收通过，建议用户做 C 批产品决策。关键路径证据齐全，不存在缺证据判通过的情形。