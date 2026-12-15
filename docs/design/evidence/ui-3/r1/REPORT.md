# Step 3 · C 批独立验收报告（Codex）

GATE: RETURN

PROOF: screens-result.json
PROOF: writes-result.json
PROOF: paths-result.json
PROOF: contrast-probe.json
PROOF: ln-contrast-result.json
PROOF: boundary-1024-result.json
PROOF: focus-dialogs-result.json
PROOF: misc-result.json
PROOF: rerun-b-probe.json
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

## 0. 基线与方法

- 基线 HEAD `10f4f3292a323dec96905af1f73e845e47fe0de8`，STATE 修订 59，批次 C · review。审核未改任何产品代码、测试、旧证据或设计基准；本目录全部为新增证据。
- 环境：Windows / Chromium（本机 Playwright 缓存）/ 隔离 Wave2 daemon（`tests/e2e-wave2/harness/wave2-client.mjs`）/ 一次性 Git 仓库。真实磁盘写入仅发生在 daemon 临时目录内的一次性仓库；计划审阅、快照、409、守卫、doctor/drivers 故障为路由模拟并逐处标注；未对用户仓库执行真实合入、放弃、恢复或授权。
- 方法分类：【静态】源码/diff/产物扫描；【自动化】typecheck + 全量 Web 测试 + 编译夹具内存探针；【浏览器实测】隔离 daemon + Chromium 真实点击/按键/请求/磁盘读数；【模拟】CDP 组字、路由故障注入、CSS 视口等效缩放；【未测】见 §8。
- 复跑脚本均在本目录：`screens.mjs`、`writes.mjs`、`paths.mjs`、`contrast.mjs`、`ln-contrast.mjs`、`boundary-1024.mjs`、`focus-dialogs.mjs`、`misc.mjs`。从仓库根 `node docs/design/evidence/ui-3/<脚本>` 可复跑（输出覆盖本目录同名结果）。

## 1. 范围与指纹核查【静态】

- 独立重算 STATE 登记的 100 个工作树指纹、9 个删除项、134 个证据指纹：全部一致，0 差异；`git status --porcelain -uall` 排除 .scratch/证据/执行记录后 0 个未登记改动（脚本 `.scratch/review-c-fingerprints.mjs`）。
- `git diff --check` 通过。`packages/daemon`、`packages/shared`、`scripts/ui-flow.mjs`、`docs/design/execution/focus-repair.mjs` 零改动。
- 测试无 `.only`/`.skip`/todo。已跟踪测试删除断言逐行核对，均为合法迁移且多数加强：
  - `codex-foundation`：旧调色板字面量 → 新四级海拔/细线/曲线字面量（覆盖保留）。
  - `m4-polish-lint`：圆角阶梯 6/10/14/20 → 4/6/8/10/12（与 tokens 同步，契约同心圆角）；Topbar → StageHeader；FullReviewSurface 空态文案 → FileWorkbenchViewer。
  - `m3-diff-worktree` / `workbench`：`#plan-changes-summary` 断言 → `data-diff-scope="all_plan"` + `#btn-review-merge`，并新增「切到 working_tree 也不暴露裸工作树合入」的加强断言。
  - `review-bench`：6 it → 5 it，删除项随 PlanChangesSummary 组件移除，行为不变量迁入统一 RightWorkbench 与 `step2c1b-review-write`（真实 hunkKey/expectedSha、409 不自动重试、缺键零写入、快照确认、批量闸门、合入/放弃取消防重复）。
  - `left-center`/`m2`/`phase3-ux`/`m4-polish-ui`：Topbar/子树/成员平铺按钮/CommandPalette shim → StageHeader/ExecutionSpine 反向断言/群菜单/WorkspaceCommandPalette，均保留或加强。
- 新增文件全部有消费者；`KitchenSinkPreview` 仅被 3 个测试文件引用；`main.tsx` 无条件挂载 `<App />`。独立重建（`build` exit 0）产物哈希与开发端一致（`app-NJCJT6NT.js`），bundle 中 `ui-preview`/`KitchenSinkPreview`/`kitchen-sink-preview` 0 命中 → 1R 生产入口守卫成立。
- 本批新增 CSS 行：0 裸色值（仅注释提及）；过渡时长全部 120/130/140/150ms；新增 `display:none`/`visibility:hidden` 逐条核对为合法（split-only 徽标、触屏 more 按钮、窄窗输入舱模型标签（保留 title 全称）、最大化离流隐藏中心面板）。

## 2. 自动化复跑【自动化】

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` exit 0。
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test`：**74 suites / 312 tests，0 fail / 0 skip / 0 todo**（日志 `.scratch/review-c/test.log`）。与开发端自报一致。
- B 批探针复跑 `node docs/design/evidence/review-b-r46/probe.mjs`（仅控制台输出，未触旧证据）→ `rerun-b-probe.json`：迟到 201 保稿、未知队列停止先确认且 abort 0 次、子任务 diff 真实请求、折叠保留待审阅对象、权限跨入口仅 1 次 POST 且 503 不复活、首 Esc 仅关命令面板、简报关闭不复活、abort_resume 如实回报 —— B-01..B-11 在 C 树全部保持。

## 3. 画面矩阵与几何【浏览器实测】

`screens.mjs`：1440×900 明暗 × 空会话 / 执行+阻塞 / 可见代码 Diff / 角色设置 = 8 张核心截图；另 1280×720、1024、1023、200% 缩放等效（720×450 CSS 视口，标注模拟）、无悬停（hasTouch）。全部脚本 `errors: []`。

- 空态：单顶栏、环境标签不重复、示例在输入区上方、点击只填草稿（paths 验证不发送、不覆盖既有草稿）。
- 执行+阻塞：单行 ExecutionSpine；权限卡分列实际请求/请求方（含信任档位）/目标路径/授权后果，无「被拦原因」；拒绝/仅允许本次/本会话允许齐全，主按钮为最小授权；停止 CTA + 运行操作可见。
- Diff：文件树默认收起（DOM 计数 0）；5 文件块 13 代码行，语法高亮 + 双列行号；同名 `packages/a/index.ts` 与 `packages/b/index.ts` 以路径前缀消歧；无钴蓝染色；计划外通道不暴露合入按钮。
- 角色：顶行分类 tablist，单列角色列表（无双左栏），选中行背景+浅色竖条（非蓝），技能绑定区可见，无蓝点徽章。
- 几何探针：各宽度 `documentElement` 0 横向溢出；闭合边框嵌套深度 ≤2；计数器/秒表 `tabular-nums` 生效；1023 从页首 Tab×12 焦点全部在视口内（B-08 保持）；无悬停时行操作 opacity 0、more 按钮可见、tap 打开行操作。
- 1024 暗色发现 C-01（见 §6）：根节点无滚动条但右栏控件被裁切 —— 正是 A-04 警告的「不以根节点无滚动条替代」情形。
- 视觉逐帧核验（analyze_image）：空态/执行/Diff/角色 明暗 8 帧 + 1024/1023/zoom200 + 还原/409/闸门/合入回执/快照确认/失败 + 无会话待办。亮色弱字「2.3∶1」的视觉估计被 DOM 实测否定（§4）。执行屏权限主按钮与停止按钮双实心焦点、Diff 统计三处出现等列为非阻塞观察（§7）。

## 4. 文字与焦点对比【浏览器实测，DOM 合成 WCAG】

`contrast.mjs` + `ln-contrast.mjs`（计算样式 sRGB 合成 + 相对亮度，逐背景）：

| 主题 | 非禁用文字最小 | 行号 .diff-ln | hunk 头 | 占位符 | 焦点环 |
| --- | --- | --- | --- | --- | --- |
| dark | 5.4039（.muted 13px） | 5.2694–5.3622 | 5.4039 | 15.7253 | 15.27–17.81（3px outline） |
| light | 4.7928（.muted 14px） | 4.6554–4.6777 | 4.9434 | 16.4491 | 14.12–17.50（3px outline） |

全部 ≥4.5∶1（文字）/ ≥3∶1（焦点），满足契约 4.2。亮色表面层级偏弱但靠细线/位置可辨（契约允许同色表面）。

## 5. 写入边界与六条路径【浏览器实测 + 标注模拟】

`writes.mjs`（真实磁盘项走真实 daemon，其余路由模拟）：

- 真实块级还原：POST 载荷 `diffScope=working_tree` + 真实 hunkKey（非 `__file__`）+ 非空 expectedSha；磁盘读数 hunk1 恢复、hunk2 保留修改；撤销后逐字节恢复原修改态。截图 10/11。
- 409 REVERT_CONFLICT：仅 1 次 POST 不自动重试，面板内红色告警 + toast 说明「文件已在外部修改…已刷新最新差异」，磁盘未动。截图 12。
- 守卫：空白 hunkKey 按钮禁用、二进制文件无块写表面，强制点击 0 请求。
- 计划审阅：拒绝 hunk 仅 decision POST、0 磁盘回滚；批量接受后合入按钮先禁用、勾选 bulkAck 后可用；合入回执取消 0 merge、放弃取消 0 cancel；延迟回执下双击确认仅 1 次 merge；单 Esc 退出最大化（escDebug 前后态记录）。截图 13/14。
- 快照恢复：对话框含工作区/快照分支+ID/创建时间/目标路径/覆盖后果五字段；取消 0 restore；模拟 500 后对话框保留 + 内联 alert「快照分支已被清理」，无误报成功。截图 15/16。
- 危险对话框初始焦点：快照=取消按钮，合入=「再看一遍」，均非破坏动作（`focus-dialogs.mjs`）。
- 角色技能：绑定/解除 → 保存（真实 PATCH）→ 整页重载 → daemon API 核实 skillIds 持久化。

`paths.mjs` 六条验收路径（鼠标+键盘+CDP 组字）：

1. 初次使用：TokenGate → 鉴权 → 示例填草稿不发送、不覆盖既有草稿 → CDP 组字「拆分」中 Enter 不发送 → 确认后正常发送清稿。截图 17。
2. 多任务与审批：跨会话待办抽屉处理权限（目标路径明示、无被拦原因）→ 返回原会话草稿保留；无会话权限独立详情「无关联会话 · 在此处理」、请求方「未提供」诚实标注。截图 19/23。
3. 运行与群聊：排队 1 条 → 停止确认明示「停止并清空 1 条待发消息」→ 取消保留队列（截图 18）→ Mod+Enter 插话 200 native → 切会话草稿不串 → 队列已知零时停止按契约直接 abort（clearedQueueCount 0 如实）→ 群聊下一位预测标注「预测」、点名预填 `@主控架构师`（截图 24）。
4. 变更与审阅：标题统计开 Diff → 最大化 → Esc 返回保留草稿/选区(5..11)/非零滚动位置(207→207)（`misc.mjs`，截图 29）；块回滚/撤销见 writes。
5. 交付与异常：409、合入/放弃取消、快照失败见 writes；角色保存一次性 500 → 内联 alert + 重试按钮 + 草稿保留 → 重试成功（截图 25）。
6. 配置与导航：Ctrl+K 输入非首角色名 → Enter 精准打开「安全合规审阅」；编辑 → Esc 未保存守卫（截图 20）→ 留下保存 → Esc 干净返回；Mod+4 记忆与规则 → Esc 返回；引擎不可用（drivers/models 模拟）→ 输入区「检查引擎」直达 → 返回原会话草稿保留（截图 21）；A 区 diff 挂起后快切 B 区，放行迟到响应不污染 B（截图 22）。
- 快捷键覆盖：Mod+K/B/\/Shift+\/N/1/2/3/4、Tab、Enter、Esc 均实测；嵌套 Esc（角色菜单→Ctrl+K→Esc 仅关面板→Esc 关菜单还焦点到触发器）通过。
- 命令面板 22–24 项（随 fixture），零待办时保留「待办与后台运行」入口（截图 30）；有待办时抽屉「待你处理 N」分组（2B-3 证据 + 本轮抽屉实测）。

## 6. C-01 · P1 阻塞 · 归属 1B-2（tokens.css）· 暗色 ≤1319px 响应式覆盖被选择器特异性失效

**复现步骤**　隔离 daemon + Chromium，暗色（`data-theme="dark"`），1024×768，打开右栏 Diff（`boundary-1024.mjs` / `27-dark-1024-clipped-controls.png`）。

**预期**　契约 4.3/4.4 与 A-04 要求 1024px 边界可用：`workbench.css:3009` 的 `@media (max-width:1319px)` 将 `--sidebar-w` 收至 232px、`--diffpane-w` 收至 390px，三栏合计 ≤1024，控件完整可达。

**实际**　暗色下媒体查询覆盖不生效：`tokens.css:8-9` 以 `:root, :root[data-theme='dark']` 声明 `--sidebar-w:260px; --diffpane-w:460px`，选择器特异性 (0,2,0) 高于媒体块内裸 `:root` (0,1,0)，变量恒为 260/460。实测 1024px：右栏右缘 1065（溢出 41px），`#btn-wb-close` 左缘 1029 **完全在屏外**，`#btn-wb-maximize` 右缘 1026 被裁，`还原此块` 右缘 1045 被裁；`.app-shell` overflow:hidden 且无横向滚动容器，鼠标不可达。1060px 仍溢出 5px；1100px 起恢复。亮色同宽度正常（390/232 生效，0 溢出，`28-light-1024-ok.png`）——亮色块未重声明这两个变量，裸 :root 媒体覆盖得以生效。根节点 scrollWidth=1024，仅查根滚动条会漏检（A-04 已警告）。

**影响**　1024–1065px 暗色用户无法用鼠标触及审阅台关闭/最大化/块还原按钮；返回路径虽存在（标题「收起变更」、Esc、Mod+B 收左栏），但契约要求的边界宽度控件可达性不成立。

**证据**　`boundary-1024-result.json`（双主题 × 1024/1060/1100/1280 定量）、截图 27/28、`.scratch/review-c/dbg-1024*.mjs` 调试轨迹。溯源：HEAD `tokens.css` 在裸 `:root` 声明布局变量（L227-228），媒体覆盖原本生效；本重构 A 批 token 重写将其并入主题限定选择器引入回归，B/C 未触及该机制。隔离 CSS 对照实验（无 data-theme 时 390/232 生效）确认根因为特异性而非产物陈旧。

**归属批次**　1B-2（tokens.css 属其范围）；2C-1a 的 Diff 布局为受害方，代码本身无需改动。

**回归用例**　修复后须证明：暗色 1024/1060/1100/1280 与亮色同宽度下 `--diffpane-w/--sidebar-w` 按媒体查询取值、`#btn-wb-close`/`#btn-wb-maximize`/`还原此块` 矩形完整在视口内；补静态或 DOM 回归（暗色 + ≤1319px 时计算样式断言），防止再次被主题选择器覆盖。

## 7. 非阻塞观察（不阻止放行，建议后续批次处理）

1. Diff 统计三处出现（标题胶囊/页签/范围行），较 Phase-0 的 4+ 处与合入按钮重复已收敛；页签原始总量与工具栏「排除被拒」口径并排易误读，建议页签随决定口径或加 tooltip。
2. 执行屏权限卡主按钮与输入舱停止按钮同为实心高亮，分居两个决策区（契约「每个决策最多一个强调按钮」满足），注意力竞争轻度。
3. 1024 暗色中央标题截断有 title 全称（符合 4.4 长路径规则）；中央宽度 340 vs 亮色 397 为 C-01 连带后果。
4. 409 截图时 toast 暂时遮挡面板内告警（告警持久、toast 自动消失），建议 toast 堆叠避让告警区。
5. 亮色文件/hunk 头条与代码区亮度差约 2–3%，靠细线分层，契约允许但可再加强。
6. 空态选中行在点击聚焦后显示行操作（`:has(:focus-visible)`），无悬停默认隐藏已探针证实；Phase-0 的永久泄漏已修复。

## 8. 未测项（沿 A/B 批声明，留后续）

- 系统输入法候选窗（本轮 CDP `Input.imeSetComposition` 模拟组字，非系统 IME）；macOS ⌘ 实键；浏览器原生 200% 缩放（本轮 720×450 CSS 视口等效，标注模拟）。
- 真实外部引擎端到端（fake CLI + 路由模拟）；Tauri 桌面壳外部编辑器；真实合入/放弃/快照恢复对用户仓库（禁止，仅隔离模拟 + 一次性仓库真实块回滚）。
- 全帧像素级审计未做，几何以 DOM 矩形与探针为准；截图经视觉模型逐帧核验。

## 9. 结论

C 批核心审阅写入边界、六条路径、对比度、焦点、生产入口守卫与 B 批回归全部独立复测通过；唯一阻塞为 C-01（暗色边界宽度布局回归，P1，归属 1B-2）。按协议退回 1B-2 修复并重验边界宽度，修复后回 C 批复审。关键路径证据齐全，不存在缺证据判通过的情形。