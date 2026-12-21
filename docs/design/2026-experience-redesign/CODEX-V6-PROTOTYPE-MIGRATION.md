# Codex v6 原型迁移记录

## 结论

Presence v6 原型已经作为当前唯一的交互参考保留在 `prototype/`。入口仍然是 `prototype/index.html`，推荐直接预览 `prototype/dist/Agent-Delegate.html`。Agent 输出排版可从 `prototype/dist/Agent-Output.html` 查看。

## 迁移内容

| 内容 | 当前路径 | 说明 |
| --- | --- | --- |
| 收件箱与线程原型 | `prototype/index.html` | 方案 A 双栏队列，离线可打开 |
| Agent 输出示例 | `prototype/dist/Agent-Output.html` | Codex 风格的稀疏阅读布局 |
| 完整单文件原型 | `prototype/dist/Agent-Delegate.html` | 收件箱、线程、圆桌、审阅和设置演示 |
| 原型说明 | `prototype/README.md` | 走查路径、交互边界和视觉基准 |
| 设计系统 | `V6-DESIGN-SYSTEM.md` | 正式前端令牌和组件约束 |
| 功能映射 | `V6-FEATURE-MAPPING.md` | 原有能力到新版入口的映射 |

## 视觉基准

- 收件箱使用方案 A。左侧保持待处理队列，右侧一次只显示一个决策详情。
- Agent 输出使用 810px 阅读宽度、15.5px 正文、1.78 行高和 16px 段落间距。
- 表格不使用外层卡片和竖线，只保留轻量横向分隔线。
- 工具调用、模型、执行位置和权限信息默认收起，正文保持连续阅读。
- 证据台与代码审阅仍保持高信息密度，不能用阅读区的稀疏排版替代。

## 边界

这些 HTML 是离线交互原型，使用演示数据，不调用 Agent、不写入仓库、不执行命令。正式产品必须继续使用 `packages/web` 的真实状态、事件流、权限门禁和审阅逻辑，不得把原型数据复制到生产代码。
