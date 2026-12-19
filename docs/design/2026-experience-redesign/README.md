# Agent Delegate · Presence v6 设计文档与交互原型

> 当前唯一生效的视觉、排版、布局与交互标准为 **Presence v6**。历史阶段草稿（v1–v4）、对抗评审记录、里程碑工作笔记及过程截图证据已清理，完整演进记录保留在 Git 历史中。

## 目录

| 路径 | 内容 |
| :-- | :-- |
| `V6-DESIGN-SYSTEM.md` | Presence v6 设计系统（视觉 token、排版、布局、动效纪律与响应式断点） |
| `V6-FEATURE-MAPPING.md` | 原有业务能力与 Presence v6 前端入口/组件映射清单 |
| `M5-MOBILE-SECURITY-REVIEW.md` | 移动端最小面（本地 HTTPS + 一次性配对码 + 短时效 token）安全威胁模型与验证记录 |
| `prototype/` | 当前主原型 v6「在场（Presence）」（双击 `prototype/index.html` 离线即用，详见 `prototype/README.md`；`prototype/dist/` 为独立单文件导出） |

## 一句话设计命题

> **「活儿都在场，只有需要你的时候才叫你。」**

设计语言名：**在场（Presence）**。核心符号是一个 8px 的在场标记，三种状态：在跑（脉冲）、完成（灰点）、**需要你（琥珀缺口，唯一允许打断你）**。
