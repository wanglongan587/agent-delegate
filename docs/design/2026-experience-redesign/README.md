# Agent Delegate · Presence v6 设计文档与交互原型

> 当前唯一生效的视觉、排版、布局与交互标准为 **Presence v6**。历史阶段草稿（v1–v4）、对抗评审记录、里程碑工作笔记及过程截图证据已清理，完整演进记录保留在 Git 历史中。

## 对照软件时从这里开始

1. 打开[对话原型](prototype/dist/Agent-Delegate.html?proto=0#output)，按[对照检查表](V6-PARITY-CHECKLIST.md) §1 核对版本。当前主干与早期单文件导出有差别。
2. 用[对话页面与交互规范](V6-THREAD-SPEC.md)查正文、气泡、过程和按钮的目标状态。产品扩展和原型示意分别标注。
3. 用[二级工作表面规范](V6-SURFACES-SPEC.md)查左侧导航、收件箱、证据台、圆桌、记忆与规则、设置的尺寸、断点、交互与诚实状态。
4. 用检查表 §3 的相同文本做对照，§4–5 逐项走查，§6 记录实测值。历史验收报告仅对其当时版本有效。
5. 查看[对话界面实测与修复记录](V6-THREAD-ACCEPTANCE.md)与[二级工作表面实测记录](V6-SURFACES-ACCEPTANCE.md)，按修改前后截图、测量值和独立桌面运行结果复核。

## 目录

| 路径 | 内容 |
| :-- | :-- |
| [V6-DESIGN-SYSTEM.md](V6-DESIGN-SYSTEM.md) | Presence v6 设计系统（视觉 token、排版、布局、动效纪律与响应式断点） |
| [V6-THREAD-SPEC.md](V6-THREAD-SPEC.md) | T1–T6 对话布局、排版、思考与工具、交互、输入和交付 |
| [V6-SURFACES-SPEC.md](V6-SURFACES-SPEC.md) | N1–N8 左侧导航、收件箱、证据台、圆桌、记忆与规则、设置的页面与交互规范 |
| [V6-PARITY-CHECKLIST.md](V6-PARITY-CHECKLIST.md) | 版本对照、首轮差异、复测样例、跨页面走查和记录模板 |
| [V6-THREAD-ACCEPTANCE.md](V6-THREAD-ACCEPTANCE.md) | 对话界面首轮实测、修改前后截图与剩余差异 |
| [V6-SURFACES-ACCEPTANCE.md](V6-SURFACES-ACCEPTANCE.md) | 六个二级工作表面第二轮实测、修改前后截图、交互断言与保留差异 |
| [V6-FEATURE-MAPPING.md](V6-FEATURE-MAPPING.md) | 原有业务能力与 Presence v6 前端入口/组件映射清单 |
| `evidence/thread-parity/`、`evidence/surfaces-parity/` | 两轮实测的截图、测量值与交互记录 |
| `M5-MOBILE-SECURITY-REVIEW.md` | 移动端最小面（本地 HTTPS + 一次性配对码 + 短时效 token）安全威胁模型与验证记录 |
| `prototype/` | 当前主原型 v6「在场（Presence）」（双击 `prototype/index.html` 离线即用，详见 `prototype/README.md`；`prototype/dist/` 为独立单文件导出） |

## 一句话设计命题

> **「活儿都在场，只有需要你的时候才叫你。」**

设计语言名：**在场（Presence）**。核心符号是一个 8px 的在场标记，三种状态：在跑（脉冲）、完成（灰点）、**需要你（琥珀缺口，唯一允许打断你）**。
