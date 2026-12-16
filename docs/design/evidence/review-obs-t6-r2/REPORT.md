# 轨道 6 · O4 观察修复微批第二轮独立复核

**结论：FAIL OBS-T6。** 首轮审批跨请求误绿已针对所述场景修补；本轮新构造的旧 run 待审批场景仍可让 Step 4 误绿，首轮关于本轮 run 正向归属的阻塞项未关闭。

## 方式和边界

本端独立阅读任务卡、首轮 FAIL、补救报告及其 PROOF、探针、diff、静态证据、夹具、结果与日志，执行两次原始确定性夹具并在本目录扩充旧 run 对抗案例；检查 Git 范围、证据清单与 SHA-256。**未重驱真实外部引擎，未运行完整探针**，最终实跑仅按交付证据审阅；夹具使用模拟 API、DOM、WS 与加速时钟，不证明真实竞态发生。未运行 ui-flow、完整测试套件、提交或推送。

## 阻塞项：旧 run 可被误认成本轮

探针 `:447–451` 接受频道内任何 pending 请求，`:472–476` 把第一个请求的 runId 直接定为 `boundRunId`；`:524–535` 只要求 Step 4 开始后收到该频道、该 run 的**任意** `run.*` 事件，`:536–555` 再检查该 run 在新用户消息之后有 agent 回复。事件发生在本轮开始后并不能证明 run 是本轮用户消息启动的：旧 run 的事件、权限请求和回复都可能迟到。Step 3 的 `:362–403` 只要求基线后的任意 agent 消息与 UI 空闲，不校验该消息归属于 Step 3 run，也不证明所有先前 run 均已终结；`.isVisible().catch(() => false)` 的异常还会被当作空闲。Step 3 超时现在会调用 `fail` 并使整体结果有错误，虽然代码仍继续执行 Step 4；这改善超时误绿，但不能排除前述旧 run 泄漏。

本端 [对抗夹具](adversarial-old-run.test.mjs) 在 Step 4 输入前准备旧 `run_old` 的待审批 `perm_old`（其初始 WS 事件也先于 Step 4 基线）；Step 4 后该旧 run 再发运行事件和 `OLD_RUN_OUTPUT_123456`，没有创建本轮 run。结果见 [日志](adversarial-old-run.log)：探针实际 `failed:false`、`runAttributionOk:true`、`completedWithinDeadline:true`、`bindingFailure:null`，并接受旧回复；断言必须失败，Node exit 1。这是确定性模型中的可复现误绿，并非断言真实实跑发生该事件。原 D 案例只覆盖旧回复的 runId **不同于**权限 runId，未覆盖旧 run 自己的权限与回复一起迟到。需要建立 Step 4 用户消息到实际启动 run 的可验证因果关联，并覆盖既有 pending / 旧 run 迟到事件及 Step 3 慢旧回合；仅在事件窗口内观察到相同 runId 不足以证明归属。

## 首轮阻塞项逐项核验

1. **审批绑定：针对首轮跨请求和错误 body 的缺口已修补，但响应时间关联仍有缺口。** `:453–470` 按 requestId 定位卡片并复核属性；`:483–507` 按精确 POST 路径、200、requestId、allow_once、approved 检查并记录每个已处理请求，失败设置 bindingFailure。原 C 案例无关 200 加目标 500 正确失败，E 案例 200 错 body 正确失败；无匹配响应超时也会失败，重复 pending 经 handled 集去重。**但**响应搜索使用整个 `netBeforeS4` 切片，未记录本次点击前的事件基线，且 `find(isBoundApproved)` 优先于失败事件（`:495–499`）；若同一 requestId 在点击前已有合格 200 而点击产生失败，旧 200 仍可被选中，不能证明响应属于该次点击。需增加同 ID 前置 200 / 后续失败对抗例并绑定实际点击产生的响应；此为代码路径推断，非实跑事实，且构成独立阻塞。
2. **run 与回复：未关闭。** 回复确实必须匹配所选 pending 的 runId，WS 缺失会阻止完成；但所选 run 不一定由当前 Step 4 用户消息产生，见上方实证。Step 3 增加 120 秒等待和失败记录，但基线消息仍不绑定 Step 3 run。

## 复跑、材料与范围

- [红日志](harness-red.log)：旧 r1 exit 1，A 断言失败；[绿日志](harness-green.log)：补救探针 exit 0，A–E 按预期。夹具只执行 Step 4 代码块，不测试 Step 3。
- 实跑 JSON 和日志两引擎各 Step 1–4 对象逐项一致，`errors:[]`，日志 `EXIT=0`，JSON `meta.timestamp=2026-12-16T07:37:37.100Z`；日志本身不含独立时间戳。双引擎的 `boundPermissionId=boundCardRequestId=resolveBody.requestId`，分别为 `perm_08836cfad66f547bca73b8ee`、`perm_c9406f7b688a39aadc55688f`；`allow_once/approved`、卡片匹配、响应绑定、runAttribution、完成及输出字段均为真，approvalCount 1，bindingFailure null。日志与 JSON 出自同一探针，不能独立证明本轮因果关联。
- 35 项 PROOF 均存在，唯一空文件是表示零差异的 SHA diff，合理。[核验记录](evidence-check.log) 显示历史证据前后清单相同，140 项当前重算均匹配；本轮对 `ui-obs-t6/` 46 个文件的 [前](ui-obs-t6-before.sha256)、[后](ui-obs-t6-after.sha256) 哈希完全一致。清单不能证明历史运行期间没有暂时改写。
- HEAD `a05167786e1d682842fa52a385d4b3141b0f1db9`，分支 `feat/ui-refactor`。受保护产品源码、既有测试、STATE 和六套历史证据 status 无改动；`git diff --check HEAD` exit 0，Git 有用户级 ignore 权限提示和 REVIEW 换行提示。r1 两错误，r2 额度阻塞两错误；r3 双引擎成功是首轮复核前的旧关联探针，不等同补救版。原始归档及首轮报告保留。

## 非阻塞观察与剩余风险

FOLLOWUPS 轨道 6 仍描述未知 run 排除法、两案例、14:59 的 r3 实跑为最终结果，与补救版 REPORT 的五案例及 15:37 最终运行不一致；本轮按用户写入边界不修改该文件。外层 180 秒不是包含所有内部等待的硬截止；opencode 无凭据跳过，macOS F10 未测。未重建 dist、验证其与源码一致，也未独立实跑 CLI 或浏览器。旧首跑是否曾出现权限卡无法仅凭后来运行证实。

FAIL OBS-T6
