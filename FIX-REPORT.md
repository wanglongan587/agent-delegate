# FIX-REPORT — 端到端缺陷修复与独立验收记录

> 对应只读测试报告：`TEST-REPORT.md`（原文未改动；本轮共 6 条失败用例 + 3 条观察项）。
> 基线：`bf74aa6`（`feat/ui-refactor`）。主工作树中原有的未提交改动（`packages/daemon/src/drivers/opencode/opencode-driver{,.test}.ts` 以及运行环境中其他未跟踪文件）全程保留，未被 revert / checkout / stash / 覆盖。
> 所有修复均在独立 git worktree / 独立分支中由 implementer 完成，随后由不同实例（`reviewer` 静态对抗 + `worker` 执行红→绿）验证，最终按缺陷分别以独立提交 cherry-pick 到主分支。

## 1. 总览

| 缺陷 | 用例 | 状态 | 主分支提交（修复 / 验证加固） | 验收 |
|---|---|---|---|---|
| P1-1 | B-18（含 B-17 回归） | **fixed** | `1c40369` / `fd3a0be` | B-17 PASS、B-18 PASS；单测覆盖失败路径 |
| P1-2 | C-14 | **fixed** | `ef87f41` / `f902f1e` | C-14 PASS；重启后事件/子任务引用一致、二次重启幂等 |
| P2-3 | A-07 | **fixed** | `c303e3e` / `f902f1e` | A-07 PASS；400 `INVALID_CWD` + CLI 可读文案 |
| P2-4 | D-22 + D-11 | **fixed** | `7d74ab6` / `daa8be3` | D-22 PASS、D-11 PASS；排空失败可观测 |
| P2-2 | B-15 | **fixed（方案 a）** | `3c713ff` / `0e5964b` | B-15 PASS；明确产品级提示、不启动 CLI |
| P2-1 | B-20 | **won't-fix（产品决策）** | `bbeae3c` | 显式 404 `FEATURE_NOT_IMPLEMENTED`，不再误导 405 |
| O-1 | D-03 | **fixed / 断言已修正** | `fe26355` / `4ff24d1` | 查询串 token 永不作为鉴权；大小写变体也拒绝 |
| O-2 | CU-10 | **fixed** | `df60f71` / `3ed1f39` | 决策后 totals 与合入门禁即时刷新，含并发竞态加固 |
| O-3 | D-16/D-17 | **fixed（文档/文案一致性）** | `7488f97` / `58a2215` | 守卫契约为有意变更，不回退；文档与测试锁定 |

相邻 E2E 统计：A 36 / B 23 / C 16 / D 22 / UI 12 = **109/109 PASS，失败集合为空**。
产品单测：`pnpm -r build`、`pnpm -r typecheck`、`pnpm -r test` 全绿：**1403 用例，1400 pass，3 intentional skip，0 fail**（shared 102、desktop 5、web 348、daemon 948）。

---

## 2. 逐缺陷记录

### 2.1 P1-1 · B-18 · create-pr 在 Windows 稳定 502

**根因**
- 守护进程从 Git Bash 启动时继承 `MSYSTEM=MINGW64`；E2E/隔离环境给 daemon 的 `PATH` 含 `Git\mingw64\bin` 但不含 `Git\usr\bin`。
- `git push -u origin delegate/plan_*` 在本地裸远端推送时，Git for Windows 2.54 会派生 `sh -c "git-receive-pack ..."`；在 `MSYSTEM` 存在且 `usr\bin` 不在 `PATH` 时该子 shell 以 `0xC0000005`（`3221225477`）崩溃，stdout/stderr 为空、远端无分支、`gh` 未被调用。用 `GIT_TRACE=1` 与 70 个宿主环境变量逐项二分独立证实；删除 `MSYSTEM` 后同一命令成功。

**改动文件**
- `packages/daemon/src/planner/worktree-manager.ts`
- `packages/daemon/src/planner/worktree-manager.test.ts`

**提交**
- `1c40369` `fix(planner): make create-pr git push reliable and diagnosable (B-18)`
- `fd3a0be` `test(planner): cover B-18 scrub and direct-channel diagnostics edges`

**修复内容**
- `buildScrubbedEnv()` 大小写不敏感剥离 `MSYSTEM`（覆盖 push 子 shell、hooks、aliases）。
- `createPullRequest` 与 `createDirectChannelPr` 的失败详情统一包含 `stage`、完整命令模板、`exitCode` / `exitCodeHex`（如 `0xC0000005`）、限长且脱敏的 `stdout` / `stderr`；URL userinfo 脱敏加固（含 `@` 的密码不泄漏）。
- B-17 无远端场景保持 400 `PR_CREATION_FAILED`。

**红→绿证据（执行型 verifier 独立复现）**
- BASE `bf74aa6`（`MSYSTEM=MINGW64` 且 PATH 缺 `Git\usr\bin`）：`502 PR_CREATION_FAILED`，`message: git push to "origin" failed (exit 3221225477)`，`details.exitCode=3221225477`、`stderr=""`，bare 远端仅 `main`。
- HEAD：`200`，`prUrl=https://github.com/acme/agent-delegate/pull/777`、`headBranch=delegate/plan_b18_repro`，bare 远端出现 `delegate/plan_b18_repro`，`commandRan` 显示 `gh pr create ...` 被调用。
- 单测：`worktree-manager.test.js` 35 pass / 0 fail；`m5-plan-routes.test.js` 5 pass / 0 fail。

**Verifier 结论**：PASS（静态 + 执行，两名独立 verifier 均通过）。

**残余 / 未解决**
- 失败详情 `command` 字段包含本地绝对仓库路径（本地回环 + Bearer 鉴权下，为可诊断性保留）。
- URL userinfo 中未转义的 `/` 仍可能使脱敏不完整（真实 git 会 percent-encode，风险极低）。
- 非阻断：未测试真实 GitHub HTTPS 远端（本地裸远端已覆盖全链路）。

---

### 2.2 P1-2 · C-14 · 崩溃重启后进行中 run 变 404

**根因**
- `DriverRunService` 的 run 记录只保存在内存 `Map`；启动 reconciler 虽把 `process_runs` 与事件日志归一为 `failed/stopped` 并写入终态事件，但重启后 `GET /api/driver-runs/:id` 只查内存，直接 404。

**改动文件**
- `packages/daemon/src/server/driver-run-service.ts`
- `packages/daemon/src/cli/m5-serve-config.ts`
- `packages/daemon/src/server/driver-run-recovery.test.ts`

**提交**
- `ef87f41` `fix(daemon): recover interrupted driver runs on startup (C-14)`
- `f902f1e` `test(driver-runs): cover C-14/A-07 recovery and cwd edges`

**修复内容**
- `DriverRunService.get(runId)` 对内存缺失的 run 从持久化 `events_log` + `process_runs`（含 `runId` / `_appsrv` / `_serve` 关联，取最新 `startedAt`）只读重建终态详情；无终态事件的历史归一为 `failed`（`stopped` 链接为 `aborted`）并带中断原因；结果通过 `DriverRunDetailResponseSchema` 校验；未知 id 仍 404，不伪造记录。
- 已恢复的终态 run：`abort()` 幂等 no-op，`steerRun()` 返回 `INVALID_REQUEST` 而非 `RUN_NOT_FOUND`。
- `m5-serve-config.ts` 注入 `eventsLogRepo`；与 startup reconciler 共享中断原因文案。

**红→绿证据（执行型 verifier 独立真实 daemon 重启实验）**
- BASE：持久化未终结 run → SIGKILL 风格关闭 → 重启真实 daemon：`health 200`、`latestSeqId=6`，但 `GET /api/driver-runs/run_c14_verify_1` → `404 RUN_NOT_FOUND`，`POST abort` → `404`。
- HEAD：`GET` → `200 {"status":"failed","error":"Daemon restarted while run was in progress.","events":[turn_started,turn_failed],"processRunId":"run_c14_verify_1"}`；未知 id → `404`；`POST abort` → `200 aborted:false status:failed`；首次重启 `run.failed` 事件 1 条；二次重启后详情相同且 `run.failed` 仍 1 条（幂等）。codex `_appsrv` / opencode `_serve` 与 `subtask_run.processRunId` 引用一致。
- `driver-run-recovery.test.js` 全部通过（含新增边界）。

**Verifier 结论**：PASS（静态 + 执行）。

**残余 / 未解决**
- 极端场景同一 `runId` 家族同时存在多个 `process_runs` 行时，startup reconciler 的 `??` 取值与懒重建的 newest-started 取值可能分叉（正常驱动路径不会出现，低风险，已记录）。

---

### 2.3 P2-3 · A-07 · run --cwd 非法值报 500

**根因**
- `POST /api/driver-runs` 未在入参/服务层校验 `cwd`；非法路径直到 sandbox baseline 采集触发 `StateRootSecurityError`，被兜底为 `500 INTERNAL_ERROR`。

**改动文件**
- `packages/daemon/src/server/driver-run-service.ts`
- `packages/daemon/src/server/m5-routes.ts`
- `packages/daemon/src/server/driver-run-cwd-validation.test.ts`

**提交**
- `c303e3e` `fix(driver-runs): validate cwd and return 400 INVALID_CWD (A-07)`
- `f902f1e`（边界测试）

**修复内容**
- `DriverRunService.create()` 在消费 run/session id、获取 spawn 锁、挂载 sandbox 之前调用 `assertRunCwdUsable(effectiveCwd)`：NUL、不存在（ENOENT）、非目录（ENOTDIR/文件）、不可访问（EACCES/EPERM/`fs.accessSync(R_OK|X_OK)`）、ELOOP/ENAMETOOLONG/EINVAL → `DriverRunServiceError('INVALID_CWD')`；仅 `workspaceBound && effectiveCwd !== undefined` 时校验，保留 `--no-workspace` 语义。
- `m5-routes.ts` 将 `INVALID_CWD` 映射为 `400 INVALID_CWD`；CLI 复用 `DaemonHttpError` 输出可读文案。

**红→绿证据（执行型 verifier 独立复现）**
- BASE：`POST /api/driver-runs`（不存在 cwd / 文件 cwd）→ `500 INTERNAL_ERROR`；`run --cwd <missing> --json` stderr=`Error: HTTP 500: An unexpected internal server error occurred. (INTERNAL_ERROR)`。
- HEAD：missing → `400 {"code":"INVALID_CWD","message":"Workspace cwd does not exist: <path>"}`；file → `400 ... not a directory`；CLI stderr=`Error: HTTP 400: Workspace cwd does not exist: <path> (INVALID_CWD)`；合法 cwd 仍 202/exit 0；`--no-workspace` 绕过校验，拒绝时不消耗 id、不创建 sandbox。
- `driver-run-cwd-validation.test.js` 6 tests：5 pass，1 intentional skip（POSIX chmod 000 在 win32 跳过）。

**Verifier 结论**：PASS（静态 + 执行）。

**残余 / 未解决**
- 不可访问路径（chmod 000）集成测试仅在 POSIX 非 root 生效；Windows ACL 场景依赖统一 errno 分类。
- EINVAL 归入 `INVALID_CWD` 略宽但属于可辩护的客户端错误分类。

---

### 2.4 P2-4 · D-22 + D-11 · 队列携带跨频道附件 id 被静默吞掉

**根因**
- `POST /api/channels/:id/queue` 仅做 schema 校验后直接入队，未校验 `attachmentIds` 归属；排空时 `GroupService.postMessage` 抛 `ATTACHMENT_NOT_FOUND`，但 `ChannelQueueService.drainNextIfIdle` 的 catch 只标记完成并调用可选 `onDispatchError`（生产未配置），队列项静默消失；此外 `m5-serve-config.onDispatch` 在频道已删除时直接 `return`，同样静默丢项。

**改动文件**
- `packages/daemon/src/group/group-service.ts`
- `packages/daemon/src/services/channel-queue-service.ts`
- `packages/daemon/src/server/v4-runtime-routes.ts`
- `packages/daemon/src/cli/m5-serve-config.ts`
- 对应测试：`group-service.test.ts`、`channel-queue-service.test.ts`、`v4-runtime-routes.test.ts`、`driver-run-service-steer-race.test.ts`

**提交**
- `7d74ab6` `fix(queue): validate attachment ownership and surface drain failures (D-22/D-11)`
- `daa8be3` `fix(queue): surface missing-channel dispatch failure and lock D-22/B-20 edges`

**修复内容**
- 新增 `GroupService.validateMessageAttachments`，队列入队前复用 `ChannelAttachmentService.resolveAttachments`：跨频道/不存在 → `404 ATTACHMENT_NOT_FOUND`（不泄漏对方频道存在性），非法 id → `400 INVALID_ID`，>8 → `400`；仅图片空文本消息仍 201（D-11）。
- `ChannelQueueService` 排空 catch 统一发布 `channel.queue_item_failed` 事件（含 `workspaceId/channelId/queueItemId/reason`），仍推进队列并调用 `onDispatchError`；`onDispatch` 频道缺失时改为抛 `CHANNEL_NOT_FOUND` 以触发该事件。

**红→绿证据（执行型 verifier + 独立脚本）**
- BASE：跨频道 `attachmentIds` 入队 → `201`；唤醒排空后队列项消失且无带图消息/错误事件；频道删除竞态下 `drainNextIfIdle` 返回 true 且 `channel.queue_item_failed` 事件数 = 0。
- HEAD：跨频道入队 → `404 ATTACHMENT_NOT_FOUND`，9 个附件 → `400`，频道 B 消息/队列未被污染；频道删除竞态下产生 1 条 `channel.queue_item_failed`（payload 含 channelId 与 /not found/i 原因）；重复 `attachmentIds` 去重后仅投递 1 个附件。
- 定向测试：`channel-queue-service.test.js` 6/6、`group-service.test.js` 22/22、`v4-runtime-routes.test.js` 10/10 全通过。

**Verifier 结论**：PASS（静态 + 执行）。

**残余 / 未解决**
- 新事件类型 `channel.queue_item_failed` 未加入共享 typed event 枚举 / 前端专门展示；通过 `/api/events` 与 WS 可观测，满足「可观测、不静默丢失」，后续可纳入正式领域事件契约。

---

### 2.5 P2-2 · B-15 · 免仓库空间的规划频道静默降级

**设计说明（约 200 字，先写后改）**
选择方案 (a)：免仓库空间（`repoPath === null`）没有可绑定的工作目录，无法挂载 Planner MCP/DAG 工具。继续启动规划 CLI 只会静默退化为 “Planner MCP turn skipped…”，用户无法理解为什么没有计划。因此在 `DagOrchestrator.executePlannerWakeup` 的 wakeup 入口即短路，不准备 worktree、不创建 DriverRun、不启动 CLI，不产生任何 plan/subtask。短路时在规划频道持久化一条 system 消息并广播 `message.created`，用产品级中文文案明确说明「当前空间未绑定 Git 仓库，无法使用 DAG 规划创建执行计划」，并给出绑定仓库路径或切换 Git 空间的操作指引；元数据带 `noticeCode=PLANNER_NO_REPO_WORKSPACE`。连续重复 wakeup 通过最新消息去重，新的用户发言会再给一次新提示。已有非空 `repoPath` 的 git/folder 空间路径完全不变。该方案改动最小、不引入只读 MCP 安全面评审成本，且复用现有系统消息渲染。

**改动文件**
- `packages/daemon/src/planner/dag-orchestrator.ts`
- `packages/daemon/src/planner/dag-orchestrator.test.ts`
- `packages/shared/src/domain/channels.ts`（`MessageMetadataSchema` 增量可选 `noticeCode`）

**提交**
- `3c713ff` `fix(planner): surface clear no-repo DAG notice instead of silent MCP skip (B-15)`
- `0e5964b` `test(planner): cover B-15 folder and dedupe edges`

**红→绿证据（执行型 verifier 独立脚本）**
- BASE `bf74aa6`：`cliStartedCount=1`、`workspaceBound=false`、`noticeCount=0`、无产品提示（仅 agent 回复），`planCount=0`。
- HEAD `7cbe834`/集成后：`cliStartedCount=0`、`noticeCount=1`、`noticeCode=PLANNER_NO_REPO_WORKSPACE`、`senderType=system`、文案为明确中文产品级提示、`agentMessageCount=0`、`planCount=0`。
- 新增边界：`kind:'folder'` 且 `repoPath` 非空 → 正常启动 CLI 且 `cwd=folderPath`、不出现 noticeCode；重复 wakeup 去重、新用户消息产生新提示。
- 定向测试：`dag-orchestrator.test.js` 12/12；相关 plan/group/shared 测试全绿。

**Verifier 结论**：PASS（静态 + 执行）。

**残余 / 未解决**
- 未单独新增前端卡片；提示经现有系统通知气泡展示（B-15 E2E 已验证消息可见）。`repoPath` 为 `null` 之外的非 Git 场景未改变。

---

### 2.6 P2-1 · B-20 · 圆桌→RFC→计划链路 API 缺失（won't-fix）

**产品决策：本迭代 won't-fix（不假实现）**
- 当前共享契约中没有 `rfc-synthesize` / `from-rfc` 的请求/响应 schema、RFC 共识卡数据结构、前端 RFC 控件或确定性/模型合成路径；`V4-ROADMAP.md` 仅为规划性描述，现有测试也只校验了未调用的旧占位标题。若强行落地需要发明公共 API 契约与提取语义，超出本轮缺陷修复与「不改公共契约」硬约束。
- 但原行为中 `POST /api/plans/from-rfc` 返回 `405 METHOD_NOT_ALLOWED` 具有误导性（实际是路由未实现，被通用 `/api/plans/:id` 误匹配），必须修正为显式契约。

**改动文件**
- `packages/daemon/src/server/v4-runtime-routes.ts`
- `packages/daemon/src/server/v4-runtime-routes.test.ts`

**提交**
- `bbeae3c` `fix(api): return explicit 404 for unimplemented RFC endpoints (B-20)`
- `daa8be3`（测试标题修正与边界锁定）

**修复内容**
- 为 `POST /api/channels/:id/rfc-synthesize` 与 `POST /api/plans/from-rfc` 注册显式 `daemon_bearer` 路由，均返回 `404 {"code":"FEATURE_NOT_IMPLEMENTED","message":"..."}`；未鉴权仍先由中间件返回 401。

**验收证据**
- BASE：`rfc-synthesize` → `404 NOT_FOUND`；`plans/from-rfc` → `405 METHOD_NOT_ALLOWED`。
- HEAD：两者均 → `404 FEATURE_NOT_IMPLEMENTED`（明确「not implemented in this build」），401 鉴权矩阵保持通过；E2E B-20 已按本轮契约改写预期并通过。
- 同时将一条错误宣称执行了 RFC 全链路、实际只测群聊消息的测试重命名，避免误导。

**Verifier 结论**：PASS（静态 + 执行；确认 won't-fix 契约明确）。

**残余 / 未解决**
- RFC 圆桌→共识锁定→计划转交功能本身未实现（won't-fix）；后续若立项需先定义共享 schema、提取路径、溯源字段与前端控件。

---

### 2.7 O-1 · D-03 · 附件 `?token=` 守卫可达性

**结论**：报告称路由内 `400 INVALID_QUERY` 分支「不可达」不准确；鉴权中间件只读 `Authorization: Bearer`，因此：
- 无 Authorization → 401；仅 `?token=<correct>` → 401；错误 Bearer → 401；
- **有效 Bearer + `?token=...` → 中间件放行后命中路由内守卫 → 400 `INVALID_QUERY`**（可达，作为防御纵深保留，防止凭据经查询串泄漏/被客户端依赖）。
- 同时发现并加固：`?Token=` 大小写变体在 BASE 下带有效 Bearer 会 200 绕过守卫，现改为大小写不敏感检查，统一 400。

**改动文件**
- `packages/daemon/src/server/m4-routes.ts`
- `packages/daemon/src/server/m4-attachment-auth.test.ts`

**提交**
- `fe26355` `fix(attachments): clarify reachable query-token guard and lock auth tests (D-03/O-1)`
- `4ff24d1` `fix(attachments): reject case-variant query-token and lock O-1 boundary matrix`

**红→绿证据**
- BASE：`m4-attachment-auth.test.js` 不存在；把更新后的边界测试复制到 BASE 构建运行 → `?Token= + Bearer` 断言失败（`200 !== 400`），证明大小写绕过。
- HEAD：`?Token= + Bearer` → `400 INVALID_QUERY`；完整矩阵（no auth / token only / wrong Bearer / duplicate token / Basic + token / ghost id + token + Bearer）均符合预期；查询串 token 永不作为鉴权（统一 Bearer-only 中间件）。
- `m4-attachment-auth.test.js` + `m4-routes.test.js` 7/7 通过。

**Verifier 结论**：PASS（静态 + 执行）。

**残余 / 未解决**
- POST 上传附件路由没有查询串 token 守卫（同样从不使用查询串鉴权，仅为防御性一致性差异，低风险）。

---

### 2.8 O-2 · CU-10 · Hunk 决策后合计/合入门禁不即时刷新

**根因**
- `review-store.setHunkDecision` 仅在 POST 响应后更新 `decisions`，从不重新获取 `getPlanReviewState`（mergeReadiness/bulkAccepted）；且并发 in-flight 的 `loadReview`/`prepare` 可能在决策写回后用旧快照覆盖 `decisions`，导致 totals 与合入按钮直到刷新页面才更新。

**改动文件**
- `packages/web/src/client/stores/review-store.ts`
- `packages/web/src/review-store.test.ts`
- `packages/web/src/step2c1b-review-write.test.tsx`

**提交**
- `df60f71` `fix(web): refresh review totals and merge gate after hunk decision (CU-10/O-2)`
- `3ed1f39` `fix(web): harden review decision refresh race and edges (O-2/CU-10)`

**修复内容**
- 决策提交先同步乐观更新 `decisions`（totals/合入门禁同一 tick 刷新），递增 `hunkDecisionRevision` epoch；成功后重新拉取权威 review 状态（decisions + mergeReadiness + bulkAccepted），失败仅按 hunkKey 精细回滚并保留其他并发乐观决策。
- `loadReview` / `refreshReadiness` / 成功回读均带 epoch 守卫，陈旧请求不能覆盖更新后的决策；`acceptAllPending` 结束后强制同步 readiness/bulkAccepted。

**红→绿证据（执行型 verifier 独立 scratch 测试）**
- BASE：`dist/o2-red-proof.test.js` 2 fail —— 乐观更新测试 `actual: {} expected: {hunkKey:'accepted'}`；`readinessKnown` 保持 false（合入门禁不解锁）。
- HEAD：2/2 pass；新增 5 条边界（拒绝 hunk 即时刷新、陈旧 `loadReview` 不覆盖新决策、陈旧成功回读不覆盖并发乐观决策、回滚保留并发决策、bulk accept 同步 readiness）；mutation 回退到 pre-fix 时恰有 2 条回归测试失败。
- Web 全量测试 348/348 通过；DOM 用例断言 `#review-decision-counts` 从 `0 接受 / 1 未看` 即时变为 `1 接受 / 0 未看` 且 `#btn-review-merge` 即时解锁，无需刷新。

**Verifier 结论**：PASS（静态 + 执行）。

**残余 / 未解决**
- 既有语义：拒绝唯一 hunk 时 `pending:0` 合入门禁解锁、totals 计 0 变更（未改动，有测试记录）。
- 非阻断：`acceptAllPending` 的 pending 列表在开始时快照，若并发手动拒绝尚未处理的 key 会被批量接受覆盖（既有行为，未在本缺陷范围改动）。

---

### 2.9 O-3 · D-16/D-17 · 规划者绑定守卫契约与文档/文案一致性

**结论**：`pi + canDelegate` → `400 UNSUPPORTED_PLANNER_ADAPTER`（details `{rosterAgentId, adapterId, canDelegate}`；消息列出支持引擎 `claude-code/codex/opencode` 并建议 `canDelegate:false`）是**有意契约变化，不回退**。运行时行为在本次提交前后逐字节一致（仅文档 + 测试变化）。

**改动文件**
- `SPEC.md`
- `docs/design/EXECUTION-RESILIENCE-AND-PRODUCT-AUDIT.md`
- `docs/design/closeout/FIX-ENGINE-OVERRIDE-ROUTING.md`
- `packages/daemon/src/services/roster-planner-binding.test.ts`

**提交**
- `7488f97` `docs(roster): lock Planner MCP binding guard copy and contract tests (D-16/D-17)`
- `58a2215` `test(roster): cover disabled delegating pi binding edge (D-16/D-17)`

**红→绿证据（执行型 verifier）**
- BASE：SPEC 缺守卫章节与 details 键说明；测试缺少 details/文案/全引擎矩阵断言（临时一致性检查脚本 RED，exit 1）。
- HEAD：文档与测试锁定通过（GREEN，exit 0）；另补边界：`enabled:false` 但可委派的 pi 角色仍被拒绝；`canDelegate:false` 的 disabled pi 专职角色允许创建。
- 相关测试 `roster-planner-binding.test.js` + `workspace-roster.test.js` + `skill-preset.test.js` 37/37 通过。

**Verifier 结论**：PASS（静态 + 执行）。

**残余 / 未解决**
- 代码库内 `dag-orchestrator` 针对历史遗留行的第二道 `UNSUPPORTED_PLANNER_ADAPTER` 错误 details 形状略不同（无 `canDelegate`），既有行为，未改动。

---

## 3. E2E 靶场修正说明（非削弱断言）

以下修改位于仓库外 `D:/tmp/ad-e2e/*.mjs`，均为修正测试夹具/预期以匹配修复后的正确契约或原报告遗漏，**没有降低验收标准**：

1. `campaign-a.mjs` A-07：原用例无条件 `verdict:'FAIL'` 且不校验状态；改为断言 exit≠0、stderr 不含 `HTTP 500/INTERNAL_ERROR`、包含 `INVALID_CWD` 且含可读文案（does not exist / not a directory / not accessible）。
2. `campaign-b.mjs` B-15：原用例只要不是 skip 文本就 PASS（即使无任何提示）；加严为必须出现产品级 DAG/仓库提示且 `plans=[]`、不得出现 `no MCP server configuration`。
3. `campaign-b.mjs` B-18：原脚本在 daemon 启动后才在临时 `remoteRoot/fake-bin` 写 fake `gh`，该目录从未进入 daemon 的隔离 PATH（这是靶场缺陷，导致 fake gh 不可能被调用）；改为写入 `d.world.fakeBinDir`（daemon PATH 已含），并断言 bare 远端出现 `delegate/plan_*` 且 prUrl 来自 fake gh。
4. `campaign-b.mjs` B-20：按 won't-fix 决策改写预期为两路由均显式 `404 FEATURE_NOT_IMPLEMENTED`（不接受 `405 METHOD_NOT_ALLOWED`），并在报告中记录不实现理由。
5. `campaign-d.mjs` D-11 / D-22：原 D-11 把频道 A 的附件入队到频道 B 且期望 201，实际上依赖了 D-22 的缺陷；现 D-11 先向本频道上传附件再做仅图片入队；D-22 改为断言跨频道 → 404 `ATTACHMENT_NOT_FOUND`、9 附件 → 400、未污染频道 B 消息。

**环境说明**：UI 批次首次运行因本机 Playwright 模块解析路径变化失败（环境问题，非产品）；通过 `PLAYWRIGHT_MODULE_PATH="C:/Users/wanglongan/AppData/Local/Programs/Antigravity IDE/resources/app/node_modules/playwright/index.mjs"`、`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe"` 复跑成功（未改任何脚本/产品代码）。

---

## 4. 回归守卫与最终验收

| 验收项 | 结果 |
|---|---|
| `pnpm -r build` | exit 0（shared/daemon/web/desktop 全部 Done） |
| `pnpm -r typecheck` | exit 0 |
| `pnpm -r test` | 1403 用例 / 1400 pass / 3 skip / 0 fail（shared 102、desktop 5、web 348、daemon 948） |
| 自建 E2E A/B/C/D/UI | 36+23+16+22+12 = **109/109 PASS**，`out/results-{A,B,C,D,UI}.json` 中 FAIL/INFO 集合为空 |
| 基线失败 6 条对照 | A-07、B-15、B-18、B-20、C-14、D-22 全部转 PASS |
| 主工作树既有未提交改动 | `packages/daemon/src/drivers/opencode/*`、`package.json` 及原有未跟踪文件保持原样，未 revert/stash |

### Computer Use 复核（未完成，受环境/人工中断）

- 已用 `D:/tmp/ad-e2e/cua-setup.mjs` 重新拉起隔离守护进程并预置验收数据（含图群聊、规划频道、待批准计划）。
- 通过独立 Chrome 配置目录打开本地 SPA 窗口时，CUA 先因 Chrome 崩溃恢复提示/当前页 URL 无法校验而中止；换用全新 profile 重试时，Computer Use 被用户物理 Escape 键主动停止，按规则终止本轮所有 CUA 操作。
- 因此本轮**没有完成一次新的 Computer Use 手工全链路录屏式复核**；作为替代证据：
  - 自建 UI 批次（Playwright 真实 Chromium）12/12 PASS，覆盖登录/含图群聊/发消息/设置页/计划批准/diff 工作台/合入等流程；
  - O-2 的 DOM 级单测（`step2c1b-review-write.test.tsx`）在真实组件树中验证了 hunk 接受后 `#review-decision-counts` 即时从 `0 接受 · 1 未看` 变为 `1 接受 · 0 未看`、`#btn-review-merge` 即时解锁，无需刷新；
  - 集成后全量 API 级 E2E C-14/D-22 等与单测全绿。
- 测试窗口与隔离守护进程已清理（daemon stop 成功；仅关闭 `ad-e2e/chrome-profile*` 测试 Chrome 进程，未触碰用户主 Chrome）。

建议人工在可用 CUA 环境下按原 `TEST-REPORT.md` 第 5 节路径再跑一次真实窗口复核。

---

## 5. 未解决 / 风险汇总

- B-20 为 won't-fix：RFC 合成与 from-rfc 功能未实现，仅提供显式 404 明确 code。
- `channel.queue_item_failed` 目前是字符串事件类型，未进入共享 typed domain event 枚举与前端专门展示，但已通过 `/api/events` / WS 可观测。
- B-18 失败详情 `command` 含本地绝对路径（本地回环、Bearer 鉴权下的诊断字段）；URL userinfo 极少数未转义 `/` 场景脱敏不完整。
- O-1 POST 上传路由无查询串 token 守卫（鉴权 invariant 不受影响）。
- C-14 `_appsrv`/`_serve` 多行并存极端场景的取值策略差异（正常路径不可达）。
- O-3 历史遗留 planner 渠道第二道守卫错误详情形状略不同（既有行为）。
