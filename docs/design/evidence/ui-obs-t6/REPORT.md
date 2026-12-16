# 轨道 6 · O4 观察修复微批交付报告（F11 首跑 step4 痕迹说明与探针修正 · 第五版最终交付）

**结论**：O4 已完成根因核实、修正版探针交付、四轮独立复核阻塞项补救与双真实引擎最终复验（exit 0，`errors: []`）。轨道 3 首跑 `f11-ui-real-engines-result.json` 中双引擎 Step 4 `permCardAppeared:false` **不是频道信任档位差异**，而是主探针自身缺陷造成的假阴性：① 权限卡选择器 `.inline-approval-card` 在源码中不存在（真实类名 `.perm-surface`，与 O2 同源）；② 仅修选择器后仍复现失败，进一步定位到 Step 4 等待/关联逻辑缺陷（固定 65s 窗口与 12s 提前退出、第二循环点击卡片却不回填 `permCardAppeared`/截图、把上一回合旧消息当作本回合最终回复）。

本版已针对**四轮独立复核**的全部阻塞项做最终加固并实测：
- 首轮 `review-obs-t6` FAIL：卡片/请求/响应未绑定；回复排除法未正向归属。
- 第二轮 `review-obs-t6-r2` FAIL：resolve 未绑本次点击请求序号；旧 pending run 可冒充；Step 3 未绑 run。
- 第三轮 `review-obs-t6-r3` FAIL：未观察旧 run 迟到冒充；重复 resolve 延迟 500 漏检；Step 3 未校验 steer 响应 runId。
- 第四轮 `review-obs-t6-r4` FAIL：同次点击已发出但尚未响应的第二个 resolve 请求（在途）可被 600ms 沉降忽略，首个 200 即误报成功；`resolveRequestLog` 未与响应逐个对账。
- **第五版最终修复（对应第四轮阻塞）**：
  1. **请求—响应逐一对账 + 在途请求 fail-closed**：`page.on('request')` 为每个 POST `/api/permissions/:id/resolve` 登记 `{seq, path, responded:false, failed:false}`；`page.on('response')` 在 body 入账后置 `responded:true`；新增 `page.on('requestfailed')` 置 `failed:true`。`evaluateApproval(requestId)` 取点击阈值之后同 path 的**全部已发起请求** `expected`，与响应按 `requestSeq` 逐一对账：`allValid = expected.length>0 && failed===0 && unsettled(未 responded 且未 failed)===0 && 已 responded 必有响应 && responses.length>=expected.length && 全部响应均为 200/allow_once/approved/requestId 一致`。主循环完成条件要求全部请求 settled 且有效；turn 空闲后若仍有在途请求，宽限 5000ms 后 `bindingFailure = "resolve requests unsettled after turn idle..."`；退出后 600ms 沉降再做最终全量复核。任一 500/错 body/requestfailed/无响应在途→失败关闭。
  2. 结果新增 `resolveRequestCount`、`resolveResponseCount`、`resolveUnsettledCount`、`resolveInvalidCount`、`step4ChannelId`、`step3ChannelId`、`boundStep4UserMsgCreatedAt`；`permissionCreatedAt` 与 user message `createdAt` 做 `Number.isFinite(Date.parse())` 校验，无效日期即失败（不再 NaN 绕过）；Step 4 基线未就绪时**不再发送 Step 4 消息**（`if (step4BaselineReady)` 包裹 fill/Enter），composer 可见性异常按 busy fail-closed。
  3. 保留此前全部加固：`.perm-surface[data-request-id]` 精确卡片；requestSeq 阈值排除点击前旧 200；Step 3/Step 4 各自**全新 planner 频道**强隔离（`step3FreshChannel/step4FreshChannel:true`，Step 4 要求零历史消息）；Step 3 校验 `step3BoundRunId === steerResp.body.runId`；Step 4 WS message→首个非终态 run→权限 runId→最终回复 `metadata.runId` 正向归属链；Step 4 基线门禁（无 pending/无活动 WS run/composer 空闲/全新频道）。
  4. 夹具扩为 **10 个确定性对抗案例 A–J**（新增 J：同一次点击登记两个 resolve 请求，第一个 200，第二个响应延迟到 turn 空闲后仍未到达 → 必须 fail-closed：`resolveRequestCount:2, resolveResponseCount:1, resolveUnsettledCount:1, resolveBoundOk:false, bindingFailure` 含 `unsettled`）。

- 任务卡：[TRACK6-O4-TASK.md](../../closeout/TRACK6-O4-TASK.md)
- 来源：[UI-REFACTOR-FOLLOWUPS.md 轨道 4 O4](../../closeout/UI-REFACTOR-FOLLOWUPS.md)、[REVIEW.md 轨道 3 · 非阻塞观察 4](../execution/REVIEW.md)
- 历史复核（保留不删）：`review-obs-t6/`、`review-obs-t6-r2/`、`review-obs-t6-r3/`、`review-obs-t6-r4/` 四轮 `FAIL OBS-T6`
- 基线：`feat/ui-refactor` 分支 `HEAD a051677`
- 流程纪律：未修改 `docs/design/execution/STATE.json`；未重 init；未运行 `ui-flow` 的 `accept/return/approve`；未修改任何产品源码；未改动或覆盖 `ui-realenv-t3` / `ui-obs-t4` / `ui-obs-t5` / `review-realenv-t3` / `review-obs-t4` / `review-obs-t5` 历史证据（SHA-256 前后零差异）；未自动提交、未推送。

---

## 一、O4 根因核实与首跑痕迹的最终说明

- 旧探针 `ui-realenv-t3/probe-f11-ui-real-engines.mjs` L398/L420 `.inline-approval-card` 在 `packages/web/src` **0 命中**；真实类名 `.perm-surface`（`CenterEditorialStream.tsx:2682` 带 `data-request-id`，`workbench.css:1645`）。
- 旧首跑结果 `ui-realenv-t3/f11-ui-real-engines-result.json`（`2026-12-15T08:11:20.312Z`）：双引擎 Step 4 均 `permCardAppeared:false`、`resolveHttpStatus:null`，errors 2 条。
- 频道/信任：主探针 `{ type:'planner', plannerAgentId: ag.id }` 与直连探针 `{ type:'planner', plannerAgentId:null, defaultRoleId: ag.id }` 均为 `defaultTrustMode:'strict'`；`plan-service.ts:2147-2207` 两分支在具备 delegate/MCP 条件时都 `enqueueWakeup`，`driver-run-service.ts:745` 两频道同为 strict，规划运行 `readOnly:false, workspaceBound:true`。故「规划频道与直连频道信任档位差异」不成立。
- 仅换选择器仍失败（`r1/`）：`claude-code` resolve 200 却报 `permCardAppeared:false` 且读旧教程；`codex` `permCardAppeared:false`/resolve null 读 `F11_STEP1_OK` 旧回复 → 固定 65s/12s 提前退出竞态、第二循环点击不记账、旧 agent 消息误关联。

---

## 二、四轮独立复核阻塞项与最终补救

### 首轮阻塞 → 已修复：卡片 / pending 请求 / resolve 响应 / 批准状态绑定

卡片选择器 `.perm-surface[data-request-id="${nextRequest.requestId}"]` + `getAttribute` 复核；仅接受精确路径 `POST /api/permissions/${id}/resolve`、HTTP 200、`body.requestId===id`、`decision==='allow_once'`、`status==='approved'`；每个请求独立入 `approvals` Map，不取其它请求的 200。

### 第二轮阻塞 → 已修复：requestSeq 关联与 Step3/4 run 绑定

`page.on('request')` 分配 `requestSeq`、response 记录；点击前捕获 `resolveRequestsBeforeClick` 阈值排除点击前旧 200。Step 4 基线门禁 + WS `message.created` → 之后首个非终态 `run.*` 绑定 runId；Step 3 同样绑定并校验 `step3BoundRunId === steerResp.body.runId`。

### 第三轮阻塞 → 已修复：全新频道强隔离 + 重复响应动态复核

- Step 3 与 Step 4 各自**新建 planner 频道**（title `F11-${adapterId}-插话` / `F11-${adapterId}-审批`，同一 strict 名单 agent），`page.reload` 后进入；要求 `msgsBeforeS3.length===0` / `msgsBeforeS4.length===0`（`step3FreshChannel`/`step4FreshChannel:true`）。新频道创建前无任何消息，旧频道的旧 run/pending 无法属于该频道。
- 重复响应不再冻结于首个：动态全量评估 + 完成前 600ms 沉降；Case H 首个 200 + 延迟 500（完成前到达）被检出。

### 第四轮阻塞 → 已修复：在途 resolve 请求对账，未响应即失败关闭

- `resolveRequestLog` 每项含 `{seq, path, at, responded:false, failed:false}`；`response` 入账后 `responded=true`；`requestfailed` 置 `failed=true` 并记录原因。
- `evaluateApproval(requestId)`：`expected = resolveRequestLog.filter(r => r.seq >= threshold && r.path === rec.path)`；`responses` 仅取 `requestSeq ∈ expected.seqs` 的响应；`unsettled = expected.filter(r => !r.responded && !r.failed)`；`allValid` 要求 expected 非空、failed 0、unsettled 0、responded 均有响应、响应数≥expected 数且全部 valid。任何响应非 200/错 body 即 `invalidResponses` 非空触发失败。
- 主循环顶部：发现 invalidResponses/failedRequests 立即 `bindingFailure`；完成条件要求 `evaluateAllApprovals().ok`（含全请求 settled）。turn 空闲但请求未 settled：记录 `idleSince`，超过 5000ms 设 `bindingFailure = "resolve requests unsettled after turn idle: expected=... responses=... unsettled=... invalid=..."`。循环结束 600ms 沉降后再做最终全量复核，仍未 settled 则 `bindingFailure = "final resolve verification failed: ..."`。
- 结果新增 `resolveRequestCount / resolveResponseCount / resolveUnsettledCount / resolveInvalidCount`，并把 `step4ChannelId`、`step3ChannelId`、`boundStep4UserMsgCreatedAt` 写入 JSON；`Date.parse` 做 `Number.isFinite` 校验。
- 基线未就绪不再发送 Step 4 文本（`if (step4BaselineReady)` 包裹 fill/Enter）；composer 可见性异常 catch 返回 `true`（按 busy 处理）。
- 夹具 Case J：点击登记两个 resolve 请求（seq0/seq1），seq0 200 approved，seq1 响应延迟到 turn 空闲之后（20,000 fake ms）；断言必须失败：`failed:true, resolveRequestCount:2, resolveResponseCount:1, resolveUnsettledCount:1, resolveBoundOk:false, completedWithinDeadline:false, bindingFailure` 含 `resolve requests unsettled after turn idle...`，点击 1 次。

### 10 案例确定性夹具（先红后绿）

- 夹具：[o4-step4-wait.test.mjs](o4-step4-wait.test.mjs)，200× 假时钟；从真实探针 Step 4 主体 `const msgsBeforeS4 =` 起执行（旧 r1 探针回退到 `// Step 4:` 注释起）；模拟精确卡片、button、pending API、messages API、WS `message.created`/`run.*`、resolve 请求日志（含 responded/failed/seq）、多响应/延迟重复/在途不响应。
- 案例：A 迟到卡片 66s；B 真实无工具完成；C 两 pending（无关 200 + 目标 500）；D 旧未知 run 诱饵回复；E 目标 200 错 body；F 预存旧 pending + Step4 后旧事件；G 点击前同 requestId 旧 200 + 本次 500；H 重复 resolve 首个 200 + 延迟 500（完成前）；I 非全新频道历史消息；J 重复 resolve 第二个在途未响应。
- **红（旧探针 `r1/`，`o4-harness-red-r1-r5.log`，exit 1）**：A `failed:true`、`permCardAppeared:false`、`resolveHttpStatus:200`、`containsExpectedOutput:true`、点击 1 次 → 断言失败；复现 r1 真实 claude-code 假阴性。
- **绿（最终版，`o4-harness-green-r5.log`，exit 0，`O4 STEP4 WAIT HARNESS PASSED (10 deterministic cases: A/B/C/D/E/F/G/H/I/J)`）**：
  - A pass：`step4FreshChannel:true`、`step4BaselineReady:true`、`boundStep4UserMsgId:1`、`boundStep4UserMsgCreatedAt` 字符串、`resolveRequestCount:1`、`resolveResponseCount:1`、`resolveUnsettledCount:0`、`resolveInvalidCount:0`、`resolveBoundOk:true`、`runAttributionOk:true`、`completedWithinDeadline:true`、`containsExpectedOutput:true`、`bindingFailure:null`；
  - B honest fail：无权限零点击零截图零请求；
  - C fail：`resolveInvalidCount:1`、`resolveBoundOk:false`、`bindingFailure` 指出 `perm_target` 500；
  - D pass only bound run：`finalReplySnippet:"BOUND_RUN_OUTPUT_123456"`；
  - E fail：`resolveInvalidCount:1`、`bindingFailure` 指出 `perm_wrong_request`；
  - F fail：`step4BaselineReady:false`、`bindingFailure` 含 `baseline not idle`、零点击；
  - G fail：`resolveHttpStatus:500`、`resolveInvalidCount:1`、`bindingFailure` 指向本次 seq1 500；
  - H fail：`resolveRequestCount:2`、`resolveResponseCount:2`、`resolveInvalidCount:1`、`resolveHttpStatus:500`、`resolveBoundOk:false`；
  - I fail：`step4FreshChannel:false`、`bindingFailure` 含 `baseline not idle ... freshChannel=false priorMessages=1`、零点击；
  - J fail-closed：`resolveRequestCount:2`、`resolveResponseCount:1`、`resolveUnsettledCount:1`、`resolveInvalidCount:0`、`resolveBoundOk:false`、`completedWithinDeadline:false`、`bindingFailure:"resolve requests unsettled after turn idle: expected=2 responses=1 unsettled=1 invalid=0"`、点击 1 次。

---

## 三、第五版最终实跑验证（全新规划频道，双真实引擎全绿）

最终实跑日志 `o4-f11-ui-real-engines.log` + `f11-ui-real-engines-result.json`（`meta.timestamp:"2026-12-16T08:43:55.236Z"`，本地 16:43–16:47 左右）：

- **`claude-code` v2.1.337**：
  - Step 1 `ok:true` `F11_STEP1_OK`（7.41s）；Step 2 `/abort` 200 `clearedQueueCount:1`（原频道 `ch_df895995-...`）；
  - Step 3（全新频道 `ch_acd01022-c165-47d4-968f-37f1a2ea8bc3`）：`mode:"native"` 200、`steerBody.runId:"3a4e73bb-f3f7-4de1-8a55-058b5069aa50"`、`steerResponseRunId` 同值、`step3FreshChannel:true`、`step3UserMsgId:4`、`step3BoundRunId` 同值、`completedWithinDeadline:true`；
  - Step 4（全新频道 `ch_176d0004-47e8-463a-b085-80c40cec3edb`）：`permCardAppeared:true`、`step4FreshChannel:true`、`step4BaselineReady:true`、`boundPermissionId:"perm_b3d67ec407b2c80e238f3034"`、`boundPermissionCreatedAt:"2026-12-16T08:45:41.682Z"`、`boundStep4UserMsgId:7`、`boundStep4UserMsgCreatedAt:"2026-12-16T08:45:36.024Z"`（权限创建晚于消息）、`boundFirstRunAfterMsg:"9d5892aa-bfc3-432a-8cf2-75e6e3b5ef21"`、`boundRunId` 同值、`boundCardRequestId` 同值、`cardRequestMatch:true`、`approvalCount:1`、`resolveRequestCount:1`、`resolveResponseCount:1`、`resolveUnsettledCount:0`、`resolveInvalidCount:0`、`resolveHttpStatus:200`、`resolveBody:{requestId:"perm_b3d67ec407b2c80e238f3034",decision:"allow_once",status:"approved"}`、`resolveBoundOk:true`、`runAttributionOk:true`、`completedWithinDeadline:true`、`finalReplySnippet:"Output: \`123456\`"`、`containsExpectedOutput:true`、`bindingFailure:null`。
- **`codex` v0.174.0**：
  - Step 1 `ok:true` `F11_STEP1_OK`（22.13s）；Step 2 `/abort` 200 `clearedQueueCount:1`（原频道 `ch_d8966d7c-...`）；
  - Step 3（全新频道 `ch_2a34c099-521b-4c90-80f5-ffa62a2d5f82`）：`mode:"native"` 200、`steerBody.runId:"a90ca485-e0ed-4bf6-a6be-60367de56994"`、`steerResponseRunId` 同值、`step3FreshChannel:true`、`step3UserMsgId:12`、`step3BoundRunId` 同值、`completedWithinDeadline:true`；
  - Step 4（全新频道 `ch_a3ed1c7e-6c11-45c3-9a4a-6880ccf95d93`）：`permCardAppeared:true`、`step4FreshChannel:true`、`step4BaselineReady:true`、`boundPermissionId:"perm_b79bc805efe6eb9c17f4f15c"`、`boundPermissionCreatedAt:"2026-12-16T08:46:56.228Z"`、`boundStep4UserMsgId:15`、`boundStep4UserMsgCreatedAt:"2026-12-16T08:46:41.289Z"`、`boundFirstRunAfterMsg:"3d1b736b-7e1d-441f-b8c2-165f5d596487"`、`boundRunId` 同值、`boundCardRequestId` 同值、`cardRequestMatch:true`、`approvalCount:1`、`resolveRequestCount:1`、`resolveResponseCount:1`、`resolveUnsettledCount:0`、`resolveInvalidCount:0`、`resolveHttpStatus:200`、`resolveBody:{requestId:"perm_b79bc805efe6eb9c17f4f15c",decision:"allow_once",status:"approved"}`、`resolveBoundOk:true`、`runAttributionOk:true`、`completedWithinDeadline:true`、`finalReplySnippet:"I’ll run the command and check its output.\`\`\`text\n123456\n\`\`\`"`、`containsExpectedOutput:true`、`bindingFailure:null`。
- 最终退出码 **0**，`errors: []`，`F11 UI REAL-ENGINE PROBE PASSED (0 errors).`；`opencode` 仍 0 凭据 `SKIP_NO_CREDENTIALS`。

### 复跑 / 复核过程归档

| 归档/阶段 | 时间（本地） | 结果 | 说明 |
| --- | --- | --- | --- |
| 旧首跑 `ui-realenv-t3/` | 2026-12-15 | 双引擎 Step 4 false | 旧探针 `.inline-approval-card` 假阴性；历史证据原样保留 |
| `r1/` | 2026-12-16 11:35–11:46 | exit 1 | 仅换选择器仍 false/读旧回复 |
| `r2-quota-blocked/` | 2026-12-16 12:09–12:14 | claude 4/4；codex 额度阻塞 | quota 诊断日志保留 |
| `r3-prebinding/` | 2026-12-16 14:59–15:02 | 旧等待版双引擎 4/4 | 首轮复核前成功实跑归档 |
| `r4-review2-stage/` | 2026-12-16 15:37–15:40 | 首轮补救版双引擎 4/4 | 第二轮前实跑归档 |
| `r5-review3-stage/` | 2026-12-16 15:57–16:00 | 第三版探针双引擎 4/4 | 第三轮前实跑归档 |
| `r6-review4-stage/` | 2026-12-16 16:25–16:29 | 第四版探针双引擎 4/4 | 第四轮前实跑归档 |
| 第四版最终实跑（前一轮根） | 2026-12-16 16:25–16:29 | exit 0，但第四轮复核发现 in-flight 重复请求阻塞 | 已归档 `r6-review4-stage/` |
| `review-obs-t6/`、`-r2/`、`-r3/`、`-r4/` | 2026-12-16 15:20–16:36 | 四轮 `FAIL OBS-T6`（历史保留） | 阻塞项见上；本轮供第五版第四轮后复核写 `review-obs-t6-r5/` |
| 第五版最终实跑（本目录根） | 2026-12-16 16:43–16:47 | **exit 0，`errors: []`，双引擎 4/4 + 全部隔离/绑定/对账字段正确** | 见上节 |

---

## 四、修改清单（产品零改动）

| 文件 | 变更性质 | 说明 |
| --- | --- | --- |
| `docs/design/evidence/ui-obs-t6/probe-f11-ui-real-engines.mjs` | 最终第五版探针副本 | 复制自旧探针；`.perm-surface`+requestId 精确卡片、requestSeq 点击绑定、resolve 请求-响应逐一对账（responded/failed/unsettled）+ 空闲宽限 + 沉降复核、Step3/4 全新规划频道强隔离、基线空闲门禁、WS message→run 正向绑定、Step3 steer runId 一致性、日期有限性校验、基线失败不发消息；未动产品源码/旧探针 |
| `docs/design/evidence/ui-obs-t6/o4-step4-wait.test.mjs` | 10 案例确定性夹具 | A–J 见上；旧版 r1 恰红、最终版 10 案例全绿 |
| `docs/design/evidence/ui-obs-t6/r1/*`…`r6-review4-stage/*` | 历史阶段归档 | 各阶段探针副本/日志/结果/截图/夹具日志/SHA；最终根目录为第五版成功实跑 |
| `docs/design/evidence/ui-obs-t6/*`（其余） | 最终实跑与证据 | 最终日志/结果 JSON/6 张双引擎截图、静态证据、diff、受保护证据 SHA、quota 诊断日志、本报告 |
| `docs/design/closeout/TRACK6-O4-TASK.md` | 任务卡（新增） | O4 微批边界、验收与约束 |
| `docs/design/closeout/UI-REFACTOR-FOLLOWUPS.md` | 台账更新 | 新增「轨道 6 · O4 观察修复微批」节（同步第五版口径） |
| `docs/design/execution/REVIEW.md` + `review-obs-t6*/` | 独立复核记录（审核端产出） | 前四轮 FAIL 保留；第五轮复核产出另放 `review-obs-t6-r5/` 并追加 REVIEW.md 新节 |

---

## 五、边界核验

- 最终实跑命令：`node docs/design/evidence/ui-obs-t6/probe-f11-ui-real-engines.mjs`（隔离临时 `stateDir`/一次性 demo 仓库/真实 Chromium/真实本机 CLI；既有 daemon/web dist，产品源码零改动未重构建）。退出码 **0**，双引擎 Step 1–4 全过，`errors: []`。
- 已跟踪改动仅 `docs/design/closeout/UI-REFACTOR-FOLLOWUPS.md` 新增轨道 6 节 + `docs/design/execution/REVIEW.md` 审核端追加复核节；产品源码、既有测试、`STATE.json` 零改动；`git diff --check` exit 0。
- 六套历史证据目录 140 个文件 SHA-256 前后一致（`o4-protected-evidence-sha256-before.txt` / `-after.txt`，diff 0 行）；`.scratch/` 为过程草稿，不入库。
- 审核端声明：前四轮审核端未重驱真实引擎、未重跑完整探针；以最终实跑证据 + 10 案例确定性夹具 + 静态/代码核验供第五轮独立复核。

---

GATE: PASS
PROOF: ../../closeout/TRACK6-O4-TASK.md
PROOF: probe-f11-ui-real-engines.mjs
PROOF: o4-probe.diff
PROOF: o4-static-evidence.txt
PROOF: o4-step4-wait.test.mjs
PROOF: o4-harness-red-r1-r5.log
PROOF: o4-harness-green-r5.log
PROOF: o4-f11-ui-real-engines.log
PROOF: f11-ui-real-engines-result.json
PROOF: f11-claude-code-01-stop-queue-confirm.png
PROOF: f11-claude-code-02-after-steer.png
PROOF: f11-claude-code-03-real-permission-card.png
PROOF: f11-codex-01-stop-queue-confirm.png
PROOF: f11-codex-02-after-steer.png
PROOF: f11-codex-03-real-permission-card.png
PROOF: o4-codex-quota-blocker.log
PROOF: o4-protected-evidence-sha256-before.txt
PROOF: o4-protected-evidence-sha256-after.txt
PROOF: o4-protected-evidence-sha256.diff
PROOF: o4-r1-artifact-sha256.txt
PROOF: o4-r2-artifact-sha256.txt
PROOF: o4-r3-artifact-sha256.txt
PROOF: o4-r4-artifact-sha256.txt
PROOF: o4-r5-artifact-sha256.txt
PROOF: o4-r6-artifact-sha256.txt
PROOF: r1/probe-f11-ui-real-engines.mjs
PROOF: r1/o4-f11-ui-real-engines.log
PROOF: r1/f11-ui-real-engines-result.json
PROOF: r2-quota-blocked/probe-f11-ui-real-engines.mjs
PROOF: r2-quota-blocked/o4-f11-ui-real-engines.log
PROOF: r2-quota-blocked/f11-ui-real-engines-result.json
PROOF: r3-prebinding/probe-f11-ui-real-engines.mjs
PROOF: r3-prebinding/f11-ui-real-engines-result.json
PROOF: r4-review2-stage/probe-f11-ui-real-engines.mjs
PROOF: r4-review2-stage/f11-ui-real-engines-result.json
PROOF: r5-review3-stage/probe-f11-ui-real-engines.mjs
PROOF: r5-review3-stage/f11-ui-real-engines-result.json
PROOF: r6-review4-stage/probe-f11-ui-real-engines.mjs
PROOF: r6-review4-stage/f11-ui-real-engines-result.json
PROOF: r6-review4-stage/o4-harness-red-r1-r4.log
PROOF: r6-review4-stage/o4-harness-green-r4.log
