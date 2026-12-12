# Pi RPC 原生审批升级：最终设计（设计已通过独立审查；实现状态见 §0 与 §17）

- 仓库基线：`e5ed1867adba69c6086ac2506456b5060fb40277`
- 设计范围：仅 `pi` adapter 的 RPC 传输、运行中审批、生命周期、诊断和测试。保留 JSON 兼容路径，不引入 Pi SDK/ACP，不新增 MCP 能力，不顺带开启 native steer。
- 目标：对实际通过协议认证的 CLI，使用 `--mode rpc` + daemon 自带 `tool_call` hook + `extension_ui_request/response`，在任何工具执行前接入现有 `PermissionBroker` 审批闭环；未认证形态不得虚报能力或静默失去写操作门禁。

## 0. 实现前契约修订（2026-12-12，覆盖下文冲突表述）

本节在写任何实现代码之前加入，**优先于**下文 §1–§16 中与之冲突的表述。

- **R1 空/重复 toolCallId 必须 fail-closed。**
  - 信封中的 `toolCallId` 为空：属于非法信封，直接 `cancelled:true`，不创建 broker 行。
  - 同一 active turn 内，某 `toolCallId` 已有条目（未结束，或已结束后被重用）时又出现 `tool_execution_start`：将该 id 标记为 ambiguous/poisoned。该 id 的所有后续 dialog 与未决 dialog 一律 `cancelled:true`，并 expire 其 broker waiter；**不得沿用首次 start 的 args 批准后续调用**。
  - 同一 `toolCallId` 收到第二个 confirm，同样按 poisoned 处理。
  - 这是协议歧义：run `failed`（failureReason=`error`，消息 `ambiguous duplicate toolCallId`）并 evict；不能仅凭取消工具后返回 completed。
  - 原 §7“重复 start 不覆盖原始 args”的验收含义**作废**；T03/T06 据此改写。
- **R2 用户主动 deny 有界结束。** 用户 deny：先回 `cancelled:true`，随后按 abort 流程有界结束，run 最终 `failed`、policyFailureKind=`permission_denied`，不再让模型无限重试同一审批。**策略硬 deny** 保持原语义（只回 cancelled，turn 继续，后续合法 sibling 仍可执行）。T02 拆为：(策略D,A) 第二调用 X=1、run completed；(用户D,A) 第二调用 X=0、run `failed/permission_denied`。
- **R3 关键 UI 损坏属协议错误。** 活动 turn 中：本 hook 标题的 confirm 信封超过 16 KiB、message 不是合法 JSON 对象、UI 请求 id 缺失/为空/非字符串、非空白且非 JSON 的 stdout 行、无 id 的 `command:"parse"` 响应，均须 abort + fail + evict（id 可恢复时先回一次 cancelled），不得形成无审批卡片、无超时的永久等待。
- **R4 sessionPath 全程串行。** 同一 canonical sessionPath 的所有 Pi turn（RPC/JSON，池化/非池化）在 driver 层全程串行，覆盖排队、运行、审计、释放。driver 取得槽位后回调 `req.onSessionSlotAcquired`，service 在此重新采集 workspace baseline；driver 自己的 baseline 也在取得槽位之后采集，避免把前一 run 的写入归到后一 run。
- **R5 sessionFile 规范化比较。** `get_state.sessionFile` 与计划路径比较前先 `path.resolve`；win32 下再把 `/` 换成 `\`、整体转小写（盘符大小写、分隔符）；两者都存在时额外比较 `fs.realpathSync.native`，任一相等即匹配。
- **R6 证据边界。**
  - 真实 Pi 证据只证明 `@earendil-works/pi-coding-agent` 1.9.1、本机 Windows、顺序弹窗。
  - fake-pi 只证明 daemon 契约。
  - 三组实验的 envelope、`--session`、`cancelled:true` 有产物支持；但 `run-probe.mjs` 以 `process.env` 启动、未设置 `PI_OFFLINE`，argv 也没有 `--offline`，因此 **`PI_OFFLINE=1` 没有产物证明**，不得再写成已证实。
  - 本修订写入时**没有 RPC 实现**；不得声称功能已上线或既有测试已经通过。

## 1. 最终建议

采用 **双传输、按 binary 认证、按 turn 隔离状态** 的方案：

1. 新增 RPC process/turn 控制器，现有 JSON driver 保持独立；不是把 argv 的 `json` 改成 `rpc`。
2. daemon 自带一个零 SDK 依赖的审批 hook。hook 对**所有** `tool_call` 无条件挂起，策略只由 daemon 决定。
3. daemon 从同一 turn 的 `tool_execution_start.args` 获取结构化工具参数；hook 只传版本、`toolCallId`、`toolName`，不传整份 input。
4. 通过无网络、无真实模型的自测认证 RPC/UI/`agent_settled`。每个真实进程在发送用户 prompt 前还必须收到 hook ready notify。
5. 正常完成只认 `agent_settled`；RPC 进程复用、超时、取消、崩溃、迟到响应都按独立生命周期处理。
6. 只读/无工具任务可以自动回退 JSON；可写任务默认要求 RPC 认证，strict 永远不能回退无审批模式。
7. `interactiveApproval` 和 `persistentProcess` 分开认证；RPC 非池模式也能提供完整审批。
8. 继续使用现有启动期工具限制、工作区基线、`verifyAllowPaths` 和 supervisor，不把审批当成唯一防线。

**设计审查结论：该方向已被本机真实 CLI 实验证明可行；本文件是设计准入，不是“实现已验证通过”。**

## 2. 调研证据与适用边界

| 事实 | 一手证据 | 结论/边界 |
|---|---|---|
| `tool_call` 在执行前触发，可 block | 本机 Pi 1.9.1 `docs/extensions.md` Tool Events；真实 deny/allow 实验 | RPC 能提供真正的执行前门禁，不是提示词软约束 |
| RPC `ctx.hasUI=true`，confirm 以同 id 请求/响应 | `docs/rpc-extension-ui.md`；`final-deny.json`、`final-allow.json` | `cancelled:true` 与 `confirmed:true` 均已实测 |
| JSON 模式没有同样的 UI 能力 | `docs/extensions.md` Mode Behavior | JSON legacy 不加载审批 hook |
| 同批 sibling 顺序 preflight、随后并发执行 | `docs/extensions.md`；`final-mixed-sequential.json` | 只能证明**顺序弹窗**：call-1 deny 不取消 call-2，call-2 allow 后实际执行；没有声称并发 dialog |
| RPC 无 `session` header | `docs/json.md` | nativeSessionId 必须来自 `get_state` |
| `agent_end` 后仍可能 retry/compaction/follow-up | `docs/json.md`、`docs/rpc.md` | daemon turn 终点是 `agent_settled` |
| 同进程两轮可保持同一会话 | 两轮实测：两次 get_state 同 id/path，两次 started，两次 settled，正常退出 | 证明参考实现可常驻，不替代池化竞态测试 |
| `-ne` 仍允许显式 `-e` | `docs/cli.md`；真实 ready notify | 可只加载 daemon hook |
| `-ns -np -na` 下显式 `--skill` 有效 | `final-skill-isolation.json` 的 system skill catalog | 可关闭发现、仅保留已验证技能 |
| 参考 CLI | `@earendil-works/pi-coding-agent` 1.9.1 | 本机实测仅证明该实现和该版本 |
| npm 默认包差异 | `@mariozechner/pi-coding-agent` 0.73.1 tarball 内含 RPC/UI/tool_call，但 docs 无 `agent_settled` | 不能只按“支持 RPC”宣称完整审批/池化；必须自测 |

本地原始证据目录：`D:/tmp/pi-rpc-design-8c52c620/`。随本文交付的 `docs/design/evidence/pi-rpc-approval-summary.json` 是去除大体量消息后的摘要；三组 `final-*.json` 原始文件保留 argv、stdin 响应和事件序列。三组核心审批实验均使用 `--session`（`PI_OFFLINE` 未被产物证明，见 R6），生产形态信封不含 input，deny 使用 `cancelled:true`；独立的技能隔离实验使用 `--no-session`。

### 文档与源码索引

- 本机 Pi：`C:/Users/wanglongan/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/docs/{rpc.md,rpc-commands.md,rpc-extension-ui.md,json.md,extensions.md,cli.md}`
- 当前驱动：`packages/daemon/src/drivers/pi/pi-driver.ts`、`pi-stream-parser.ts`
- 现有闭环：`drivers/core/{permission-broker.ts,permission-policy.ts,session-process-pool.ts}`、`server/driver-run-service.ts`
- 分帧与进程：`supervisor/{byte-offset-streamer.ts,process-supervisor.ts}`
- 沙箱与技能：`overlay/{session-overlay.ts,env-sanitizer.ts}`

## 3. 不可破坏的不变量

- **I1 执行前门禁**：需要决定的工具调用，在唯一有效响应到达前不得执行。deny/cancel/abort/transport close 全部 fail-closed。
- **I2 单一策略源**：`category/rawInput/command/targetPaths/grantKey` 只能来自结构化工具事件和现有策略引擎。hook 不按工具名自行过滤，不复制信任策略。
- **I3 隔离不可降级**：RPC 必须保留 `-ne`、显式 hook、`--no-mcp` 和离线环境；兼容逻辑不得加载仓库扩展/MCP。
- **I4 唯一归属**：UI 请求只属于 `(RPC client instance, active turn, toolCallId)`；跨进程相同 UI id 也不能串批。
- **I5 有界终止**：live dialog 至多响应一次；broker waiter 在 resolve/expire/abort/exit 时恰好 settle 一次；stdout 回调不得等待审批。
- **I6 正确终点**：`prompt.success` 不是完成，`agent_end` 也不是完成；RPC 只认本 turn 的 `agent_settled` 或明确 `handled`。
- **I7 会话授权语义**：沿用窄 grantKey。只对 live 请求接受决定；有效 allow_session 不因之后工具失败而撤销，但 Pi 已关闭后的迟到点击不得建 grant。
- **I8 防线不退化**：启动工具白名单、工作区基线、allowPaths 审计、run-level deny、事件先于 result、日志脱敏、进程树回收继续有效。
- **I9 能力不虚报**：审批与热池能力独立；Pi 的 `mcpStdio/mcpStreamableHttp` 仍为 false。
- **I10 无未授权重放**：用户 prompt 写出后，无论是否看见 stdout，都不能因崩溃而自动重发到 JSON 或新进程。

## 4. 组件与文件边界

```text
DriverRunService（保留编排；仅增加 executionMode 透传）
  ├─ mountSession / registerSession / baseline（现有）
  ├─ PiDriver.startTurn
  │    ├─ PiRpcCapabilityCache（按 binary/package + hook 版本）
  │    ├─ RPC certified
  │    │    └─ PiRpcProcess / PiRpcTurnRuntime
  │    │         ├─ command correlator（get_state/prompt/clear_queue/abort）
  │    │         ├─ PiStreamParser（仅共享 session events）
  │    │         ├─ active-turn tool/UI tables
  │    │         ├─ PermissionBroker（回调链外 await）
  │    │         └─ respondOnce
  │    └─ uncertified → 按 §6 安全失败或 JSON legacy
  └─ EventBus / WebSocket / Permission UI（现有）
```

建议文件：

- `drivers/pi/pi-rpc-process.ts`：进程级 LF reader、stdin 串行写、command id 关联、exit watch、日志轮转。
- `drivers/pi/pi-rpc-client.ts`（也可作为 process 的 turn facade）：record 分发、turn handler 切换、UI 表、关闭/中止。
- `drivers/pi/pi-rpc-capability-probe.ts`：隔离自测和缓存。
- `drivers/core/types.ts`：增加可选 `isPermissionRequestLive(requestId)`，供 service 在授权前做 Pi live-dialog 检查。
- `drivers/core/permission-broker.ts`：增加 `hasPending` 和定向 `revokeSessionGrant`，不改变低层跨 broker resolve 契约。
- `drivers/pi/approval-hook.mjs`：生产 hook，构建时复制，运行时无 Pi SDK import。
- `drivers/pi/pi-driver.rpc.test.ts`、`pi-rpc-client.test.ts`、`pi-rpc-capability-probe.test.ts`。
- `test-harness/fake-pi`：新增脚本化 RPC 分支、stdin 日志、执行计数。
- `shared/src/api/driver-runs.ts`、`server/driver-run-service.ts`：可选 `executionMode` 透传。

不直接复用 Codex `JsonRpcLineClient`：Pi 是 `{type:'response',command,id?}` 而非 JSON-RPC 2.0 同形帧，并多出 extension UI record 族。也不直接调用 Pi 导出的 RpcClient，避免其自 spawn 绕过 supervisor、日志和进程树回收。

每个 `PiRpcTurnRuntime` 都新建 parser、event queue、tool 表、UI 表、abort 状态和日志路径。toolCallId 只保证 provider 内局部关联，**不能跨 turn 复用 parser 的 startedToolCalls**。

## 5. Hook 资产与启动参数

### 5.1 生产 hook

- 存放在 `<stateDir>/driver-assets/pi/`，不位于 workspace、worktree、session sandbox 或 `pi-agent` 审计豁免区。
- spawn 前验证绝对路径和 SHA-256；将已校验字节原子写入本次使用的私有副本，复读校验后把该副本传给 `-e`。hook hash 纳入进程指纹。
- 只注册 `session_start` ready notify 和 `tool_call`。先注册 tool_call，再注册 session_start；ready 只从 session_start 发出，因此模块求值和 handler 注册已经完成。不注册命令/provider/MCP，不修改 input，不设置 dialog timeout。
- `tool_call` 对所有工具无条件执行：

```text
approved = await ctx.ui.confirm(title, smallEnvelope, { signal: ctx.signal })
approved ? continue : { block:true, reason:'Permission denied or unavailable.' }
```

`ctx.signal` 让 Pi 内部 abort/dispose 也能关闭挂起 dialog；未决时默认 false，天然 fail-closed。

### 5.2 运行参数与离线

```text
pi --mode rpc --session <sandbox/pi-agent/session.jsonl>
   -ne --no-mcp -e <verified-hook>
   [-nc] [-ns -np] [--no-approve]
   [--model ...] [--thinking ...] [--append-system-prompt ...]
   [--no-tools | --tools read,grep,find,ls]
```

- RPC 下 `-ne` 和 `--no-mcp` 是必需项，不支持就不认证；绝不能用兼容重试移除。
- 生产与自测都设置 `PI_OFFLINE=1`，防止启动版本检查/目录刷新；自测额外清除继承的 `*_API_KEY` 等凭据。
- 有 `-ns` 时，仅把 service 已验证的 `combinedSkillPaths` 作为显式 `--skill` 传入；`-np` 禁止模板发现。
- 无 `-ns` 时只有在 `--no-approve` 或等价机制证明仓库资源被禁用时，才保留现有镜像目录发现；否则不认证 RPC。
- 不依赖未经验证的启动期 dialog。RPC 下非本 hook 的 dialog 一律 `cancelled:true`；fire-and-forget notify 不回复。
- daemon 只发送 `get_state/prompt/clear_queue/abort` 和 UI response，绝不发送绕过 `tool_call` 的直接 `bash` RPC 命令。

## 6. 能力认证、ready 与降级

### 6.1 无真实模型自测

自测进程加载**与生产字节相同的 hook**，另加载独立的测试扩展（假 provider + 无副作用计数工具）。测试扩展也走 manifest/hash 校验，使用相同隔离 flags 和离线环境。

自测步骤：

1. 收到 ready notify；`get_state` 成功且模型/会话状态可读。
2. 假模型产生工具调用；hook 发出固定标题/版本信封的 confirm。
3. deny 后 execute 计数不增加，tool end 为 error。
4. allow 后 execute 计数增加一次。
5. 收到 `agent_settled`；进程在 grace 内正常关闭。
6. 无网络、真实模型、用户 auth 或仓库资源访问；自测纳入 doctor 的总扫描预算，超时即失败。

缓存按 binary 实例隔离。键包含：`pi --version`、解析后的真实 launcher 路径/内容指纹、可发现 package.json 的内容指纹、help hash、生产 hook hash、协议版本。不能只 hash Windows `.cmd` shim。binary/package/hook 任一变化即失效。

### 6.2 每个真实进程的 ready 门槛

仅自测通过不够：Pi 的 loader 可能把扩展加载错误降级为 stderr warning 并继续。真实进程必须在发用户 prompt 前：

1. 收到精确 `extension_ui_request{method:'notify',message:'agent-delegate:ready:v1'}`；
2. `get_state` 成功，`sessionId` 可安全暴露，`sessionFile` 与计划 session 路径一致；
3. model 状态有效。

缺 ready、路径不匹配或握手超时，用户 prompt 不得发送。额外设置事后不变量：`tool_execution_end.durationMs` 存在表示工具实际执行；若该 toolCallId 没有本 turn 对应的允许响应，则 run 以 `ungated_tool_execution` 失败并 evict。这是检测/审计防线，不能代替 ready 的预防作用。

### 6.3 降级矩阵

| 场景 | 默认行为 |
|---|---|
| `disableAllTools`、`workspaceBound=false`、`readOnly=true` | 可自动 JSON legacy；不加载 hook；`interactiveApproval=false` |
| 可写 strict | 必须 RPC 认证；失败即 fail-closed；任何 override 都不能放宽 |
| 可写 sandbox_smart/full_trust | 默认必须 RPC 认证；失败即 fail-closed |
| 非 strict 可写且 daemon 启动环境显式 `AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE=1` | 允许 JSON legacy，醒目标记 `json-legacy`；不虚报审批 |
| 用户 prompt 已写出后的 RPC 失败 | 当前 run failed/aborted；禁止 JSON/新进程重放 |

该开关只在 daemon 启动环境读取，不能由仓库、子进程 env 或 prompt 设置，并从子进程环境清除。它是有意的兼容逃生门，不是默认安全策略。默认行为变化是：旧 Pi 的可写任务不再“无门禁但照常运行”，而是给出升级/显式兼容提示。

可提供与其他 adapter 一致的 `AGENT_DELEGATE_PI_MODE=auto|rpc|json`：`auto` 默认按认证选择；`rpc` 对可写任务强制要求认证；`json` 仍受上述 writable 规则约束。

## 7. Wire 信封与审批映射

生产请求（最终协议已按此形态实测）：

```json
{
  "type":"extension_ui_request",
  "id":"<pi-generated-uuid>",
  "method":"confirm",
  "title":"agent-delegate:permission:v1",
  "message":"{\"v\":1,\"toolCallId\":\"call_123\",\"toolName\":\"bash\"}"
}
```

约束：

- `message` 最大 **16 KiB**；只含 `v/toolCallId/toolName`，不含 input。
- `toolCallId/toolName` 必须与当前 active turn 已见、未结束的 `tool_execution_start` 精确一致。
- 首次 start 建立条目；**同一 id 的重复 start（条目未结束或已结束后重用）将该 id 标记为 poisoned，按 R1 fail-closed（fail + evict）**。`rawInput` 仅取未 poisoned 条目的 start `args`，命令和路径由现有 categorizer 提取。
- 未知版本、超大/非法信封、tool 名不一致、重复 UI id、stale toolCallId、非活动 turn：不创建 broker 行，统一 `cancelled:true`。
- 不需要 nonce：UI id 是 Pi 生成的 UUID，stdin 仅 daemon 可写，hook 字节经过校验；真正的边界是 client/turn/open-tool 表。

处理：

1. `categorizeTool/extractToolTargets/evaluatePermissionPolicy`，上下文使用当前 turn 的 cwd/trust/readOnly/workspace 等。
2. policy allow：立即 `confirmed:true`，记录自动允许，不生成虚假用户审批卡片。
3. policy deny：`cancelled:true`，保留现有硬约束语义。
4. policy ask：在 stdout 回调外 `await broker.requestApproval(...)`，透传 run/session/process/workspace/channel/subtask/agent、rawInput 和 abort signal；description 使用 `buildToolDescription` + policy.reason。
5. `allow_once/allow_session` -> true；`deny/expired` -> cancelled。`permission_requested/resolved` 继续驱动现有 awaiting_permission 和 run-level deny。
6. `respondOnce` 在写 stdin 前校验 client/turn/request active，且每个 UI id 至多写一次。写失败视为 transport closed，expire 全部 waiter 并 fail run。

同批工具目前实测为顺序弹窗；每个决定独立。一个 deny 不自动取消 sibling，也不使用 `terminate:true` 代替 run 级中止。显式 abort 才取消所有未决 dialog。

## 8. RPC 状态机与精确终态

```text
SPAWN → READY/GET_STATE → IDLE → PROMPT_ACCEPTANCE
      → RUNNING ⇄ AWAITING_PERMISSION → SETTLING → IDLE | CLOSED
```

- **READY/GET_STATE**：未满足 §6.2 不得发 prompt。
- **复用前检查**：再次 `get_state`，必须 `isStreaming=false && isCompacting=false && pendingMessageCount=0`；否则 evict。
- **prompt success:false**：`status=failed`、`failureReason=error`，保留 response.error；只写过一次 prompt，不 fallback。
- **disposition=handled**：没有模型 run，不等待 settled；`status=completed`、`text=''`、无 `usage_updated`、nativeSessionId 使用 get_state 的值，发一个 `turn_completed`，随后仍执行基线审计。
- **disposition=queued**：本设计从 idle 单 turn 发出，属协议异常；`failed/error`，错误为“unexpectedly queued prompt on idle RPC session”，abort/evict，不重复发送。
- **started**：继续消费共享 session events，等待 settled。RPC command response 按 id 关联，允许乱序。
- **agent_settled**：先摘除本 turn handlers，再统一错误分类、一次 usage、terminal event 和审计。`aborted=true` 时，daemon timeout -> timed_out，daemon/user abort -> aborted，否则按 aborted 归类。
- **重复或提前 settled**：用户 prompt 尚未写出的 settled 忽略；prompt 已写出但 response 尚未返回时到达的 settled 先记录 `sawAgentSettled`，待 started response 后完成，不能因状态名仍处 PROMPT_ACCEPTANCE 而丢弃；重复 settled 不产生第二个 terminal。
- **transport closed**：立即 expire waiter、使 UI 表失效、evict；不把旧响应写到新 client。

RPC 活跃期非法 JSON、损坏的关键 response/UI/settled 记录应 fail + evict；结构合法但未知的非关键事件可计数后忽略。超大 UI 信封 fail-closed，普通大行仍由现有 LF framer 处理。

## 9. 超时、abort 与热池

建议常量（实现时可配置，但测试必须固定）：

- 启动 ready/get_state 超时：10s；普通 command response 超时：10s。
- abort/关闭 grace：沿用 `DEFAULT_PI_GRACE_MS=3000`；自测总预算不超过 15s 且受 doctor 剩余预算约束。
- UI envelope 上限 16 KiB；普通 stdout 行沿用现有 framer 上限。
- 无 `req.timeoutMs` 时，等待真实模型或用户审批可以持续；但 abort 必须始终有界，command 无响应不能永久等待。

RPC turn 不把 `req.timeoutMs` 传给长寿命 `spawnManaged`。每 turn 定时器触发后走 abort 流程，最终 `status=timed_out`、`failureReason=error`、terminal `turn_failed(reason=error)`；DriverRunService 的 `record.timedOut` 仍是外部权威并覆盖为 timed_out。用户 abort 为 aborted；竞态保持 service 现有 timedOut 优先级。

abort 顺序：标记并 expire broker → 写入 `clear_queue`（避免 queued prompt 在 abort 后继续）→ 取消所有 live dialog → 写入带 id 的 `abort` → 有界等待 → close stdin → 有界等待退出 → supervisor stop。即使 Pi 忽略 abort 和 EOF，也必须在 grace 后停止。活动 turn 收到无 id 的 `command:'parse'` 错误响应同样立即 expire + fail + evict，因为它可能对应 daemon 刚写入的非法 response，继续等待会永久挂起。

热池：

- **所有 RPC 形态（池和非池）**都以 canonical sessionPath 为键维护可取消的 Promise turn 链，覆盖等待、运行、审计和释放。第二个 startTurn 在 get_state/spawn 前排队或明确返回 SESSION_BUSY，绝不另起进程写同一 session.jsonl。
- 只对 `persistentSession=true` 且自测含 idle/settled 认证的 binary 开启热池；`PiDriverOptions.persistentSessionPool=false` 时，交互审批仍可用但 persistentProcess=false。
- 指纹覆盖 binary/package、hook、cwd、session path、agentDir/env、model、thinking、system prompt、tools/readOnly/trust 和全部启动 flags。
- 每轮换 parser/tool/UI 表，先 rotate 日志再绑定 sink；实际 processRunId 始终属于首次 spawn，不能冒充当前 runId。通过 `onProcessSpawned(driverRunId)` 重新归属，旧 RawLogPointer 仍可读。
- abort/failure/protocol error 后 evict；`disposeSession/disposeAll` 关闭池进程并清理 grants。
- 非池 RPC 是完全支持的形态：每 turn 一个进程，仍有审批。

## 10. 迟到 allow_session 防护

现有低层 broker 允许 waiter-less DB fallback，且跨 broker 测试依赖此契约，不能全局改成“无 waiter 不授权”。

增加窄防护：

1. `PermissionBroker.hasPending(requestId)` 只读查询内存 waiter（DB 关闭也可判断）。
2. `DriverRunService.resolvePermission` 在 allow_session 前同时检查 `broker.hasPending(id)` 和 Pi driver 的 `isLiveDialog(id)`；任一 false 时先 expire，返回 expired/already_resolved，不调用会创建 grant 的 resolve。退出 watcher 第一行同步 expire。
3. `PiDriver.resolvePermission` 镜像同一防护；Pi UI 表再检查 active client/turn。
4. 崩溃与点击仍可能落在 OS exit 通知前，因此需要交付回滚：driver 在 requestApproval 时已知 grantKey 且本次是 cache miss；若 allow_session 的 `respondOnce` 写 stdin 失败，则调用 broker 的定向 `revokeSessionGrant(sessionId,grantKey)`，只撤销本次新建的 key，不影响先前已有授权，并以 transport closed 使 run 失败。sessionPath 串行保证在回滚前不会有同 key 的新执行利用这段窗口。写成功后的工具执行失败不回滚。
5. 对 live 请求的有效 allow_session 按现有 broker 逻辑缓存；之后工具执行失败不撤销用户已明确授予的权限。session revoke/dispose 仍清 grants。

daemon 启动时还应将持久化 pending 审批全部 expire（在孤儿进程 reconcile 之后），避免旧卡片 allow_once 也表现为“成功响应”。

## 11. 可观测性与能力 API

- `DriverTurnResult` 和 `DriverRunDetailResponseSchema` 增加可选 `executionMode:'json-legacy'|'rpc-hook'`；同步 RunRecord、toDetail 和 API 测试，旧客户端可忽略。
- `AgentDriver.capabilities` 保留保守默认，不能用一个共享可变对象表达多个 binary。`probe(opts)` 返回该 binary 的独立结果；turn 使用自己的 effective capabilities。
- RPC 自测失败不等于 CLI 不可用于只读 JSON；doctor 对 interactive/persistent 给 false，并可给出诊断，不把 legacy 描述成有审批。
- `tool_execution_start` 先于审批 hook，因此 UI 可先看到 tool_call_started，再进入 awaiting_permission；真正执行仍由后续 end/durationMs 判断。
- 事件保持 `[turn_started,...,terminal]`，terminal 在事件队列中先于 result resolution，最多一个 usage_updated。

## 12. 方案取舍与 claim matrix

| 主张 | 证据 | 备选/冲突 | 最便宜判别 | 决定 |
|---|---|---|---|---|
| RPC 可做执行前审批 | 真 CLI deny/allow/mixed | 提示词要求先审批可被绕过 | 计数/文件成对实验 | 采用原生 hook |
| 参数必须走结构化 start.args | start 先于 tool_call；协议无任意业务字段 | 把整份 input 塞 message，解析/体积/伪造风险 | 命令内嵌假 JSON | 采用小信封 |
| 每进程 ready 必要 | Pi loader 可 warning 后继续 | 只看 hash/版本会漏加载失败 | 删掉 ready，验证 prompt 不发送 | 强制 ready |
| `agent_end` 不能终止 RPC | docs retry/compaction/follow-up | 简单复用 JSON 终点会截断后续工作 | 发多个 agent_end 后 settled | 只认 settled/handled |
| 不必引入 turn nonce | UI UUID + 单活动 turn + client 隔离 | nonce 增加 hook/turn 同步复杂度而无新边界 | 跨进程同 UI id 测试 | 不引入 |
| 不把 dialog 放 session_start | 隔离实验出现提前退出 | 依赖该未稳定形态做握手 | ready notify 实测成功 | ready + 自测完整往返 |
| 有效 grant 不因执行失败撤销 | 与现有 broker 语义一致 | 会改变所有 adapter 授权含义 | live 请求后崩溃测试 | 保留 |
| 不能全局改低层 broker | 现有跨 broker 测试依赖 waiter-less resolve | 全局禁 grant 会破坏契约 | service/driver 双层 live 检查 | 窄防护 |
| 旧版不能无条件 JSON 降级 | 可写 strict 无审批会形成假安全感 | 完全禁止 legacy 破坏只读兼容 | 各 trust 降级矩阵 | 只读自动、可写默认失败 |
| 不直接复用 Pi RpcClient | 会绕过 supervisor | SDK 代码少但失去日志/进程树控制 | spawn seam 检查 | 自研薄 client |

### 被否决方案

- **只把 `--mode json` 改成 rpc**：stdin 关闭语义、session id、终点和 record 分发都会错。
- **hook 自己决定权限**：绕过 broker、审计、run-level deny 和 grant cache。
- **MCP/提示词审批**：没有原生执行前硬挂起保证。
- **prompt 后兼容重放**：可能重复执行已有副作用的工具。
- **同 session 多进程并发**：可能共同写 session.jsonl 并串扰事件。
- **OS shim/seccomp 作为本期方案**：平台差异大，违背零原生依赖约束。

## 13. 多轮审核记录

- **第一轮：不变量推导 + 失败反推**（2 个独立只读审查均完成）：提出 session id、agent_settled、审批回调挂起、热池串行/指纹、旧版边界。
- **第二轮：需求/风险/可测试性三轴**（3 个独立只读审查均完成）：补齐 ready 门槛、ctx.signal、ungated 检测、离线、自测资产校验、精确终态、executionMode 透传和可测断言。
- **第三轮：证据审计 + 对抗审核**（2 个独立只读）：指出 mixed 只能称 sequential、生产信封需实测、技能/0.73.1 证据和 A 表不够精确；本版已补齐最终信封三组实验、技能与 mario 摘要，并纳入崩溃授权回滚、sessionPath 串行、parse 失败、clear_queue 和 ready 注册顺序。
- **第四轮：最终独立验收**：ACCEPT，无 BLOCK 项；非阻塞说明已转化为“池/非池都串行”、核心实验与技能实验的 session 参数区分，以及下节授权窗口说明。
- 部分模型通道曾因未注册/权限/余额失败，均未计为审核完成；最终记录只包含实际产出并完成复核的审查。

## 14. 可直接转为 coding-run 的验收契约

测试观测点：**S**=fake stdin 日志；**E**=CanonicalAgentEvent；**R**=result/API；**B**=DB + pendingCount；**P**=pid；**X**=fake 执行计数。所有异步用例使用 `settleWithin` 和 node:test 超时，finally `disposeAll`。

| ID / 测试文件 | Fixture / 故障注入 | 精确断言（满足任一红条件即不得交付） |
|---|---|---|
| T01 `pi-driver.rpc.test.ts` | `rpc-deny` + 同环境 `rpc-allow` 对照 | deny：X=0、tool end error、无 update、S 恰一个 cancelled；allow：X=1、恰一个 confirmed、恰一个 terminal。仅文件不存在不能算通过 |
| T02 同上 | 同 message 两调用四种组合（R2 修订） | (策略D,A)：call1 error、call2 X=1、两个顺序 UI、一次 settled、run completed；(用户D,A)：call2 X=0、run `failed/permission_denied`、有界结束；(A,A) X=2；(用户D,D) X=0 |
| T03 `pi-rpc-client.test.ts` | 非法/超大/外来/stale 信封；start 名不匹配；**空 toolCallId；重复 start（第二次带危险 args）；同 id 第二个 confirm**（R1） | 每个恰一次 cancelled；B 行数=0（重复 start 时仅保留首个合法请求的一行且其 waiter 被 expire）；notify 无回写；重复/空 id：run `failed`（`ambiguous duplicate toolCallId`）+ evict，**危险第二调用 X=0**，无任何针对该 id 的 `confirmed:true` |
| T04 同上 | retry、follow-up、compaction、double/unsolicited settled、settled 早于 prompt response | agent_end 后宏任务屏障 result 仍 pending；间隙事件被接收；只一个 terminal/usage；未写 prompt 的 settled 被忽略；已写 prompt 的早到 settled 被记录而非丢弃 |
| T05 同上 | prompt handled/queued/success:false/no-response | handled=completed、text 空、无 usage、native id 来自 state；queued/fail=failed 且只一次 prompt；no-response 10s 内有界失败，均无 JSON spawn |
| T06 同上 | 命令 response 乱序/重复；UI replay；double tool start（→poisoned，R1）/settled；活动 turn command:parse | 按 id 关联；重复 response 只接受一次；每 UI id 至多一回写；每 tool 至多一 broker 行；double start 触发 fail+evict 而非“沿用首次 args”；无双 terminal/usage；parse 错误立即 expire/fail/evict |
| T07 同上 | U+2028/2029、CRLF、多字节分块、>4MiB 行、非法 JSON；审批中 10k 普通事件 | LF 分帧正确；非法关键帧 fail/evict；未知合法非关键事件只计数；stdout 回调 O(1)，无 await broker 阻塞 |
| T08 `pi-rpc-capability-probe.test.ts` | 自测逐步成功/缺 ready/无 settled/加载错/超时；binary/package/hook 改变 | 只有全步骤成功才 interactive=true；失败为 false；缓存正确失效；PI_OFFLINE=1、无凭据、无网络，受 doctor 预算限制 |
| T09 `pi-driver.rpc.test.ts` | 缺 ready、sessionFile 不匹配、hook 加载 warning、ungated end(durationMs) | 前两者用户 prompt S=0；无对应允许响应而 durationMs 存在 => failed/ungated/evict；不能只标 completed |
| T10 同上 | 审批中 abort/timeout；prompt 无响应；ignore abort+EOF；confirm 后退出；tool 永不结束；queued 后继续 | settleWithin(配置 grace+测试余量)；B 无 pending；P=false；RPC timeout=timed_out/error，用户 abort=aborted；S 顺序包含 clear_queue→dialog cancel→abort，无 queued 续跑 |
| T11 同上 | prompt 接受后崩溃、stdin EPIPE、process exit | expire waiter；当前 run failed；spawn/prompt 次数不重放；旧 UI id 不写入新 client |
| T12 同上 | 同进程 turn N/N+1 都用 toolCallId=call_1；迟到 settled | 每 turn 新表/parser，第二轮审批正常；旧 settled 不完成 N+1；无跨 run 事件 |
| T13 `driver-run-service.test.ts` | 两 run 同 broker 并发；abort A；不同进程复用 ui-1 | B waiter 保留且完成；A 的取消不写 B；A 的 UI/事件不进入 B；同 UI id 跨 client 不串批 |
| T14 `pi-driver.rpc.test.ts` | 池复用、busy state、配置/只读变化、turn1 timeout、dispose、日志轮转 | busy evict；readOnly 不借 writable；turn2 不受旧计时器；P 最终 false；pid/processRunId 正确、每 run 日志独立、旧 pointer 可读 |
| T15 同上 | hook hash 篡改、workspace 同名 hook、stderr 含 -ne、skills 开关 | 不放宽隔离；argv 始终含 -ne/--no-mcp；-e 是受控副本；显式 skill 保留；无安全技能隔离则不认证 |
| T16 同上 | 自测失败 + 各 trust + writable override | 只读/无工具可 json-legacy；可写默认 spawn/prompt=0；strict 即使 override 仍失败；非 strict override 有诊断且 capabilities=false |
| T17 同上 | 无 session header、length/error/429/aborted、多个 turn_end | native id 来自 get_state；现有错误分类保持；每 run 最多一个 usage 和一个 terminal |
| T18 同上 | allowPaths 越界 + 界内对照；审批已允许 | 越界 failed、界内 completed；pi-agent 以外无额外豁免 |
| T19 同上 | 事件/结果竞态、已知假 token | E 首尾/terminal 唯一且 result 在 drain 后；raw log 不含 daemon/session token；直接 RPC bash 命令从未发送 |
| T20 `pi-rpc-client.test.ts` | `agent_settled.aborted=true`；扩展 error；关键写失败 | 按 timeout/user abort/其他正确归类；均 expire/evict，无 pending、无第二次响应 |
| T21 `driver-run-service.test.ts` + broker | allow_session 命中/miss；过期后迟到；DB closed；跨进程同 id；崩溃后立即 allow_session 且写回失败 | 同 key 第二次无新 DB 行；command/path/session 任一变化重新询问；迟到不 grant 且下次仍问；写回失败定向撤销本次新 grant、旧 grant 不受影响；DB closed 也有界 |
| T22 daemon startup E2E | RPC 审批中 daemon crash/restart | 孤儿被 reconcile；持久 pending 全部 expire；旧 allow_once/allow_session 均不能成功写新进程 |
| T23 shared/API + doctor | executionMode、两个不同 binary probe | schema/toDetail 保留 executionMode；各 binary capabilities 独立；MCP 两项始终 false；共享默认不被全局翻转 |
| T24 `real-cli-smoke.mjs` | 真 CLI + daemon 真实 spawn；最终信封；deny/allow/mixed；Windows/macOS/Linux | 参考版本执行完整 permission loop；cancelled 不执行、allow 执行一次、mixed 第二项执行；未认证 writable 明确 FAIL，不允许以 capability SKIP 掩盖 |

### fake-pi 前置改造

当前 fake-pi 没有 RPC 分支，会把 stdin 当 EOF prompt。必须先实现：`--mode rpc` JSONL 命令流、get_state/prompt/abort、脚本化 emit/waitFor/delay/exit、stdin 日志和仅在 confirmed:true 后增加的执行计数。driver 测试可注入 capability probe，避免 fake 永远走 JSON。fake 只证明 daemon 契约，真实挂起由 T24 证明。

## 15. 实施顺序与完成定义

1. **协议薄客户端 + fake**：T03–T07 先红后绿；保留全部 JSON 测试。
2. **生产 hook + 自测/降级**：T08、T15、T16、T23；writable 默认失败行为必须在 release note 明示。
3. **非池 RPC 审批闭环**：T01、T02、T09–T13、T17–T22；完成后已经可以交付核心审批价值。
4. **热池作为独立增量**：T14；未通过前 `persistentProcess=false`，不得宣称完成池化。
5. **真实 CLI 与跨平台门禁**：T24；随后将 `real-cli-smoke` 的 Pi permission 从静态 SKIP 改为按实际认证结果执行。

完成标准不是“Pi RPC 单轮跑通”，而是：核心审批全绿、无未决 waiter/孤儿进程、可写降级不虚报、T24 通过；若宣称 `persistentProcess=true`，还必须额外通过热池全部测试。未通过的项保持能力 false，不允许用文档承诺替代运行证据。

## 16. 残余风险与明确非目标

- hook 与 Pi 同 OS 用户权限，不是对抗恶意 CLI/恶意 daemon 的安全沙箱；ready/hash/ungated 是防配置和加载错误，不是抵御已控制进程的攻击者。
- `allowPaths` 是事后文件审计，不能回滚网络、进程或工作区外副作用；信任模型仍由启动策略和审批共同承担。
- `allow_session` 写 stdin 成功后若 Pi 随即崩溃，不会回滚该授权；这与“用户已对 live 请求明确授权”的 I7 一致。只有响应交付失败才定向撤销本次新 grant。
- 0.73.1 等旧版本未证明完整 idle/settled 行为，默认不认证可写 RPC；不能用版本号猜测放行。
- 本期不启用 Pi MCP、native steer、自动跨版本兼容或无认证热池。
- 多轮审查和真实协议实验提高设计可信度，但不等于实现、并发回归、跨平台门禁已经通过；后续必须按第 14 节启动新的 coding-run。

## 17. 实现记录（2026-12-12）

本轮在基线 `69f4b45fe8dd83c77cc29460d4be4ade10c6f0fb`（及后续合入 M4 后的 `d2e05bc`）上完成了阶段 1、2、3、4（T14 热进程池）、5 与残余风险 #5（`onBeforeWritableTurn` 排队对齐）及 #1（Pi RPC 热进程池与 `persistentProcess` 能力门控）的全部实施与本机 Windows 真实 Pi 1.9.1 smoke 验证。

### 已验证项
- **实现前阻断项修订**：已在本文件 `§0` 冻结 R1–R6，并同步修正 `docs/design/evidence/pi-rpc-approval-summary.json`（`offline: null`）。
- **残余风险 #5（同 session 排队与写前快照对齐）**：
  - `AgentDriver.supportsSessionSlotAcquired`（`PiDriver` 为 `true`）驱动 `DriverRunService` 在拿到 session 槽位（且上一轮 post-turn audit 与 `onAfterWritableTurn` 完成后）再触发 `onBeforeWritableTurn`；不实现该回调的驱动（Claude/Codex/OpenCode 及无该标志的 mock）保持原有 `startTurn` 前精确单次调用语义。
  - `driver-run-service-pi-rpc.test.ts` 端到端回归验证：同一 session 并发提交两个可写 Pi run 时，Run 2 的 `onBeforeWritableTurn` 严格晚于 Run 1 的 `onAfterWritableTurn`，Run 2 Git 基线已包含 Run 1 的 `r1/one.txt` 且 Run 2 diff 仅包含 `['r2/two.txt']`；非队列 Pi 路径与非 Pi（`codex`）路径均精确调用一次 `onBeforeWritableTurn`。
- **阶段 4 热进程池（T14 / 残余风险 #1）**：
  - 复用 `SessionProcessPool<PiPooledProcess>`，池指纹覆盖 `cert.key`（二进制认证指纹）、hook SHA-256、canonical `cwd` / `sessionPath` / `agentDir`、`sessionId`、关键 env 与配置文件、`model`、`reasoningEffort`、`systemPrompt`、`policyMode`/启动工具集、`readOnly`、`disableAllTools`、`workspaceBound`、`trustMode`、`-nc`/`-na` 与显式 `--skill` 路径；`readOnly` 与 `writable` 绝不互借，任意漂移立即 evict 并重起。
  - 复用前轮转至临时 `pi_probe_*` 日志目录执行 `get_state` 健康检查（要求 `isStreaming === false`、`isCompacting === false`、`pendingMessageCount === 0`、规范化 `sessionFile` 与 `model` 校验通过，受超时约束；不健康/失败/超时立即 evict 并清理临时探针目录）；每轮新建 `PiStreamParser` / 事件队列 / 工具与 UI 表 / abort 状态，按 `runId` 轮转日志并保持旧日志不可变可读，`onProcessSpawned` 保持真实 `processRunId` 并附带 `driverRunId`。
  - 正常 `completed`（含 `agent_settled`）后归还热池并受 idle TTL 约束；任意 `failed`（用户 deny、协议错误、ungated、prompt 拒绝）、`aborted`、`timed_out`、crash/SIGKILL、`persistentSession: false`、`disposeSession`、`disposeAll` 立即 evict 并有界停止进程；`closingBySlot` 串行化关闭与重起避免同 `sessionPath` 竞态。
  - **能力位门控**：仅在 `PiDriver.probe()` 返回的 per-binary 冻结能力对象中，当 `persistentSessionPool === true && cert.certified === true` 时将 `persistentProcess` 置为 `true`（`m5-serve-config.ts` 以 `persistentSessionPool: true` 注册 `PiDriver`）；`DEFAULT_DRIVER_CAPABILITIES.pi.persistentProcess`、`PI_DRIVER_CAPABILITIES.persistentProcess`、未开启池化或未认证实例，以及 MCP 两项能力均保持 `false`。
- **自动化测试结果（最终代码构建后实测）**：
  - 全仓构建 `pnpm -r build` 退出码 0。
  - `@agent-delegate/shared` 套件：`101/101 pass`（29 suites，0 fail）。
  - Pi RPC 与 smoke 8 个测试套件合并运行（`pi-rpc-client.test.ts`、`pi-rpc-capability-probe.test.ts`、`pi-driver.rpc.test.ts` 40/40 含全部 T14 用例、`pi-driver.test.ts`、`pi-abort-race.test.ts`、`driver-run-service-pi-rpc.test.ts` 6/6、`pi-rpc-startup.test.ts` 1/1、`real-cli-smoke.test.ts` 4/4）：`182/182 pass`（34 suites，0 fail，0 skipped）。
  - 完整 `@agent-delegate/daemon` 套件：`971 pass / 0 fail / 2 skipped`（共 973 项，172 suites；2 项 skipped 为 Windows 上预期跳过的 POSIX 专属用例：`F5-F` journal FIFO/symlink 与 `AUD-P2-10`/`AUD-P2-02` POSIX `gh` 脚本）。
- **真实 Pi 1.9.1（本机 Windows x64，Node 24.18.0，隔离 `PI_CODING_AGENT_DIR` + 127.0.0.1 loopback mock provider + `PI_OFFLINE=1`，无真实模型、无外网、无真实凭据）**：
  - `node scripts/real-cli-smoke.mjs --adapter pi --json` 退出码 0（`ok: true`，4 PASS / 0 FAIL / 1 capability SKIP for MCP）：
    - `1.doctor`：PASS（`v1.9.1`, `interactiveApproval: true`, `persistentProcess: true`, `mcpStdio: false`, `mcpStreamableHttp: false`）。
    - `2.stream_thinking`：PASS（`text_deltas=1, thinking=1, turn_completed=true`）。
    - `3.persistent_pool`：PASS（两轮 `readOnly: true` 实际复用同一 OS PID `40216`，日志按轮次轮转，`recalled=true`，`disposeSession` 退出干净）。
    - `4.sandbox_permission`：PASS（`executionMode: "rpc-hook"`，`deny` X=0 failed、`allow` X=1 completed、`mixedSequential` `.git` 硬 deny + 合法 sibling allow）。
    - `5.planner_worktree`：SKIP（无 MCP 能力，按预期跳过）。

### 未验证项与显式保留边界
- **平台边界**：仅在本机 Windows (`win32/x64`) 运行真实 Pi 1.9.1；**macOS 与 Linux 未运行、标为未验证**。
- **版本边界**：仅验证 `@earendil-works/pi-coding-agent` 1.9.1；`@mariozechner/pi-coding-agent` 0.73.1 及其他版本未认证且未跨版本实测。
- **并发弹窗**：仅验证顺序弹窗（`mixed-sequential`），未宣称并发弹窗支持。
- **`feature-council` 门禁状态**：`doctor --mode verify` 通过（exit 0），但 `verify` 在宿主依赖准备阶段被 `feature-council` v3.5.0 自身限制阻断（`pnpm-environment.mjs` 仅支持仅含 `packages:` 列表的 `pnpm-workspace.yaml`，拒绝本仓库的 `onlyBuiltDependencies`/`overrides` 等 pnpm v10 字段）；未绕过该限制，也未将自审计作通过。
