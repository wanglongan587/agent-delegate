# UI 重构三批验收 · 剩余事项清单（C 批 complete 后）

来源：C 批第二轮独立审核（2026-12-15，修订 63，ACCEPT C）。三批协议已 complete，本清单不属于原批次队列；后续处理另行立项，沿用证据/门禁惯例。逐项含证据、归属与建议处理方式。**记录不修**，除用户明确启动。

## 轨道 1 · 小型打磨（建议合并为一个 polish 小批，4 项小改 + 1 项补测）

> **状态：已完成并通过独立审核（2026-12-15）**。实施见 [TRACK1-POLISH-TASK.md](TRACK1-POLISH-TASK.md) 与 [ui-polish-t1 报告](../evidence/ui-polish-t1/REPORT.md)；Codex 复核见 [REVIEW.md 轨道 1 节](../execution/REVIEW.md) 与 [review-polish-t1 证据](../evidence/review-polish-t1/)。F1–F5 全部关闭，用户已于 2026-12-15 放行（见 REVIEW.md 放行记录），待用户提交。

| # | 事项 | 证据 | 归属区域 | 建议处理 |
| --- | --- | --- | --- | --- |
| F1 | Diff 统计三处出现，页签原始总量与工具栏「排除被拒」口径并排易误读 | [ui-3 REPORT §5.1](../evidence/ui-3/REPORT.md) | 2C-1a RightWorkbench 页签 | 页签随决定口径或加 tooltip；补口径断言 |
| F2 | 子任务作用域下右栏页签标题仍为「全部更改 (+N -M)」总量口径 | [review-b-r46 观察4](../evidence/review-b-r46/) | RightWorkbench 页签 | 标题随作用域命名（与 F1 同批处理） |
| F3 | 409 时 toast 暂时遮挡面板内持久告警 | [ui-3 REPORT §5.3](../evidence/ui-3/REPORT.md)、截图 12 | toast 堆叠 | 堆叠避让告警区；补 409 场景截图 |
| F4 | 1024 暗色面包屑末尾图标与统计徽标相邻较紧 | [r2-dark-1024.png](../evidence/ui-3/r2-dark-1024.png) | StageHeader/中央顶栏 | 间距或截断策略；有 title 全称，非可达性问题 |
| F5 | 1024px 手动拖拽分隔线至极限（max-width 680px）后内联 style.width 覆盖场景未测 | [1B-2 R4 未测项3](../evidence/ui-1b-2/REPORT.md) | RightWorkbench 拖拽 | 补一条浏览器探针：拖拽极限后控件仍可达、无溢出 |

## 轨道 2 · 设计取舍（需用户拍板后再动，勿自行决定）

> **状态：已完成并通过独立审核，用户已放行（2026-12-15）**。用户已拍板 F6（次级描边停止按钮）与 F7（仅加强亮色 Diff 局部三级分层 `#ECEEF2` / `#F3F4F6` / `#FAFAFB`）。实施见 [TRACK2-DESIGN-TASK.md](TRACK2-DESIGN-TASK.md) 与 [ui-design-t2 报告](../evidence/ui-design-t2/REPORT.md)；Codex 复核见 [REVIEW.md 轨道 2 节](../execution/REVIEW.md) 与 [review-design-t2 证据](../evidence/review-design-t2/)。F6–F7 全部关闭，用户放行并授权 Codex 代为提交（产品 `acc476c`，见 REVIEW.md 放行记录）。

| # | 事项 | 证据 | 取舍点 |
| --- | --- | --- | --- |
| F6 | 执行屏权限主按钮与停止按钮双实心焦点，分居两决策区 | [ui-3 REPORT §5.2](../evidence/ui-3/REPORT.md) | 契约「每决策区最多一个强调按钮」已满足；是否弱化停止按钮为次级样式属视觉方向决策 |
| F7 | 亮色文件/hunk 头条与代码区亮度差约 2–3%，靠细线分层 | [ui-3 REPORT §5.4](../evidence/ui-3/REPORT.md) | 契约允许同色表面；加强分层会改变 A 批已确认的 R3 方向，需用户确认 |

## 轨道 3 · 实机/真实环境补验（审核协议禁止或本机不可覆盖）

> **状态：已完成并通过独立审核，用户已放行（2026-12-15）**。本机全部实机补验完成并修复 2 项真实环境缺陷（T3-1 Claude Code Windows OAuth 探测、T3-2 Tauri 原生文件夹对话框父窗口归属）；Codex 独立复核见 [REVIEW.md 轨道 3 节](../execution/REVIEW.md) 与 [review-realenv-t3 证据](../evidence/review-realenv-t3/)，用户已放行，待用户提交。实施与证据见 [TRACK3-REALENV-TASK.md](TRACK3-REALENV-TASK.md) 与 [ui-realenv-t3 报告](../evidence/ui-realenv-t3/REPORT.md)。F8、F9、F11（`claude-code` + `codex` 全闭环，`opencode` 本机 0 凭据标 `SKIP_NO_CREDENTIALS`）、F12（独立沙盒仓库全流程真实写入）、F13（隔离 Tauri WebView2 桌面壳）全部实机通过；F10 已交付 [f10-macos-checklist.md](../evidence/ui-realenv-t3/f10-macos-checklist.md)（待 Mac 设备实机补录）。

| # | 事项 | 现状 | 建议处理 |
| --- | --- | --- | --- |
| F8 | 系统输入法候选窗（Windows 原生微软拼音） | CDP 组字已验证逻辑，系统候选窗未实测 | **本机可做**：真实浏览器 + 系统 IME 走「组字不发送/候选选择」路径，留截图与轨迹 |
| F9 | 浏览器原生 200% 缩放 | CSS 视口等效已测（720×450） | **本机可做**：真实 Ctrl+Plus 至 200% 复测四屏溢出/焦点/可达 |
| F10 | macOS ⌘ 实键 | platform.ts 已按平台映射，未实机 | 需 Mac 设备；给出按键清单（⌘K/B/\/N/1..4/Enter/Esc）由用户实机走查或远程协助 |
| F11 | 真实外部引擎端到端 | fake CLI + 路由模拟已覆盖协议面 | 真实 CLI（claude-code/codex）+ 隔离演示仓库冒烟：发送→排队→插话/abort_resume→停止→审批；需引擎凭据，用户授权后执行 |
| F12 | 用户仓库真实合入/放弃/快照恢复 | 审核禁止；一次性仓库真实块回滚已验证 | 属产品真实使用路径：用户指定演示仓库明确授权后做首用冒烟，或留作用户验收清单 |
| F13 | Tauri 桌面壳 | 未测 | 视产品计划；若启用需单独批次覆盖壳内 WebView 快捷键/文件对话框 |

## 轨道 4 · 观察修复微批（O1–O3）

> **状态：已完成实现、先红后绿/变异验证与隔离实机复跑，并通过独立复核（只读核验，`PASS OBS-T4`）；用户已于 2026-12-15 放行并指示提交（测试 `6d3ae05`，文档与证据为本记录所在提交）**。用户指示「开① 微批处理 O1–O3」启动；产品代码零改动（仅 O1 改测试文件，O2/O3 为探针与 PS 脚本副本 + 新证据目录）。任务卡见 [TRACK4-OBS-TASK.md](TRACK4-OBS-TASK.md)，交付报告见 [ui-obs-t4/REPORT.md](../evidence/ui-obs-t4/REPORT.md)，独立复核见 [REVIEW.md 轨道 4 节](../execution/REVIEW.md) 与 [review-obs-t4/REPORT.md](../evidence/review-obs-t4/REPORT.md)。旧 `ui-realenv-t3` / `review-realenv-t3` 证据未改动。

| # | 事项 | 处理结果 | 证据 |
| --- | --- | --- | --- |
| O1 | T3-1 隔离守卫测试恒真 | 测试 3 换 host-login stub + host 对照断言；移除隔离门变异恰红，交付版 3/3 绿，claude-code 套件 77/77 | `o1-mutation-red.log`、`o1-delivered-green.log`、`o1-claude-code-suite.log` |
| O2 | F9 探针幻影选择器 | 修正版探针副本改 `.perm-surface` 并重跑 F8/F9 exit 0：执行屏 `.perm-surface` 与主按钮 `exists/visible/inViewportX` 全 true，四屏横向溢出 0 | `f8-f9-result.json`、`f9-02-execution-approval-dark-zoom200.png`、`o2-probe.diff` |
| O3 | F13 探针编码脆弱 + 截屏伪影 | 两个 PS 脚本副本 param 后显式 UTF-8；关框后补拍 `f13-02b` 证明主窗口已渲染；重跑 exit 0，中文标题往返正常、对话框 Esc 干净关闭、进程全回收 | `f13-tauri-desktop-result.json`、`f13-02b-tauri-after-dialog-close.png`、`o3-*.diff` |
| O4 | F11 首跑 step4 痕迹说明 | **未在本批范围，保持开放**。顺带发现 `probe-f11-ui-real-engines.mjs` L398/L420 亦用 `.inline-approval-card` 幽灵选择器（与 O2 同源），可能为首跑 step4 `permCardAppeared:false` 原因之一，留待 O4 核实 | 本批任务卡「约束与边界」 |

- **新观察（不阻塞）**：F13 补拍 `f13-02b` 显示按 Esc 取消原生文件夹对话框后，首次引导页误显「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」并展开粘贴输入。根因：Rust `pick_local_folder` 取消返回 `Ok(None)`，`desktop-bridge.ts pickLocalFolder()` 与「非 Tauri 无选择器」都归一为 `null`，`FirstRunView.handlePickFolder()` 对 `null` 一律显示该降级提示。属既有产品交互缺陷，本批按边界不改产品逻辑，建议列为 O5 另行立项。
- **F9 既有细节（非本批引入）**：200% 执行屏处于纵向滚动位置，`.perm-surface` rect `top:-60`（卡片顶部从「请求方」起可见），主决策按钮三枚完整在视口内，横向溢出 0；与轨道 3 旧截图一致。

## 轨道 5 · O5 观察修复微批

> **状态：已完成并通过独立复核（`PASS OBS-T5`），用户已于 2026-12-16 放行并指示提交（产品与回归测试 `ff92116`，文档与证据为本记录所在提交）**。轨道 4 新观察 O5 已关闭；任务卡见 [TRACK5-O5-TASK.md](TRACK5-O5-TASK.md)，交付报告见 [ui-obs-t5/REPORT.md](../evidence/ui-obs-t5/REPORT.md)，独立复核见 [REVIEW.md 轨道 5 节](../execution/REVIEW.md) 与 [review-obs-t5/REPORT.md](../evidence/review-obs-t5/REPORT.md)。O4（F11 首跑 step4 痕迹说明）保持开放，不在本批范围。

| # | 事项 | 处理结果 | 证据 |
| --- | --- | --- | --- |
| O5 | Tauri 桌面壳取消原生文件夹选择器后误显降级提示并展开粘贴路径表单 | `FirstRunView.handlePickFolder()` 通过 `isTauriDesktop()` 分流：Tauri 取消静默 no-op 并清旧提示、选中路径照常导入、非 Tauri 保留诚实降级、抛错安全 catch（兼容 `Error` 与字符串拒绝）；bridge 契约与 Rust/daemon/shared 零改动。先红后绿 + HEAD 变异复现 2 红 / 修复版 4 绿；Web 全量 78 套 326 项全通过；实机 Tauri WebView2 独立复跑 exit 0，取消后 `fallbackNotePresent:false`、`pasteInputPresent:false`、`importButtonPresent:false`、焦点回到主按钮，零孤儿进程 | `track5-o5.test.tsx`、`o5-red.log`、`o5-green.log`、`f13-tauri-desktop-result.json`、`f13-02b-tauri-after-dialog-close.png`、`review-obs-t5/REPORT.md` |

- **非阻塞观察（沿复核记录）**：F13 原生对话框默认落点显示本地路径与目录名（与轨道 3/4 相同，仅 Esc 取消零写入）；`f13-02` 模态时刻主窗口空白为已知 DWM 伪影；交付报告「busy 保护」措辞可更精确（入口检查既有 busy，原生对话框由 Tauri 模态阻断）。

## 轨道 6 · O4 观察修复微批

> **状态：已完成并通过第五轮独立复核（`PASS OBS-T6`），用户已于 2026-12-16 授权放行并提交（提交 `docs(design): record Track 6 O4 task, review, and evidence`）**。用户于 2026-12-16 指示「开一个 O4 小批」启动；产品源码零改动（仅探针修正版副本 + 确定性夹具 + 证据目录），旧 `ui-realenv-t3` 等六套历史证据未改动（SHA-256 前后一致）。任务卡见 [TRACK6-O4-TASK.md](TRACK6-O4-TASK.md)，交付报告见 [ui-obs-t6/REPORT.md](../evidence/ui-obs-t6/REPORT.md)。

| # | 事项 | 处理结果 | 证据 |
| --- | --- | --- | --- |
| O4 | F11 首跑 step4 痕迹说明与同源探针幽灵选择器 | 根因核实：首跑 `permCardAppeared:false` 为主探针假阴性，非频道信任档位差异——① L398/L420 幻影选择器 `.inline-approval-card`（源码 0 命中，实际 `.perm-surface`）；② 仅换选择器后 `r1` 仍失败（resolve 200 却报 `permCardAppeared:false` 并读旧回复），再定位固定 65s/12s 提前退出竞态、第二循环点击不记账、旧 agent 消息误关联。经四轮独立复核 FAIL（`review-obs-t6` / `-r2` / `-r3` / `-r4`，历史保留）逐项补救：卡片与 pending requestId 精确绑定；resolve 按点击前 `resolveRequestLog.length` 阈值绑定 `requestSeq`，并把每次点击后登记的全部 resolve 请求与响应/失败逐一对账（responded/failed/unsettled；在途未响应 fail-closed，turn 空闲 5s 宽限 + 完成 600ms 沉降复核；结果含 `resolveRequestCount/resolveResponseCount/resolveUnsettledCount/resolveInvalidCount`）；Step 3/Step 4 改用各自全新 planner 频道强隔离（`step3FreshChannel/step4FreshChannel:true`，Step 3 另校验 `step3BoundRunId===steerResp.body.runId`）；Step 4 基线门禁（无 pending/无活动 WS run/composer 空闲/零历史；未就绪不发消息）+ WS `message.created`→首个非终态 `run.*`→权限 runId→最终回复 `metadata.runId` 正向链 + createdAt 有限性与先后校验；结果新增 `step4ChannelId/step3ChannelId/boundStep4UserMsgCreatedAt`。确定性夹具 10 案例 A–J（含 H 完成前延迟重复 500、I 非全新频道、J 在途重复未响应）旧版 `r1` 恰红、最终版 10/10 绿。第五版最终真实复跑（16:43–16:47）exit 0 / `errors: []`：`claude-code` 与 `codex` 各自 Step1–4 全过（全新频道、卡片真实、200 allow_once、最终回复含 `123456`、`resolveRequestCount=resolveResponseCount=1`、`resolveUnsettledCount=resolveInvalidCount=0`、全部绑定/归属/完成字段 true、`bindingFailure=null`）；`opencode` 仍 0 凭据 SKIP | `probe-f11-ui-real-engines.mjs`、`o4-probe.diff`、`o4-static-evidence.txt`、`o4-step4-wait.test.mjs`、`o4-harness-red-r1-r5.log`、`o4-harness-green-r5.log`、`r1/`…`r6-review4-stage/`、`o4-f11-ui-real-engines.log`、`f11-ui-real-engines-result.json`、`f11-claude-code-03-real-permission-card.png`、`f11-codex-03-real-permission-card.png`、`ui-obs-t6/REPORT.md` |

- **未测项**：无（`opencode` 仍按既有约定 `SKIP_NO_CREDENTIALS`；`codex` 已在 16:43 后的最终实跑中通过并 `errors: []`）。四轮历史 FAIL 报告保留在 `review-obs-t6/`、`-r2/`、`-r3/`、`-r4/`；第五轮复核 `review-obs-t6-r5/` 结论 `PASS OBS-T6`，独立复跑旧版红 / 第五版 10 案例绿，并补测长期无响应与请求失败均 fail-closed。
- **整体收尾（2026-12-16）**：O4 关闭后，UI 重构三批、轨道 1–6 的全部代码/文档开发任务已结束；产品源码相对 `a051677` 零改动，全部交付为探针副本、证据与台账文档并已提交推送。唯一未执行的验收项是 **F10 macOS `⌘` 实键走查**（`docs/design/evidence/ui-realenv-t3/f10-macos-checklist.md`）：受 Windows 本机无 Mac 设备限制，保留为用户侧硬件待验项，不伪造通过、不计为待开发代码。
## 处理约定

- 轨道 1 若启动：按原惯例开小型 polish 批（任务卡 + 证据目录 + 先红后绿回归 + Codex 复核），不复用已 complete 的三批队列，不重 init。
- 轨道 2 未获用户决定前不动代码。
- 轨道 3 的 F11/F12 涉及真实引擎与真实仓库写入，必须先获用户明确授权与目标仓库指定；其余不触碰用户仓库。
- 本清单与三批证据（docs/design/evidence/）共同构成交接输入；历史轮次不删除。