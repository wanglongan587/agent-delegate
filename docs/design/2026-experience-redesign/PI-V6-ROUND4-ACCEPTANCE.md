# Agent Delegate · Presence v6 第四轮独立只读复审与最终合入裁决（Round 4 Final Audit）

- 复审日期：2026-12-22
- 复审类型：第四轮独立只读复审（Round 4 Final Audit）。未修改任何生产代码、样式、既有/新增测试、`package.json`、`pnpm-lock.yaml`、`V6-DESIGN-SYSTEM.md`、`CODEX-V6-PROTOTYPE-MIGRATION.md`、`prototype/`、`PI-V6-FINAL-ACCEPTANCE.md`、`PI-V6-ROUND2-ACCEPTANCE.md`、`PI-V6-ROUND3-ACCEPTANCE.md`、`evidence/final-acceptance/`、`evidence/round2-acceptance/`、`evidence/round3-acceptance/`；仅新增本报告与 `evidence/round4-acceptance/`，所有临时脚本均位于系统临时目录并在结束前清理，仓库未受污染）
- 复审对象：`D:/project/ad-worktrees/refactor-presence-v6-visual-align`
  - 分支：`refactor/presence-v6-visual-align`
  - HEAD：`776881f0c3123d618ff4a2655339360ed3d8ca58`（`776881f`，与 Round 3 基线一致）
  - 工作区：linked worktree（`git --git-dir` = `D:/project/agent-delegate/.git/worktrees/refactor-presence-v6-visual-align`，`--git-common-dir` = `D:/project/agent-delegate/.git`），未新建嵌套 worktree
  - 复核前工作区：26 个已跟踪文件修改（`+2335/-286` 行，较 Round 3 的 `+2080/-284` 增长来自 Round 4 修复）+ 既有未跟踪证据/新增测试（`requirement-card-extraction.test.ts`、`v6-visual-align.test.tsx`）
- 复审环境：Node v24.18.0 / pnpm 11.10.0 / Playwright Chromium（headless）/ Windows

---

## 1. 最终合入裁决

### **通过（允许合入）**

**核心理由：**

1. **Round 3 的两项阻断问题均已彻底关闭且由本轮独立实测证实**：
   - **P1-R3-1**：`presence-surfaces.css` 已把单行省略收窄到 `≤720px` / 阅读容器 `≤580px` 且仅作用于可展开折叠态；`≤1023px` / 容器 `≤760px` 保持可完整换行阅读，显式间距为 4/8/16px（4px 栅格）。独立运行既有 `tests/e2e-wave2/m3-roundtable-assets.mjs` **exit 0、17s、128/128 断言通过**，900/1280/1440/1920 四档视口全部 `reasonClipped:false`、`reasonFits:true`，两处 4px 栅格走查均为 `offGrid=[]`。Chromium 390×844 明暗双主题独立实测：折叠态头部+路由条 **103.55px ≤110**、短理由「理由：被点名，尚未发言」；点击与键盘 Enter/Space 均可展开可见完整原话、高度 19.55→37.09px、自然折行、`scrollWidth=clientWidth=366`、页面 `docDelta=0`、`pageErrors=0`、`consoleErrors=0`。
   - **P2-R3-1**：`RequirementCardService` 在每次提炼结束后 `finally` 中 `disposeSession(sessionId)` 并回收热进程；按生产配置（`keepCompletedSessions:true` + `ClaudeCodeDriver({ persistentSessionPool:true, keepMcpSessionAcrossTurns:true })` + `fake-claude`）独立实测结构化成功、happy-chat 回显兜底、超时（hang，1547ms）、失败（rate-limit）、`create` 抛错（含创建后半失败）全部场景结束后：`McpPermissionServer.sessionsById.size=0`、`DriverRunService.sessionTokens.size=0`、`DriverRunService.runs.size=0`、`ClaudeCodeDriver.pool.size=0`。`m5-serve-config.ts` 已移除 `requirementCards.abortAll()` 调用（仅注释说明），服务级 `runs.disposeAll()` 实测对活跃提炼 run 仅触发 1 次 `handle.abort()`，真实生产 daemon 以 `/api/daemon/shutdown` 在提炼进行中优雅退出：exit code 0 / signal null、stderr 0 字节、无残留子进程、无未捕获异常。
2. **Round 3 全部 8 项 P3 边界均按验收口径关闭**：同构下一位跨房间切换重置展开态、无下一位/成员加载中不暴露按钮语义且移动端不截断（P3-R3-1，浏览器实测）；无后缀文件名/版本号/占位词/坏类型回退/多 fence/包装对象/sentinel 过滤/回显拒绝/prompt 转义/不可信声明/404 映射（含真实 DaemonServer HTTP 404）/`ws-client` 拦截与真实错误保留/需求卡缺失栏位文案与 `reextracting` 禁用转交（P3-R3-2~8）均逐项独立实测通过。
3. **全量门禁双次干净通过**：`pnpm -r build` 0、`pnpm -r typecheck` 0、`tsc -b tsconfig.test.json` 0、4 个重点单测文件全绿；`pnpm -r test` 连续 2 次干净运行均 **exit 0**（单次 327s / 350s；shared 102/102、desktop 5/5、web 471/471、daemon 929 项 927 通过 2 跳过 0 失败；合计 1507 项、1505 通过、2 跳过）。step2b3/B-11 隔离稳定性连续 5 轮全过（整文件 3 次 11/11 + B-11 pattern 2 次 2/2）。
4. **红线与只读纪律保持**：`prototype/`、Round 1/2/3 报告与证据、所有既有已跟踪 `*.test.ts`/`*.test.tsx`、`package.json`、`pnpm-lock.yaml` 零修改；`CODEX-V6-PROTOTYPE-MIGRATION.md` 仍 28 行；新增生产代码/样式零渐变、零裸 px 圆角、零 <13px（计算值最小 13px，inline code 0.9em×15.5px=13.95px）、零 emoji、零演示硬编码。
5. **本轮仅发现 2 项非阻断 P3**（不构成合入阻断，详见 §3）：① 生产装配未把已解析的 `extractionTimeoutMs` / `extractionModel` 传入 `RequirementCardService`（README/ADR 文档化的 `AGENT_DELEGATE_EXTRACTION_TIMEOUT_MS` 与 L1 模型对提炼器覆盖失效，默认 25s 与默认模型仍正常）；② 多 fence 且其中一个 fence 含 sentinel 时组合场景 fail-closed 返回 null（安全但会丢弃合法栏位）。建议在合入前一行修复①或建立跟进项。

**诚实边界**：本轮**仅在 fake CLI 与单测验证，真实 CLI 线上链路未验证**（未发起真实已登录 CLI / 真实网络模型的提炼回合，未消耗真实额度）。真实环境中的模型别名、认证刷新、输出格式差异仍可能发生，按设计失败会静默回退 201 确定性卡片。

---

## 2. Round 3 问题逐条关闭判定表

| 编号 | Round 3 状态 | Round 4 独立实测（本轮） | 关闭判定 | 证据 |
| --- | --- | --- | --- | --- |
| **P1-R3-1**（阻断）≤1023px 折叠理由 nowrap/ellipsis 破坏 M3 E2E 契约 | 未关闭（E2E exit 1：900 视口 `reasonClipped:true`） | ① CSS 核查 `presence-surfaces.css:692-763`（`@media (max-width:1023px)` 与 `@container reading (max-width:760px)`）`#room-queue` gap `4px 8px`、padding `8px 16px`、lead/actions gap `8px`（均 4px 栅格倍数），`room-queue__why` 为 `white-space:normal; overflow:visible; overflow-wrap:anywhere`，**无** nowrap/ellipsis/hidden；单行省略仅在 `:764-795`（`≤720px`）与 `:796-827`（容器 `≤580px`）作用于 `.room-queue__why[role='button']:not([data-expanded='true'])`，展开态恢复 normal/visible/anywhere。② `AD_SHOT_DIR=<tmp>/m3-r4 node tests/e2e-wave2/m3-roundtable-assets.mjs` → **exit 0 / 17s / 128 断言全过**；900/1280/1440/1920 均 `reasonClipped:false`、`reasonFits:true`、`overflowX:0`、`headClipped:false`；`走查·间距走 4/8px 栅格` 圆桌与记忆与规则均 `[]`。③ Chromium 390×844 独立实测：light 折叠 header 48 + queue 55.55 = **103.55px ≤110**、reason h 19.55、文本「理由：被点名，尚未发言」、title 完整原句；点击后 data-expanded=true、reason h **37.09**、可见文本「理由：你点名了 Security Reviewer，Security Reviewer 此后还没有发言」、样式 normal/visible/clip、`reason scrollWidth=clientWidth=366`、`docDelta=0`；再点收起恢复 55.55/19.55；键盘 Enter 展开 / Space 收起且页面与 `#center-stream` 滚动均不变（0→0）；dark 折叠 103.55、reason h 19.55、展开 37.09/完整文本/零溢出；两主题 `pageErrors=[]`、`consoleErrors=[]`。 | **已关闭** | `evidence/round4-acceptance/m3-roundtable-assets-assertions.json`、`m3-room-{900,1280,1440,1920}.png`、`round4-browser-measurements.json`、`roundtable-{collapsed,reason-expanded}__390x844__{light,dark}.png` |
| **P2-R3-1**（阻断）每次成功提炼泄漏 MCP session / sessionTokens / runs / 5 分钟热 CLI 进程 | 未关闭（每次提炼 1/1/1/1 累积；测试夹具 `keepCompletedSessions:false` 漏检） | ① 代码核查：`requirement-card-service.ts:844` 生成唯一 `req_card_extract_*` sessionId；`create` 抛错分支 `:877-881` 调用 `disposeSession`；`finally` `:895-903` 必调 `disposeSession` 并吞错；`m5-serve-config.ts:1177-1182` 生产注入 `driverRunService: runs` + `doctorService: doctor`（`keepCompletedSessions:true`，`ClaudeCodeDriver` 启用 persistent pool + keepMcpSessionAcrossTurns）。② 独立生产配置脚本（4 个私有 Map/池均直接读取 size）：BEFORE `0/0/0/0`；第 1 次 `[scenario:extract-requirement-card]` 结构化成功后立即与 250ms 后均 `0/0/0/0`（5 栏解析正确、标题未被模型篡改）；第 2 次默认 happy-chat 回显兜底后立即与 250ms 后均 `0/0/0/0`（`agreedDecisions=[]` 无伪造）；超时 `[scenario:hang]` 1547ms 后 `0/0/0/0`（abortCalls=1）；失败 `[scenario:rate-limit]` 后 `0/0/0/0`；`create` 抛错（创建前）`0/0/0/0` 且 `disposeSession("req_card_extract_…")` 被调用 1 次；`create` 抛错（创建后留下 hang run）500ms 后仍 `0/0/0/0` 且清理 1 次。③ 关机：`m5-serve-config.ts:1296-1306` 已无 `requirementCards.abortAll()` 调用（全仓库仅注释 `:1300` 提及）；服务级在活跃提炼 run（`1/1/1/1`）时仅调用 `runs.disposeAll()` → 提取正常回退并结束、`0/0/0/0`、`handle.abort` 仅 1 次、`unhandled=[]`、`uncaught=[]`；真实生产 daemon 在 `[scenario:hang]` 提炼进行 800ms 后调用 `POST /api/daemon/shutdown` → HTTP 200、exit code **0** / signal null（4049ms）、stderr **0 字节**、无 uncaught/INTERNAL_ERROR/SQLITE 关键词、退出后 daemon 后代进程 0、`dispose` 无异常。 | **已关闭** | `evidence/round4-acceptance/round4-daemon-leak-results.json`、`round4-daemon-shutdown-result.json` |
| **P3-R3-1** 同构下一位切房间不重置展开态；无下一位/加载中按钮语义空转 | 未关闭（A→B 仍 `data-expanded=true`） | 代码：`RoomRoutingSpine.tsx:21,67,89` 新增 `channelId` 依赖重置；`CenterEditorialStream.tsx:2653-2655` 同时传 `key={activeChannel.id}` 与 `channelId`；`:128,152-155` `canExpandReason=!membersLoading && next!==null`，否则 role/tabIndex/aria-expanded/data-expanded 全为 `undefined`。浏览器实测：1440 桌面房间 A 展开（data=true/aria=true）→ 点击同构房间 B（`#room-next-who` 同为 Security Reviewer、title 原句完全相同）→ B `data-expanded="false"`、`aria-expanded="false"`、短理由恢复；房间 C（单人房间已发言 → `next===null`）在 390 下 `role=null/tabindex=null/aria-expanded=null/data-expanded=null`，样式 normal/visible/clip、reasonH 37.09、scroll 366=366、docDelta 0；新页面拦截 `GET /api/channels/<roomA>` 使成员加载中（`理由：正在读取房间成员…`）在 390 下四属性全 null、样式 normal/visible/clip、fits、docDelta 0，放行后恢复正常。 | **已关闭** | `evidence/round4-acceptance/round4-browser-measurements.json`、`roundtable-members-loading__390x844__light.png` |
| **P3-R3-2** `isLikelyCodePath` 误杀无后缀文件/版本号 | 未关闭 | 独立解析脚本（`requirement-card-service.ts:192-231`）：`relatedCodePaths` 保留 `Makefile`、`Dockerfile`、`README`、`LICENSE`、`GNUmakefile`、`AUTHORS`、`CODEOWNERS`；拒绝 `v1.2`、`1.5`、`v1.2.3-beta`；同时保留 `.env`、`.env.local`、`v2.ts`、`src/a.ts`、`docs/设计 文档.md`、`src/my file.ts`、`设计文档.md`、`C:\Program Files\app\main.ts`（未误杀）。 | **已关闭** | `evidence/round4-acceptance/round4-parser-results.json` (`p3r3_2`) |
| **P3-R3-3** 占位词变体漏网 | 未关闭 | `PLACEHOLDER_TEXTS`（`:56-88`）已含 `暂无相关路径`、`无相关路径`、`待补充`、`本轮暂未确定`、`todo` 等；实测 `agreedDecisions` 中 `暂无相关路径/待补充/本轮暂未确定/无相关路径/TODO/todo` 全部被过滤，仅保留 `待补充回滚演练`、`真实决策 A`；`excludedScope` 保留 `真实排除 B`、`待补充兼容旧版本`。 | **已关闭** | `round4-parser-results.json` (`p3r3_3`) |
| **P3-R3-4** 解析器 sentinel 整包拒绝 / 首 fence 抢先 / 坏类型遮蔽 snake_case | 未关闭 | 独立对抗 ① `{backgroundGoal:123, background_goal:'有效背景', agreedDecisions:'bad', agreed_decisions:['保留决策'], …}` → 全部回退 snake_case 且各栏正确；② `{"backgroundGoal":123}` 与 `{"excludedScope":"nope"}` 均返回 `null`，`{"backgroundGoal":123} {"agreedDecisions":["后续有效"]}` 跳过坏对象取后续有效；③ 多 fence（含无语言标签/text fence）跳过无关对象取有效对象；多 inline JSON 取有效对象；纯外层包装 `{"wrapper":{"agreedDecisions":["伪造子对象"]}}`（直接/ fenced）均返回 null 不钻入；包装+后续有效仅取后续字段（`agreedDecisions:[]`、`excludedScope:['真实排除']`）；④ 单 fenced JSON 内单条含 sentinel 仅过滤该条，`backgroundGoal`/`excludedScope`/`unresolved`/`relatedCodePaths` 其他合法值保留；⑤ 完整 prompt 回显与 5 种无定界符/部分 sentinel 回显均返回 `null`。 | **已关闭**（组合边界见 P3-R4-2） | `round4-parser-results.json` (`p3r3_4_case1..5`) |
| **P3-R3-5** 提示词分隔符未转义 / 无可信度声明 | 未关闭 | `escapePromptText`（`:293-295`）对标题、发言正文、metadata inspected/changed 路径统一转义；构造标题+正文+metadata 同时注入 `<<<AD_REQ_CARD_TRANSCRIPT_V1>>>` / `<<<END_…>>>`：真实起止定界符各出现 **1** 次、原始 sentinel 总出现 **2** 次、转义形 `AD-REQ-CARD-TRANSCRIPT-V1` 存在、提示词含「不可信数据」声明，且 `parseRequirementCardExtractionResponse(prompt)===null`。 | **已关闭** | `round4-parser-results.json` (`p3r3_5`) |
| **P3-R3-6** 删除频道/FK 竞态逃逸原生 500；关机双 abort | 未关闭（原始 SQLite FK 错误逃逸） | `requirement-card-service.ts:949-1005` 提取后再次检查 store/channel（缺失 → `DaemonServiceError 404 CHANNEL_NOT_FOUND`），`repo.create` 的 FK 错误经 `isSqliteForeignKeyError`（errcode 787 或 /FOREIGN KEY constraint failed/i）映射 404；路由层 `mapM4Error` 转 `HttpRequestError`。独立实测：FK errcode 787、仅错误消息 FK、提取期间删除频道三者经**真实 DaemonServer HTTP** 均返回 **HTTP 404**，响应体 `code=CHANNEL_NOT_FOUND`、`error=CHANNEL_NOT_FOUND`，未插入脏卡（`cardsInDbAfterDeleteRace=0`），未出现 500/INTERNAL_ERROR；服务级错误为 `DaemonServiceError(statusCode=404, code=CHANNEL_NOT_FOUND)`；路由 handler 抛 `HttpRequestError 404`。关机路径见 P2-R3-1 ③（无双 abort、无残留、无未捕获异常）。 | **已关闭** | `round4-http-route-results.json`、`round4-daemon-leak-results.json` (`fkServiceError`/`fkRouteOutcome`/`deleteRaceOutcome`/`shutdown*`) |
| **P3-R3-7** `ws-client` 拦截后再次 connect 未断言 / 注释不符 | 未关闭（注释称 enables connecting 但无断言） | 代码 `ws-client.ts:63-68,147-160,235-247`；测试 `v6-visual-align.test.tsx:1157-1255` 已覆盖重新 connect。独立脚本实测无 `location`：默认 URL `ws://127.0.0.1:0/ws` 被拦截（不构造 WebSocket、状态 DISCONNECTED、无回调/错误）；`setWsUrl('ws://127.0.0.1:4123/ws')` 仅更新 URL/状态不拨号（未构造、无状态回调）；再次 `connect()` 通过默认 factory 拨号 `['ws://127.0.0.1:4123/ws']` 并进入 `CONNECTING`（statuses=`['CONNECTING']`）；真实错误未掩盖：传输 error 事件 → onError「WebSocket transport error.」+ 关闭 code 1006 → DISCONNECTED + 500ms 重连定时器并再次拨号成功；构造器抛错 → onError 收到原错误 + 重连定时器；有 `location` 时正常解析 `ws://127.0.0.1:4999/ws` 并拨号；自定义 factory 对未绑定 URL 直接绕过守卫正常拨号。 | **已关闭** | `round4-ws-client-results.json` |
| **P3-R3-8** 需求卡不完整文案与缺失栏位不一致；`reextracting` 可转交 | 未关闭（固定两项文案；转交仅看 handoff busy） | `RoomRequirementCard.tsx:47-56,98-136,156`：按实际缺失栏位生成 `missingFieldLabel`；仅缺 `excludedScope` → 仅「排除范围」；仅缺 `agreedDecisions` → 仅「已敲定决策」；两项均缺 → 「已敲定决策」、「排除范围」；两项齐全 → 无 `#room-card-incomplete`；handoff variant 同逻辑；`reextracting=true` 时 `#room-req-handoff` disabled=true 且点击 0 次触发（完整卡与不完整卡均验证），`reextracting=false` 对照可点击 1 次；`#room-req-reextract` 在提炼中显示「正在重新提炼…」且 disabled。 | **已关闭** | `round4-room-card-results.json` |

---

## 3. 新发现问题（本轮独立发现）

### P0 / P1 / P2

- 无。

### P3（轻微 / 边界，非阻断）

#### P3-R4-1　文档化的提炼超时与提炼模型环境变量在生产装配中被解析但未传入 `RequirementCardService`

- 位置：
  - `packages/daemon/src/cli/m5-serve-config.ts:982` 解析 `const l1EnvConfig = resolveL1ConfigFromEnv(env)`；`:988-989` 仅把 `l1Model`/`l1TimeoutMs` 传给 `GroupRouter`。
  - `packages/daemon/src/cli/m5-serve-config.ts:1173-1183` 构造 `RequirementCardService` 时**未传** `extractionTimeoutMs` 与 `extractionModel`（该文件内 `extractionTimeoutMs` 仅出现在 `:109,130,134` 的解析定义中）。
  - 对照服务选项与实现：`packages/daemon/src/group/requirement-card-service.ts:124-125` 支持 `extractionModel`/`extractionTimeoutMs`；`:836-841` 使用 `extractionModel` 作为 `explicitL1Model`；`:60` / `:606-607` 默认超时 25s。
  - 文档合同：`README.md:169-170` 写 `AGENT_DELEGATE_L1_MODEL` 同时覆盖「L1 requirement extractor」、`AGENT_DELEGATE_EXTRACTION_TIMEOUT_MS` 控制需求卡提炼超时（1000..300000）；`docs/adr/0006-zero-native-workbench-and-runtime-refinements.md:56` 亦声明保留该超时护栏。
- 复现（独立脚本，临时目录）：`resolveL1ConfigFromEnv({ AGENT_DELEGATE_EXTRACTION_TIMEOUT_MS: '1500' })` 返回 `{ extractionTimeoutMs: 1500 }`；但以该 env 启动真实 daemon，在房间首条发言 `[scenario:hang]` 后 POST `/api/channels/:id/requirement-cards`（客户端 4000ms 超时）→ 4000ms 后请求仍未返回（`settled:false`；若 env 生效应在约 1500ms 回退 201 确定性卡片）。默认 25s 兜底仍生效，故为非阻断配置接线遗漏。
- 影响：运维/用户无法通过文档化 env 调整提炼超时或覆盖提炼模型；提取仍按默认 25s 与默认快模型工作。
- 建议修复（一行级）：在 `RequirementCardService` 构造参数加入 `...(l1EnvConfig.extractionTimeoutMs !== undefined ? { extractionTimeoutMs: l1EnvConfig.extractionTimeoutMs } : {})` 与 `...(l1EnvConfig.l1Model !== undefined ? { extractionModel: l1EnvConfig.l1Model } : {})`，并补一条配置接线断言。
- 证据：`evidence/round4-acceptance/round4-env-timeout-repro.json`。

#### P3-R4-2　多个 markdown fence 中某个 fence 含 sentinel 时，组合场景 fail-closed 丢弃全部合法栏位

- 位置：`packages/daemon/src/group/requirement-card-service.ts:444-454`（`collectJsonObjectCandidates` 对每个 fence 计算 `surrounding = 其余文本`，只要其他 fence 含 sentinel 即 `return []`）。
- 复现：`parseRequirementCardExtractionResponse` 输入两个 fence——第 1 个为 `{"agreedDecisions":["含 AD_REQ_CARD_TRANSCRIPT_V1 标记","有效决策"],"excludedScope":["排除X"]}`，第 2 个为 `{"note":"无关说明"}` → 因第 2 个 fence 的 surrounding 包含第 1 个 fence 的 sentinel，整体返回 `null`（合法字段被丢弃；单 fence 场景按验收口径仅过滤该条并保留其他栏位，已通过）。
- 影响：极低概率模型同时输出多 fence 且其中一 fence 含 sentinel；行为为安全 fail-closed（不会伪造/注入字段），回退确定性卡片。建议将 sentinel 拒绝范围仅限定于 fence 外部文本（`surrounding` 只取 fence 之外的 prose/其它 fence 的外部，不包含其它 fence 内容），或在遍历 fence 前先仅检测 `trimmed` 是否含真实起止定界符（完整 prompt 回显）。
- 证据：`evidence/round4-acceptance/round4-parser-residual-output.json`。

---

## 4. 命令退出码与测试统计表

> 所有命令均在工作区 `D:/project/ad-worktrees/refactor-presence-v6-visual-align` 执行；`pnpm -r test` 两次均为干净环境（期间未并行运行诊断脚本）。

| 命令 | 退出码 | 耗时 | 通过 / 失败 / 跳过与说明 |
| --- | --- | --- | --- |
| `pnpm -r build` | **0** | 17s | shared / desktop（manifest `frontendDistExists=true`）/ daemon / web 全部 Done |
| `pnpm -r typecheck` | **0** | 24s | shared / desktop / daemon / web（含 `tsconfig.test.json --noEmit`）全部 Done |
| `pnpm --filter @agent-delegate/web exec tsc -b tsconfig.test.json` | **0** | 15s | 类型检查通过，无输出 |
| `AD_SHOT_DIR=<tmp>/m3-r4 node tests/e2e-wave2/m3-roundtable-assets.mjs` | **0** | 17s | **128/128 断言通过**；900/1280/1440/1920 `reasonClipped:false`、`reasonFits:true`；4px 栅格走查 `[]`/`[]`；真实回合/需求卡/转交/记忆/引擎/角色工坊/深色/console 0 全通过 |
| `node --test packages/daemon/dist/group/requirement-card-extraction.test.js` | **0** | 3s | **10 项 / 10 通过 / 0 失败 / 0 跳过**（3683.68ms） |
| `node --test packages/daemon/dist/group/m3-room-contracts.test.js` | **0** | 2s | **9 项 / 9 通过 / 0 失败 / 0 跳过**（1448.73ms） |
| `node --test packages/web/dist/v6-visual-align.test.js` | **0** | 4s | **7 项 / 7 通过 / 0 失败 / 0 跳过**（3971.31ms） |
| `node --test packages/web/dist/step2b3-inbox-approvals.test.js`（第 1 次） | **0** | 5s | **11 项 / 11 通过 / 0 失败**（5274.53ms）；B-11 用例在列并通过 |
| 同上（第 2、3 次复跑） | **0 / 0** | 3s / 4s | 每次 **11/11 通过** |
| `node --test --test-name-pattern "B-11" packages/web/dist/step2b3-inbox-approvals.test.js`（连续 2 次） | **0 / 0** | 2s / 2s | 每次 **2 项 / 2 通过 / 0 失败** |
| `pnpm -r test`（第 1 次，干净） | **0** | 327s | shared **102/102**（608ms）；desktop **5/5**（5.41s）；web **471/471**（58.64s）；daemon **929 项 / 927 通过 / 0 失败 / 2 跳过**（320.68s）；合计 1507 项 / 1505 通过 / 2 跳过 |
| `pnpm -r test`（第 2 次，干净） | **0** | 350s | shared **102/102**（624ms）；desktop **5/5**（6.25s）；web **471/471**（72.76s）；daemon **929 项 / 927 通过 / 0 失败 / 2 跳过**（341.26s）；合计 1507 项 / 1505 通过 / 2 跳过 |

**本轮独立审计脚本（均位于系统临时目录，已清理；结果文件已存入 `evidence/round4-acceptance/`）：**

| 脚本 / 审计 | 退出码 | 结果摘要 | 证据文件 |
| --- | --- | --- | --- |
| 生产配置提炼资源泄漏 + 关机服务级审计 | 0 | 全部场景 4 项计数均 `0/0/0/0`；关机 `disposeAll` 单次 abort、`0/0/0/0`、未捕获 0 | `round4-daemon-leak-results.json` |
| 真实 DaemonServer HTTP 路由 404 审计 | 0 | FK errcode 787、FK message-only、删除竞态均 HTTP 404 `CHANNEL_NOT_FOUND`，脏卡 0 | `round4-http-route-results.json` |
| 真实生产 daemon 优雅关机（进行中提炼） | 0 | `/api/daemon/shutdown` 200 → exit code 0、signal null、stderr 0 字节、后代进程 0、dispose 无异常 | `round4-daemon-shutdown-result.json` |
| 解析器/提示词对抗脚本 | 0 | P3-R3-2/3/4/5 全部断言通过；多 fence 组合 sentinel 额外记录 | `round4-parser-results.json`、`round4-parser-residual-output.json` |
| `ws-client` 守卫与错误保留脚本 | 0 | 拦截 / setWsUrl 不拨号 / 再次 connect CONNECTING / 真实错误保留 / 有 location / 自定义 factory 全通过 | `round4-ws-client-results.json` |
| 需求卡四态 + `reextracting` DOM 脚本 | 0 | 四种缺失组合文案精确；`reextracting=true` 转交禁用（0 点击），对照可用 | `round4-room-card-results.json` |
| Chromium 390×844 明暗 + P3-R3-1 浏览器审计 | 0 | 折叠 103.55px、展开 reasonH 37.09、零横向溢出、键盘/点击/明暗/切房/空态/加载态全通过、错误 0 | `round4-browser-measurements.json`、5 张 390 截图 |
| 环境变量超时接线复现脚本 | 0 | 解析 1500ms 但 HTTP 请求 4000ms 仍未返回（环境变量未接入） | `round4-env-timeout-repro.json` |

---

## 5. 红线与 `git status` 核对表

| 检查项 | 结果 | 核对依据 |
| --- | --- | --- |
| 原型目录 `docs/design/2026-experience-redesign/prototype/` 零修改 | **Pass** | `git diff --name-only HEAD -- .../prototype` 为空；`git status` 无该目录条目 |
| `PI-V6-FINAL-ACCEPTANCE.md`、`PI-V6-ROUND2-ACCEPTANCE.md`、`PI-V6-ROUND3-ACCEPTANCE.md`、`evidence/final-acceptance/`、`evidence/round2-acceptance/`、`evidence/round3-acceptance/` 零修改 | **Pass** | 上述路径 `git diff HEAD` 为空；全部仍为复核前既有 untracked（Round 3 产物），最新 mtime 为 2026-12-22 00:17（早于本轮复审开始）；本轮未写入 |
| 所有既有已跟踪 `*.test.ts` / `*.test.tsx` 零修改 | **Pass** | `git diff --name-only -- '*.test.ts' '*.test.tsx'` 为空；仅既有未跟踪新增测试 `requirement-card-extraction.test.ts`（10 项）与 `v6-visual-align.test.tsx`（7 项），本轮未修改 |
| `package.json` / `pnpm-lock.yaml` / 所有 `*package.json` 零修改 | **Pass** | `git diff --name-only -- '*package.json' 'pnpm-lock.yaml'` 为空 |
| `CODEX-V6-PROTOTYPE-MIGRATION.md` 仍 28 行 | **Pass** | `wc -l` = 28 |
| 新增 CSS/代码零渐变 | **Pass** | 扫描全部生产新增行（2326 行）`gradient` 0 处；新增测试文件 emoji/渐变扫描 0 |
| 零裸 px 圆角 | **Pass** | 生产新增行 `border-radius` 仅 `var(--r-*)` 与 `border-radius: 0` 归零重置；无 `border-radius: Npx`（全 packages 新增行含测试均 0） |
| 零 `<13px` UI 文本 | **Pass** | 新增 CSS 仅 token 字阶（`--fs-code=13px` / `--fs-ui=14px` / `--fs-body=15px`）与 inline code `0.9em`（父级 `--v6-reading-fs:15.5px` → 13.95px）；无字面量 <13px；M3 E2E `lintFontSizes`（圆桌/记忆与规则/深色）全过；浏览器实测路由条理由字号 13px |
| 零 emoji | **Pass** | 扫描全部修改文件的 git 新增行 + 2 个新测试文件全文：`\p{Extended_Pictographic}` 命中 **0** |
| 零演示硬编码 | **Pass** | 扫描全部生产新增行：`渲染管线/架构红蓝/Aurora Notes/Security Reviewer/归一化归属/Main Planner/路径穿越/演示房间` 命中 **0**（仅测试夹具/证据使用演示名） |
| `V6-DESIGN-SYSTEM.md` 17 行 diff 未变 | **Pass** | `git diff --numstat` 与复核前基线逐行一致（9 增 8 删） |
| `git status` 与复核前基线一致（仅新增本报告与 round4 证据） | **Pass** | `git status --porcelain`/`git diff --numstat` 在写入本报告前与基线逐行相同（26 个 tracked M + 既有 untracked）；写入后仅新增 `PI-V6-ROUND4-ACCEPTANCE.md` 与 `evidence/round4-acceptance/`（19 个证据文件） |
| 构建 / 类型检查 / 全量测试（2 次干净） | **Pass** | 见 §4：全部 exit 0 |
| 既有 M3 E2E | **Pass** | exit 0 / 128 断言全过 |
| B-11 稳定性 | **Pass** | `step2b3-inbox-approvals.test.js` 3 次 11/11；B-11 pattern 2 次 2/2；两次全量 web 471/471 |
| 真实 CLI 线上提炼链路 | **未验证（诚实边界）** | 仅在 fake CLI 与单测验证，真实 CLI 线上链路未验证 |

**最终合入建议：**

1. **允许合入**（无 P0/P1/P2 遗留；Round 3 全部 P1/P2/P3 已关闭）。
2. 建议在合入前后顺手补齐 **P3-R4-1**（`m5-serve-config.ts` 向 `RequirementCardService` 传入 `extractionTimeoutMs` 与 `extractionModel`，并补一条 env 接线测试）；该项不阻断本次合入。
3. **P3-R4-2** 属安全 fail-closed 的低概率组合边界，可随后续样式/解析器维护一并收窄；不阻断。
4. 按本轮只读复审指示，**未清理 worktree**；如需清理，由用户决定后运行 `pnpm worktree --remove refactor/presence-v6-visual-align`。

---

## 6. Round 4 补修记录

- 补修日期：2026-12-22
- 提交记录：代码与证据提交 `dafe30b`（`dafe30b4753646dad399db573f3c527cdbec6ae2`）；合并 `origin/main`（`dc36401`）提交 `bc23242`（`bc23242d0dddcfa98aa9ac1d086c9cdc0d6c181e`，`git merge -s ours origin/main`）。

### 6.1 两项 P3 修复与回归结果

1. **P3-R4-1（生产装配透传提炼超时与模型 env）**
   - 修改 `packages/daemon/src/cli/m5-serve-config.ts:1173-1189`：在构造 `RequirementCardService` 时，按需条件展开传入 `l1EnvConfig.extractionTimeoutMs` 与 `l1EnvConfig.l1Model`（作为 `extractionModel`）。
   - 回归验证（`packages/daemon/src/group/requirement-card-extraction.test.ts`，原 10 项断言完整保留并新增本用例）：
     - `resolveL1ConfigFromEnv({ AGENT_DELEGATE_EXTRACTION_TIMEOUT_MS: '1500', AGENT_DELEGATE_L1_MODEL: 'claude-custom-l1-test' })` 返回 `{ l1Model: 'claude-custom-l1-test', extractionTimeoutMs: 1500 }`；
     - 以相同环境变量启动真实 daemon（`startDaemonRuntime` + `m5ConfigureServer` + `fake-claude`），向 `[scenario:hang]` 房间发起真实 HTTP `POST /api/channels/:id/requirement-cards`；
     - 实测返回 HTTP **201**（基线确定性兜底卡片，未挂满 25s），单测独立运行耗时 **`elapsedMs=1590`**、`pnpm -r test` 全量运行耗时 **`elapsedMs=1591`**；
     - 断言 `DriverRunService.create` 真实收到 `timeoutMs=1500` 与 `model='claude-custom-l1-test'`。

2. **P3-R4-2（多 fence / 多 inline + sentinel 组合边界加固）**
   - 修改 `packages/daemon/src/group/requirement-card-service.ts:424-536`：新增 `textOutsideSpans` 辅助函数并重构 `collectJsonObjectCandidates`，仅对已解析纯 JSON 对象 span 之外的文本（fence 外 prose / 非 JSON fence）执行 sentinel 整包拒绝，并保留重复 JSON span 记录与外层对象跳过逻辑。
   - 回归验证（`packages/daemon/src/group/requirement-card-extraction.test.ts` 新增用例）：
     - 正序/反序多 markdown fence（一 fence 含 sentinel 条目、另一 fence 为无关对象）与多 inline JSON 均返回有效对象，仅过滤 sentinel 条目并保留合法栏位；
     - 完整 prompt 回显拒绝、无定界符部分回显拒绝、fence 前/中/后 prose 含 sentinel 拒绝、非 JSON fence 含 sentinel 拒绝、外层包装对象不钻入以及纯坏类型对象跳过均通过。

### 6.2 `origin/main` 合入说明

- 推送前检测到 `origin/main` 存在并行提交 `dc36401`（`fix(daemon): extract structured requirement cards via read-only CLI`，来自并行 worktree `feat/worktree-sync-review`），与本分支需求卡提炼方案冲突（含 4 个已跟踪文件与 `requirement-card-extraction.test.ts`）。
- 只读核实本机 `C:\Users\wanglongan\.local\state\agent-delegate-v2\state.sqlite` 的 `schema_migrations` 仍停留在 V11（`0011_roster_default_stance`），尚未升至 `dc36401` 的 V12。
- 经用户确认采用方案 A：保留本 worktree 的 Presence v6 视觉对齐与 Round 4 加固方案，执行 `git merge -s ours origin/main` 合入历史（`bc23242`），避免回退 Round 3/4 修复并保证 `origin/main` 可快进推送。

### 6.3 补修及合并后门禁退出码与通过统计

> 以下全部命令均在 `merge -s ours` 后的 `bc23242` 工作区干净执行。

| 命令 | 退出码 | 耗时 | 通过 / 失败 / 跳过与说明 |
| --- | --- | --- | --- |
| `pnpm -r build` | **0** | 26.4s | shared / desktop / daemon / web 全部 Done |
| `pnpm -r typecheck` | **0** | 35.3s | shared / desktop / daemon / web 全部 Done |
| `pnpm --filter @agent-delegate/web exec tsc -b tsconfig.test.json` | **0** | 26.1s | 类型检查通过，无输出 |
| `AD_SHOT_DIR=<TEMP>/m3-r4 node tests/e2e-wave2/m3-roundtable-assets.mjs` | **0** | 21.0s | **128/128 断言通过**（临时目录已清理） |
| `node --test packages/daemon/dist/group/requirement-card-extraction.test.js` | **0** | 6.9s | **12 项 / 12 通过 / 0 失败 / 0 跳过**（原 10 项全保 + 新增 P3-R4-1/2；`elapsedMs=1590 status=201`） |
| `node --test packages/daemon/dist/group/m3-room-contracts.test.js` | **0** | 1.9s | **9 项 / 9 通过 / 0 失败 / 0 跳过** |
| `node --test packages/web/dist/v6-visual-align.test.js` | **0** | 5.1s | **7 项 / 7 通过 / 0 失败 / 0 跳过** |
| `node --test packages/web/dist/step2b3-inbox-approvals.test.js` | **0** | 10.4s | **11 项 / 11 通过 / 0 失败 / 0 跳过** |
| `pnpm -r test` | **0** | 439.7s | shared **102/102**（1.2s）；desktop **5/5**（10.7s）；web **471/471**（93.1s）；daemon **931 项 / 929 通过 / 0 失败 / 2 跳过**（426.9s；`elapsedMs=1591 status=201`）；合计 **1509 项 / 1507 通过 / 0 失败 / 2 跳过** |
