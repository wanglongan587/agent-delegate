# 三批次接续依据 · 2026-12-13

当前为 A 批。由旧的 1B-1 交付接续，先做 1B-2。起点登记不代表 A 批通过。当前进度以后看 [CHECKPOINT.md](CHECKPOINT.md)。

- 工作树基于 `10f4f32`，含未提交和未跟踪的首版原语。原始问题见 [1A](../evidence/step1-review/REPORT.md)。[1B-1 报告](../evidence/ui-1b-1/REPORT.md)和[历史断点](../evidence/ui-1b-1/CHECKPOINT.md)中 ComposerShell 与测试的旧哈希与当前工作树不同。以[稍后生成的探针](../evidence/ui-1b-1/after-probe.json)为准。探针给出的五个文件校验前缀与现有文件一致，分别为 DA0316E44595、D23E9F27ECA7、B63A2B017CE6、C4E0302B1106、F97D2647D9F9。
- Codex 重新执行 Web typecheck 和 test，通过 65 套、245 项，无失败、跳过或取消。对照探针的明暗主题 A3/A4 调用计数、Esc 焦点归还、发送到停止的宽高变化和窄窗数据。此处复用了已有浏览器记录，未重跑浏览器。
- 真实输入法、200% 缩放、主应用兼容及嵌套浮层实机检查留给 1C。业务输入框接入归 2B-1。A 批审核仍须检查当前实现与回归风险。
- 不改写原报告。状态中的 base 保存任务开始时相对 HEAD 的工作树指纹，供检测增量使用。一次性 init 已完成，恢复时请运行 status。
