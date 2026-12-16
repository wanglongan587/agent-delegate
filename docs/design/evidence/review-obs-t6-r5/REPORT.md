# 轨道 6 · O4 观察修复微批第五轮独立复核

**结论：PASS OBS-T6。** 前四轮所列阻塞项在本版的检查范围内关闭，未发现新的阻塞项。

## 方式与边界

本端独立审阅第五版报告、PROOF、四轮 FAIL 报告、任务卡、FOLLOWUPS diff、探针及其 diff、静态证据、最终 JSON 和日志；独立执行 10 案例夹具与额外对抗测试。**未重驱真实外部引擎，未运行完整探针**，真实实跑结论仅核对现有交付证据，日志和 JSON 不是彼此独立的运行。未运行完整产品测试、ui-flow、提交或推送。

## 四轮阻塞核验

- 第一轮：按 pending requestId 精确定位 `.perm-surface[data-request-id]` 并复核属性；响应限定对应 POST 路径、200、body 的 requestId、allow_once 和 approved。审批分别记账。C 的无关 200 加目标 500、E 的错误 body 被拒绝。Step 4 以本频道新用户消息、其后首个非终态 run、权限 runId 和最终消息 metadata.runId 正向关联。
- 第二轮：点击前捕获请求序列阈值，响应通过 request 对象映射到序列；G 的同 ID 点击前旧 200 不能掩盖本次 500。Step 3/4 分别创建新 planner 频道并检查零历史；Step 4 还检查无 pending、无已观察活动 WS run 和 composer 空闲。F、I 基线负例零点击，D 不采纳旧 run 诱饵。隔离依赖服务端频道创建及事件归属语义，夹具本身未执行频道创建和 reload。
- 第三轮：新频道隔离处理未观察旧 run；H 的第二个 500 在完成前到达时被动态检测。Step 3 显式要求绑定 run 等于 steer 响应 runId，缺失或不等均记错。
- 第四轮：request 监听按序登记每个目标 resolve；response 的 body 入账后标记 responded，requestfailed 标记 failed。审批按阈值和路径取全部已登记请求，逐序号检查响应，未 settled、缺响应、失败及无效响应均不能通过。空闲后最多给予 5 秒宽限，最终 600ms 沉降后再核验。J 的两个已登记请求中一个 200、另一个延迟 20 秒，结果为 2 请求、1 响应、1 unsettled、resolveBoundOk=false，给出 unsettled 失败。最终汇总亦检查审批有效性。此检查覆盖最终核验时已登记的请求，不声称能预测之后才发起的请求。

此外，日期解析检查有限值及先后；Step 4 基线未就绪不发送消息，composer 可见性异常按 busy 处理。响应 body 读取未完成时请求保持未 settled。时间阈值并不能证明并发同路径请求确由该点击产生，因此采用保守的全量纳入。

## 独立执行与对抗测试

- [旧版红](harness-red.log)：指定 r1，exit 1；[第五版绿](harness-green.log)：exit 0，A–J 十案例断言通过。
- [长期无响应](adversarial-never.test.mjs)：复制夹具将第二请求响应延迟设为 1,000,000,000 fake ms，[日志](adversarial-never.log) exit 0，断言探针失败且请求/响应/未完成数为 2/1/1。
- [请求失败](adversarial-failed.test.mjs)：复制夹具将第二请求置为 failed 并记录错误，[日志](adversarial-failed.log) exit 0，断言探针失败、invalid=1。此模拟直接设置日志状态，事件监听的映射及 failureText 由静态检查验证，并非真实网络 requestfailed 的端到端测试。

## 实跑证据与范围

[核验记录](evidence-check.log)：最终 JSON timestamp `2026-12-16T08:43:55.236Z`、errors=[]，日志 EXIT=0；两个引擎 Step 1–4 的日志对象与 JSON 一致。两者 Step 1 成功、Step 2 abort 200；Step 3 新频道、steer 响应 runId 与绑定 run 相同、完成；Step 4 新频道和基线成立，权限/卡片/body ID 相同，用户消息时间不晚于权限时间，首个 run 与绑定 run 相同，请求/响应为 1/1、unsettled/invalid 为 0，绑定、归属、完成和预期输出为 true，bindingFailure 为 null。Step 3 与 Step 4 频道 ID 各自不同，记录中列出具体值。报告和 FOLLOWUPS 的第五版案例、字段及运行时间口径一致。

分支 `feat/ui-refactor`，HEAD `a05167786e1d682842fa52a385d4b3141b0f1db9`。受保护交付目录复核前后 [82 项 SHA](ui-before.sha256) 与 [复核后](ui-after.sha256) 相同；六套历史证据交付前后清单一致，本端重算 [140 项全部匹配](historical-check.log)。散列只证明所取快照一致。41 项 PROOF 全部存在，唯一空文件是零差异 diff。r1 失败，r2 额度阻塞，r3–r6 的成功被标为旧阶段实跑，未冒充第五版。已跟踪工作树变更仅 FOLLOWUPS 和 REVIEW；另有既存未跟踪 `.scratch/` 与交付目录。产品源码、既有测试、STATE.json 和六套历史证据无已跟踪改动。`git diff --check` exit 0；Git 提示用户级 ignore 文件权限与 REVIEW 换行转换。

## 非阻塞观察、未测项及风险

Step 3 的完成等待期限从 steer 等待和截图之后起算，Step 4 的 180 秒为外层循环期限，内部 API 和等待可能越界，并非严格步骤墙钟上限。未重建或验证 dist 与源码一致，未目视复查截图；opencode 无凭据跳过，macOS F10 未测。旧首跑当时是否实际出现权限卡不能仅凭后续运行确定。响应观察存在终局边界，600ms 后才新发起的请求不在已观察集合；本次对抗覆盖的是终局前已登记请求。

PASS OBS-T6
