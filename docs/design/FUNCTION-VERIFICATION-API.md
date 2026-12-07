# 后台接口与命令核对表

从正常桌面操作建立一次性对象，记下本次 workspace/channel/run 等 ID。在测试客户端的 Network 中保留脱敏请求与结果，用同一个测试实例回读，并对照主手册对应的业务副作用。只有 API 能力的操作，使用同模块 route test 的请求夹具。不要把路径模板中的 :id 原样发送。

例如，用测试实例的正常鉴权 POST /api/workspaces，JSON 正文为 {"name":"QA-V","kind":"virtual"}；取响应 workspace.id，以 GET /api/workspaces/:id 核对名称与类型；PATCH 改名并重读；最后 DELETE，再读应返回找不到。创建 G/F 时改用 {"path":"实际测试目录绝对路径"}。用同样方式把其他列表/新增/更新/删除串成可回滚的小流程。

读接口要使用一个已知存在的对象和一个无匹配对象；写接口核对落盘及二次读取；运行控制核对状态转换；文件操作核对 Git 或哈希；MCP 按其 transport 约定核对允许方法和协议错误。表中的类型名是源码检索键，HTTP 列只列可直接静态解析的响应；分支码以处理器为准。

|模块|业务验收|
|---|---|
|core、m5-routes|I01–I06、R01、R05、A09|
|m3-routes|W01–W07、A01、A08|
|m4-routes|W03–W04、G01–G04|
|m5-plan-routes|P01–P06、F05–F06|
|v4-runtime / diff / sessions / assets|R02–R06、G04 / F01–F08 / S01–S05 / A01–A10|

## daemon-server.ts

[daemon-server.ts](../../packages/daemon/src/server/daemon-server.ts)

|请求|处理位置|输入与返回类型线索|HTTP 状态线索|可复用的请求夹具（入参字段）|
|---|---|---|---|---|
|`GET /api/health`|[L461](../../packages/daemon/src/server/daemon-server.ts#L461)|见该行处理器|200|[请求 L122](../../packages/daemon/src/server/m6-spa-hosting.test.ts#L122) |
|`GET /api/events`|[L474](../../packages/daemon/src/server/daemon-server.ts#L474)|EventsQuerySchema、EventsPageResponseSchema|400 / 200|先造两条测试事件，分别传 after_seq 和 limit=1，核对递增序号、分页与重复参数拒绝。|
|`POST /api/daemon/shutdown`|[L509](../../packages/daemon/src/server/daemon-server.ts#L509)|见该行处理器|400 / 200|单独启动测试实例，发送空对象，核对响应、监听端口及 PID 退出。|

## m3-routes.ts

[m3-routes.ts](../../packages/daemon/src/server/m3-routes.ts)

|请求|处理位置|输入与返回类型线索|HTTP 状态线索|可复用的请求夹具（入参字段）|
|---|---|---|---|---|
|`GET /api/workspaces`|[L143](../../packages/daemon/src/server/m3-routes.ts#L143)|ListWorkspacesResponseSchema|200|[请求 L90](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L90) |
|`POST /api/workspaces`|[L152](../../packages/daemon/src/server/m3-routes.ts#L152)|WorkspaceResponseSchema|201|[请求 L1089](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1089) name, repoPath|
|`GET /api/workspaces/:id`|[L162](../../packages/daemon/src/server/m3-routes.ts#L162)|WorkspaceResponseSchema|200|[请求 L94](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L94) |
|`PATCH /api/workspaces/:id`|[L171](../../packages/daemon/src/server/m3-routes.ts#L171)|WorkspaceResponseSchema|200|[请求 L137](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L137) worktreeInclude|
|`DELETE /api/workspaces/:id`|[L181](../../packages/daemon/src/server/m3-routes.ts#L181)|DeleteWorkspaceResponseSchema|200|[请求 L223](../../tests/e2e-wave2/suites/w2-04-m6-spa-static-ws-runtime.test.mjs#L223) |
|`GET /api/workspaces/:id/memory`|[L190](../../packages/daemon/src/server/m3-routes.ts#L190)|WorkspaceMemoryResponseSchema|200|[请求 L206](../../packages/daemon/src/server/m3-routes.test.ts#L206) |
|`PUT /api/workspaces/:id/memory`|[L199](../../packages/daemon/src/server/m3-routes.ts#L199)|WorkspaceMemoryResponseSchema|200|[请求 L204](../../tests/e2e-wave2/suites/w2-04-m6-spa-static-ws-runtime.test.mjs#L204) contentMarkdown|
|`POST /api/workspaces/:id/memory/sync`|[L209](../../packages/daemon/src/server/m3-routes.ts#L209)|SyncWorkspaceMemoryResponseSchema|200|[请求 L106](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L106) direction|
|`GET /api/roster-agents`|[L221](../../packages/daemon/src/server/m3-routes.ts#L221)|ListRosterAgentsResponseSchema|200|[请求 L448](../../packages/daemon/src/server/m3-routes.test.ts#L448) |
|`POST /api/roster-agents`|[L249](../../packages/daemon/src/server/m3-routes.ts#L249)|RosterAgentResponseSchema|201|[请求 L1226](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1226) displayName, monogram, adapterId, canDelegate, enabled|
|`GET /api/roster-agents/:id`|[L259](../../packages/daemon/src/server/m3-routes.ts#L259)|RosterAgentResponseSchema|200|[请求 L1420](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1420) |
|`PATCH /api/roster-agents/:id`|[L268](../../packages/daemon/src/server/m3-routes.ts#L268)|RosterAgentResponseSchema|200|[请求 L366](../../packages/daemon/src/server/m3-routes.test.ts#L366) displayName|
|`DELETE /api/roster-agents/:id`|[L278](../../packages/daemon/src/server/m3-routes.ts#L278)|DeleteRosterAgentResponseSchema|200|[请求 L276](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L276) |
|`GET /api/roster-agents/:id/memo`|[L287](../../packages/daemon/src/server/m3-routes.ts#L287)|AgentMemoResponseSchema|200|[请求 L237](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L237) |
|`PUT /api/roster-agents/:id/memo`|[L296](../../packages/daemon/src/server/m3-routes.ts#L296)|AgentMemoResponseSchema|200|[请求 L233](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L233) contentMarkdown|
|`GET /api/skills`|[L308](../../packages/daemon/src/server/m3-routes.ts#L308)|ListSkillsResponseSchema|200|[请求 L397](../../packages/daemon/src/server/m3-routes.test.ts#L397) |
|`POST /api/skills`|[L321](../../packages/daemon/src/server/m3-routes.ts#L321)|SkillDetailResponseSchema|201|[请求 L705](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L705) name, description, contentMarkdown|
|`POST /api/skills/scan`|[L331](../../packages/daemon/src/server/m3-routes.ts#L331)|ScanLocalSkillsResponseSchema|200|[请求 L191](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L191) |
|`POST /api/skills/import`|[L341](../../packages/daemon/src/server/m3-routes.ts#L341)|ImportLocalSkillsResponseSchema|200|[请求 L198](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L198) items|
|`GET /api/skills/:id`|[L351](../../packages/daemon/src/server/m3-routes.ts#L351)|SkillDetailResponseSchema|200|[请求 L393](../../packages/daemon/src/server/m3-routes.test.ts#L393) |
|`PATCH /api/skills/:id`|[L360](../../packages/daemon/src/server/m3-routes.ts#L360)|SkillDetailResponseSchema|200|[请求 L155](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L155) description|
|`DELETE /api/skills/:id`|[L370](../../packages/daemon/src/server/m3-routes.ts#L370)|DeleteSkillResponseSchema|200|[请求 L226](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L226) |
|`POST /api/presets/init`|[L381](../../packages/daemon/src/server/m3-routes.ts#L381)|InitPresetsRequestSchema、InitPresetsResponseSchema|200|[请求 L52](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L52) |
|`GET /api/room-templates`|[L417](../../packages/daemon/src/server/m3-routes.ts#L417)|ListRoomTemplatesResponseSchema|200|[请求 L44](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L44) |
|`GET /api/scenarios`|[L426](../../packages/daemon/src/server/m3-routes.ts#L426)|ListScenariosQuerySchema、ListScenariosResponseSchema|200|[请求 L587](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L587) |

## m4-routes.ts

[m4-routes.ts](../../packages/daemon/src/server/m4-routes.ts)

|请求|处理位置|输入与返回类型线索|HTTP 状态线索|可复用的请求夹具（入参字段）|
|---|---|---|---|---|
|`GET /api/workspaces/:workspaceId/channels`|[L113](../../packages/daemon/src/server/m4-routes.ts#L113)|ListChannelsResponseSchema|200|[请求 L193](../../packages/daemon/src/server/m4-routes.test.ts#L193) |
|`POST /api/workspaces/:workspaceId/channels`|[L127](../../packages/daemon/src/server/m4-routes.ts#L127)|ChannelResponseSchema|201|[请求 L1096](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1096) type, title, plannerAgentId, defaultRoleId, activeScenarioId, isolationMode|
|`GET /api/channels/:id`|[L137](../../packages/daemon/src/server/m4-routes.ts#L137)|GroupRoomDetailResponseSchema|200|[请求 L123](../../tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs#L123) |
|`PATCH /api/channels/:id`|[L146](../../packages/daemon/src/server/m4-routes.ts#L146)|ChannelResponseSchema|200|[请求 L586](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L586) pinned|
|`DELETE /api/channels/:id`|[L159](../../packages/daemon/src/server/m4-routes.ts#L159)|DeleteChannelResponseSchema|200|[请求 L392](../../packages/daemon/src/server/m4-routes.test.ts#L392) |
|`GET /api/channels/:id/members`|[L170](../../packages/daemon/src/server/m4-routes.ts#L170)|ListChannelMembersResponseSchema|200|[请求 L228](../../packages/daemon/src/server/m4-routes.test.ts#L228) |
|`POST /api/channels/:id/members`|[L179](../../packages/daemon/src/server/m4-routes.ts#L179)|ChannelMemberResponseSchema|201|[请求 L206](../../packages/daemon/src/server/m4-routes.test.ts#L206) rosterAgentId, roleInRoom|
|`PATCH /api/channels/:id/members/:agentId`|[L189](../../packages/daemon/src/server/m4-routes.ts#L189)|ChannelMemberResponseSchema|200|[请求 L219](../../packages/daemon/src/server/m4-routes.test.ts#L219) roleInRoom|
|`DELETE /api/channels/:id/members/:agentId`|[L203](../../packages/daemon/src/server/m4-routes.ts#L203)|RemoveChannelMemberResponseSchema|200|[请求 L384](../../packages/daemon/src/server/m4-routes.test.ts#L384) |
|`GET /api/channels/:id/messages`|[L217](../../packages/daemon/src/server/m4-routes.ts#L217)|ListChannelMessagesResponseSchema|200|[请求 L660](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L660) |
|`POST /api/channels/:id/messages`|[L243](../../packages/daemon/src/server/m4-routes.ts#L243)|PostChannelMessageResponseSchema|201|[请求 L1108](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1108) content|
|`POST /api/channels/:id/director`|[L253](../../packages/daemon/src/server/m4-routes.ts#L253)|PostDirectorInstructionResponseSchema|201|[请求 L154](../../tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs#L154) content, triggerTurnLoop|
|`POST /api/channels/:id/continue`|[L263](../../packages/daemon/src/server/m4-routes.ts#L263)|ContinueGroupRoomResponseSchema|202|[请求 L166](../../tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs#L166) turns|
|`POST /api/channels/:id/pause`|[L280](../../packages/daemon/src/server/m4-routes.ts#L280)|PauseGroupRoomResponseSchema|200|[请求 L486](../../packages/daemon/src/server/m4-routes.test.ts#L486) |
|`POST /api/channels/:id/extract-requirement`|[L291](../../packages/daemon/src/server/m4-routes.ts#L291)|RequirementCardResponseSchema|201|[请求 L279](../../tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs#L279) title|
|`GET /api/channels/:id/requirement-cards`|[L310](../../packages/daemon/src/server/m4-routes.ts#L310)|ListRequirementCardsResponseSchema|200|[请求 L338](../../packages/daemon/src/server/m4-routes.test.ts#L338) |
|`GET /api/workspaces/:workspaceId/requirement-cards`|[L319](../../packages/daemon/src/server/m4-routes.ts#L319)|ListRequirementCardsResponseSchema|200|[请求 L343](../../packages/daemon/src/server/m4-routes.test.ts#L343) |
|`GET /api/requirement-cards/:cardId`|[L328](../../packages/daemon/src/server/m4-routes.ts#L328)|RequirementCardResponseSchema|200|[请求 L348](../../packages/daemon/src/server/m4-routes.test.ts#L348) |
|`PATCH /api/requirement-cards/:cardId`|[L337](../../packages/daemon/src/server/m4-routes.ts#L337)|RequirementCardResponseSchema|200|[请求 L291](../../tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs#L291) status, agreedDecisions|
|`POST /api/requirement-cards/:cardId/handoff`|[L347](../../packages/daemon/src/server/m4-routes.ts#L347)|HandoffRequirementCardResponseSchema|200|[请求 L299](../../tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs#L299) targetPlannerChannelId, startPlannerTurn|

## m5-plan-routes.ts

[m5-plan-routes.ts](../../packages/daemon/src/server/m5-plan-routes.ts)

|请求|处理位置|输入与返回类型线索|HTTP 状态线索|可复用的请求夹具（入参字段）|
|---|---|---|---|---|
|`GET /api/workspaces/:workspaceId/plans`|[L154](../../packages/daemon/src/server/m5-plan-routes.ts#L154)|ListPlansQuerySchema、ListPlansResponseSchema|200|[请求 L639](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L639) |
|`GET /api/plans/:id`|[L183](../../packages/daemon/src/server/m5-plan-routes.ts#L183)|PlanDetailResponseSchema|200|[请求 L650](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L650) |
|`POST /api/plans/:id/approve`|[L193](../../packages/daemon/src/server/m5-plan-routes.ts#L193)|ApprovePlanRequestSchema、ApprovePlanResponseSchema|200|[请求 L644](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L644) baselineMode|
|`POST /api/plans/:id/pause`|[L209](../../packages/daemon/src/server/m5-plan-routes.ts#L209)|PausePlanRequestSchema、PlanStateMutationResponseSchema|200|[请求 L325](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L325) reason, abortRunningSubtasks|
|`POST /api/plans/:id/resume`|[L225](../../packages/daemon/src/server/m5-plan-routes.ts#L225)|ResumePlanRequestSchema、PlanStateMutationResponseSchema|200|[请求 L335](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L335) note|
|`POST /api/plans/:id/cancel`|[L241](../../packages/daemon/src/server/m5-plan-routes.ts#L241)|CancelPlanRequestSchema、CancelPlanResponseSchema|200|[请求 L730](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L730) cleanupWorktrees|
|`GET /api/plans/:id/diff`|[L257](../../packages/daemon/src/server/m5-plan-routes.ts#L257)|GetPlanDiffQuerySchema、PlanDiffResponseSchema|200|[请求 L764](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L764) |
|`POST /api/plans/:id/merge`|[L278](../../packages/daemon/src/server/m5-plan-routes.ts#L278)|MergePlanRequestSchema、MergePlanResponseSchema|200|[请求 L280](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L280) strategy, cleanupWorktrees|
|`POST /api/plans/:id/create-pr`|[L294](../../packages/daemon/src/server/m5-plan-routes.ts#L294)|CreatePlanPrRequestSchema、CreatePlanPrResponseSchema|200|[请求 L714](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L714) title, body, draft, cleanupWorktrees|
|`POST /api/subtasks/:id/pause`|[L310](../../packages/daemon/src/server/m5-plan-routes.ts#L310)|PauseSubtaskRequestSchema、SubtaskMutationResponseSchema|200|[请求 L347](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L347) reason|
|`POST /api/subtasks/:id/continue`|[L326](../../packages/daemon/src/server/m5-plan-routes.ts#L326)|ContinueSubtaskRequestSchema、SubtaskMutationResponseSchema|200|[请求 L360](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L360) prompt, feedback|
|`POST /api/subtasks/:id/reassign`|[L342](../../packages/daemon/src/server/m5-plan-routes.ts#L342)|ReassignSubtaskRequestSchema、SubtaskMutationResponseSchema|200|[请求 L366](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L366) assigneeRosterId, keepChanges, prompt, feedback|
|`GET /api/subtasks/:id/diff`|[L358](../../packages/daemon/src/server/m5-plan-routes.ts#L358)|GetSubtaskDiffQuerySchema、PlanDiffResponseSchema|200|[请求 L344](../../packages/daemon/src/server/m5-plan-routes.test.ts#L344) |
|`GET /api/subtasks/:id/logs`|[L375](../../packages/daemon/src/server/m5-plan-routes.ts#L375)|GetSubtaskLogsQuerySchema、SubtaskLogsResponseSchema|200|[请求 L167](../../tests/e2e-wave2/suites/w2-03-m5-planner-dag-worktrees-merge.test.mjs#L167) |

## m5-routes.ts

[m5-routes.ts](../../packages/daemon/src/server/m5-routes.ts)

|请求|处理位置|输入与返回类型线索|HTTP 状态线索|可复用的请求夹具（入参字段）|
|---|---|---|---|---|
|`GET /api/doctor`|[L544](../../packages/daemon/src/server/m5-routes.ts#L544)|buildDoctorGetHandler|200|[请求 L24](../../tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs#L24) |
|`POST /api/doctor/scan`|[L545](../../packages/daemon/src/server/m5-routes.ts#L545)|DoctorScanRequestSchema|200|[请求 L36](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L36) includeQuota|
|`GET /api/runtime/status`|[L546](../../packages/daemon/src/server/m5-routes.ts#L546)|RuntimeStatusResponseSchema|200|[请求 L116](../../tests/e2e-wave2/suites/w2-04-m6-spa-static-ws-runtime.test.mjs#L116) |
|`POST /api/driver-runs`|[L547](../../packages/daemon/src/server/m5-routes.ts#L547)|CreateDriverRunResponseSchema|202|[请求 L1389](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1389) adapterId, workspaceId, rosterAgentId, channelId, prompt|
|`GET /api/driver-runs/:runId`|[L548](../../packages/daemon/src/server/m5-routes.ts#L548)|DriverRunDetailResponseSchema|200|[请求 L646](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L646) |
|`GET /api/driver-runs/:runId/receipt`|[L549](../../packages/daemon/src/server/m5-routes.ts#L549)|DriverRunReceiptResponseSchema|200|[请求 L1309](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1309) |
|`POST /api/driver-runs/:runId/abort`|[L555](../../packages/daemon/src/server/m5-routes.ts#L555)|AbortDriverRunResponseSchema|200|[请求 L133](../../tests/e2e-wave2/suites/w2-04-m6-spa-static-ws-runtime.test.mjs#L133) |
|`GET /api/permissions`|[L561](../../packages/daemon/src/server/m5-routes.ts#L561)|ListPermissionsQuerySchema、ListPermissionsResponseSchema|200|[请求 L205](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L205) |
|`POST /api/permissions/:requestId/resolve`|[L562](../../packages/daemon/src/server/m5-routes.ts#L562)|ResolvePermissionRequestSchema、ResolvePermissionResponseSchema|200|[请求 L209](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L209) decision, reason|
|`POST /mcp`|[L568](../../packages/daemon/src/server/m5-routes.ts#L568)|buildMcpHandler|按处理器分支|使用本仓 planner-mcp-tools 测试的会话，initialize 后 tools/list，再 inspect_subtask 检查指定任务。|
|`GET /mcp`|[L568](../../packages/daemon/src/server/m5-routes.ts#L568)|buildMcpHandler|按处理器分支|[请求 L145](../../packages/daemon/src/server/m6-spa-hosting.test.ts#L145) |
|`DELETE /mcp`|[L568](../../packages/daemon/src/server/m5-routes.ts#L568)|buildMcpHandler|按处理器分支|用有效测试 run 身份发 DELETE，核对 200 与 ok；stateless GET 应为 405。|

## v4-assets-routes.ts

[v4-assets-routes.ts](../../packages/daemon/src/server/v4-assets-routes.ts)

|请求|处理位置|输入与返回类型线索|HTTP 状态线索|可复用的请求夹具（入参字段）|
|---|---|---|---|---|
|`GET /api/assets/overview`|[L134](../../packages/daemon/src/server/v4-assets-routes.ts#L134)|AssetsOverviewResponseSchema|200|[请求 L109](../../packages/daemon/src/server/v4-assets-routes.test.ts#L109) |
|`POST /api/assets/sync`|[L143](../../packages/daemon/src/server/v4-assets-routes.ts#L143)|SyncAssetResultResponseSchema|200|[请求 L157](../../packages/daemon/src/server/v4-assets-routes.test.ts#L157) assetKind, blockIds, targetClis|
|`PUT /api/assets/auto-receive`|[L153](../../packages/daemon/src/server/v4-assets-routes.ts#L153)|见该行处理器|按处理器分支|传 targetCli=codex、autoSyncSkills=false；读 overview 后新增技能，检查默认分发。|
|`GET /api/assets/skills/matrix`|[L161](../../packages/daemon/src/server/v4-assets-routes.ts#L161)|SkillsMatrixResponseSchema|200|[请求 L713](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L713) |
|`POST /api/assets/skills/sync`|[L170](../../packages/daemon/src/server/v4-assets-routes.ts#L170)|SyncAssetResultResponseSchema|200|[请求 L738](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L738) skillIds, targetClis, mode|
|`PUT /api/assets/skills/defaults`|[L180](../../packages/daemon/src/server/v4-assets-routes.ts#L180)|见该行处理器|按处理器分支|沿用上一条入参改为 true，再从 auto-receive 对应的设置回读；两个入口共享处理器。|
|`GET /api/assets/mcp`|[L188](../../packages/daemon/src/server/v4-assets-routes.ts#L188)|ListMcpAssetsResponseSchema|200|先新增名为 QA 的服务，再读取列表核对其 ID、传输和启用状态。|
|`POST /api/assets/mcp`|[L197](../../packages/daemon/src/server/v4-assets-routes.ts#L197)|McpAssetResponseSchema|201|[请求 L820](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L820) name, transport, command, args|
|`PATCH /api/assets/mcp/:id`|[L207](../../packages/daemon/src/server/v4-assets-routes.ts#L207)|McpAssetResponseSchema|200|以新建测试服务 ID 将 enabled 改为 false，重读列表并验证 Hub 不再提供该项。|
|`DELETE /api/assets/mcp/:id`|[L217](../../packages/daemon/src/server/v4-assets-routes.ts#L217)|DeleteMcpAssetResponseSchema|200|删除刚创建的测试服务；再次列举，核对其余服务还在。|
|`POST /api/assets/mcp/sync`|[L226](../../packages/daemon/src/server/v4-assets-routes.ts#L226)|SyncAssetResultResponseSchema|200|[请求 L840](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L840) serverIds, targetClis|
|`GET /api/assets/memory`|[L238](../../packages/daemon/src/server/v4-assets-routes.ts#L238)|ListMemoryAssetsResponseSchema|200|建 global 和 role 两块不同正文，再读列表核对作用域及 ID。|
|`POST /api/assets/memory`|[L262](../../packages/daemon/src/server/v4-assets-routes.ts#L262)|MemoryAssetResponseSchema|201|[请求 L943](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L943) name, title, scope, contentMd, priority|
|`PATCH /api/assets/memory/:id`|[L272](../../packages/daemon/src/server/v4-assets-routes.ts#L272)|MemoryAssetResponseSchema|200|[请求 L987](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L987) contentMd|
|`DELETE /api/assets/memory/:id`|[L282](../../packages/daemon/src/server/v4-assets-routes.ts#L282)|DeleteMemoryAssetResponseSchema|200|删除刚创建的记忆块，回读列表及新回合注入结果。|
|`POST /api/assets/memory/sync`|[L291](../../packages/daemon/src/server/v4-assets-routes.ts#L291)|SyncAssetResultResponseSchema|200|[请求 L966](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L966) blockIds, targetClis, injectAgentsBridge|
|`POST /api/assets/absorb`|[L303](../../packages/daemon/src/server/v4-assets-routes.ts#L303)|AbsorbExternalAssetResponseSchema|200|传 assetKind、targetCli 及测试目标路径/资产 ID；比对 absorbedCount、updatedIds 与中央内容。|
|`POST /api/assets/resolve-conflict`|[L313](../../packages/daemon/src/server/v4-assets-routes.ts#L313)|见该行处理器|200|[请求 L900](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L900) assetKind, assetId, targetCli, resolution, mergedContent|
|`GET /api/assets/backups`|[L323](../../packages/daemon/src/server/v4-assets-routes.ts#L323)|ListAssetBackupsResponseSchema|200|[请求 L999](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L999) |
|`POST /api/assets/backups/:id/restore`|[L332](../../packages/daemon/src/server/v4-assets-routes.ts#L332)|RollbackBackupResponseSchema|200|[请求 L932](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L932) |
|`POST /api/assets/backups/rollback`|[L341](../../packages/daemon/src/server/v4-assets-routes.ts#L341)|RollbackBackupRequestSchema、RollbackBackupResponseSchema|200|将 A05 已知版本的 backupId 放在请求体；比对 restoredPath、restoredSha256 与实际哈希。|
|`POST /api/scenarios`|[L364](../../packages/daemon/src/server/v4-assets-routes.ts#L364)|ScenarioResponseSchema|201|[请求 L1072](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1072) name, description, defaultRoleId, mcpMounts|
|`GET /api/scenarios/:id`|[L374](../../packages/daemon/src/server/v4-assets-routes.ts#L374)|ScenarioResponseSchema|200|[请求 L91](../../packages/daemon/src/server/v4-assets-routes.test.ts#L91) |
|`PATCH /api/scenarios/:id`|[L383](../../packages/daemon/src/server/v4-assets-routes.ts#L383)|ScenarioResponseSchema|200|在场景编辑器改变测试场景名称并保存；对照响应、详情及频道场景下拉。|
|`DELETE /api/scenarios/:id`|[L393](../../packages/daemon/src/server/v4-assets-routes.ts#L393)|DeleteScenarioResponseSchema|200|[请求 L255](../../packages/daemon/src/server/v4-assets-routes.test.ts#L255) |
|`POST /api/scenarios/:id/promote-skill`|[L402](../../packages/daemon/src/server/v4-assets-routes.ts#L402)|PromoteSkillResponseSchema|200|[请求 L1412](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1412) roleId, skillId, alsoAddToScenario|
|`POST /api/mcp/hub`|[L414](../../packages/daemon/src/server/v4-assets-routes.ts#L414)|见该行处理器|按处理器分支|[请求 L1039](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1039) jsonrpc, id, method, params|
|`GET /api/mcp/hub`|[L420](../../packages/daemon/src/server/v4-assets-routes.ts#L420)|见该行处理器|按处理器分支|用有效测试 run 凭据发 GET；stateless Hub 应返回 405，检查 Allow。|
|`DELETE /api/mcp/hub`|[L426](../../packages/daemon/src/server/v4-assets-routes.ts#L426)|见该行处理器|按处理器分支|用有效测试 run 凭据发送 DELETE；核对 stateless 关闭响应，再查看实际会话子进程清理时点。|

## v4-diff-routes.ts

[v4-diff-routes.ts](../../packages/daemon/src/server/v4-diff-routes.ts)

|请求|处理位置|输入与返回类型线索|HTTP 状态线索|可复用的请求夹具（入参字段）|
|---|---|---|---|---|
|`GET /api/workspaces/:id/diff`|[L207](../../packages/daemon/src/server/v4-diff-routes.ts#L207)|GetWorkspaceDiffQuerySchema、ScopedDiffResponseSchema|200|[请求 L197](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L197) |
|`POST /api/workspaces/:id/diff/decision`|[L239](../../packages/daemon/src/server/v4-diff-routes.ts#L239)|DiffDecisionRequestSchema、DiffDecisionResponseSchema|200|[请求 L439](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L439) diffScope, channelId, filePath, hunkKey, decision|
|`POST /api/workspaces/:id/diff/revert`|[L258](../../packages/daemon/src/server/v4-diff-routes.ts#L258)|DiffRevertRequestSchema、DiffRevertResponseSchema|200|[请求 L456](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L456) diffScope, channelId, filePath, hunkKey|
|`POST /api/workspaces/:id/diff/undo`|[L277](../../packages/daemon/src/server/v4-diff-routes.ts#L277)|DiffUndoRequestSchema、DiffUndoResponseSchema|200|[请求 L472](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L472) diffScope, channelId, filePath, hunkKey|
|`POST /api/workspaces/:id/apply`|[L296](../../packages/daemon/src/server/v4-diff-routes.ts#L296)|WorkspaceApplyRequestSchema、WorkspaceApplyResponseSchema|200|[请求 L292](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L292) mode, commitMessage|
|`POST /api/workspaces/:id/git-init`|[L321](../../packages/daemon/src/server/v4-diff-routes.ts#L321)|SilentGitInitRequestSchema、SilentGitInitResponseSchema|200|[请求 L870](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L870) defaultBranch, initialCommitMessage|
|`GET /api/workspaces/:id/worktrees`|[L350](../../packages/daemon/src/server/v4-diff-routes.ts#L350)|WorkspaceWorktreesResponseSchema|200|[请求 L172](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L172) |
|`POST /api/workspaces/:id/worktrees/:snapId/restore`|[L362](../../packages/daemon/src/server/v4-diff-routes.ts#L362)|RestoreWorktreeSnapshotResponseSchema|200|[请求 L706](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L706) |

## v4-runtime-routes.ts

[v4-runtime-routes.ts](../../packages/daemon/src/server/v4-runtime-routes.ts)

|请求|处理位置|输入与返回类型线索|HTTP 状态线索|可复用的请求夹具（入参字段）|
|---|---|---|---|---|
|`GET /api/drivers/models`|[L161](../../packages/daemon/src/server/v4-runtime-routes.ts#L161)|DriversModelsResponseSchema|200|[请求 L44](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L44) |
|`POST /api/channels/:id/steer`|[L214](../../packages/daemon/src/server/v4-runtime-routes.ts#L214)|SteerChannelRequestSchema、SteerChannelResponseSchema|200|[请求 L448](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L448) prompt|
|`POST /api/channels/:id/queue`|[L432](../../packages/daemon/src/server/v4-runtime-routes.ts#L432)|QueueChannelMessageRequestSchema、QueueChannelMessageResponseSchema|201|[请求 L494](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L494) content|
|`POST /api/channels/:id/abort`|[L501](../../packages/daemon/src/server/v4-runtime-routes.ts#L501)|AbortChannelResponseSchema|200|[请求 L551](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L551) |
|`POST /api/channels/:id/rfc-synthesize`|[L564](../../packages/daemon/src/server/v4-runtime-routes.ts#L564)|RfcSynthesizeResponseSchema|200|[请求 L688](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L688) title, lock|
|`POST /api/plans/from-rfc`|[L584](../../packages/daemon/src/server/v4-runtime-routes.ts#L584)|CreatePlanFromRfcRequestSchema、CreatePlanFromRfcResponseSchema|201|[请求 L707](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L707) requirementCardId, plannerAgentId, title, startPlannerTurn|

## v4-sessions-routes.ts

[v4-sessions-routes.ts](../../packages/daemon/src/server/v4-sessions-routes.ts)

|请求|处理位置|输入与返回类型线索|HTTP 状态线索|可复用的请求夹具（入参字段）|
|---|---|---|---|---|
|`GET /api/native-sessions`|[L224](../../packages/daemon/src/server/v4-sessions-routes.ts#L224)|ListNativeSessionsQuerySchema、ListNativeSessionsResponseSchema|200|[请求 L508](../../tests/e2e-wave2/suites/w2-10-m4-native-sessions.test.mjs#L508) |
|`POST /api/native-sessions/reindex`|[L250](../../packages/daemon/src/server/v4-sessions-routes.ts#L250)|ReindexNativeSessionsRequestSchema、ReindexNativeSessionsResponseSchema|200|[请求 L494](../../tests/e2e-wave2/suites/w2-10-m4-native-sessions.test.mjs#L494) |
|`GET /api/native-sessions/scan-roots`|[L281](../../packages/daemon/src/server/v4-sessions-routes.ts#L281)|见该行处理器|200|[请求 L455](../../packages/daemon/src/server/v4-sessions-routes.test.ts#L455) |
|`PUT /api/native-sessions/scan-roots`|[L292](../../packages/daemon/src/server/v4-sessions-routes.ts#L292)|UpdateNativeSessionScanRootsRequestSchema|200|[请求 L462](../../packages/daemon/src/server/v4-sessions-routes.test.ts#L462) includeDefaultWindowsRoots, extraRoots|
|`GET /api/native-sessions/:id/transcript`|[L317](../../packages/daemon/src/server/v4-sessions-routes.ts#L317)|GetNativeSessionTranscriptQuerySchema、GetNativeSessionTranscriptResponseSchema|200|[请求 L553](../../tests/e2e-wave2/suites/w2-10-m4-native-sessions.test.mjs#L553) |
|`GET /api/native-sessions/:id/briefing`|[L341](../../packages/daemon/src/server/v4-sessions-routes.ts#L341)|GetNativeSessionBriefingQuerySchema、GetNativeSessionBriefingResponseSchema|200|[请求 L686](../../tests/e2e-wave2/suites/w2-10-m4-native-sessions.test.mjs#L686) |
|`POST /api/native-sessions/:id/fork`|[L374](../../packages/daemon/src/server/v4-sessions-routes.ts#L374)|ForkNativeSessionRequestSchema、ForkNativeSessionResponseSchema|按处理器分支|[请求 L678](../../tests/e2e-wave2/suites/w2-10-m4-native-sessions.test.mjs#L678) targetWorkspaceId|
|`POST /api/native-sessions/:id/handoff`|[L396](../../packages/daemon/src/server/v4-sessions-routes.ts#L396)|HandoffNativeSessionRequestSchema、HandoffNativeSessionResponseSchema|按处理器分支|[请求 L804](../../tests/e2e-wave2/suites/w2-10-m4-native-sessions.test.mjs#L804) targetWorkspaceId, targetRoleId, isolationMode, extraNote, autoSend|

## 薄 CLI

下列每条命令均以 node packages/daemon/bin/agent-delegate.js 为前缀；运行结果按 I01 记录。

|命令与参数|定义|
|---|---|
|`abort <runId> [--json]`|[abort.ts](../../packages/daemon/src/cli/commands/abort.ts)|
|`approve <requestId> --decision <allow_once\|allow_session\|deny> [--reason <text>] [--json]`|[approve.ts](../../packages/daemon/src/cli/commands/approve.ts)|
|`daemon serve [--port <n>] [--host 127.0.0.1]`|[daemon.ts](../../packages/daemon/src/cli/commands/daemon.ts)|
|`daemon start [--port <n>] [--host 127.0.0.1] [--json]`|[daemon.ts](../../packages/daemon/src/cli/commands/daemon.ts)|
|`daemon status [--json]`|[daemon.ts](../../packages/daemon/src/cli/commands/daemon.ts)|
|`daemon stop [--json]`|[daemon.ts](../../packages/daemon/src/cli/commands/daemon.ts)|
|`doctor [--refresh] [--json]`|[doctor.ts](../../packages/daemon/src/cli/commands/doctor.ts)|
|`events watch [--after-seq <n>] [--replay-only] [--limit <n>] [--json]`|[events.ts](../../packages/daemon/src/cli/commands/events.ts)|
|`health [--json]`|[health.ts](../../packages/daemon/src/cli/commands/health.ts)|
|`run --adapter <claude-code\|codex\|opencode\|pi> --prompt <text> [--cwd <dir>] [--session-id <id>] [--resume <nativeSessionId>] [--trust-mode <strict\|sandbox_smart\|full_trust>] [--read-only] [--no-workspace] [--allow-path <relPath>...] [--model <m>] [--wait] [--poll-ms <n>] [--json]`|[run.ts](../../packages/daemon/src/cli/commands/run.ts)|
|`ui [--port <n>] [--host <addr>] [--no-open] [--json]`|[ui.ts](../../packages/daemon/src/cli/commands/ui.ts)|

## 非 REST 入口

- /ws 使用首帧认证与游标续接，见 C04/I02；浏览器、静态资源与 SPA fallback 用 D03/I02。
- Tauri IPC 的 get_daemon_connection、pick_local_folder、open_external_editor、tray_quit_app 分别由 D01、W01、D06、D02 核实。
- /mcp 的七个规划工具为 list_roster_agents、propose_plan、update_plan_dag、inspect_subtask、review_subtask、submit_final_delivery、delegate_subtask；见 P06。Hub 的按需工具与它们分开，见 A06。
