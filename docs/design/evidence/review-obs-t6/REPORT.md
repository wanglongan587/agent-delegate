# 轨道 6 · O4 观察修复微批独立复核

**结论：FAIL OBS-T6。** 修正版的真实运行材料和红绿夹具支持 O4 的主要调查方向，但 Step 4 的审批关联与成功门槛仍有可构造的假阳性，交付报告称等待对应请求的 `/resolve` 与代码不符；因此本次不确认 O4 验收关闭。

## 复核方式与边界

审核端可执行命令，独立运行了 `node docs/design/evidence/ui-obs-t6/o4-step4-wait.test.mjs r1/probe-f11-ui-real-engines.mjs` 与同一命令的 `probe-f11-ui-real-engines.mjs` 版本，日志仅写入本目录。另以 `git status --short --untracked-files=all`、`git diff --check HEAD`、`git diff`、`rg`、Node SHA-256 和 JSON 解析核对源代码、台账和证据，目视双引擎权限卡截图。**审核端未重驱真实引擎、未重跑完整探针**；不据此宣称独立重现实跑。审阅任务卡、交付报告、轨道 5 格式、静态证据、探针 diff、旧/新 JSON、最终日志与归档的关键失败字段。

## 阻塞项

1. **请求、卡片、响应与最终回复未可靠绑定，成功门槛可能误绿。** `probe-f11-ui-real-engines.mjs:424-456` 只筛频道 pending，然后选全页面第一张 `.perm-surface`，不核验其 requestId 与 `nextRequest` 对应；等待指定 ID 的事件仅以 `break` 退出，超时没有失败或保存匹配结果。更关键的是 `:496-497` 随后从 Step 4 开始以来的**所有** `/resolve` 中选任意一个 HTTP 200，`:535` 只检查状态码，没有校验它属于点击的请求、body 的 requestId、`decision: allow_once` 或 `status: approved`。若一个其他请求返回 200，而目标请求失败或超时，另有符合条件的消息包含 `123456`，就可能输出 PASS。交付报告声称「等对应 `/resolve` 响应事件记录」超出代码保证。建议使卡片、pending ID、实际响应 ID 和批准内容一一绑定并作为失败门槛，增加多请求/错误响应/无匹配响应的对抗夹具；审查补救后所需证据。现有两夹具均为单请求正常批准或无请求，不覆盖此风险。此为代码路径分析，未声称此次真实运行发生了该情形。
2. **消息关联仍是排除法而非本轮 run 的正向归属。** `:394-405, :475-486, :509-519` 使用 Step 4 前已观察到的 runId 集合；此前已启动但尚未进入消息或 steer/abort 响应的旧 run，不一定被收集。它在新 user 消息之后才写入的 agent 消息可被当成本轮；`123456` 还出现在用户提示中，文本包含并不能单独证明命令执行。等待 Step 3 最多 60 秒后无论是否仍忙都会继续，增大慢旧 run 场景的可能性。应建立本轮实际 runId 与回复/权限的正向关联，或明确证明隔离前提并对竞态做负例。已交付截图和日志为本次观察提供支持，但不消除探针的通用误判路径。

## 范围与指纹

- 分支 `feat/ui-refactor`，HEAD `a05167786e1d682842fa52a385d4b3141b0f1db9`。审核前 tracked diff 仅 FOLLOWUPS 新增 10 行；任务卡与 `ui-obs-t6/` 未跟踪。`.scratch/` 另有大量既有未跟踪过程文件，不能由此证明它们何时生成；未将其纳入本批交付。受保护的产品源码、既有测试、STATE 和六套旧目录的 status/diff 均为空；`git diff --check HEAD` exit 0。Git 对用户级 ignore 文件提示权限不足。
- 前后清单逐字节相同，共 140 项；本端逐项重算当前 SHA-256，0 项不符。`o4-protected-evidence-sha256.diff` 为 0 字节，符合零差异语义。
- 34 条 PROOF 全存在；33 项非空，唯一空项是上述空 diff。故严格「全部非空」检查不满足，但该空文件恰是零差异的合理表示，不单独列为阻塞。历史清单并非可信时间戳，不能单凭它证明运行期间从未发生暂时改写。

## 独立核验与逐项关闭

- **选择器与首跑痕迹：已核实。** 旧探针 398/420 行为 `.inline-approval-card`，`packages/web/src` 0 命中；真实组件 `CenterEditorialStream.tsx:2682` 与 `workbench.css:1645` 使用 `.perm-surface`。旧 JSON 双引擎 Step 4 均 false、null，errors 两项。r1 归档 claude 为 false 却 resolve 200、读取旧教程；codex 为 false/null、读取 `F11_STEP1_OK`。这有力支持探针缺陷，不能反向直接证明旧首跑当时实际上出现了权限卡，旧首跑的具体运行时序不能仅由后来复跑确定。
- **频道/信任：静态口径核实。** `plan-service.ts:2146-2208` 的 defaultRoleId 与 plannerAgentId 分支在具备 delegate/MCP 条件时都 enqueueWakeup；`dag-orchestrator.ts:2999` 选择 agent，`:2907` 规划运行非只读且 workspaceBound 时工具未禁用；`driver-run-service.ts:744-745` 的优先级是请求、agent、workspace。两探针 strict agent 配置支持两路相同信任档位；所谓「直连」配置并不必然意味着执行 direct specialist 分支。此次结论限于该配置，不推广到任意频道。
- **真实实跑证据：已核对但审核端未重驱。** 最终 JSON 的 errors 为空，日志明确 `EXIT=0`。两引擎 Step 1–4 四组 JSON 对象与日志逐项相等；Step 4 均卡片 true、200、完成 true、含预期输出，body 为 allow_once/approved。requestId 分别 `perm_e99bf4361d206e35df6f31f4`、`perm_24100fbd68083718a32d3b44`，日志与 JSON 一致；meta 时间 `2026-12-16T06:59:30.906Z` 与报告一致，日志本身未提供逐事件时间戳。两张权限卡截图均显示目标命令与三个按钮。Claude 截图请求方显示真实 claude-code，JSON 片段却显示未提供/工作区默认；代码先抓文本后延迟截图，可能是异步更新，但无法仅凭现有材料确定，不能称逐字一致。
- **夹具：已独立复跑。** [红日志](harness-red.log) exit 1，场景 A false、resolve 200、点击一次；[绿日志](harness-green.log) exit 0，A 通过且点击一次，B 正确失败、零点击、无 resolve。它使用模拟边界与加速时钟，不证明真实 daemon/UI 竞态及上述跨请求负例。PowerShell 对红例 stderr 添加了包装信息，不改变 Node 断言结果。
- **等待机制：部分成立。** pending 轮询、单请求 handled 集、可见时截图、消息基线与 knownRunIds 均存在；180 秒只限制外层循环，内部 10 秒等待、点击和 API await 可越过该时限，并非硬性截止。剩余正确性问题见阻塞项。

## 非阻塞观察与未测项

`opencode` 无凭据被跳过，因此报告「不再存在未测项」须结合其括号限定阅读；macOS F10 仍开放。`r2-quota-blocked/` 保留额度失败而未冒充成功。交付方声明使用既有 daemon/web dist，本端没有重建或检验 dist 与源码的逐字节对应关系。证据日志与 JSON 相互一致，但主要由同一探针生成，并非互相独立的运行记录；截图不含 requestId，无法补足响应关联缺口。未运行完整测试套件、真实 CLI、浏览器探针或 ui-flow，未修改交付目录、旧证据、产品代码、STATE、任务卡与台账。

FAIL OBS-T6
