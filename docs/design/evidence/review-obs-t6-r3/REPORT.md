# 轨道 6 · O4 观察修复微批第三轮独立复核

**结论：FAIL OBS-T6。** 第二轮所举的预存 pending 和点击前同 ID 旧 200 场景已被针对性拦截，但旧 run 正向归属仍未得到证明；重复 resolve 的延迟失败也可以被漏掉。两项均有本端确定性对抗复现，不能据此认定真实实跑发生过这些竞态。

## 方式与边界

独立阅读第三版报告、PROOF、任务卡、两轮 FAIL、探针 Step 3/4、diff、静态证据、夹具及最终 JSON/日志；复跑原始七案例，另在本目录复制夹具构造两个对抗案例。夹具抽取实际 Step 4 源码，模拟 API、WS、DOM 和加速时钟，不能证明真实运行发生相同事件。**未重驱真实外部引擎，未运行完整探针**；未运行完整测试套件、ui-flow、提交或推送。实跑结论仅按交付证据审阅。

## 阻塞项

1. **旧 run 的迟到事件仍可冒充由 Step 4 启动的 run，Step 3 同样缺少充分因果绑定。** 探针 491–511 行的基线只从本页面已收到、带 status 的 WS 事件推断活动 run，并非服务端完整 run 快照；频道没有 pending、composer 看似空闲、旧 run 尚未被 WS 观察时门禁会通过。542–569 行把用户消息之后第一个非终态 run 事件当作本轮 run，但事件先后并不证明创建因果；许可创建时间也只证明许可创建时间，不证明 run 的创建时间。本端 [对抗夹具](adversarial-old-late.test.mjs) 建模该未观察到的旧 run 在新消息后才发 running、创建新 pending 和旧 run 回复；[日志](adversarial-old-late.log) 显示 step4BaselineReady、runAttributionOk 均为 true，boundFirstRunAfterMsg 和 boundRunId 均为 run_old，failed 为 false 并接受 OLD_RUN_OUTPUT_123456，要求失败的断言 exit 1。前提是旧 run 存在但门禁观察不到；这是模型化竞态，非真实运行事实。Step 3 在 415–449 行亦用消息后的首个 run 事件归属，未校验其等于 steer 响应的 runId，也没有完整 run 基线；所以第二轮 Step 3 归属问题只能说有改善，不能判定关闭。需要可靠的消息到 run 因果标识，或有证据支撑的完整隔离和相应负例。
2. **本次点击后多次 resolve 不保证全部检查。** 622–657 行在第一个响应进入 networkEvents 后立即退出等待并冻结 approvals，之后到达的同 ID 失败响应不再复核；response 监听先等待 JSON，故完成顺序也可不同于请求顺序。[对抗夹具](adversarial-duplicate.test.mjs) 模拟一次点击发两个同路径请求，第一个 200 approved、第二个延迟 500，最终完成前两个响应均已出现；[日志](adversarial-duplicate.log) 显示 failed 为 false、resolveBoundOk 为 true，而断言必须失败 exit 1。该负例验证声明的「本次点击产生的全部响应均须批准」并不成立，不断言真实 UI 通常会发出重复请求。应界定并可靠关联请求集合，完成前检查所有相关请求及失败/无响应。

## 前两轮阻塞逐项核验

- 首轮卡片和审批跨请求：代码按 pending 的 requestId 定位卡片、复核属性；响应检查 POST 精确路径、200、requestId、allow_once、approved。原 C（无关 200 + 目标 500）和 E（200 错 body）均正确失败。多响应迟到缺口见阻塞 2，因而完整审批闭环仍未关闭。
- 第二轮点击前同 ID 旧响应：request 监听器为请求分配序号，response 记录序号；点击前捕获长度，G 旧 200 seq 0 + 本次 500 seq 1 正确失败。时间阈值只证明请求发生在捕获之后，不能单凭此证明就是点击产生；并发同 ID 请求仍有归属歧义。
- 首轮和第二轮本轮 run：消息 id 基线、WS 用户消息、首个后续 run、许可时间、回复 metadata.runId 与空闲均纳入检查；F 的预存 pending 被门禁拒绝、零点击，D 的不同 run 诱饵不被接受。旧 run 未被门禁观察而稍后出现仍可冒充，见阻塞 1。Step 3 现在等待同所选 run 的新回复和空闲，120 秒未完成会记错，但其选择 run 的依据仍是时序，且代码未把 steerBody.runId 一致性作为通过条件。
- [红日志](harness-red.log) 旧 r1 exit 1；[绿日志](harness-green.log) 最终探针 exit 0，A–G 各自断言均通过。F 的门禁失败后代码仍会发送 Step 4 文本，只是不进入主循环和不点卡片；不应表述成发送前就中止。

## 最终实跑证据

最终 JSON 时间为 2026-12-16T07:57:58.009Z、errors 空；日志明确 EXIT=0。两引擎 Step 1–4 日志对象与 JSON 逐项相等；Step 1 成功、Step 2 abort 200 且清队列、Step 3 native 200 且 step3BoundRunId 等于 steerBody.runId；Step 4 两者均卡片、pending 和 response 的 ID 一致，boundFirstRunAfterMsg 等于 boundRunId，approvalCount 1，resolve body 为 allow_once/approved；cardRequestMatch、resolveBoundOk、runAttributionOk、completedWithinDeadline、containsExpectedOutput 均 true，bindingFailure null。此处日志和 JSON 同源于探针，不能独立证明因果或排除上列模型竞态。

## 范围、指纹与归档

分支 feat/ui-refactor，HEAD a05167786e1d682842fa52a385d4b3141b0f1db9；受保护产品源码、既有测试、STATE.json 和六套历史证据目录 Git status 无改动，既有 .scratch/ 未跟踪。复核前后 ui-obs-t6 目录 58 个文件 [SHA 清单](ui-before.sha256) 与 [复核后清单](ui-after.sha256) 一致。交付的六套历史证据前后 SHA 清单相同，本端重算 140 项全部匹配；清单不能证明历史时段未暂时改写。35 个 PROOF 全存在，唯一空文件为表示零差异的 diff，详见 [核验记录](evidence-check.log)。git diff --check HEAD exit 0；Git 提示用户级 ignore 文件权限和 REVIEW 换行提示。r1 有两条错误，r2 为额度阻塞且有两条错误；r3/r4 的成功是对应旧版本实跑，报告已标明阶段，并非本版最终运行。

## 非阻塞观察与未测项

FOLLOWUPS 仍引用两案例及 14:59–15:02 的旧阶段为最终口径，与第三版报告、七案例和 15:57 最终实跑不一致；本端按写入范围未改。Step 4 的 180 秒仅为外层循环期限，内部等待及 API 调用可能越界；空闲检查的 isVisible 异常被当作 false，时间解析无效值亦未拒绝。opencode 无凭据跳过，macOS F10 未测；未重建或校验 dist 与源码一致性，未目视复查截图。旧首跑是否实际出现权限卡无法仅由后来实跑确定。

FAIL OBS-T6
