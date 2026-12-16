# 轨道 6 · O4 观察修复微批第四轮独立复核

**结论：FAIL OBS-T6。** 同一次审批产生的第二个 resolve 请求已经发出但尚未响应时，探针可在首个 200 后报告全部成功；第三轮要求检查本次相关请求及失败/无响应的阻塞尚未完全关闭。

## 方式与边界

独立审阅第四版 REPORT、38 项 PROOF、三轮 FAIL、任务卡和 FOLLOWUPS diff、探针 Step 3/4、diff、静态证据、最终 JSON 与日志。独立执行原夹具：r1 旧版 exit 1，最终版 exit 0，A–I 九案例断言通过，见 [红日志](harness-red.log) 和 [绿日志](harness-green.log)。额外复制夹具建模在途重复请求，未修改交付目录。**未重驱真实外部引擎，未运行完整探针**；真实实跑只核对既有证据，未运行完整测试或 ui-flow，未提交和推送。

## 阻塞项：已发出的重复 resolve 可以没有响应仍通过

探针的 request 监听为每个请求分配序号并记录 `resolveRequestLog`，但 `evaluateApproval` 仅扫描已经进入 `networkEvents` 的响应，只要求至少一条响应且已收到的全部有效；既不将同路径、阈值之后的请求序号与响应逐一对账，也不处理 requestfailed。主循环可以在首个 200、回复及空闲出现时结束；固定 600ms 后仍没有第二个响应就判 `resolveBoundOk:true`。`res.json()` 也会推迟响应入账。这不是要求等待未来可能新发出的任意请求：这里第二个请求在点击时已登记，终局仍在途。

[对抗夹具](adversarial-inflight.test.mjs) 基于原 H，只把第二个请求的 500 延迟从模拟 1,200ms 改为 20,000ms；两个请求都在同一次点击时登记，首个 200 后模拟 6,000–6,500ms 已完成并回复。探针在第二个响应到达前报告 `failed:false`、`resolveResponseCount:1`、`resolveBoundOk:true`、`completedWithinDeadline:true`、`bindingFailure:null`；要求失败的断言 exit 1，见 [日志](adversarial-inflight.log)。该夹具模拟竞态，不证明真实实跑发生重复请求。应明确点击后需覆盖的请求集合，逐个等待响应或请求失败并在有界期限内失败关闭；不能仅用固定沉降时间和已到响应数量证明全量。原 H 的第二个 500 在回合完成前到达，确已被拦截，但不覆盖本负例。

## 前三轮阻塞逐项核验

- 卡片与请求/响应：按 pending requestId 找 `.perm-surface` 并复核属性；确切 path、HTTP 状态和 body 决策均校验。C 无关 200 加目标 500、E 错 body 均失败。请求序号阈值排除点击前同 ID 旧 200，G 通过负例断言；阈值仍只能证明时序，并不能区分点击同时发生的其他同 ID 请求。审批闭环因上述在途请求问题仍未完全关闭。
- 旧 pending/旧 run：Step 3 和 Step 4 分别 POST 创建新 planner 频道、reload 并选择对应标题；Step 3 检查零历史消息；Step 4 同时检查零历史消息、无当前频道 pending、composer 空闲及已观察 WS 非终态 run。F 预存 pending 和 I 非零历史均失败零点击；D 其他 run 诱饵不被采纳。相较第三轮同频道未观察旧 run，可在创建新频道及频道 ID 隔离成立的前提下排除该旧频道 run；这依赖实际频道创建与服务端事件归属语义，夹具从 Step 4 基线开始，未模拟创建及 reload，不是端到端证明。
- 回复正向归属：Step 3/4 均以当前频道用户消息之后首个非终态 run 和新 agent 消息 `metadata.runId` 关联；Step 4 权限需同 run 且创建时间不早于用户消息，最终内容含 123456；Step 3 另要求该 run 等于 steer 响应 runId，代码对缺失或不相等记错。第三轮 steer 一致性遗漏已关闭。Step 3 的 120 秒从 steer 等待及截图后开始，Step 4 的 180 秒为外层循环期限，均非整个步骤的严格墙钟上限。
- 重复响应：H 中完成前到达的重复 500 被动态扫描发现；最终复核只覆盖届时已入账的响应，已登记未完成请求仍可漏掉，见阻塞项。

## 最终实跑证据核验

[核验记录](evidence-check.log) 显示 JSON timestamp 为 2026-12-16T08:25:02.791Z、errors 为 []，日志 `EXIT=0`，两个引擎各 Step 1–4 对象与 JSON 相等。Step 1 成功；Step 2 两者 abort 200 且清除 1 项；Step 3 两者新频道标志、native 200、steer 响应与绑定 run 一致、完成均成立；Step 4 两者卡片、权限与 resolve body ID 一致，首个 run 等于绑定 run，approvalCount/resolveResponseCount 均为 1，卡片匹配、审批绑定、run 归属、完成和预期输出均 true，bindingFailure 为 null。日志与 JSON 同源，不是独立复跑。JSON 不记录 Step 4 用户消息 createdAt 或频道 ID，无法仅由输出独立比较两个时间或核对 Step 4 频道 ID；代码包含该时间比较，且无效日期字符串会产生 NaN 而绕过比较。不能凭这些实跑结果排除本轮对抗竞态。

## 范围、指纹与归档

分支 `feat/ui-refactor`，HEAD `a05167786e1d682842fa52a385d4b3141b0f1db9`。本端检查受保护产品源码、既有测试、STATE.json 和六套历史目录无工作树改动；既有 `.scratch/` 未跟踪。ui-obs-t6 复核前后 70 个文件 [SHA 清单](ui-before.sha256) 与 [复核后清单](ui-after.sha256) 相同；六套历史证据交付前后 SHA 清单相同，本端重算 140 项全部匹配。38 项 PROOF 全存在，唯一空文件为零差异 diff。r1 失败、r2 额度阻塞；r3/r4/r5 的成功均在报告中明确为历史版本实跑，未冒充第四版最终成功。FOLLOWUPS 已同步第四版新频道、九案例和最终实跑口径。`git diff --check` exit 0，Git 提示用户级 ignore 权限和 REVIEW 换行转换；散列只能证明所取快照一致。

## 非阻塞观察与未测项

Step 4 基线失败后仍发送文本，但不进入审批循环；composer 可见性异常按空闲处理，日期解析未验证有效性。未重建或验证 dist 与源码一致，未目视复核截图；opencode 无凭据跳过，macOS F10 未测。旧首跑是否真的出现权限卡无法仅由后续实跑证实。

FAIL OBS-T6
