# Step 2B-1 交付报告 · 输入、草稿和运行控制

**结论**：已完成 2B-1 输入与运行控制改造。`UnifiedComposer` 正式接入 Step 1 原子原语 `ComposerShell`、`Popover` 与 `PillSelect`，空态示例按已确认 2A-0 停靠在输入区正上方且点击仅填草稿不覆盖已有内容；常驻交互目标严格收敛至 ≤ 4 个（角色与模型、推理强度或群聊点名、运行操作、固定主按钮 发送/停止），支持纯鼠标排队与插话、带队列数量的停止确认（取消零副作用），并实现按会话草稿版本与并发提交隔离。Web 类型检查与全量测试（**69 Suites / 272 Tests 全过**）及隔离 Wave2 Daemon + Headless Chromium 实机几何与交互验证均通过。

---

## 一、入口迁移与动作矩阵（契约 3.7）

| 场景 / 旧入口 | 2B-1 新入口与实现 | 调用与参数 | 成功 / 失败与返回 |
| --- | --- | --- | --- |
| 空会话示例（原顶部引导） | `EmptyThreadStarter` 停靠于输入区正上方（`.stream-inner--empty` + `.empty-composer-state--docked`），两条轻文本按钮 | 点击仅写入草稿并聚焦 `#composer-input`；草稿非空时拒绝覆盖并提示「草稿已有内容，未覆盖示例」 | 绝不自动发送；发完首条后示例退出、输入区底部坐标保持 `884px`（`Δ0px`） |
| 角色、引擎、模型与推理强度 / 群聊点名 | 槽位 1：角色与模型（`.composer-role-trigger` 打开扁平菜单）；槽位 2：单聊 `PillSelect`「推理强度」或群聊 `PillSelect`「点名成员」 | `updateChannel({ defaultRoleId, plannerAgentId, sessionAdapterOverride, sessionModelOverride, sessionEffortOverride })`；群聊点名写入 `@成员名 ` 或 `@所有人 ` | 长角色名省略并保留 `title` 全称；窄容器（`<=520px`）优先收起模型后缀 |
| 空闲发送 / 换行 / 组字 / 补全 | `Enter` 或 `Mod+Enter` 发送、`Shift+Enter` 换行；`isComposing / keyCode=229` 优先让给输入法；`@`/`/` 补全先消费 `ArrowUp/Down/Enter/Tab/Esc` | `sendMessage(channelId, { content, senderType: 'user', mentionedAgentIds, mentionedSkillIds })` | 补全回写保留前后草稿不顺带发送；失败或断线保留草稿与 `@`/`/` 引用并允许重试 |
| 运行中排队与插话（原动态插入「排队」钮导致跳动） | 槽位 3：`#btn-composer-run-actions`（`运行操作` `Popover`）内置纯鼠标可点「排队」(`Enter`) 与「插话」(`Ctrl+Enter`/`⌘Enter`)；槽位 4：固定宽度 `76px` 主按钮 `停止` | `queueChannelMessage` 带 `mentionedAgentIds`、`mentionedSkillIds`、`roleId`、`modelOverride`、`effortOverride`；`steerChannel` 遇 `res.mode === 'abort_resume'` 如实提示「已中止原回合并续跑」 | 无草稿时菜单项禁用并给出原因；首字与 `发送→停止` 切换按钮宽 `76px`、底栏高 `28px` 全程 `Δ0px` |
| 停止运行（原点击直接清队列无确认） | 点击 `停止`：当 `queuedCount > 0` 或队列数未知时弹出 `Modal`「确认停止当前运行」（默认聚焦 `取消`，确认钮明确写「停止并清空 N 条待发消息」） | 取消零副作用（0 次 `/abort`）；确认后调用 `abortChannel(channelId)` | 停止失败保留运行状态并展示可重试提示；0 排队时直接停止无多余摩擦 |
| 双击防重、并发草稿版本与跨会话隔离 | `CenterEditorialStream` 按 `channelId` 维护 `inFlightSubmissionByChannelRef`、`draftVersionByChannelRef`、`submittingByChannel`、`composerErrorByChannel` | 仅在 `draftVersion === submittedVersion` 时清空 `targetChannelId` 草稿；仅当仍在 `targetChannelId` 时同步清全局 `composerDraft` | 双击只发 1 次请求；提交后继续输入不被旧回执清空；A 会话迟到响应绝不误清 B 会话草稿或泄漏错误 |

---

## 二、改动文件清单（均在 2B-1 允许范围内）

- 新增纯解析模块：`packages/web/src/client/lib/composer-parser.ts`
- 更新输入与空态组件：
  - `packages/web/src/client/components/stream/EmptyThreadStarter.tsx`
  - `packages/web/src/client/components/stream/UnifiedComposer.tsx`
  - `packages/web/src/client/components/stream/CenterEditorialStream.tsx`（仅提交、排队、插话、停止及草稿版本回调）
- 更新局部样式：`packages/web/src/client/styles/workbench.css`
- 新增与同步测试：
  - `packages/web/src/step2b1-composer.test.tsx`（新增 6 项完整行为与并发边界测试）
  - `packages/web/src/m2-stream-settings.test.tsx`（同步迁移「运行操作 → 排队」与「停止 → 确认停止」两处交互选择器，保留全部原有断言）

---

## 三、验证记录

### 3.1 自动化测试（happy-dom + Node test runner）

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **69 Suites / 272 Tests: 272 Pass, 0 Fail, 0 Skipped**
- `step2b1-composer.test.tsx` 覆盖：纯解析器、空态示例不覆盖已有草稿、≤4 常驻目标预算、空闲 Enter/Shift+Enter/IME/`@`/`/` 补全、运行态鼠标 `运行操作` 排队与插话、键盘 `Enter` 排队与 `Mod+Enter` 插话、`abort_resume` 如实说明、停止确认取消零副作用、双击防重、断线保留草稿与引用并重试成功、提交后继续输入不误清、A 迟到响应不误清 B 草稿、引擎不可用恢复横幅切换。

### 3.2 隔离实机浏览器验证（Wave2 Daemon + Headless Chromium `159.0.8154.6`）

- 隔离环境：`startWave2Daemon({ label: 'ui-2b-1', seedAuth: true })` + 独立 Git 仓库 `demo-composer-repo` + 超长角色名「超长架构师与核心执行调度角色名称验证」+ `midflight-steer` 运行场景，完整探针见 [probe-2b1.json](probe-2b1.json)，零 `pageerror` / 零 `console.error`。
- **实机几何测量（Zero CLS）**：
  - 空会话暗/亮双主题（[01-empty-dark.png](01-empty-dark.png)、[02-empty-light.png](02-empty-light.png)）：`persistentTargetCount = 3`、`ctaWidth = 76px`、`footerHeight = 28px`、`shellBottom = 884px`；首字键入 `ΔctaWidth = 0px`、`ΔfooterHeight = 0px`。
  - 发送转停止运行态（[03-running-actions-dark.png](03-running-actions-dark.png)）：`persistentTargetCount = 4`、`ctaWidth = 76px`（`Δ0px`）、`footerHeight = 28px`（`Δ0px`）、`shellBottom = 884px`；鼠标点开 `运行操作` 并点击 `排队` 后呈现「已排队指令 (1)：队列项一：请顺便更新文档」。
  - 停止清空确认（[04-stop-confirm-dark.png](04-stop-confirm-dark.png)）：弹窗明确提示「停止并清空 1 条待发消息」；点击 `取消` 后仍在运行且队列条保留（`stillRunningAfterCancel: true`、`stillQueuedAfterCancel: true`）；再次点击并确认后正常停止并恢复 `发送`。
  - `1023×900` 窄窗 + 超长角色名（[05-narrow-1023-long-name-dark.png](05-narrow-1023-long-name-dark.png)）：角色名优雅截断、CTA 固定可见、零水平溢出（`horizontalOverflow: false`）。

---

## 四、未测项透明声明

1. **桌面宿主原生中文拼音候选窗**：自动化验证 `isComposing: true` / `keyCode: 229` 拦截，未在 Windows/macOS 桌面原生拼音候选窗手工按键。
2. **真实引擎 `abort_resume` 进程级中止续跑**：自动化通过模拟 `/steer` 返回 `mode: 'abort_resume'` 验证前端诚实提示，实机 Wave2 场景使用 `midflight-steer` 验证了排队与停止确认。

---

GATE: PASS
PROOF: probe-2b1.json
PROOF: 01-empty-dark.png
PROOF: 02-empty-light.png
PROOF: 03-running-actions-dark.png
PROOF: 04-stop-confirm-dark.png
PROOF: 05-narrow-1023-long-name-dark.png
