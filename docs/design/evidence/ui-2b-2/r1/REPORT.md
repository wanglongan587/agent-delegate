# Step 2B-2 交付报告 · 对话、执行详情与群聊

**结论**：已完成 2B-2 对话流与多智能体执行详情重构。抽离纯流模型 `stream-model.ts` 锁定顺序、分段、重连去重与 `status-dict.ts` 同源状态词；用户发言、执行摘要 `ExecutionSpine`、结果正文与审批共享左对齐文档阅读轴；多子任务压缩为单条可折叠/展开的 `ExecutionSpine` + `DelegationList`（失败任务名与原因优先于计数），展开可直达详情/日志/改派/暂停/续跑/变更且 `Esc` 归还焦点；随后撤下左侧重复 `.subagent-tree`、重复 `.stream-subbar` 与零引用死代码 `WorkTrace.tsx`；群聊合并为紧凑单轴 `RoomRoutingSpine`；中央流 `MarkdownView` 鉴权图片已迁至业务层 `WorkspaceMarkdownImage`（保留 `legacy-workspace-image.tsx` 供 `2C-1a` 迁移）。Web 类型检查与全量测试（**70 Suites / 275 Tests 全过**）及隔离 Wave2 Daemon + Headless Chromium 实机验证均通过。

---

## 一、入口迁移与状态同源核查

| 能力 / 旧入口 | 2B-2 新入口与实现 | 调用与参数 | 成功 / 失败与返回 |
| --- | --- | --- | --- |
| 左侧栏重复 `.subagent-tree` 与顶部 `.stream-subbar` | 中央流 `DelegationList` 接入 `ExecutionSpine` 单行可折叠摘要；每行展示同源 `subtaskStatusWord(sub.status)` 与 `暂停`、`续跑`、`详情`、`变更` | `pauseSubtask(id)`、`continueSubtask(id)`、`openSubtaskDrawer(id)`（含日志、追问与 `reassignSubtask`）、`selectSubtask(id) + handleOpenAllChanges()` | 折叠时保留失败/阻塞任务名与状态；抽屉 `Esc` 归还焦点至触发 `.delegation-row-main` |
| 实时执行多块叠放（旧 `● 生成中` + `TurnThinkingHeader`） | `LiveTurnExecutionSpine` 渲染单条 `ExecutionSpine`（仅在有运行/失败/工具/思考过程时渲染，纯文本无过程不渲染） | 失败原因 > 当前工具名 > 阶段文案；展开可见思考正文与「查看系统日志」按钮 | `completed_pending_persist` 保留无脉冲 `status-dot--idle`「正在保存」与 `not_persisted` 警告条 |
| 右对齐用户气泡与消息底栏静态模型噪音 | `.turn-entry--user` 改为左对齐无框文档流（`axisDeltaX = 0px`）+ `你` 发言身份；历史模型/引擎归入时间戳 `title` 按需查看 | 群聊保留 `.turn-header--group` 真实发言者名称 | 全流共用阅读轴，不抢正文焦点 |
| 群聊双横幅叠放（`.room-routing` + `RoomQueueBar`） | 合并为单区 `RoomRoutingSpine`，完整保留上次真实路由（`#room-routing`）、下一位预测（`#room-next-prediction` 显式标「预测」）、`@点名`（`#room-pick-open`/`#room-pick-bar`）、未回应与需求提炼/交接 | `handlePickAgent`、`createRoomCard`、`handoffRoomCard` | 区分真实路由与预测，不把预测写成事实 |
| 中央流 Markdown 鉴权图片 | 新增 `WorkspaceMarkdownImage.tsx` 并向中央流全部 `<MarkdownView>` 传入 `renderImage={renderWorkspaceMarkdownImage}` | `getSharedApiClient().getWorkspaceFileBlob(...)` + Blob 缓存 | 保留 `components/ui/legacy-workspace-image.tsx` 供 `FileWorkbenchViewer` 在 `2C-1a` 迁移 |

---

## 二、改动文件清单（均在 2B-2 允许范围内）

- 新增模块：
  - `packages/web/src/client/lib/stream-model.ts`（时间顺序、steer 分段、重连按 `runId` 去重、同源 `ExecutionSpine` 派生）
  - `packages/web/src/client/components/stream/LiveTurnExecutionSpine.tsx`
  - `packages/web/src/client/components/stream/WorkspaceMarkdownImage.tsx`
  - `packages/web/src/client/components/room/RoomRoutingSpine.tsx`
- 更新组件与样式：
  - `packages/web/src/client/components/stream/DelegationList.tsx`
  - `packages/web/src/client/components/stream/CenterEditorialStream.tsx`
  - `packages/web/src/client/components/layout/LeftSidebar.tsx`（在中央 `ExecutionSpine` 验通后移除重复 `.subagent-tree`）
  - `packages/web/src/client/styles/workbench.css`、`packages/web/src/client/styles/room.css`
- 清理 0 引用死代码：`packages/web/src/client/components/stream/WorkTrace.tsx`
- 新增与同步测试：
  - `packages/web/src/step2b2-stream-room.test.tsx`（新增 3 项完整单元测试与组件行为回归）
  - `packages/web/src/m2-stream-settings.test.tsx`、`step2a1-navigation.test.tsx`（同步迁移已移除的 `.subagent-tree` 断言至中央 `ExecutionSpine`）

---

## 三、验证记录

### 3.1 自动化测试（happy-dom + Node test runner）

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **70 Suites / 275 Tests: 275 Pass, 0 Fail, 0 Skipped**
- `step2b2-stream-room.test.tsx` 覆盖：重连按 `runId` 去重与排序、同源状态词（绝不把 `ready_to_merge` 写成「已完成」）、失败任务名优先于计数、无过程不渲染 `ExecutionSpine`、同一轮折叠与展开、失败摘要直达 `SubtaskDetailDrawer` 与 `Esc` 归还焦点、续跑与变更定位、流式未闭合代码块稳定渲染、群聊 `RoomRoutingSpine` 与 `@点名`、鉴权图片迁移与兼容层保留。

### 3.2 隔离实机浏览器验证（Wave2 Daemon + Headless Chromium `159.0.8154.6`）

- 隔离环境：`startWave2Daemon({ label: 'ui-2b-2', seedAuth: true })` + 独立 Git 仓库 `demo-stream-repo`，使用 `planner-mcp` 并行执行两个子任务（「拆分核心解析模块」验证通过并合入，「补齐空输入边界测试」触发真实校验失败 `FAIL empty-input assertion`），外加群聊「架构评审群聊」，完整探针见 [probe-2b2.json](probe-2b2.json)，零 `pageerror` / 零 `console.error`。
- **同轮展开态**（[01-spine-expanded-dark.png](01-spine-expanded-dark.png)、[05-spine-expanded-light.png](05-spine-expanded-light.png)）：用户发言与 `ExecutionSpine` 左轴对齐 `axisDeltaX = 0px`；左侧 `.subagent-tree` 为空、顶部无 `.stream-subbar`；展开显示 2 个子任务并展示失败原因、`续跑`、`详情`、`变更`。
- **同轮折叠态**（[02-spine-folded-dark.png](02-spine-folded-dark.png)）：点击 `ExecutionSpine` 后收起至单行，仍醒目显示「补齐空输入边界测试 · 验证失败」与 `子任务 1/2 (1 失败)`。
- **失败摘要直达子任务详情与焦点归还**（[03-subtask-drawer-dark.png](03-subtask-drawer-dark.png)）：点击失败子任务行打开 `SubtaskDetailDrawer`，展示真实 `FAIL empty-input assertion` 校验输出、工作树范围、改派下拉框与续跑指令；按 `Esc` 关闭抽屉后 `document.activeElement` 准确回到原 `.delegation-row-main`。
- **群聊路由与身份**（[04-group-routing-dark.png](04-group-routing-dark.png)）：单区 `RoomRoutingSpine` 展示真实上次路由、下一位预测标注与 `@点名`，正文保留 `.turn-header--group` 发言者身份，零水平溢出。

---

## 四、未测项透明声明

1. **长时真实 60 秒跨位秒表**：本轮实机并行子任务于 ~10 秒内完成，未在真实浏览器静等 60 秒观察 `59s -> 1m 00s`（秒表 `tabular-nums` 与格式化已由 Step 1C 与单元测试验证）。
2. **文件工作台 Markdown 鉴权图片迁移**：按契约 4.1 边界，本批完成中央流迁移并保留 `components/ui/legacy-workspace-image.tsx` 供 `FileWorkbenchViewer` 在 `2C-1a` 迁移。

---

GATE: PASS
PROOF: probe-2b2.json
PROOF: 01-spine-expanded-dark.png
PROOF: 02-spine-folded-dark.png
PROOF: 03-subtask-drawer-dark.png
PROOF: 04-group-routing-dark.png
PROOF: 05-spine-expanded-light.png
