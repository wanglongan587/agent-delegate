# Agent Delegate · Presence v6 第三轮独立只读复审与合入裁决（Round 3 Final Audit）

- 复审日期：2026-12-21
- 复审类型：第三轮独立只读复审（未修改任何生产代码、样式、既有/新增测试、`prototype/`、`PI-V6-FINAL-ACCEPTANCE.md`、`PI-V6-ROUND2-ACCEPTANCE.md`、`evidence/final-acceptance/` 与 `evidence/round2-acceptance/`；仅新增本报告与 `evidence/round3-acceptance/`，临时脚本均位于系统临时目录）
- 复审对象：`D:/project/ad-worktrees/refactor-presence-v6-visual-align`
  - 分支：`refactor/presence-v6-visual-align`
  - HEAD：`776881f0c3123d618ff4a2655339360ed3d8ca58`（`776881f`，含 Round 2 报告与证据）
  - 工作区：含 Antigravity 两轮未提交改动：26 个已跟踪文件修改（`+2080/-284`，含 `V6-DESIGN-SYSTEM.md` 的 17 行 diff）、2 个未跟踪新增测试文件（`requirement-card-extraction.test.ts`、`v6-visual-align.test.tsx`）及 `evidence/final-acceptance/after-fix*` 证据
- 复验基线：`PI-V6-ROUND2-ACCEPTANCE.md`、`evidence/round2-acceptance/round2-measurements.json`、`V6-DESIGN-SYSTEM.md`

---

## 1. 最终裁决

**有条件通过**（**当前工作区原样不得直接合入**；须先关闭 **P1-R3-1** 与 **P2-R3-1**，并重跑 M3 E2E 与全量测试后再合入）。

核心裁决理由（5 条）：

1. **P2-R2-1 移动端理由展开主验收已独立通过**：390×844 light/dark 折叠态头部 48 + 路由条 55.55 = **103.55px**（≤110），保持短理由；点击后可见 DOM 文本完整呈现 `理由：你点名了 Security Reviewer，Security Reviewer 此后还没有发言`，高度 19.55→37.09px、自然折行，`scrollWidth=366 = clientWidth=366`、页面 `scrollWidth=clientWidth=390`；键盘 Enter/Space 切换且不滚动；1440 桌面单行 grid 无重叠；超长无空格角色名展开零横向溢出。但**本轮引入一个 P1 回归**：`@media (max-width:1023px)` 对折叠态理由加 `nowrap/ellipsis/overflow:hidden`，违反 `room.css` 文档化契约并使既有 `m3-roundtable-assets.mjs` 在 900 视口确定性失败（exit 1，见 P1-R3-1）；另有同构下一位切房间不重置展开态的 P3 边界（P3-R3-1）。
2. **P2-R2-2 后端结构化提炼已落地且诚实兜底完整，但存在每请求资源泄漏**：`POST /api/channels/:id/requirement-cards` 已走 `extractFromRoom`；只读/禁工具/不绑工作区/抑制 WS 事件参数（`disableAllTools:true`、`workspaceBound:false`、`readOnly:true`、`suppressBusEvents:true`）均在 `DriverRunService` 实际生效；标题锁定真实频道标题、基线未回应点名与 metadata 路径完整合并、无认证适配器/回显/坏 JSON/超时/空文本均回退确定性卡片并返回 201，前端 `#room-card-incomplete` + 重新提炼 + 继续讨论浏览器实测可用。但实测每次成功提炼留下 **1 个未回收 MCP session + 1 个保留 5 分钟的持久池 CLI 进程 + 1 条 run 记录**（2 次后 2/2/2/2 累积，见 P2-R3-1），因测试夹具用 `keepCompletedSessions:false` 而漏检；解析/提示词另有若干 P3 边界（P3-R3-2~5）；真实 CLI 未执行真实链路验证（本机仅有凭据文件，见 §3.5）。
3. **P2-R2-3 `ws-client.ts` 守卫根因修复有效，未掩盖真实连接错误**：守卫仅在 `webSocketFactory === defaultWebSocketFactory` 且 `wsUrl === 'ws://127.0.0.1:0/ws'` 时触发；真实浏览器必有 `location`，Tauri 在 `loginWithToken→connect` 前先 `setWsUrl`，自定义 factory 直接绕过，真实连接错误路径不受影响。既有 `step2b3-inbox-approvals.test.tsx` 零修改；该文件连续 3 次 11/11 通过，B-11 用例 pattern 连续 3 次 2/2 通过；全量 `pnpm -r test` 4 次中 run1/run3/run4 exit 0（run3/run4 为连续干净复跑），run2 在并发临时诊断负载下 3 个无关性能敏感 daemon 测试超时失败（不是 B-11，见 §4）。守卫后无 `location` 时先 `connect()` 被拦截、再 `setWsUrl()` **不会自动重连**（测试注释与断言不匹配，P3-R3-7）。
4. **构建/类型检查/红线/P3 保持全部通过**：`pnpm -r build` exit 0、`pnpm -r typecheck` exit 0；浏览器独立复验 1440 输入框 frame 98px（≤120）、390 输入框 96px（≤135）、390 线程头 52px（≤64）、390 圆桌折叠顶 103.55px（≤110）、明暗切换及刷新持久化正常、所有测量场景 `scrollWidth <= clientWidth`、`pageErrors=0`、`consoleErrors=0`。原型/第一轮报告/第二轮报告/round2 证据/既有测试/`package.json`/`pnpm-lock.yaml` 均零改动；P3 四项保持（含迁移记录仍 28 行）。
5. **`V6-DESIGN-SYSTEM.md` 17 行 diff 与实现一致，可随 PR 合入**：逐条核对色彩 token、根字号 14px/1.5、`--fs-body` 保留、gutter、h1-h4 间距、回合间距 34/27、设置 200+772/860、≥1660 自动展开重评语义、窄屏抽屉宽度统一，均与代码/实测吻合；建议 PR 描述注明设计规范同步更新并请设计 owner 过目，但不构成阻断。

> 合入前必改项（阻断）：
> 1. **P1-R3-1**：收窄移动端折叠理由的 `nowrap/ellipsis` 样式作用域（如仅 `≤720px` 或容器 `≤580px`），使 900 视口恢复可完整阅读并让 `node tests/e2e-wave2/m3-roundtable-assets.mjs` exit 0（禁止修改该既有测试来迁就）。
> 2. **P2-R3-1**：提炼 run 结束后释放会话与热进程（在 `finally` 调 `driverRunService.disposeSession(sessionId)`，或提供 ephemeral/不保留会话的创建选项），并补一条 `keepCompletedSessions:true` 的回归断言。

---

## 2. Round 2 剩余三项关闭判定表

| 编号 | 自报（Round 2 / after-fix-r2） | 独立实测（本轮） | 关闭状态 | 遗留边界 / 证据 |
| --- | --- | --- | --- | --- |
| **P2-R2-1** 移动端圆桌“理由展开”显示完整原话 | after-fix-r2：390 light 折叠 header 48、queue 55.5、combined 103.5、reason h 19.55；展开 queue 73.1、combined 121.1、reason h 37.09，文本完整；键盘 Enter/Space；dark 同值；thread390 composer 92；mobileMoreItems `["群成员与默认回复 (3)"]` | **主验收通过**：light 390 折叠 48+55.55=**103.55**、reason h 19.55、文本 `理由：被点名，尚未发言`、title 完整原句；展开 queue **73.09**、combined **121.09**、reason h **37.09**、可见文本完整原句、`scrollWidth=clientWidth=366`、doc 390/390 delta 0；收起恢复 103.55/19.55。dark 390 折叠 103.55、展开 reason h 37.09、文本完整、delta 0。键盘 Enter 展开/Space 收起且 `scrollY` 与 `#center-stream.scrollTop=131` 不变、aria/data 同步。1440 桌面折叠 combined 118；展开 lead/why/actions 同一行（why x=558.58 w=711.42），两两 overlap=0、doc delta 0。超长无空格名 390 展开 h=89.73、scroll 366/366、doc delta 0。更多菜单：群聊 `["群成员与默认回复 (3)"]`（点击打开成员弹窗成功），线程 `["系统日志"]`；`#room-req-create` 可见、桌面群菜单在移动端隐藏。 | **已关闭（主验收）**，带 P1 回归与 P3 边界 | ① **P1-R3-1**：≤1023px 折叠理由 nowrap/ellipsis 导致 900 视口 M3 E2E 失败；② **P3-R3-1**：同构下一位跨房间切换不重置展开态（实测 A→B `data-expanded` 仍 `true`）；③ “待办与运行/返回来源”为条件项（有 attention/running/later/brief 或 navigationOrigin 时才出现；侧栏/StageHeader 另有待办入口）；外部编辑器仅在 Tauri webview 出现，Chromium 无法覆盖；群聊菜单无系统日志（桌面群聊同样无该按钮，非本轮回退）。证据：`evidence/round3-acceptance/roundtable-collapsed__390x844__light.png`、`roundtable-reason-expanded__390x844__light.png`、`roundtable-collapsed/expanded__390x844__dark.png`、`roundtable-reason-expanded__1440x900__light.png`、`roundtable-longname-expanded__390x844__light.png`、`mobile-more__390x844__light.png`、`round3-measurements.json` |
| **P2-R2-2** 圆桌需求卡后端结构化提炼 | Round 2：后端 diff=0，仅前端兜底；after-fix-r2：1440 卡片 `#room-card-incomplete`、重新提炼、继续讨论存在；未报后端/解析器细节 | **功能与诚实兜底通过**：`createFromRoom` 零改动且 `m3-room-contracts.test.js` 9/9 通过；`extractFromRoom` 经 `fake-claude [scenario:extract-requirement-card]` 解析 5 栏并持久化，标题未被模型篡改（测试含篡改 title 被忽略）、基线未回应点名与 metadata 路径保留并合并；happy-chat 回显 → `null` → 确定性空字段；空文本/坏 JSON/失败/超时（含 abort 调用）全部回退 201 且不伪造；无已认证适配器直接跳过 `create`；并发/删除/关店边界已实测（见 P3-R3-6）；浏览器 1440 点击收敛提炼生成卡片（五栏占位 + 说明 + 按钮），点重新提炼期间按钮 `正在重新提炼…` 且 disabled，POST 201，卡片数 1→2，恢复 `重新提炼`、无错误；继续讨论聚焦 `#composer-input`；转交后 h1/侧栏/API 标题均为 `需求：架构红蓝评审：归一化归属`，交接卡保留说明/继续讨论/回到圆桌。 | **有条件关闭**（功能/兜底通过；**P2-R3-1 资源泄漏待修**；真实 CLI 未验证） | ① **P2-R3-1**：每次成功提炼泄露 MCP session + 5 分钟热进程；② P3 解析边界（路径过滤误杀 Makefile/Dockerfile、占位词变体漏网、fenced sentinel 整包拒绝、首个无关 JSON fence 抢先、坏类型 key 遮蔽 snake_case）；③ 真实 CLI 仅检查凭据文件，未执行真实 API 回合；④ 频道删除竞态 500、并发重复落库 P3。证据：`round3-measurements.json`（`reqCardCreate`/`reqCard.reextract`/`handoff`）、`roundtable-reqcard__1440x900__light.png`、`roundtable-handoff__1440x900__light.png`、临时脚本 `/tmp/r3/adversarial-parse.mjs`、`/tmp/r3/leak-check.mjs`、`/tmp/r3/race-check.mjs` 输出（见 §3） |
| **P2-R2-3** `ws-client.ts` 守卫与 B-11 稳定性 | Round 2：B-11 首次全量失败（通知标题拿到 `实时连接提示`），隔离通过；after-fix-r2 无测试统计 | **守卫与 B-11 隔离稳定性通过，未掩盖真实错误**：既有 `step2b3-inbox-approvals.test.tsx` 零 diff；该文件连续 3 次 11/11 通过（4.7/3.8/4.0s），B-11 pattern 连续 3 次 2/2 通过；全量运行 web 套件在 run1/run2/run3/run4 均 471/471 通过（run2 失败的是 3 个无关 daemon 性能敏感测试）。守卫条件核对：仅默认 factory + 未绑定 port 0 URL；真实浏览器/Tauri 顺序/自定义 factory 均不会误触发，不会吞真实连接错误；重连逻辑未改。 | **已关闭**（守卫根因有效）；边界 P3 | ① **P3-R3-7**：无 `location` 时 `connect()` 被拦截后，`setWsUrl()` 只更新 URL 不重连，测试注释 `:1104` 声称“enables connecting”但未断言再次连接；`globalThis.location` 之后就绪也不会自动重试，需再调 `connect()`；② 全量 run2 在并发诊断负载下出现 3 个无关性能超时（非 B-11，clean run3/run4 均 exit 0）。证据：`/tmp/r3/b11-*.log`、`/tmp/r3/b11p-*.log`、`/tmp/r3/test*.log` |

### 2.1 自报（after-fix-r2）与本轮独立实测差异（单独列出）

| 项目 | 自报 | 独立实测 | 差异/说明 |
| --- | --- | --- | --- |
| 390 light 折叠 header/queue/combined | 48 / 55.5 / 103.5 | 48 / 55.55 / 103.55 | 一致（四舍五入） |
| 390 light 展开 queue/combined/reason h | 73.1 / 121.1 / 37.09 | 73.09 / 121.09 / 37.09 | 一致 |
| 390 dark 展开 reason h/combined | 73.1（queue）/121.1 | 73.09/121.09/37.09 | 一致 |
| 390 `thread390.composerFrameH` | 92 | **96**（light 与 dark 均 96；`#composer-mount` 114） | **不一致**（均 ≤135；本轮线程为转交后规划频道，自报未说明场景/主题，疑为不同线程/滚动状态；不影响阈值） |
| 1440 卡片 / incomplete / 重新提炼 / 继续讨论 | 全部 present，文案一致 | 全部 present，完整文案一致；重提炼 201、卡片 1→2、继续讨论聚焦 composer | 一致（自报未报 API 计数） |
| 移动端更多菜单项 | `["群成员与默认回复 (3)"]` | 群聊同值；线程为 `["系统日志"]` | 一致（自报仅测群聊） |
| 切频道展开态重置 | 未上报 | **同构下一位房间不重置（FAIL）**，不同下一位重置 | 自报未覆盖的边界缺陷 |
| M3 E2E 兼容性 | Round 2 未给出 E2E 结果；after-fix-r2 未提 | **exit 1**：900 视口理由被 nowrap/ellipsis 截断（10s） | **自报未覆盖的回归** |
| 后端提炼资源占用 | 未上报 | 每次提炼 MCP session + 热进程累积（1→2） | 自报测试夹具 `keepCompletedSessions:false` 未覆盖生产配置 |
| 测试数量 | Round 2：web 470、daemon 919 项 | web **471**（+1 ws 守卫用例）、daemon **926**（+7 提炼用例） | 与新增测试文件数量吻合，非弱化既有测试 |

---

## 3. 代码深度审查发现（按 P0 / P1 / P2 / P3 分级）

### P0（阻断）

- 无。

### P1（阻断合入，须修复后重跑）

#### P1-R3-1　≤1023px 折叠理由 `nowrap/ellipsis/overflow:hidden` 破坏既有 M3 E2E 契约

- 位置：`packages/web/src/client/styles/presence-surfaces.css:720-724`（`@media (max-width: 1023px)`），重复规则在 `:768-772`（`@container reading (max-width: 760px)`）。
- 契约：`packages/web/src/client/styles/room.css:6` 明确“理由必须可完整阅读：允许换行，禁止 nowrap / ellipsis / overflow hidden”；既有 E2E `tests/e2e-wave2/m3-roundtable-assets.mjs:140-153` 在 `[900,1280,1440,1920]` 四个视口断言 `reasonClipped === false`（`whiteSpace !== nowrap && overflow !== hidden && textOverflow !== ellipsis`），`assertViewportGeometry` 由 `:767-771` 调用。
- 复现：`AD_SHOT_DIR=<tmp> node tests/e2e-wave2/m3-roundtable-assets.mjs` → **exit 1（10s）**：
  `ASSERTION FAILED: 视口 900 · 理由未被 nowrap/ellipsis 截断 · 圆桌 :: {"overflowX":0,"queueVisible":true,"reasonFits":true,"reasonClipped":true,"streamWidth":900,"headClipped":false}`（调用栈 `m3-roundtable-assets.mjs:153 ← :768`）。
- 影响与范围：脚本在失败前已跑完 ①–⑧（真实回合、点名、需求卡创建/五栏/转交、群成员弹窗、记忆与规则、引擎 chip、角色工坊，截图 01–07 已产出），说明 **`extractFromRoom` 接入未破坏这些既有断言**；失败点是 900 视口（平板/紧凑桌面）的应用 CSS，而非后端。首挂导致 900 之后（1280/1440/1920、assets、深色、运行期 console/network）断言本轮未执行；修复后必须完整重跑至 PASS。
- 严重度：**P1**（既有 E2E 确定性失败 + 文档化可读性契约被违反）。
- 建议：把 `:not([data-expanded='true'])` 的 `nowrap/ellipsis/hidden` 限定到真正需要压缩的移动端范围（如 `@media (max-width: 720px)` / 容器 `≤580px`），或 721–1023px 保持多行可读（900 下 876px 宽完全放得下整句）；不要修改现有测试。

### P2（须处理）

#### P2-R3-1　每次成功提炼泄漏 MCP session、sessionTokens、run 记录与 5 分钟热 CLI 进程

- 位置：
  - `packages/daemon/src/group/requirement-card-service.ts:680-704`：以显式且唯一的 `sessionId: \`req_card_extract_${this.idGenerator()}\`` 调 `driverRunService.create({... disableAllTools, workspaceBound:false, readOnly:true ...}, { suppressBusEvents:true, mcpSessionRole:'group_member' })`；`:719-735` 的清理只删 `activeExtractionRunIds` 并 abort，不调用 `disposeSession`。
  - `packages/daemon/src/cli/m5-serve-config.ts:657` `keepCompletedSessions: true`；`:556-557、568、579` 生产驱动启用 `keepMcpSessionAcrossTurns: true` 与 `persistentSessionPool: true`。
  - `packages/daemon/src/server/driver-run-service.ts:1473、1726` `keepSession = this.keepCompletedSessions && status === 'completed'` → 不调用驱动 `disposeSession`、不 revoke `mcpServer` session、不删 `sessionTokens`（`:967` 写入，keep 分支未删）；`session-process-pool.ts:4` 热进程默认保留 `5 * 60_000` ms。
  - 测试夹具掩盖：`packages/daemon/src/group/requirement-card-extraction.test.ts:178` 用 `keepCompletedSessions: false`，未覆盖生产配置。
- 复现（`/tmp/r3/leak-check.mjs`，按生产参数 `keepCompletedSessions:true` + ClaudeCodeDriver `persistentSessionPool:true, keepMcpSessionAcrossTurns:true` + `fake-claude [scenario:extract-requirement-card]`）：
  - BEFORE：`mcpSessions=0, sessionTokens=0, runRecords=0, driverPool=0`
  - 第 1 次 `extractFromRoom` 后：`mcpSessions=1, sessionTokens=1, runRecords=1, driverPool=1`，`mcpSessionIds=["req_card_extract_bd8af11b-..."]`
  - 第 2 次后：`mcpSessions=2, sessionTokens=2, runRecords=2, driverPool=2`，等待 300ms 不下降。
  - 即使解析回退（happy-chat 回显），CLI 运行状态仍是 `completed`，同样触发保留分支。
- 影响：每次“收敛提炼/重新提炼”（或直接 API）都会永久累积 `McpPermissionServer.sessionsById`/`DriverRunService.sessionTokens`/`runs` 条目直到 daemon 退出，并在 5 分钟内留下一个真实 CLI 热进程；重复重试/多房间可无界抬高内存与子进程数。属资源安全缺陷。
- 严重度：**P2**（必须修，门槛低：在 `finally` 中 `await driverRunService.disposeSession(sessionId).catch(()=>{})`，或给 `create` 增加不保留会话的 ephemeral 选项；并补 `keepCompletedSessions:true` 回归测试断言 `mcpServer.getSession(sessionId)===undefined` 与 `driverPool.size` 回落）。

### P3（轻微 / 边界 / 可维护性）

#### P3-R3-1　圆桌切频道时“同构下一位”不重置理由展开态；无下一位时按钮语义空转

- 位置：`packages/web/src/client/components/room/RoomRoutingSpine.tsx:83-88`（`useEffect(() => setReasonExpanded(false), [next?.agentId, next?.reasonText])`），`CenterEditorialStream.tsx:2653` 渲染 `RoomRoutingSpine` 无 `key={activeChannel.id}`；`:142-161` `role="button" tabIndex={0} aria-expanded` 在 `next===null` 时仍可聚焦/切换。
- 复现（浏览器）：房间 A `架构红蓝评审：归一化归属` 展开理由（`data-expanded="true"`）→ 切到房间 B `架构红蓝评审：同构房间`（同一 Security Reviewer、同一 reasonText）→ 页面 h1 已变为 B，但 `#room-next-reason` 仍 `data-expanded="true"`、`aria-expanded="true"`、文本仍是展开后的完整句；切到“超长角色名测试”（不同 next）则重置为 `false`。`round3-measurements.json.checks.channelSwitch`。
- 影响：窄边界（两房间下一位与理由文本完全一致）下展开态泄漏到新房间，仍可读但不符合“切频道重置”预期，折叠高度也会变成展开高度（121.09>110）。修复：`key={activeChannel.id}` 或在依赖中加入频道 id；`next===null` 时不要暴露可切换的 `aria-expanded`/`role=button`。严重度 **P3**。

#### P3-R3-2　`isLikelyCodePath` 误杀合法无后缀文件与企业文件名、误放版本号

- 位置：`packages/daemon/src/group/requirement-card-service.ts:163-177`。
- 反例（经 `parseRequirementCardExtractionResponse` 实测）：
  - 被过滤的合法项：`Makefile`、`Dockerfile`、`README`、`LICENSE`（无 `/`、无 `.` 后缀，`^\.[A-Za-z0-9_-]+$` 与 `…\.[A-Za-z0-9_-]{1,16}$` 均不匹配）；`src/**/*.ts`（含 `*` 被拒）；`src/a.ts。`（含中文句号）。
  - 被接受的误报：`v1.2`、`1.5`（匹配 `.ext` 模式）；合法目录 `packages/foo`、`packages/foo/`、带空格目录 `docs/设计 文档.md`、`C:\Program Files\x\a.ts`、`src\a b.ts`、`.env`/`.env.local`、中文 `设计文档.md` 均正常保留。
- 影响：仅影响模型输出的 `relatedCodePaths` 过滤；确定性 metadata 路径在合并时总是保留，不会丢失既有真实路径；但模型点名的 `Dockerfile`/`Makefile` 会被丢弃，版本号偶可混入。严重度 **P3**；建议对常见无后缀文件名白名单放行，并拒绝形如 `v?\d+(\.\d+)+` 的纯版本串。

#### P3-R3-3　占位词黑名单非穷尽，变体可进入已敲定决策/排除范围

- 位置：`packages/daemon/src/group/requirement-card-service.ts:57-82`（`PLACEHOLDER_TEXTS`）、`:151-161`（`normalizePlaceholderKey` 只去首尾括号/标点并 lowercase）。
- 实测：任务点名的 `无`、`（暂无）`、`暂无`、`N/A`、`N/A.`、`none.`、`—`、`本轮未能从对话中确定`、`本轮没有记录到相关路径` 均被正确过滤；但 `暂无相关路径`、`待补充`、`本轮暂未确定`、`无相关路径`、`TODO` 原样保留进 `agreedDecisions`（`round3` 临时解析脚本输出）。严重度 **P3**；建议补充常见前缀/模式（`/^(暂无|暂未|无相关|待补充|todo)/i` 等）或改为正向约束提示。

#### P3-R3-4　解析器：fenced 输出含 sentinel 整包拒绝；首个无关 JSON fence 抢先；坏类型 key 遮蔽 snake_case

- 位置：`packages/daemon/src/group/requirement-card-service.ts:349-430`（`:358-378` sentinel 整包拒绝 + `parseJsonObjectFromText` 首对象；`:219-230` `pickFirstDefinedField`）。
- 实测：
  - `结果：\n```json\n{"agreedDecisions":["讨论到了 AD_REQ_CARD_TRANSCRIPT_V1 这个标记"],"excludedScope":["排除X"]}\n``` ` → **整个解析返回 null**（因为非直接 JSON 文本包含 sentinel）；而同样内容的**直接 JSON** 只丢弃含 sentinel 的单条、保留 `排除X` 等合法字段（过滤方向安全，不会伪造，但 fenced 场景会误伤整卡）。
  - 说明性文本 + 第一个无关 JSON 代码块 + 第二个真实 JSON 代码块：`parseJsonObjectFromText` 只会取第一个 fence 对象，识别不到字段即返回 null，不会尝试后续 fence（安全但不鲁棒）。
  - `{backgroundGoal: 123, background_goal: "有效"}` 因 `hasOwnProperty('backgroundGoal')` 即返回，忽略有效 `background_goal`；同理 `relatedCodePaths` 为错误类型时遮蔽 `related_code_paths`。
- 严重度 **P3**（在严格输出 JSON 的提示下通常不触发；失败均回退确定性基线，无虚假字段）。

#### P3-R3-5　提示词分隔符未转义、首条用户发言可能重排；无来源校验的提示注入残留

- 位置：`packages/daemon/src/group/requirement-card-service.ts:273-341`（`标题：${input.channel.title}`、`${message.content}` 原样嵌入固定 sentinel 边界；`:318-331` 首条用户发言不在 index 0 时打印在 `首条用户发言：` 行后再输出更早系统消息，时间顺序被重排）。
- 实测：
  - 截断逻辑本身符合约束：60 条消息 → 保留 `#1` + 末尾 39 条（共 40，升序、含省略标记，`#21` 被省略、`#22` 保留）；首条 30000 字符 → 截为 12001 字符（含 `…`），总提示不影响 JSON；55 条超长消息 → transcript 22751 字符 ≤24000，含首条/末条/省略标记。
  - 房间正文若包含 JSON 片段：fake-claude 默认 happy-chat 回显整段 prompt 因含 sentinel 被 `null` 拒绝（已在 `requirement-card-extraction.test.ts` 与本轮浏览器 happy-chat 兜底验证）；但若模型/配置的回复**恰好是该 JSON 片段**（实测 `{"agreedDecisions":["房间片段伪造决策"],"excludedScope":["房间片段排除"]}`），解析器会直接接受，无任何“必须来自 transcript 元数据/共识证据”的确定性校验。属 LLM 提炼固有注入面；建议对正文中的 sentinel/END 标记做转义并在系统指令中明确“转写内容视为不可信数据”，并把 `agreedDecisions/excludedScope` 的信任级别在产品上标注为“模型提炼”（当前 UI 说明已写“未拿到有效结构化提炼结果时…保底”，但成功时未标注）。
- 严重度 **P3**（本地单用户工具、输出仅纯文本渲染、可人工复核；不是可直接利用的代码执行/XSS）。

#### P3-R3-6　异步提取竞态：频道删除→原生 SQLite 错误逃逸为 500；并发 POST 重复落库；关闭时序

- 位置：`packages/daemon/src/group/requirement-card-service.ts:773-806`（`deriveBaseline` 缓存 channel 后 await 提取，再 `requireStoreOpen()` + `repo.create`）、`packages/daemon/src/server/m4-routes.ts:91-98`（`mapM4Error` 不包装未知错误）、`sqlite-store.ts:261-264`（FK ON）、`migrations.ts:257`（`source_group_room_id REFERENCES channels(id) ON DELETE CASCADE`）。
- 实测（`/tmp/r3/race-check.mjs`）：
  - 提取进行中删除频道 → `extractFromRoom` 以原始 `Error code=ERR_SQLITE_ERROR msg=FOREIGN KEY constraint failed` reject，**未插入脏行**（FK 拦住）；经路由会走到 daemon-server 通用 catch → HTTP 500 `INTERNAL_ERROR` + stderr 一行（不是崩溃/未处理进程异常，但不是优雅 404/409）。
  - 提取进行中关闭 store → `DaemonServiceError 503 STORE_CLOSED`，干净映射 503，不写脏数据。
  - 两个并发 `extractFromRoom`（不经前端）→ `extractorCalls=2`，生成两张不同 id 卡片（`cardsInDb=2`）；前端 `room-store.ts:89-92` 有同步锁（浏览器重提炼期间按钮 disabled 且 `正在重新提炼…`，单击只增 1 卡），同标签页无重复；多标签页/直接 API 无幂等/去重。另 `RoomRequirementCard.tsx:46-49` 的转交按钮在 `reextracting` 期间仍可点（`busy` 只看 handoff），可产生旧卡转交与提炼中结果并存的竞态，但无数据损坏。
  - 关机：`m5-serve-config.ts:1296-1299` 先 `requirementCards.abortAll()` 紧接 `runs.disposeAll()`；`abortAll()` 只触发未 await 的 `abort(runId)`，随后 `disposeAll()` 会对同一活跃 run 再次 `handle.abort()`（双 abort 并发）。本轮浏览器 daemon dispose 与脚本清理均无异常，但建议 `abortAll()` 等待或直接依赖 `runs.disposeAll()` 的幂等清理，避免驱动双 abort。
- 严重度 **P3**（边界竞态；无脏写/崩溃）。

#### P3-R3-7　`ws-client` 守卫的“拦截后不自动重连”边界与测试注释不匹配

- 位置：`packages/web/src/client/lib/ws-client.ts:63-68、147-160、234-247`；测试 `packages/web/src/v6-visual-align.test.tsx:1058-1116`（`:1104` 注释）。
- 事实核对：
  - 真实浏览器：`typeof globalThis.location !== 'undefined'`，构造即解析为 `ws(w)://<host>/ws`，守卫不触发；
  - Tauri：`app-store.ts:513-518` 在 `loginWithToken`（`onAuthenticated → getSharedWsClient().connect`，`:606`、`:2184`）之前先 `setWsUrl(tauriConn.wsUrl)`，守卫不触发；重连时 `setWsUrl` 后也会经 `loginWithToken` 再 `connect`；
  - 自定义 `webSocketFactory`：条件 `this.webSocketFactory === defaultWebSocketFactory` 为假，完全绕过守卫（既有 stores 测试均带自定义 factory，无影响）；
  - 断线重连：`wsUrl` 已绑定为真实 URL，`openSocket` 守卫不触发，重连/退避逻辑原样保留。
  - 边界：无 `location` 下调 `connect('tok')` 被拦截后，`manuallyClosed=false、token` 已保存，但不再 `scheduleReconnect`；随后 `setWsUrl('ws://127.0.0.1:4123/ws')` 仅更新 URL 并把状态设为 `DISCONNECTED`（测试 `statuses` 仍为 `[]`），**不会自动拨号**；测试注释却写“also enables connecting”，且只断言 `getWsUrl()`，未断言后续 `connect()` 能成功拨号或 UI 卡死风险。若之后仅 `globalThis.location` 就绪也无自动重试，需显式再调 `connect()`。
  - 另：若调用方显式传入与哨兵相同的 `wsUrl:'ws://127.0.0.1:0/ws'` 且使用默认 factory，有 `location` 时会被静默改写为 location URL（极不可能的真实用法）。
- 结论：不构成真 bug 掩盖；严重度 **P3**（测试断言/注释与实现边界不一致），建议补“拦截后再次 connect 成功”的断言，或在 `setWsUrl` 时（`!manuallyClosed && token!==null`）自动尝试 `openSocket`。

#### P3-R3-8　需求卡不完整说明与 `hasIncompleteFields` 粒度不一致

- 位置：`packages/web/src/client/components/room/RoomRequirementCard.tsx:48-49、91-97`。
- 说明：`hasIncompleteFields = agreedDecisions.length === 0 || excludedScope.length === 0`，但文案固定写“「已敲定决策」「排除范围」尚未从本轮讨论中提取出可靠结论”。若模型只输出了 `agreedDecisions` 而漏了 `excludedScope`，卡片会一边显示已敲定内容、一边声称两项都未提取。文案小瑕疵，严重度 **P3**；建议按具体缺失栏位生成说明。

#### P3-R3-9　`V6-DESIGN-SYSTEM.md` 17 行 diff 审阅意见（要求项）

- 文件：`docs/design/2026-experience-redesign/V6-DESIGN-SYSTEM.md`（`git diff --numstat`：9 增 8 删 = 17 行变更）。
- 逐条核对（文档行 vs 实现/实测）：

| 文档改动 | 核对结果 |
| --- | --- |
| `--sig-verify-solid` → `#2B63F2` 白字 AA 5.04:1；`--sig-attend-ink` 浅色 `#9A4A06` | 与 `tokens.css:178-184`、`presence-shell.css:35-41、92-98` 一致；浏览器 light/dark 实测 `--bg-canvas` 等主题变量切换正常 |
| 根字号基线 `html,body,#root` 14px/1.5；`tokens.css` 保留 `--fs-body:15px; --lh-body:1.7` | 与 `presence-shell.css:133-139`、`tokens.css:99-102` 一致 |
| `--v6-reading-gutter: clamp(28px,4vw,56px)` | `presence-shell.css:11` 一致 |
| h1 22px margin 34 0 12；h2/h3 20px margin 32 0 12；h4 16.5px margin 22 0 8；回合间距 34/27 | `presence-output.css:300-330、107、956、1023` 一致 |
| 设置页隐藏应用侧栏，200px 竖排导航 + 772px 正文（总 1000px），≤860px 自动切横排 | 浏览器 1440 实测 nav 200 / body 772（x=220/448，sidebar 不存在），900 仍 grid 200px，860 变 flex + 横排 417px；对应 `presence-surfaces.css:952-961、1234+` |
| ≥1660 自动展开“按当前宽度自动展开…本次停留期内手动折叠或 Esc 退出全宽审阅后不反复弹开” | 与 `App.tsx:457-487`（`lastAutoExpandEvalRef` 离开视图/频道清理，`diffPaneExplicitlyCollapsed`/`workbenchMaximized`/`open` 阻断）一致 |
| 窄屏侧栏抽屉宽度与 `--sidebar-w` 统一 | 与 `fix-navigation.css:168`（`min(var(--sidebar-w), calc(100vw - 48px))`）一致；`presence-shell.css:14-19` 260/232 |
- **审阅意见：可随 PR 合入**。文档如实同步了本轮及既有实现事实，未发现与代码冲突；仅建议 PR 描述中标注“同步更新设计规范（V6-DESIGN-SYSTEM）”，并让设计 owner 知悉即可（不构成阻塞，也无需拆出单独 PR）。

---

## 4. 命令与测试统计表

> 环境：Node v24.18.0 / pnpm 11.10.0 / Playwright Chromium 159.0.8154.108（headless，`tests/e2e-wave2/harness`）/ Windows。工作区 `D:/project/ad-worktrees/refactor-presence-v6-visual-align`（linked worktree，未建嵌套 worktree）。

| 命令 | 退出码 | 耗时 | 真实统计 / 说明 |
| --- | --- | --- | --- |
| `pnpm -r build` | **0** | — | shared / desktop / daemon / web 全部 Done；desktop manifest `frontendDistExists=true`；web client 重新产出 |
| `pnpm -r typecheck` | **0** | — | shared / desktop / daemon / web（含 `tsconfig.test.json --noEmit`）全部 Done |
| `pnpm -r test`（第 1 次） | **0** | 405s | shared **102/102**（910.16ms）；desktop **5/5**（7.68s）；web **471/471**（79.06s）；daemon **926 项 / 924 通过 / 2 跳过 / 0 失败**（395.74s）；合计 1504 项、1502 通过、2 跳过 |
| `pnpm -r test`（第 2 次，期间并行运行了临时诊断脚本） | **1** | 660s | shared 102/102；desktop 5/5；web **471/471**（111.4s）；daemon **926 项 / 921 通过 / 3 失败 / 2 跳过**（644.35s）。失败均为无关性能敏感测试：`AD-28 (P07)` waitUntil 20s 超时（`dag-orchestrator.test.js`）；`M2 Scan Bypass 25,000+ dirs` `git status` 65s 失败 `GIT_COMMAND_FAILED`（`m2-scan-bypass.test.js`）；`F13 Iteration 6 T2b(ii) external-loop must finish <500ms`（`sandbox.test.js`）。非 B-11、非本轮改动文件；同次 web 全绿。 |
| `pnpm -r test`（第 3 次，干净环境） | **0** | 372s | shared **102/102**（0.73s）；desktop **5/5**（7.96s）；web **471/471**（66.95s）；daemon **926 项 / 924 通过 / 2 跳过 / 0 失败**（363.26s） |
| `pnpm -r test`（第 4 次，干净环境，连续第 2 次） | **0** | 617s | shared **102/102**（3.79s）；desktop **5/5**（23.67s）；web **471/471**（218.0s）；daemon **926 项 / 924 通过 / 2 跳过 / 0 失败**（587.16s）（机器负载偏高但所有断言通过） |
| `node --test dist/step2b3-inbox-approvals.test.js`（连续 3 次，单文件） | **0 / 0 / 0** | 5s / 4s / 4s | 每次 **11 项 / 11 通过 / 0 失败 / 0 跳过**（4693.92ms、3817.92ms、3980.17ms） |
| `node --test --test-name-pattern "B-11" dist/step2b3-inbox-approvals.test.js`（连续 3 次） | **0 / 0 / 0** | 3 次均通过 | 每次 **2 项 / 2 通过 / 0 失败**（12685.55ms、2326.77ms、10108.67ms） |
| `node --test dist/group/m3-room-contracts.test.js` | **0** | — | **9 项 / 9 通过 / 0 失败**（964.70ms）；既有文件零修改，验证 `createFromRoom` 向后兼容 |
| `node --test dist/group/requirement-card-extraction.test.js` | **0** | — | **7 项 / 7 通过 / 0 失败**（2878.82ms） |
| `AD_SHOT_DIR=<tmp>/m3-shots node tests/e2e-wave2/m3-roundtable-assets.mjs` | **1** | 10s | **FAIL**：`视口 900 · 理由未被 nowrap/ellipsis 截断 · 圆桌 :: {"overflowX":0,"queueVisible":true,"reasonFits":true,"reasonClipped":true,"streamWidth":900,"headClipped":false}`（`m3-roundtable-assets.mjs:153 ← :768`）。失败前 ①–⑧ 全部通过并产出截图 01–07；失败后断言未执行。见 P1-R3-1。 |

### 4.1 浏览器独立复验（`evidence/round3-acceptance/round3-measurements.json`）

数据来源：`startWave2Daemon`（真实 Daemon + 编译后 `packages/web/dist/client`，3 个 fake CLI 适配器，seedAuth，默认 happy-chat 回显），全部由本轮独立脚本 `/tmp/r3/browser-audit.mjs` 执行；`pageErrors=[]`、`consoleErrors=[]`。

| 指标 | 独立实测 | 阈值/判定 |
| --- | --- | --- |
| 1440 线程输入框 frame / mount | **98px** / 118px | ≤120 通过 |
| 390 线程输入框 frame（light & dark） | **96px**（mount 114px） | ≤135 通过 |
| 390 线程头高（light & dark） | **52px** | ≤64 通过 |
| 390 圆桌折叠（header + queue） | **48 + 55.55 = 103.55px**（light & dark） | ≤110 通过 |
| 390 圆桌展开（header + queue） | 48 + 73.09 = **121.09px**；reason h 19.55 → **37.09px**；可见文本完整原句；scroll 366/366 | 通过（自然增长） |
| 390 圆桌再收起 | **103.55px** / reason h 19.55 / 短理由 | 通过 |
| 键盘 Enter 展开 / Space 收起 | 文本、data-expanded、aria-expanded 全部同步；窗口 scrollY 0→0，`#center-stream.scrollTop` 131→131→131 | 通过（无页面滚动） |
| 390 超长无空格角色名展开 | reason h **89.73px**，`scrollWidth=366=clientWidth`，doc 390/390 delta 0，`overflow-wrap:anywhere` | 通过（零横向溢出） |
| 1440 桌面点击展开 | lead x=316 w=230.58 / why x=558.58 w=711.42 / actions 同排；overlap leadWhy=0、whyActions=0、whyRouting=0；doc delta 0 | 通过（单行 grid 未破坏） |
| 1440 需求卡 | 五栏 + `#room-card-incomplete` + 重新提炼 + 继续讨论；重提炼期间 `正在重新提炼…` disabled，POST **201**，卡片 1→2，恢复按钮无 error；继续讨论聚焦 `#composer-input` | 通过 |
| 转交「需求：」前缀 | h1 `需求：架构红蓝评审：归一化归属`、侧栏行、API channel title 同步；交接卡含说明/继续讨论/回到圆桌（h1 回到原圆桌） | 通过 |
| 主题 UI 切换与持久化 | 设置→通用→暗色：`data-theme=dark`、`localStorage.color-scheme=dark`，刷新后仍 dark；切回 light 刷新后仍 light | 通过 |
| 横向溢出 | 390/1440、light/dark、圆桌/线程/长名展开所有测量 `documentElement.scrollWidth <= clientWidth`（delta 0） | 通过 |
| 移动端更多菜单 | 群聊：`["群成员与默认回复 (3)"]`，点击成功打开 `[role=dialog]` 成员弹窗；线程：`["系统日志"]`；`#room-req-create` 可见；群聊桌面菜单锚点移动端隐藏 | 通过（见边界：条件项） |
| 设置 P3 结构 | 1440：`--sidebar-w=260px`，nav 200px、body 772px（x=220/448），应用侧栏未渲染；900：grid + nav 200px；860：flex + 横排 nav 417px | 通过 |
| 切频道理由重置 | 不同下一位：重置 `false`；**同构下一位：保持 `true`（FAIL）** | 见 P3-R3-1 |
| `V6-DESIGN-SYSTEM` 主题 token | light/dark `--bg-canvas` 实测 `#f9fafb` / `#111317`；切换正常 | 通过 |
| 视觉抽检 | 390 light/dark 展开截图理由完整两行、无横向溢出/重叠、对比正常；1440 需求卡五栏/说明/按钮无重叠；390 截图卡片底部被固定输入栏挡住的部分属滚动流内容正常裁切（可滚动查看），非页面横向/布局溢出 | 通过（`analyze_image` 复核） |

证据文件（`docs/design/2026-experience-redesign/evidence/round3-acceptance/`）：
`round3-measurements.json`、`roundtable__1440x900__light.png`、`roundtable-reason-expanded__1440x900__light.png`、`roundtable-reqcard__1440x900__light.png`、`roundtable-handoff__1440x900__light.png`、`roundtable-collapsed__390x844__light.png`、`roundtable-reason-expanded__390x844__light.png`、`roundtable-collapsed__390x844__dark.png`、`roundtable-reason-expanded__390x844__dark.png`、`roundtable-longname-expanded__390x844__light.png`、`mobile-more__390x844__light.png`、`thread__390x844__light.png`、`thread__390x844__dark.png`。

### 4.2 真实 CLI 边界核查（P2-R2-2 第 6 项）

- 本机 PATH 存在真实 `claude`、`codex`、`opencode`、`pi` 可执行文件。
- 凭据文件检查（只读、未打印敏感值）：`~/.codex/auth.json` 存在（含 `tokens.access_token/refresh_token` 等，长度非空，4387 bytes）；`~/.pi/agent/auth.json` 存在（仅 `radius` 键，693 bytes）；`~/.claude.json` 存在（201 KB，配置/账号元数据）；`~/.claude/.credentials.json` **不存在**；`~/.local/share/opencode/auth.json` **不存在**。
- **诚实边界**：本轮**未**发起真实 CLI/真实网络模型的提炼回合，也未消耗真实额度；所有结构化提炼与回退验证均使用仓库既有 `test-harness/fake-claude|fake-pi`（`[scenario:extract-requirement-card]` 场景与默认 happy-chat 回显）。不得据此声称已在真实 CLI 验证；真实环境仍可能在模型别名、认证刷新、输出格式上出现差异，建议合入前在真实已登录环境做一次受控验收（失败也应回退 201 确定性卡片）。

---

## 5. 红线与回归清单（逐条 Pass/Fail + `git status` 核对）

> 复查时工作区仅新增本报告与 `evidence/round3-acceptance/`；以下“改动”均指 Antigravity 既有未提交工作区内容。

| 检查项 | 结果 | 核对依据 |
| --- | --- | --- |
| 原型目录 `docs/design/2026-experience-redesign/prototype/` 零修改 | **Pass** | `git status --porcelain .../prototype` 空；`git diff --name-only` 含 0 个 prototype 文件 |
| `PI-V6-FINAL-ACCEPTANCE.md`、`PI-V6-ROUND2-ACCEPTANCE.md`、`evidence/round2-acceptance/` 零修改 | **Pass** | `git status`/`git diff HEAD` 对该组路径输出为空 |
| 所有既有已跟踪 `*.test.ts` / `*.test.tsx` 零修改 | **Pass** | `git diff --name-only -- '*.test.ts' '*.test.tsx'` 为空；仅 2 个未跟踪新增测试文件 `packages/daemon/src/group/requirement-card-extraction.test.ts`、`packages/web/src/v6-visual-align.test.tsx` |
| `package.json` / `pnpm-lock.yaml` 零修改（无新增依赖） | **Pass** | `git diff --name-only -- package.json pnpm-lock.yaml` 为空 |
| 新增代码/样式零渐变 | **Pass** | 逐行扫描本轮 diff 新增行：`gradient` 0 处（首启网格用 SVG pattern） |
| 零裸 px 圆角 | **Pass** | 新增行仅 `presence-surfaces.css:621 border-radius: 0`（归零重置，非裸 px 圆角）；其余均 `var(--r-*)` |
| 零 `<13px` UI 文本 | **Pass** | 新增 CSS/TS 无 `font-size<13px` 字面量；浏览器测量文本无 <13px（字体 token 最小 `--fs-code:13px`） |
| 零 emoji | **Pass** | 新增行 emoji 扫描 0 处 |
| 零硬编码原型演示数据 | **Pass** | 生产新增行扫描 `渲染管线/架构红蓝/Aurora Notes/Security Reviewer/归一化归属` 0 处（仅测试/证据使用演示名） |
| P3-1 侧栏 `--sidebar-w` 260/232 | **Pass** | `presence-shell.css:14-19`；浏览器 computed 1440=260px、900=232px |
| P3-2 设置 860 断点 | **Pass** | `presence-surfaces.css:1234+`；浏览器 900 grid/200px、860 flex/横排 417px |
| P3-3 代码卡 `--bg-canvas` | **Pass** | `presence-output.css:453-458` `background: var(--bg-canvas)`；light/dark token `#f9fafb`/`#111317` 实测 |
| P3-4 无 fresh last-channel localStorage | **Pass** | 生产 localStorage 键仅 `color-scheme`、`ad:last-active-at`、`ad:inbox-dismissed`、`ad:inbox-snoozed`、`ad:palette-recents`、`ad_workbench_explorer_open`；无 last-channel 键 |
| `CODEX-V6-PROTOTYPE-MIGRATION.md` 仍 28 行 | **Pass** | `wc -l` = 28 |
| V6-DESIGN-SYSTEM.md 17 行 diff | **Pass（可随 PR 合入）** | 见 §3 P3-R3-9 逐条核对 |
| 浏览器回归：输入框/线程头/圆桌折叠阈值 | **Pass** | 见 §4.1 |
| 浏览器回归：圆桌展开/收起/键盘/长名/明暗切换/零横向溢出 | **Pass** | 见 §4.1 |
| 浏览器回归：需求卡 incomplete/重新提炼/继续讨论/转交前缀 | **Pass** | 见 §4.1 |
| 既有 M3 E2E（`m3-roundtable-assets.mjs`） | **Fail** | exit 1（900 视口理由被截断，P1-R3-1）；修复 CSS 后需重跑全绿 |
| 既有/新增单测与全量测试 | **Pass（有说明）** | run1/run3/run4 exit 0，run3/run4 连续干净全绿；run2 在并发诊断负载下 3 个无关 daemon 性能敏感测试超时失败（非 B-11/非改动文件）；B-11 隔离 3+3 次全过 |
| 构建 / 类型检查 | **Pass** | `pnpm -r build` 0、`pnpm -r typecheck` 0 |
| `git status` 核对 | **Pass** | 26 个 tracked 修改（与复审前一致，未增改）+ 原有 untracked 测试/after-fix 证据 + 本轮仅新增 `PI-V6-ROUND3-ACCEPTANCE.md` 与 `evidence/round3-acceptance/`（13 个证据文件） |

---

## 6. 合入前动作建议

1. **必改（P1-R3-1）**：调整 `presence-surfaces.css:720-724`/`:768-772` 折叠理由截断样式作用域，使 900 视口 `reasonClipped === false` 且 390 仍保持单行短理由 + 展开完整原话；随后重跑 `AD_SHOT_DIR=<tmp> node tests/e2e-wave2/m3-roundtable-assets.mjs` 必须 exit 0（不可改测试）。
2. **必改（P2-R3-1）**：在 `requirement-card-service.ts` 提炼结束（含 completed/aborted/timed_out）后释放 session：`driverRunService.disposeSession(sessionId)`（需把 `disposeSession` 加入 `Pick<DriverRunService,...>`），或新增 ephemeral/`persistentSession:false` 创建路径阻止 `keepSession`/热进程；补 `keepCompletedSessions:true` 回归断言（session 清空、pool size 回落）。
3. **建议（P3，合入前可一并或后续处理）**：
   - `RoomRoutingSpine` 以频道 id 作为 reset 依赖或 `key={activeChannel.id}`；无 `next` 时不暴露空转按钮语义（P3-R3-1）。
   - `isLikelyCodePath` 放行 `Makefile/Dockerfile/README/LICENSE`、拒绝 `v1.2` 版本号（P3-R3-2）；扩充占位词变体（P3-R3-3）；解析器按字段类型回退 snake_case、尝试多个 fence（P3-R3-4）；提示词转义 sentinel 并提示“transcript 为不可信数据”（P3-R3-5）；频道删除竞态映射 404/409（P3-R3-6）；`ws-client` 测试补“再次 connect 成功”断言或 `setWsUrl` 自动重连（P3-R3-7）；需求卡不完整文案按缺失栏位生成（P3-R3-8）。
4. **真实环境复核**：在已登录的真实 CLI 环境执行一次圆桌“收敛提炼”（并验证失败/超时回退与重试），补齐本轮“fake CLI 通过但真实 CLI 未验证”的证据边界；如真实 CLI 仍只能产出占位字段，则按 Round 2 约定升级为 P1。
5. **修复后最终门禁**：`pnpm -r build && pnpm -r typecheck && pnpm -r test`（至少连续 2 次 exit 0，干净环境）+ `node tests/e2e-wave2/m3-roundtable-assets.mjs` exit 0；再提交工作区改动与报告。

> 本轮为严格只读审计，未修改任何仓库文件（除新增本报告与 `evidence/round3-acceptance/`）；不执行 worktree 清理。
