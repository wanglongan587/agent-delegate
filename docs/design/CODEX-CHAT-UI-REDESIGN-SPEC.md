# 主对话界面对齐 Codex 交互与视觉重构设计方案（Codex Chat UI Redesign Spec）

- **状态**：Revised after Audit (Round 5)
- **基线提交**：`d30cb77`（`feat(workbench): implement Codex right file workbench (Q1-Q9) and streamlined v4 UI`）
- **适用范围**：`@agent-delegate/shared`、`@agent-delegate/daemon`、`@agent-delegate/web`、`@agent-delegate/desktop`
- **参考基准**：OpenAI Codex Desktop 主对话流、工具调用卡片、GFM 排版与文件跳转交互

---

## 1. 背景与现状根因诊断

基于当前 `d30cb77` 代码库现状排查，主对话界面在排版几何、Markdown AST 能力、工具/正文时间线交错、字体栈顺序以及与既有右侧文件工作台的增量衔接上存在以下五类体验与架构缺口：

1. **版心宽度被双重锁死，视觉局促且左右基线错位**
   - `packages/web/src/client/styles/workbench.css`（L753-L759、L1191-L1198）将 `.stream-inner` 与 `.composer-frame` 限制在 `max-width: 760px`。
   - `packages/web/src/client/styles/components.css`（L524-L530）与 `workbench.css`（L832-L837、L968-L976）又在 `.markdown-view`、`.turn-body`、`.rebuttal-quote` 上二次叠加了 `max-width: 68ch`（且硬编码 `line-height: 1.68`），导致正文宽度明显窄于工具面板和输入框，右侧出现大片不对称空白。
2. **手写按行分块 Markdown 解析器存在复杂嵌套与流式防抖短板**
   - `packages/web/src/client/components/ui/MarkdownView.tsx`（L1-L785）在 `d30cb77` 已具备基础 GFM 表格解析（L513-L531、L698-L748）、轻量按行分词高亮（L19-L22、L679-L696）、受控本地图片加载 `<AuthenticatedWorkspaceImage />`（L78+）以及放行 `file://`、Windows 盘符与 `path:line` 的 `isSafeMarkdownHref`（L42-L76）与 `path-linkifier.ts` 接入（L13-L18）。
   - 但该手写按行状态机**不支持列表项内嵌多段落/表格/代码块的完整 GFM AST 嵌套**（如 Codex 诊断报告中有序列表内嵌无竖线对比表与多段证据说明）、围栏代码块缺少语言顶栏与一键复制按钮、缺少流式未闭合语法稳定器，且显式本地文件链接尚未渲染为 Codex 风格的等宽 `‹/› 标题 (line N)` 视觉形态。
3. **工具调用、思考过程与正文未按时间交错，且部分驱动输入与历史输出丢失**
   - 前端 `chat-store.ts`（`RunStreamBuffer`）与后端 `dag-orchestrator.ts`（L117-L185、L2642-L2697、L3402-L3461）/ `delta-envelope.ts`（L950-L989）仍将整轮输出拍平拆成「顶部单个 `WorkTrace` 大灰框 + 底部单一正文块」，把原始 `think` 与 `bash/read` 混排在同一个折叠框内，并在消息底部重复渲染 `只读查看 N 个文件`（`CenterEditorialStream.tsx` L1117-L1136 `.inspected-files-bar`）。
   - `ClaudeStreamParser`（`packages/daemon/src/drivers/claude-code/claude-stream-parser.ts` L18-L22、L245-L250、L324-L412）在 `content_block_start` 发出 `tool_call_started` 时 `input` 尚为空对象 `{}`，随后 L341-L343 直接丢弃 `input_json_delta`、`content_block_stop` 与 `message_start`，且 `assistant` 帧不会补发 `input`，导致 Claude Code 工具参数与命令行未进入事件流；同时 Codex `tool_call_finished.output` 为结构化对象（`codex-notification-mapper.ts` L250-L275）。
   - `MessageMetadata.workTraceSteps` 仅存 `{ kind, text }` 短摘要，不存标准输出/错误输出与交错偏移；群聊 `delta-envelope.ts`（L969-L980）既未持久化 `workTraceSteps` 也未持久化 `changedFiles`；“仅有工具执行但无自然语言正文”的回合在 `dag-orchestrator.ts`（L2644、L3404）被跳过落库、在 `delta-envelope.ts`（L950-L963）被误判为 `failed`。
   - `CenterEditorialStream.tsx`（L280-L314）仅过滤保留 `running` 与非子任务 `failed` 流，在 `agent.turn_completed` 触发置为 `completed` 瞬间即将实时流移出 DOM，造成等待后端 `git diff` 与 `message.created` 期间的画面闪烁断档，且 `liveStreamsByRunId` 缺少终态回收机制。
4. **字体栈在 Windows WebView2 下中英文粗细割裂**
   - `packages/web/src/client/styles/tokens.css`（L138-L140）在 `--font-sans`、`--font-display`、`--font-mono` 中均将 `"Noto Sans SC"` 排在 `"PingFang SC"` 与 `"Microsoft YaHei UI"` 之前。在安装了 Noto Sans SC 的 Windows 机器上，WebView2 会绕过针对 DirectWrite ClearType 调优的系统原生 `"Microsoft YaHei UI"` 而命中笔画偏细的 `"Noto Sans SC"`，导致中西文混排粗细不一（注：Windows DirectWrite ClearType 下严禁设置全局 `-webkit-font-smoothing: antialiased`，否则违反 `left-center.test.tsx` L1936-L1937 门禁）。
5. **系统提示词缺少文件引用约定，既有文件工作台尚缺安全/子任务增量与完整工具输出接口**
   - 运行态配置叠加层（`packages/daemon/src/overlay/session-overlay.ts` L134-L150）尚未向非虚拟工作空间会话注入 Codex 文件行号引用约定。
   - 右侧文件工作台已在 `d30cb77` 上线 `WorkspaceFileService`（`packages/daemon/src/services/workspace-file-service.ts`，路由 `GET /api/workspaces/:id/files/content` 位于 `v4-file-routes.ts` L141-L164）、`useWorkbenchStore`（`workbench-store.ts` L17-L104 `openFileTab` / `setTabMode` / `FileTabMode`）以及 `FileWorkbenchViewer.tsx`（L306 已端到端打通 `commands.rs` L40-L65 / L124-L174 括号放行与 `--goto` 行号跳转）；但 `WorkspaceFileService` **尚缺子任务工作树优先级、`sourceRoot`/`degraded` 降级标记、`stripWindowsVerbatimPrefix` 规范化、逐段 `lstatSync` 软链/Junction 拦截与 NTFS ADS（`a.txt:secret`）拦截**，外部编辑器对 `agy` 尚缺无行号标志的静态能力分派与 `TARGET_NOT_FOUND` 结构化错误前缀，且 daemon 尚无按 `(runId, toolCallId)` 拉取完整工具输出的接口。

---

## 2. 已锁定的 12 项设计决策总表（Q1–Q12）

以下 12 项产品与交互决策已通过设计访谈全部确认锁定，作为本方案的刚性约束：

| 编号 | 决策主题 | 已确认结论 |
| :--- | :--- | :--- |
| **Q1** | 对话时间线交错模型 | 废弃顶部大灰框 `WorkTrace`；前后端（含 `planner` 与 `group`）统一升级为按实际发生顺序穿插的「思考计时头 → 正文段 → 工具聚合行 → 正文段」时间线，实时流与历史回看完全一致。 |
| **Q2** | 文件链接点击跳转方式 | 点击蓝色文件链接时，在**应用内右侧工作台**直接打开文件内容预览并自动滚动高亮目标行，同时在预览器顶部提供一键跳转外部 IDE（VS Code / Cursor / Antigravity）按钮。 |
| **Q3** | 主对话版心宽度与基线 | 移除 `.turn-body` 与 `.markdown-view` 的 `68ch` 限制；所有正文、表格、工具折叠块与底部输入框严格共用左右边界，主对话版心最大宽度拓宽至 **`880px`**（右侧面板展开时自适应伸缩）。 |
| **Q4** | 气泡与角色头栏降噪 | **1v1 规划频道（`planner`）**隐藏每条消息顶部的 `角色名 · 引擎 · 模型 · 强度 · 时间` 头栏，用户消息改为 Codex 同款中性浅灰圆角气泡；**多智能体群聊（`group`）**保留精简发言者名称。 |
| **Q5** | GFM 渲染引擎与字体栈 | 引入完整 GFM 流式安全 Markdown 渲染管线（无竖线横分隔表格、多段落/内嵌表格嵌套列表、代码块语法高亮与复制、未闭合流式语法平滑渲染）；西文 `Inter / -apple-system / Segoe UI` + 中文 `PingFang SC / Microsoft YaHei UI`，等宽 `JetBrains Mono / Cascadia Mono / Consolas`，正文 `15px`、行高 `1.7`、开启抗锯齿与浅灰圆角行内代码胶囊。 |
| **Q6** | 工具聚合折叠与移除只读条 | 连续工具调用合并为语义单行（如 `⛭ 运行了命令 ⌄`、`已读取 3 个文件 ⌄`）；**执行中实时展示、完成后自动收起**（报错或待权限审批保持展开）；二级展开为 Codex 圆角 **Shell 卡片**（`Shell` 标签、`$ 命令行`、最大 `220px` 滚动输出、`✓ 成功 / ✕ 失败`）；删除消息底部冗余的 `只读查看 N 个文件` 区块（仅保留有改动时的 `已变更文件` 条）。 |
| **Q7** | 工具输出持久化预算 | 每条工具调用在 `MessageMetadata` 内联保存完整命令/参数与最多 **`8 KB`（约 120 行头尾）**输出预览保证秒开；超长截断时在 Shell 卡片提供“查看完整输出”按钮按需从 daemon 拉取。 |
| **Q8** | 蓝色文件链接双识别 | ① 显式指向本地/工作区文件的 Markdown 链接渲染为蓝色无下划线（悬浮显下划线）的 `‹/› 标题 (line N)`；② 反引号内**明确属于仓库文件路径**的 token（严格排除 URL、`/` 开头 HTTP 路由、命令与普通标识符）也自动转为蓝色可点击文件链接。 |
| **Q9** | 右侧双模式工作台与读文件安全边界 | `RightWorkbench` 顶部支持 **`文件内容 | 代码变更 (+A -D)`** 双模式切换：点蓝色文件链接自动开 `文件内容` 并定位高亮行，点 `已变更文件` 条默认开 `代码变更`；daemon 读文件接口白名单限制为**当前工作区/频道 Worktree 目录 + 会话已读本地参考文件**，含二进制检测与单次 `1 MB` 截断保护。 |
| **Q10** | 输入框、悬浮操作栏与明暗色板 | `UnifiedComposer` 改为与 `880px` 对话列同宽的 Codex 一体化大圆角悬浮卡片（保留 `@成员`、`/技能`、模型/推理强度、排队与停止能力）；消息底部增加鼠标悬浮才浮现的“复制 Markdown / 时间 / 模型”操作栏；明暗双主题校准为 Codex 中性灰阶与文件蓝色板。 |
| **Q11** | 系统提示词文件引用规范 | 在 `overlay/prompt-assembler.ts` 默认注入轻量的 Codex 文件行号引用规范，引导所有引擎在提及本地文件或代码行时主动输出 `[简短说明或文件名](相对路径#L行号)`。 |
| **Q12** | 思考过程流式默认折叠 | 思考过程独立于回合顶部，**流式生成期间默认保持单行动态计时折叠**（`思考中 · 12s ⌄`，用户可手动点开看实时思考流），回合完成后定格为 `用时 12s ⌄` / `用时 10m ⌄`。 |

> **审核后技术落地对齐注记**：第 2 节完整保留用户访谈拍板原文；其中涉及仓库架构红线与 `d30cb77` 既有模块复用的具体技术落地机制（包括 §3.1.2 平台原生字体优先顺序与禁用全局 `-webkit-font-smoothing: antialiased` 以保持 Windows ClearType 清晰度、§3.3 全量采用 `lucide-react` 矢量图标遵守零 Emoji 规则、§3.5.1 通过 `session-overlay.ts` 的 `extraInstructions` 追加单行文件引用规范、§3.5.2 增量扩展既有 `path-linkifier.ts`、§3.6.1 复用并扩展 `WorkspaceFileService` 与 `/api/workspaces/:id/files/content`、§3.6.2 复用 `workbench-store.ts` 的 `openFileTab` / `setTabMode` 与 `FileWorkbenchViewer.tsx`）统一以第 3 节修订后的技术规范为准。

---

## 3. 详细技术架构与交互规范

### 3.1 版心几何、字体栈、色板与主对话周边交互（Q3, Q4, Q5, Q10）

#### 3.1.1 版心与响应式布局（`workbench.css` / `components.css`）
- 新增布局令牌 `--stream-max-w: 880px`。
- `.stream-inner`（`workbench.css` L753-L759）与 `.composer-frame`（`workbench.css` L1191-L1198）统一使用 `width: 100%; max-width: var(--stream-max-w); margin: 0 auto;`。
- 移除 `.turn-body`（`workbench.css` L832-L837）、`.markdown-view`（`components.css` L524-L530）、`.rebuttal-quote`（`workbench.css` L968-L976）上的 `max-width: 68ch`，使其 `100%` 贴合 `880px` 主列左右基线。
- 严格保留现有响应式断点与容器查询契约（`left-center.test.tsx` L1933-L1935、`m3-diff-worktree.test.tsx` L739-L757）：
  - 保留 `@media (max-width: 1319px)`、`@media (max-width: 1023px)` 及 `@container composer`；
  - 所有 CSS 与 TSX 内联样式严禁出现 `< 13px` 的字号（保持 `--fs-code: 13px`、`--fs-ui: 14px`、`--fs-body: 15px`、`--fs-heading: 17px`），严禁出现“沙箱”字样；
  - 当右侧工作台（`RightWorkbench`）展开时，`.center-pane`（`flex: 1; min-width: 400px`）自动收缩，`.stream-scroll` 保留 `padding: 24px clamp(16px, 3vw, 32px) 32px`；`<= 1023px` 窄屏保持现有的单栏切换（`data-split-pane="stream" | "diff"`）。

#### 3.1.2 平台原生优先字体栈与 ClearType 清晰排版（`tokens.css` / `workbench.css` / `components.css`）
遵循 v4 Windows DirectWrite ClearType 铁律（`left-center.test.tsx` L1936-L1937、`prototype/DESIGN.md` L53、`V4-MASTER-PLAN.md` L16），**严禁在任何样式文件中设置 `-webkit-font-smoothing: antialiased` 或 `-moz-osx-font-smoothing: grayscale`**。通过移除排在系统原生中文字体之前的 `"Noto Sans SC"`，按操作系统原生 UI 字体优先匹配以获得最清晰的笔画渲染：

```css
:root {
  /* 平台原生优先：Windows 命中 Segoe UI Variable Text + Microsoft YaHei UI；macOS 命中 -apple-system/SF Pro Text + PingFang SC。
     Inter 仅在本机已安装且无高优先级平台原生西文字体匹配时作为回退生效，不得排在平台原生字体之前。 */
  --font-sans: "Segoe UI Variable Text", "Segoe UI Variable", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei UI", "Inter", sans-serif;
  --font-display: "Segoe UI Variable Display", "Segoe UI Variable", -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei UI", "Inter", sans-serif;
  /* 等宽代码：原生 Cascadia Mono (Win11) / SF Mono (macOS) / Consolas 优先；JetBrains Mono 仅在本机已安装且无前置原生等宽字体时生效 */
  --font-mono: "Cascadia Mono", "SF Mono", "Consolas", "JetBrains Mono", "PingFang SC", "Microsoft YaHei UI", ui-monospace, monospace;

  --fs-heading: 17px;
  --fs-body: 15px;
  --fs-ui: 14px;
  --fs-code: 13px;
  --lh-body: 1.7;
}

html, body, #root {
  text-rendering: optimizeLegibility;
  line-height: var(--lh-body);
}
```
- **覆盖正文硬编码行高**：`workbench.css` **L834** 的 `.turn-body` 与 `components.css` **L526** 的 `.markdown-view` 原硬编码 `line-height: 1.68` **必须同步改为 `line-height: var(--lh-body)`**，确保 `1.7` 行高在正文中真实生效。
- **行内代码胶囊**（非文件链接的普通 `` `code` ``）：
  - `font-family: var(--font-mono); font-size: var(--fs-code); padding: 2px 6px; border-radius: 6px; background: var(--code-pill-bg); color: var(--text-primary);`（明确使用 `var(--fs-code)` `13px`，满足零 `<13px` 字阶门禁）。

#### 3.1.3 明暗双主题 Codex 色板（`tokens.css`）
- **Light 模式**：
  - 画布 `--bg-canvas-light: #FFFFFF`，侧栏/次级卡片 `--bg-sidebar-light: #F9F9F9`，柔和填充 `--bg-subtle-light: #F3F4F6`
  - 用户气泡 `--user-bubble-bg-light: #F4F4F5`、`--user-bubble-fg-light: #111827`
  - 行内代码底 `--code-pill-bg-light: rgba(15, 23, 42, 0.06)`
  - 文件与链接蓝 `--link-file-light: #0969DA`（hover `#0550AE`，柔和底 `rgba(9, 105, 218, 0.08)`）
- **Dark 模式**：
  - 画布 `--bg-canvas-dark: #0D0D0D`（禁用纯黑 `#000000`），侧栏/次级卡片 `--bg-sidebar-dark: #141414`，柔和填充 `--bg-subtle-dark: #1E1E1E`
  - 用户气泡 `--user-bubble-bg-dark: #212121`、`--user-bubble-fg-dark: #F3F4F6`
  - 行内代码底 `--code-pill-bg-dark: rgba(255, 255, 255, 0.09)`
  - 文件与链接蓝 `--link-file-dark: #58A6FF`（hover `#79C0FF`，柔和底 `rgba(88, 166, 255, 0.14)`）

#### 3.1.4 回合头栏降噪、悬浮操作栏、零 Emoji 图标与悬浮输入框
- **全站零 Emoji 图标规范**：所有动作图标（工具组、终端、文件、搜索、复制、成功/失败、折叠箭头）一律使用 `lucide-react` `14px` 单色线性图标（`strokeWidth={1.5}`），DOM 文本中严禁使用 `🔧`、`⛭` 等 Emoji 字符。
- **用户消息（`.turn-entry--user`）**：右对齐中性浅灰圆角气泡（`border-radius: 18px; padding: 10px 16px; max-width: 78%`），默认不常驻显示时间戳；鼠标悬浮时在气泡下方浮现轻量操作栏（`Copy` 图标复制按钮 + `<time>` 时间戳）。
- **智能体消息（`.turn-entry`）**：
  - `activeChannel.type === 'planner'`（1v1）：**不渲染 `.turn-header`**，回合直接从顶部思考计时条（若有思考/耗时）或首段内容开始。
  - `activeChannel.type === 'group'`（群聊）：保留单行紧凑发言者名称（`<div class="turn-header turn-header--group"><span class="turn-author">{displayName}</span></div>`），不堆砌 `adapter · model · effort` 技术串。
  - `senderType === 'system'`：保留系统通知/错误横幅与失败「重试」按钮。
  - **悬浮底栏（`.turn-hover-toolbar`）**：始终渲染在 DOM 中（确保无障碍与 `<time>` 查询可达），默认 `opacity: 0`，在 `.turn-entry:hover` 或 `:focus-within` 时渐显 `opacity: 1`，包含「复制 Markdown 全文」按钮、`<time>` 时间戳，以及智能体消息的模型/引擎简短标签。
- **输入框（`UnifiedComposer.tsx`）**：
  - 保留 `@container composer` 容器查询作用域，移除 `.composer-wrap` 横跨全宽的 `border-top: 1px solid` 以及 `.composer-footer` 的异色灰底分割框。
  - `.composer-box` 升级为 `880px` 版心内的一体化大圆角悬浮卡片（`border-radius: 18px; border: 1px solid var(--border-strong); box-shadow: 0 4px 20px rgba(0, 0, 0, 0.05)`），内部上方为自适应多行输入区与锚点胶囊，下方同一底色内排布现有的角色/模型/推理强度胶囊、`@` 与 `/` 选择器、排队与发送/停止按钮。

---

### 3.2 交错式时间线数据模型、持久化与终态流交接（Q1, Q7）

#### 3.2.1 `@agent-delegate/shared` 事件与消息 Schema 扩展
1. **`ToolCallUpdatedEventSchema` 补充可选 `input` 与 `inputTruncated` 字段**（修复 Claude Code 工具参数流式补全并约束出站体积）：
   在 `packages/shared/src/events/canonical-agent-event.ts`（L70-L78）中扩展：
   ```ts
   export const ToolCallUpdatedEventSchema = z.object({
     ...CanonicalEventBaseFields,
     type: z.literal('tool_call_updated'),
     toolCallId: NonEmptyStringSchema,
     toolName: NonEmptyStringSchema.optional(),
     category: ToolCategorySchema,
     input: z.unknown().optional(),
     inputTruncated: z.boolean().optional(),
     outputDelta: z.string().optional(),
     rawPointer: RawLogPointerSchema.optional(),
   });
   ```
2. **`MessageMetadataSchema` 结构化时间线扩展**（`packages/shared/src/domain/channels.ts` L96-L114）：
   ```ts
   export const TurnTimelineTextItemSchema = z.object({
     kind: z.literal('text'),
     text: z.string().min(1),
   });

   export const TurnTimelineToolCallItemSchema = z.object({
     kind: z.literal('tool_call'),
     toolCallId: NonEmptyStringSchema,
     toolName: NonEmptyStringSchema,
     category: ToolCategorySchema,
     /** 单行语义摘要，遵循固定回退链：command 首行 → targetPaths.join(', ') → toolName → 'tool' */
     summary: z.string().min(1),
     /** bash/shell 类工具的完整原始命令字符串（用于 Shell 卡片 `$ ...` 展示） */
     command: z.string().optional(),
     /** read/edit/write/search 关联的规范化路径列表（用于蓝色可点击跳转） */
     targetPaths: z.array(NonEmptyStringSchema).optional(),
     /** 经密钥脱敏后的内联头尾输出预览（SQLite 落盘上限 8 KiB UTF-8） */
     outputPreview: z.string().optional(),
     /** 输出是否超出当前内联返回预算（为 true 时前端展示“查看完整输出”） */
     outputTruncated: z.boolean().optional(),
     /** 工具参数是否因超出 MAX_TOOL_INPUT_EVENT_BYTES 被投影裁剪 */
     inputTruncated: z.boolean().optional(),
     isError: z.boolean(),
   });

   export const TurnTimelineItemSchema = z.discriminatedUnion('kind', [
     TurnTimelineTextItemSchema,
     TurnTimelineToolCallItemSchema,
   ]);
   export type TurnTimelineItem = z.infer<typeof TurnTimelineItemSchema>;
   ```
   在 `MessageMetadataSchema` 中新增可选属性（确保旧 SQLite 数据零迁移通过校验）：
   - `timeline: z.array(TurnTimelineItemSchema).max(200).optional()`
   - `durationMs: NonNegativeSafeIntSchema.optional()`
   - `toolOnlyTurn: z.boolean().optional()`（当回合仅有工具调用无自然语言正文时置为 `true`，供前端隐藏合成兜底文案 `content` 并在下一轮历史转录中过滤）

> **设计说明**：`GET /api/driver-runs/:runId`（`driver-run-service.ts` L497-L512）在 `daemon_bearer` 鉴权下本就返回宿主机 `logPath`；此处 `TurnTimelineToolCallItemSchema` 不冗余嵌入 `rawPointer` 是为了控制 `messages.metadata_json` 体积并避免路径搬迁失效，完整工具输出统一按 `(runId, toolCallId)`（辅以 `messageId` 兜底）向后端查询。

#### 3.2.2 Claude 输入补全（含 64 KiB 预算与边界清理）、工具输出归一化与双通道统一落库
1. **Claude Code 流式工具输入补全、块索引生命周期与 `64 KiB` 投影预算（`claude-stream-parser.ts` L18-L22、L145-L184、L245-L250、L324-L412）**：
   - **扩展解析事件联合类型**：将 `ClaudeParserEvent`（`claude-stream-parser.ts` **L18-L22**）扩展增加 `| Extract<CanonicalAgentEvent, { type: 'tool_call_updated' }>`。
   - **实例状态**：维护 `activeToolBlocksByIndex = new Map<number, { id: string; name: string; category: ToolCategory; partialJson: string }>()` 与 `emittedInputCallIds = new Set<string>()`。
   - **四条强制块索引生命周期规则（杜绝跨消息 `index` 串号与重复补发）**：
     1. **`message_start` 边界清理**：在 `ingestStreamEvent`（L324-L383）显式新增 `eventType === 'message_start'` 分支（修正当前 L341-L343 直接丢弃的行为），立即执行 `this.activeToolBlocksByIndex.clear()` 并返回 `[]`，防止上一条中断/steered 消息残留的 `index=0` 污染下一条 assistant 消息的 `partial_json`。
     2. **`consumeSteerResult()`（L171-L184）同步清理**：在重置 `sawTextDeltaForMessage` / `sawThinkingDeltaForMessage` 时同步调用 `this.activeToolBlocksByIndex.clear()`；`startedToolCalls` 与 `toolCategories` 保持不清（`tool_use.id` 全局唯一，保留 L395-L400 去重语义）。
     3. **`content_block_stop` 幂等**：显式新增 `eventType === 'content_block_stop'` 分支，`const rec = this.activeToolBlocksByIndex.get(index); if (rec === undefined) return [];`，取出后立即 `this.activeToolBlocksByIndex.delete(index)`，缺失记录静默返回 `[]` 绝不抛错。
     4. **`emitToolCallStarted()`（L385-L412）首发标记**：当 `block['input']`（L408）已是非空普通对象（`Object.keys(block['input']).length > 0`）时，立即执行 `this.emittedInputCallIds.add(id)`，避免 `assistant` 完整消息帧（L245-L250）对刚由该帧首发的工具重复再发一条 `tool_call_updated`。
   - **分片累积与 `assistant` 帧回退**：
     - `content_block_start`（`content_block.type === 'tool_use'`）：发出 `tool_call_started` 并在 `event.index` 为非负整数时登记 `activeToolBlocksByIndex.set(index, { id, name, category, partialJson: '' })`。
     - `content_block_delta`（`delta.type === 'input_json_delta'`）：若 `activeToolBlocksByIndex.has(index)`，将 `delta.partial_json` 追加到对应 `partialJson` 缓冲；若无匹配的起始块（孤立 delta）则静默忽略并返回 `[]`。
     - `content_block_stop`：若 `rec.partialJson.trim().length > 0`，执行 `JSON.parse`（解析异常时以 `{ rawPartialJson: rec.partialJson }` 兜底绝不抛错），标记 `this.emittedInputCallIds.add(rec.id)`，经下方 `64 KiB` 投影裁剪后发出 `tool_call_updated`。
     - `assistant` 完整帧（L245-L250）：若 `rec.type === 'tool_use'` 的 `id` 已在 `startedToolCalls` 中但不在 `emittedInputCallIds` 中，且 `rec.input` 为非空对象，标记 `emittedInputCallIds.add(id)` 并经同一投影裁剪补发 `tool_call_updated`。
   - **强制体积与字段白名单投影契约（防止 `EventBus` `slow_consumer_buffer` 断连与 `events_log` 暴涨）**：
     - 依据：`payload-sanitizer.ts`（L40-L196）做无截断深拷贝且对非纯 JSON 值抛 `TypeError`；`event-bus.ts`（L29 `DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024`、L303-L307 整包 JSON 写入 SQLite `events_log`、L897-L910 出站缓冲超 `1 MiB` 即以 `slow_consumer_buffer` 强制断开 Web 客户端 WebSocket），且 `driver-run-service.ts`（L1247-L1252）将事件常驻内存直至 `disposeSession`。
     - 规则：在 **`packages/daemon/src/drivers/core/tool-categorizer.ts`**（与 `PATH_INPUT_KEYS`、`CWD_INPUT_KEYS` 及 `extractToolTargets` L291 同模块，避免 `drivers → server` 反向依赖）定义并导出常量 **`export const MAX_TOOL_INPUT_EVENT_BYTES = 65_536`**（`64 KiB` UTF-8）与投影函数 **`export function projectToolInputForEvent(toolName: string, rawInput: unknown): { readonly input: unknown; readonly inputTruncated?: true }`**，由 `claude-stream-parser.ts` 与 `driver-run-service.ts` 共同导入。在发出 `tool_call_updated{input}` 以及 `driver-run-service.ts` **L1247** `record.events.push(ev)` / **L1249** `publishCanonicalAgentEvent` 之前，必须完成投影裁剪：
       1. 先将 `mergedInput` 净化为纯 JSON 值并计算 `Buffer.byteLength(JSON.stringify(mergedInput), 'utf8')`；若 `<= MAX_TOOL_INPUT_EVENT_BYTES`，原样携带 `input`（`inputTruncated` 不置位）；
       2. 若超出 `65_536` 字节，按字段白名单投影：完整保留 `extractToolTargets()`（`packages/daemon/src/drivers/core/tool-categorizer.ts` **L291**）读取的 `PATH_INPUT_KEYS`、`CWD_INPUT_KEYS` 与 `command` 字段（单字段极端超长时截断至 `16 KiB`）；将 `old_string`、`new_string`、`content`、`patch` 等大文本字段替换为 `{ __truncated: true, originalBytes: N, head: <前 2048 UTF-8 字节无 U+FFFD 安全切分> }`，并在事件上置 **`inputTruncated: true`**（前端工具/Shell 卡片据此展示「参数过长已省略」），确保写入 `record.events`、`events_log` 与 WS 广播的单事件负载恒 `<= 64 KiB`。
2. **异构工具输出归一化（新增 `packages/daemon/src/planner/tool-output-normalizer.ts`）**：
   - 实现 `normalizeToolOutputForPreview(output: unknown): string`：
     1. `typeof output === 'string'` → 原样返回；
     2. `output === null || output === undefined` → 返回 `''`；
     3. 纯对象且含 `typeof output.aggregatedOutput === 'string'`（对应 Codex `codex-notification-mapper.ts` L250-L275）：取 `output.aggregatedOutput`，若 `typeof output.exitCode === 'number'` 则在尾部追加（换行分隔）`[exit ${output.exitCode}]`（若 `aggregatedOutput` 为空但存在 `output.error` 或 `output.result`，先序列化该字段再追加 `[exit N]`）；
     4. 纯对象含 `'content' in output` 或 `Array.isArray(output)` → 委托现有 `normalizeToolResultContent(output)`（`packages/daemon/src/drivers/_shared/driver-utils.ts` L90-L113）；
     5. 其余值 → `JSON.stringify(output, null, 2)`。
   - 单次工具最终原始输出取 **累积 `Σ outputDelta`** 与 **`normalizeToolOutputForPreview(finished.output)`** 中 UTF-8 字节长度更长者。
3. **密钥脱敏与无损 UTF-8 行边界截断（`extractTurnTimeline`）**：
   - **合并输入与摘要回退链**：对每个 `toolCallId`（若事件 `toolCallId` 为空串则分配确定性兜底 ID `tc_fallback_${seq}`），以 `mergedInput = latestDefined(updated.input) ?? started.input` 提取 `command` 与规范化 `targetPaths`；`summary` 严格按固定回退链生成：
     `command 首行（去空白，单行截断 160 字符） → targetPaths.slice(0, 4).join(', ') → toolName.trim() → 'tool'`，确保恒为非空字符串（`z.string().min(1)`）。
   - **先脱敏后截断（显式禁用 4096 默认截断）**：任何非空输出在写入 `outputPreview` 前，必须显式传入 `maxLength: Number.MAX_SAFE_INTEGER` 调用 `redactSecrets(rawOutput, { secrets, maxLength: Number.MAX_SAFE_INTEGER })`（复用 `packages/daemon/src/server/log-redaction.ts` L73-L95 规则与 `LiveSecretRegistry` 活动密钥源，规避 L93 默认 `4096` 截断），杜绝 Bearer / token / hex 密钥落入 `messages.metadata_json`。
   - **UTF-8 安全行边界切分（零 `U+FFFD`）**：单工具落盘预算 `8192` UTF-8 字节（整条消息累计 `outputPreview` 上限 `64 KiB`，超出后后续节点降至 `1024` 字节并置 `outputTruncated: true`）。切分 Buffer 时先回退/跳过 UTF-8 多字节续字节（`(byte & 0b1100_0000) === 0b1000_0000`）并剥离任何尾部 `U+FFFD`，再优先在 `256` 字节窗口内的 `\n` 换行符处断开（头 `5120B` + `\n… [已截断中间输出] …\n` + 尾 `2560B`）。
   - **耗时取整**：`durationMs` 优先取 `turn_completed.durationMs`（`canonical-agent-event.ts` L125 为浮点 `NonNegativeFiniteNumberSchema`），否则取首尾事件时间戳差，统一经 `Math.max(0, Math.round(rawDurationMs))` 转为安全非负整数。
4. **“仅有工具无文本”回合三处统一合成 `content` 落库与双通道 `changedFiles` 对齐**：
   - 在 `packages/daemon/src/planner/turn-timeline.ts` 提取共用合成文案构造函数：
     `export const TOOL_ONLY_TURN_CONTENT = (toolCallCount: number): string => \`已完成 \${Math.max(1, toolCallCount)} 项工具操作。\`;`
   - 同步修改 **`dag-orchestrator.ts` 直连路径（L2644-L2688）、`dag-orchestrator.ts` 规划路径（L3404-L3452）与 `delta-envelope.ts` 群聊路径（L950-L989）三处**：
     - 放宽落库守卫：只要 `trimmedText.length > 0 || timeline.length > 0 || workTraceSteps.length > 0` 即视为有效完成回合落库并广播 `message.created`（`delta-envelope.ts` 不再判为 `status: 'failed'`）；
     - **非空 `content` 强制契约**：由于 `MessageSchema.shape.content` 为 `NonEmptyStringSchema`（`packages/shared/src/domain/channels.ts` **L125**）且 `MessagesRepository.create()`（`db/repositories/channels.ts` L510-L518）严格执行 `MessageSchema.parse`，**三处落库点在 `trimmedText.length === 0` 时必须统一传入 `content: TOOL_ONLY_TURN_CONTENT(toolCallCount)` 并置 `metadata.toolOnlyTurn = true`**，严禁传入空串 `""`。
   - **共享提取助手下沉至 `turn-timeline.ts` 与 `DeltaEnvelopeRunner` 单向依赖接线（严禁双向循环依赖）**：
     - 依据：`dag-orchestrator.ts`（**L63-L70**）已正向导入 `../group/delta-envelope.js`，且 `extractFallbackChangedFilesFromEvents`（`dag-orchestrator.ts` **L190-L230**）当前未导出、`DeltaEnvelopeRunnerOptions`（`delta-envelope.ts` **L593-L599** / 构造函数 **L655-L661**）尚无 `getLastTurnChangedFiles` 注入点；因此**严禁 `delta-envelope.ts` 反向导入 `dag-orchestrator.js`**。
     - 落地契约：
       1. 将 `normalizeTurnTracePath`（`dag-orchestrator.ts` **L94-L115**）、`extractWorkTraceSteps`（**L117-L188**）与 `extractFallbackChangedFilesFromEvents`（**L190-L230**，同步支持合并 `tool_call_updated.input`）**整体下沉迁移至 `packages/daemon/src/planner/turn-timeline.ts` 并 `export`**；
       2. `dag-orchestrator.ts`（删除本地定义并按需 `export { extractWorkTraceSteps } from './turn-timeline.js'` 兼容外部导入）与 `delta-envelope.ts`（从 `../planner/turn-timeline.js` 导入）**两处均为单向依赖**；
       3. `DeltaEnvelopeRunnerOptions`（`delta-envelope.ts` **L593-L599** / **L655-L661**）**新增可选字段** `readonly getLastTurnChangedFiles?: (input: { readonly workspaceId: string; readonly channelId: string; readonly runId: string; readonly roleCode: string | null }) => Promise<readonly MessageChangedFileRef[]> | readonly MessageChangedFileRef[]`，并在 `packages/daemon/src/cli/m5-serve-config.ts`（**L951-L957** `new DeltaEnvelopeRunner({...})`）透传与 `orchestrator.setGetLastTurnChangedFiles`（**L884-L904** / `dag-orchestrator.ts` L270, L558）同一 `diffRevert.getScopedDiff(workspaceId, { scope: 'last_turn', channelId, statOnly: true })` 回调实现；
       4. 在 `delta-envelope.ts`（L969-L980）保留与 `dag-orchestrator.ts`（L2650-L2668）完全一致的 `workspace.kind !== 'virtual'` 守卫语义（优先调用 `this.getLastTurnChangedFiles`，回退 `extractFallbackChangedFilesFromEvents`），同时写入 `workTraceSteps`、`timeline`、`durationMs`。
5. **`includeTimelineOutput` 四处端到端接线、`content_only` 独立 Mapper 与历史提示词防污染**：
   - **`includeTimelineOutput` 四处同步接线（缺一不可）**：
     1. **`packages/shared/src/api/plans.ts`（L20-L23）与 `packages/shared/src/api/channels.ts`（L179-L184）**：将 `api/plans.ts` L20-L23 现有的 `BooleanQueryParamSchema` 改为 `export` 并由 `api/channels.ts` 导入复用（禁止重复定义）；在 `api/channels.ts` 的 `ListChannelMessagesQuerySchema`（**不在** `domain/channels.ts`）新增 `includeTimelineOutput: BooleanQueryParamSchema.optional()` —— **必须使用 `.optional()` 而严禁使用 `.default(false)`**，以保证 `ListChannelMessagesQuerySchema.parse({})` 严格返回 `{}`（零破坏 `packages/shared/src/api/api.test.ts` **L909-L919**）；
     2. **`packages/daemon/src/server/m4-routes.ts`（L216-L230）**：L216 重复参数守卫数组扩展为 `['afterId', 'limit', 'includeTimelineOutput'] as const`（保持严格单值校验，拒绝 `?includeTimelineOutput=true&includeTimelineOutput=false`）；L221-L229 `rawQuery` 手工装配新增 `const includeTimelineOutput = ctx.searchParams.get('includeTimelineOutput'); if (includeTimelineOutput !== null) { rawQuery['includeTimelineOutput'] = includeTimelineOutput; }`；
     3. **`packages/daemon/src/group/group-service.ts`（L949-L972）**：`listMessages` 的**全部返回路径**（L952 无 `rawQuery` 的 `listByChannel`、L962-L966 `listAfterId`、L969 `listRecent`、L971 兜底 `listByChannel`）在 `includeTimelineOutput !== true` 时统一套用 `1024` UTF-8 字节 `timeline[].outputPreview` 裁剪（超出即置 `outputTruncated: true`）；
     4. **`packages/web/src/client/lib/api-client.ts`（L590-L593）**：`listMessages` 的 `buildQueryString` 增加 `includeTimelineOutput: query?.includeTimelineOutput`。
   - **`MessagesRepository.listAfterId` 的 `fields: 'content_only'` 独立 Mapper 与 `toolOnlyTurn` 历史过滤**：
     1. `MessagesRepository.listAfterId`（`packages/daemon/src/db/repositories/channels.ts` L577-L592）增加第四可选参数 `options?: { readonly fields?: 'full' | 'content_only' }`。
     2. 当 `options?.fields === 'content_only'` 时：SQL 仅查询轻量列并单列提取 `toolOnlyTurn` 布尔位：
        `SELECT id, channel_id, sender_type, sender_agent_id, content, created_at, json_extract(metadata_json, '$.toolOnlyTurn') AS tool_only_turn FROM messages WHERE channel_id = ? AND id > ? ORDER BY id ASC LIMIT ?`；
        **必须走独立行映射函数 `mapContentOnlyMessageRow`**（禁止复用无条件调用 `parseJsonColumn(row['metadata_json'], 'metadata_json')` 的 `mapMessageRow` L492-L502，否则 `undefined` 列会直接抛错），将 `metadata` 设为 `row['tool_only_turn'] === 1 || row['tool_only_turn'] === true ? { toolOnlyTurn: true } : {}`。
     3. **防合成文案污染下一轮提示词**：`buildDeltaTranscript`（`packages/daemon/src/group/delta-envelope.ts` **L416-L446**，同时被 `dag-orchestrator.ts` **L2457-L2473** `buildDirectPrompt`、L2607-L2609 stale-session 重放及 L2703/L3467 `concurrentUnseen` 复用）在拼装 `msg.senderType === 'agent'` 时，若 `msg.metadata.toolOnlyTurn === true`，统一改写为中性系统事实 `[\${getName(msg.senderAgentId)}]: （本轮仅执行了工具操作，无自然语言输出）`，不向模型历史注入合成 UI 兜底句。
     4. **同步改造两处提示词历史加载 `loadMessagesAfter` 调用点（消除死代码，落实 P1-6 性能目标）**：
        - `packages/daemon/src/group/delta-envelope.ts` **L667**（`loadMessagesAfter` L663-L678）改为：`this.messagesRepo.listAfterId(channelId, cursor, 500, { fields: 'content_only' })`；
        - `packages/daemon/src/planner/dag-orchestrator.ts` **L2864**（`loadMessagesAfter` L2860-L2875）改为：`this.messagesRepo.listAfterId(channelId, cursor, 500, { fields: 'content_only' })`；
        - **严禁改动** `packages/daemon/src/group/group-service.ts` L962-L966（`listMessages` 为 REST API 历史查询路径，必须保持默认 `fields: 'full'`）。经核实，上述两处 `loadMessagesAfter` 的全部下游消费点（`delta-envelope.ts` L796-L800/L865-L868/L996-L998 与 `dag-orchestrator.ts` L2457-L2465/L2607-L2609/L2703-L2706/L3244/L3337/L3467）仅读取 `id`、`senderType`、`senderAgentId`、`content` 与 `metadata.toolOnlyTurn`，切换至 `content_only` 零副作用。

#### 3.2.3 前端 O(1) 实时流缓冲、Steer 切分与四态终态机（`chat-store.ts` & `CenterEditorialStream.tsx`）
1. **O(1) 增量缓冲结构（兼容既有 Store 测试契约）**：
   - `RunStreamBuffer`（`packages/web/src/client/stores/types.ts` L66-L85）**保留全部既有字段**（`text`、`thinking`、`toolCalls`、`inspectedFiles`、`editedFiles` 等，确保 `stores.test.ts` L1087-L1088 零回归），仅新增**可选**轻量标记数组：
     ```ts
     export type StreamTimelineMarker =
       | { readonly kind: 'tool'; readonly atTextOffset: number; readonly toolCallId: string }
       | { readonly kind: 'steer'; readonly atTextOffset: number; readonly messageId: number };
     ```
     `readonly markers?: readonly StreamTimelineMarker[];`（设为可选以兼容 `m4-challenger-web.test.tsx` L293-L309 等手写字面量夹具）。
   - `agent.text_delta`（`chat-store.ts` L952-L956）仅做 O(1) 字符串拼接 `text: prev.text + delta`，**不在每次 delta 时重建 `timeline` 数组**。
   - `agent.tool_call_started`（`chat-store.ts` **L962-L1030**）在 `toolCalls` 追加条目的同时，向 `markers` 追加 `{ kind: 'tool', atTextOffset: prev.text.length, toolCallId }`。
   - `agent.tool_call_updated`（`chat-store.ts` **L1031-L1043**）：若携带 `payload.input`（及 `payload.inputTruncated`），合并更新对应 `ToolCallEntry.input` 并补充提取 `inspectedFiles` / `editedFiles`；若 `toolCallId` 尚未存在于 `toolCalls`（孤儿更新），先在 `prev.text.length` 处自动补建条目与 marker。
   - `agent.tool_call_finished`（修复 `chat-store.ts` **L1044-L1057**）：若 `toolCallId` 未在 `toolCalls` 中出现过（孤儿完成帧，参照 `dag-orchestrator.ts` L168-L177），在 `prev.text.length` 处补建完整已结束条目与 marker，绝不丢弃。
   - 渲染层通过 `useMemo` 将 `stream.text` 按 `markers` 的 `atTextOffset` 切片，派生出交错的正文段与工具组。
2. **盘中原生 Steer 消息按时间点切分实时流**：
   - 当频道存在 `status === 'running'` 的实时流，且收到该频道 `message.created`（`message.senderType === 'user' && message.metadata.steered === true`，对应 `v4-runtime-routes.ts` L313-L328 原生纠偏路径）时，向当前活动 `RunStreamBuffer.markers` 追加 `{ kind: 'steer', atTextOffset: prev.text.length, messageId: message.id }`。
   - `CenterEditorialStream` 渲染时，将该 `RunStreamBuffer` 在 `steer` 标记处切开：`atTextOffset` 之前的已生成正文/工具渲染在该条用户纠偏气泡**上方**，后续新流入的 delta 渲染在用户纠偏气泡**下方**，保持严格时间因果序。
3. **流交接四态终态机、子任务豁免、渲染层过滤与定时器注册表**：
   将 `RunStreamBuffer.status` 扩展为 `'running' | 'completed_pending_persist' | 'completed' | 'failed'`，并在 `chat-store.ts` 模块级维护显式定时器注册表 `pendingPersistTimersByRunId = new Map<string, ReturnType<typeof setTimeout>>()`（配统一清理函数 `clearPendingPersistTimer(runId)`）：
   - **子任务流豁免（关键防误报规则）**：
     - 依据：`dag-orchestrator.ts` 子任务执行路径（L1238 `sr_*`、L1261-L1280 `subtask_run.started`、L1831-L1844 / L1928-L1942 `subtask_run.finished`）全程不调用 `messagesRepo.create`，子任务流**永远不会收到 `message.created`**。
     - 规则：凡 `isSubtaskStream === true`（`stream.subtaskId !== undefined || stream.sessionId.startsWith('sub_') || knownSubtaskMeta !== undefined`，对齐 `chat-store.ts` **L1102-L1105**）的流**不进入 `completed_pending_persist` 且不启动 `5000ms` 定时器**；收到 `agent.turn_completed`（`chat-store.ts` **L1081-L1084**）时保持既有 `status: 'completed'`，并在收到新增的 `subtask_run.finished` 处理器时触发新增的 `pruneTerminalStreams(channelId, { subtaskId })` 回收。
   - **主对话流 `running → completed_pending_persist`**：非子任务流收到 `agent.turn_completed`（或 `group.turn_state` 进入 `completed` / `EVENT_DRAIN_GRACE_MS=1000` `driver-run-service.ts` L66 排水期结束）时：
     - 先将该流内所有仍处于 `status === 'running'` 的残余 `toolCalls` 封口为 `'finished'`；
     - 若 `messagesByChannel[channelId]` 中**已存在** `m.metadata.runId === runId`，调用 `clearPendingPersistTimer(runId)` 并直接从 `liveStreamsByRunId` 删除该 `runId`；
     - 否则置为 `completed_pending_persist`，在 `pendingPersistTimersByRunId` 中登记 `5000ms` 定时器。
   - **`CenterEditorialStream.tsx` 强制渲染过滤扩展（L270-L314）、三态卡片指示（L1174-L1198）与未落库告警横幅（L1209-L1226）**：
     1. `CenterEditorialStream.tsx` **L270-L314**（过滤循环 L281-L308）的 `channelLiveStreams` `useMemo` 必须同步接纳 `completed_pending_persist`，保证等待 `message.created` 期间实时流始终留在 `#center-stream` DOM 原位，同时 **`runningChannelStreamCount` 只统计 `status === 'running'`**（避免外层「仍在运行」状态在等待落库期间误亮）：
        ```ts
        if (stream.status === 'running' || stream.status === 'completed_pending_persist') {
          if (isSubtaskStream) {
            if (stream.status === 'running') subtaskStreamCount += 1;
          } else {
            if (stream.status === 'running') runningCount += 1;
            channelStreams.push(stream);
          }
          continue;
        }
        ```
     2. **实时流卡片状态三态化（修复 `CenterEditorialStream.tsx` L1174-L1193 二分法误显「生成中」+ 脉冲）**：将 `completed_pending_persist` 显式映射为第三态 `settling`，在 `<article data-stream-phase={streamPhase}>` 上挂载属性供测试断言，状态点与状态文案（L1179、L1181；群聊头栏或状态指示位）按三态渲染，且 **L1197** 传给工具组的 `isRunning={stream.status === 'running'}` 保持不变（工具组在等待落库期间按完成态自动收起，与状态语义一致）：
        ```tsx
        const streamPhase =
          stream.status === 'failed'
            ? 'failed'
            : stream.status === 'completed_pending_persist'
              ? 'settling'
              : 'running';
        <span
          className={`status-dot ${
            streamPhase === 'failed'
              ? 'status-dot--err'
              : streamPhase === 'settling'
                ? 'status-dot--idle'
                : 'status-dot--run status-dot--pulse'
          }`}
        />
        <span>
          {streamPhase === 'failed'
            ? '执行失败'
            : streamPhase === 'settling'
              ? '正在保存'
              : '生成中'}
        </span>
        ```
     3. **`not_persisted` 失败告警横幅可达性（修复 `CenterEditorialStream.tsx` L1209-L1226 三元分支遮蔽）**：现有 L1209-L1226 在 `stream.text.length > 0` 时仅渲染 `<MarkdownView />` 而完全不渲染 `stream.errorMessage`。当 `stream.status === 'failed' && stream.failureReason === 'not_persisted'`（或 `stream.status === 'failed' && stream.text.length > 0`）时，必须在 `.turn-body` **上方**额外渲染 `<div className="stream-settle-warning" role="alert">{stream.errorMessage}</div>` 横幅，同时在下方完整保留已流式输出的 Markdown 正文、工具记录与复制/重试按钮。
   - **`completed_pending_persist → 移除`**：收到 `message.created` 且 `message.metadata.runId === runId` 时，调用 `clearPendingPersistTimer(runId)` 并在同一 store 更新事务中将该 `runId` 从 `liveStreamsByRunId` 删除（若 `message.created` 先于 `turn_completed` 到达，同样直接收敛删除）。
   - **`5000ms` 超时重同步与兜底**：定时器到期时先 `pendingPersistTimersByRunId.delete(runId)`，随即在超时回调入口执行状态守卫 `const buf = get().liveStreamsByRunId[runId]; if (buf?.status !== 'completed_pending_persist') return;`（防止排水期后已转入 `failed` 或已被清理的流被超时回调反向覆写）；若仍未命中 `message.created`，自动调用一次 `loadMessages(channelId, lastKnownMsgId)`（异步返回后再次确认 `get().liveStreamsByRunId[runId]?.status === 'completed_pending_persist'`）：
     - 若拉回消息命中 `metadata.runId === runId` → 删除 `liveStreamsByRunId[runId]`；
     - 若仍未命中 → 转为 `status: 'failed'`、`failureReason: 'not_persisted'`、`errorMessage: '本轮响应未能完成落库，已保留当前输出供复制或重试。'`，**完整保留已流式输出的 Markdown 正文、工具记录与一键复制按钮**。
   - **`turn_failed`、中止、重连、新增终态回收实现与 `reset()` 定时器清理**：
     - **`case 'agent.turn_failed'`（`chat-store.ts` L1085-L1096）分支首行清理定时器**：在 `EVENT_DRAIN_GRACE_MS = 1000`（`driver-run-service.ts` L66）排水期内若先收到 `agent.turn_completed`（进入 `completed_pending_persist` 并登记 `5000ms` 定时器）后又收到 `agent.turn_failed`（覆写为 `status: 'failed'` 及原始 `failureReason` / `errorMessage`），**分支首行必须调用 `clearPendingPersistTimer(runId)`**，杜绝残留定时器到期后把真实失败原因覆写为 `'not_persisted'` 或在 `loadMessages` 中误删错误卡片。
     - `abortChannel`（`chat-store.ts` L473-L498）与 `reconcileAfterDaemonReconnect`（L539-L560）：对 **`running` 与 `completed_pending_persist` 两种状态**的流调用 `clearPendingPersistTimer(runId)` 并一并转为 `failed`（`aborted` / `daemon_restarted` / `reconciled`），同时将残余运行中 `toolCalls` 封口。
     - **【新增】`pruneTerminalStreams(channelId?: string, options?: { readonly subtaskId?: string }): void`**（当前 `packages/web/src` 全仓不存在该函数，须在 `stores/types.ts` `ChatStoreActions` 与 `chat-store.ts` **新增**实现）：
       ```ts
       pruneTerminalStreams(channelId, options) {
         set((state) => {
           const nextStreams: Record<string, RunStreamBuffer> = {};
           let nextSubtaskMeta: Record<string, { planId: string; subtaskId: string }> | undefined;
           let changed = false;
           for (const [runId, buf] of Object.entries(state.liveStreamsByRunId)) {
             const inScope = channelId === undefined || buf.channelId === channelId;
             const matchedSubtask =
               options?.subtaskId === undefined ||
               buf.subtaskId === options.subtaskId ||
               state.subtaskDriverRunMetaByRunId[runId]?.subtaskId === options.subtaskId;
             // 严格限定为 completed | failed；严禁包含 completed_pending_persist，严禁调用 clearPendingPersistTimer(runId)
             const terminal = buf.status === 'completed' || buf.status === 'failed';
             if (inScope && matchedSubtask && terminal) {
               changed = true;
               if (state.subtaskDriverRunMetaByRunId[runId] !== undefined) {
                 nextSubtaskMeta ??= { ...state.subtaskDriverRunMetaByRunId };
                 delete nextSubtaskMeta[runId];
               }
               continue;
             }
             nextStreams[runId] = buf;
           }
           if (!changed) return {};
           return {
             liveStreamsByRunId: nextStreams,
             ...(nextSubtaskMeta !== undefined ? { subtaskDriverRunMetaByRunId: nextSubtaskMeta } : {}),
           };
         });
       }
       ```
       `completed_pending_persist` 严格被排除在回收集合之外，仅由上述 `message.created` 命中、`5000ms` 超时、`agent.turn_failed`、`abortChannel`、`reconcileAfterDaemonReconnect`（及频道删除）收敛。
     - **【新增】`case 'subtask_run.finished':` 事件处理器**（当前 `chat-store.ts` `handleDomainEvent` switch 仅有 L875 `case 'subtask_run.output':`，无 `subtask_run.finished` 分支；daemon 侧事件契约已在 `packages/shared/src/events/domain-events.ts` L239 / L322-L327 / L392 / L509 上线）：在 `chat-store.ts` L913 之后**新增** `case 'subtask_run.finished':`，当 `isObjectRecord(payload) && typeof payload['subtaskId'] === 'string'` 时调用 `pruneTerminalStreams(event.channel_id ?? undefined, { subtaskId: payload['subtaskId'] })`，及时释放已结束子任务在 `liveStreamsByRunId` 中的缓冲（避免长会话内存单调增长，且加 `subtaskId` 过滤不会误删同频道主对话尚未被新消息取代的 `failed` 错误卡片）。当同频道收到新的用户 `message.created` 时，同步调用 `pruneTerminalStreams(channelId)` 清理已被取代的历史 `completed | failed` 流。
     - **`reset()`（`chat-store.ts` L1142-L1144）同步清空模块级定时器**：在 `set(toInitialChatSnapshot())` 前遍历 `for (const runId of pendingPersistTimersByRunId.keys()) { clearPendingPersistTimer(runId); }`，确保 `pendingPersistTimersByRunId.clear()` 彻底执行，杜绝跨测试（如 `m4-challenger-web.test.tsx` L178 `beforeEach` 调用 `reset()`）的 `5000ms` 定时器串扰泄漏。

#### 3.2.4 「富元数据永不阻塞落库」防御契约
由于 `MessagesRepository.create()`（`packages/daemon/src/db/repositories/channels.ts` L507-L535）在写入 SQLite 前后执行严格 `MessageSchema.parse(...)`，一旦新增富元数据出现任何边界异常，未受保护的调用会直接抛错吞掉整条智能体回复。为此制定强制降级契约：
1. 在 `packages/daemon/src/planner/turn-timeline.ts` 提供 `safeBuildTurnMessageMetadata(legacyBase: MessageMetadata, enrichedPatch: Partial<MessageMetadata>, onWarn?: (reason: string) => void): MessageMetadata`：
   - 先对 `{ ...legacyBase, ...enrichedPatch }` 执行 `MessageMetadataSchema.safeParse(...)`；
   - 若校验通过，返回完整富元数据；
   - 若校验失败（如第三方驱动吐出非预期异常结构），记录脱敏诊断告警（不抛错），并**自动退回 `MessageMetadataSchema.parse(legacyBase)`**（`legacyBase` 完整保留 `runId`、`adapterId`、`model`、`effort`、`thinking`、`workTraceSteps`、`inspectedFiles`、`changedFiles`、`planId`、`relayHop` **以及纯工具回合的 `toolOnlyTurn`**，确保回退时也不会丢失 `toolOnlyTurn` 历史过滤标记）。
2. `dag-orchestrator.ts`（L2670-L2696 直连回复、L3433-L3460 规划回复）与 `delta-envelope.ts`（L972-L989 群聊回复）**三处落库点必须全部经由 `safeBuildTurnMessageMetadata` 构造 `metadata`**，确保富时间线升级对消息落库具备 `100%` 容错兜底。

---

### 3.3 顶部思考计时条与二级 Codex 工具/Shell 卡片（Q6, Q12）

#### 3.3.1 顶部思考计时组件 `TurnThinkingHeader.tsx`
- **触发条件**：
  - 流式进行中（`isRunning`）：始终在回合顶部显示紧凑单行状态头。
  - 已完成回合：当 `thinkingText` 非空，或 `durationMs !== undefined && durationMs >= 1000` 且包含思考/工具步骤时显示。
- **折叠与文案规范（Q12）**：
  - **默认折叠**（`defaultOpen = false`，无论流式进行中还是已完成，绝不默认撑开整屏英文思考文本）。
  - 流式进行中：`思考中 · 12s` + `ChevronDown` 图标（基于 `startedAt` 每秒跳动格式化：`12s`、`1m 05s`）；若当前尚无 `thinking` 文本但正在执行工具，显示 `执行中 · 12s`。
  - 已完成：`用时 12s` / `用时 10m`（不足 1 秒显示 `用时 <1s`；仅当存在非空 `thinkingText` 时渲染可点击按钮与旋转 `ChevronDown` 图标，带 `aria-expanded`；无 `thinkingText` 时仅作为静态轻量耗时标签）。
  - 展开态：左侧 `2px` 柔和竖线引导、次级字色（`--text-secondary`）、`var(--fs-ui)`（`14px`）渲染思考内容。

#### 3.3.2 连续工具聚合与二级 Shell 卡片 `TurnToolGroup.tsx`
在时间线渲染时，将相邻连续的 `tool_call` 节点自动归并为一组 `ToolCallGroup`（所有图标采用 `lucide-react` `14px` 线性图标，零 Emoji）：
1. **语义化组标题与图标映射**：
   - 纯 `bash`：`Terminal` 图标 + `运行了命令`
   - 纯 `read`：`FileText` 图标 + `已读取 N 个文件`（运行中：`正在读取文件…`）
   - 纯 `search`：`Search` 图标 + `已搜索代码`
   - 纯 `web` / `mcp`：`Globe` / `Wrench` 图标 + `已搜索网页` / `已调用工具`
   - 纯 `edit`：`FileEdit` 图标 + `已编辑 N 个文件`
   - 混合类别按出现顺序拼接最多两项核心动作（如 `Wrench` 图标 + `运行了命令 · 已搜索网页`）。
2. **四态折叠优先级（Q6）**：
   - `manualOpen !== null`（用户手动点过组切换按钮）→ 遵从用户选择；
   - `hasError || hasPendingPermission` → **自动展开**；
   - `isGroupRunning`（组内仍有工具 `status === 'running'`）→ **保持展开**，实时展示当前命令行与输出流；
   - 组内所有工具均 `finished` 且无报错/待审批 → **自动收起**为单行紧凑切换按钮（带 `aria-expanded` 属性；**收起态不挂载子面板 DOM** 以节省长会话节点数并避免已完成收起态 DOM 重复命中；注：由于运行期间 `isGroupRunning === true` 必须保持展开，运行期 E2E 文本等待断言仍须按 §5.1 收窄至 `.turn-body` 作用域）。
3. **展开态二级结构**：
   - **Shell / Bash 类**：渲染可折叠子行 `[Terminal 14px] <单行 summary> [ChevronDown]`（若组内仅有 1 条命令，或该命令正在运行/报错，默认展开其 Shell 卡片）：
     - **Codex Shell 卡片视觉**：圆角边框卡片（`border-radius: 10px; border: 1px solid var(--border-hairline); background: var(--bg-sidebar)`）：
       - 顶栏：左侧 `Shell` 标签（`13px`），右侧 `Copy` 图标复制命令按钮（若 `inputTruncated === true`，在顶栏附加轻量标签 `参数过长已省略`）；
       - 命令区：`$ <command || summary>`（等宽字体 `13px`，自动换行）；
       - 输出区：最大高度 `220px` 的可滚动等宽文本区（`overflow: auto`）；若当前仅返回了列表级 `1 KiB` 截断预览（`outputTruncated === true`），展开卡片时可点击“查看完整输出”向后端拉取完整输出；
       - 底栏：左侧按需显示 `查看完整输出` 按钮（若拉取返回 `410 OUTPUT_EVICTED`，降级显示柔和提示 `历史详细日志已过期清理，当前展示内联摘要`），右侧显示 `Check` 图标 + `成功` 或 `X` 图标 + `失败`。
   - **文件读取 / 编辑 / 搜索类**：渲染紧凑单行 `[FileText/FileEdit/Search 14px] <蓝色可点击文件路径按钮>`，点击路径直接调用既有 `useWorkbenchStore.getState().openFileTab({ channelId, workspaceId, path, intent: 'content', source: 'chat' })` 在右侧工作台打开对应文件标签页。
4. **移除底部冗余只读条**：删除 `CenterEditorialStream.tsx`（**L1117-L1136**）中的 `.inspected-files-bar`（`只读查看 N 个文件`），仅在 `changedFiles.length > 0` 时渲染 `ChangedFilesStrip`。

---

### 3.4 完整 GFM 流式安全 Markdown 引擎（Q5）

#### 3.4.1 依赖选型、既有高亮模块升级与 `urlTransform` 安全策略
1. **轻量纯 ESM 依赖组合与增量升级既有 `lib/syntax-highlight.ts`**：
   - `packages/web/package.json` 引入并锁定纯 JS ESM 依赖 `"react-markdown": "10.1.0"`、`"remark-gfm": "4.0.1"`、`"lowlight": "3.3.0"`（零 `dangerouslySetInnerHTML`，完整支持 GFM 表格、列表项内嵌多段/表格/代码块、任务列表、删除线）。
   - **在既有 `packages/web/src/client/lib/syntax-highlight.ts`（289 行）上增量升级（不新建重复模块）**：
     - 引入 **`lowlight` 根入口（`lowlight@3.3.0` 的 `package.json` `"exports": "./index.js"` 唯一暴露入口，内置 `common` 语法集覆盖 15 种目标语言中的 14 种：`typescript`、`javascript`、`xml`、`css`、`json`、`bash`、`python`、`rust`、`go`、`sql`、`yaml`、`ini`、`markdown`、`diff`）+ `highlight.js/lib/languages/powershell` 显式补齐第 15 种语言 `powershell`**，扩展 `detectLanguageFromPathOrHint`（L26-L92）覆盖上述语言映射；同步将封闭联合类型 **`LanguageFamily`（`syntax-highlight.ts` L13-L24，原 11 成员）**加宽为覆盖全部 15 种注册语言 + `'plain'` 的联合类型，并补齐穷尽映射表 **`KEYWORDS_BY_LANG`（L94，`Readonly<Record<LanguageFamily, ...>>`）**与 `lowlight` 语法路由的全部键（避免穷尽 `Record<LanguageFamily, ...>` 缺键编译失败）：
       ```ts
       // packages/web/src/client/lib/syntax-highlight.ts
       import { common, createLowlight } from 'lowlight';              // 根入口是 exports 唯一暴露的子路径
       import powershell from 'highlight.js/lib/languages/powershell';  // common 覆盖 15 种中的 14 种，仅缺 powershell

       const lowlight = createLowlight(common);
       lowlight.register({ powershell });
       ```
     - **完整保留既有两道性能降级闸门** `MAX_HIGHLIGHT_LINE_LENGTH = 1_000`（L10，**改为 `export const MAX_HIGHLIGHT_LINE_LENGTH = 1_000`** 便于后续新增断言直接引用；`file-workbench.test.tsx` L219-L223 现有断言使用硬编码 1200 字符，无需改动）与 `export const MAX_HIGHLIGHT_TOTAL_LINES = 5_000`（`syntax-highlight.ts` **L10-L11**），超限行/超限代码块直接无损退回纯文本渲染，杜绝超长单行卡死主线程；
     - **保留既有导出与样式类名契约**：将 `lowlight` HAST 节点映射至既有 `SyntaxTokenKind`（L3）的 `.tok-kw`、`.tok-str`、`.tok-cmt`、`.tok-num`、`.tok-type`、`.tok-fn`、`.tok-attr` 类名，并保留 `tokenizeCodeLine`（L270）/ `renderHighlightedLine`（L275）导出签名，确保 `FileWorkbenchViewer.tsx`（`.wb-source-table .tok-kw`）与 `file-workbench.test.tsx`（L214-L223）零破坏通过。
2. **自定义 `urlTransform`（含 `react-markdown@10` 预编码双路校验与解码契约）、保留 `isSafeMarkdownHref` 与既有组件 Props 契约**：
   - **继续导出 `isSafeMarkdownHref`**（`MarkdownView.tsx` **L42-L76** / `components/ui/index.ts`），并保留 `<AuthenticatedWorkspaceImage />`（L78+，严格 Bearer Blob 请求 `/files/raw`，同步透传可选 `subtaskId` / `runId`、产出的 `<img className="md-workspace-img">` 绝不拼接 `?token=`）与 `MarkdownViewProps` 全部既有属性（`baseFilePath`、`workspaceId`、`channelId`、`knownFiles`、`knownTopLevelDirs`、`onOpenFilePath`，按需扩展可选 `subtaskId` / `runId`），确保 `left-center.test.tsx`（L36, L394-L401）与 `FileWorkbenchViewer.tsx` 零破坏。
   - **`urlTransform` 输入预处理（`react-markdown@10` 实测百分号预编码硬约束）**：
     - **实测依据**：`react-markdown@10.1.0` 在调用 `urlTransform` **之前**已对 Markdown 源 `href` 执行百分号编码——例如 `/\evil.com` 传入 `urlTransform` 时实为 **`/%5Cevil.com`**，`\\evil.com` 实为 **`%5Cevil.com`**，`docs/设计方案.md#L12` 实为 **`docs/%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md#L12`**。若仅对编码后的字符串判断 `startsWith('/\\')` 或委托 `isSafeMarkdownHref('/%5Cevil.com')`（命中 `MarkdownView.tsx` **L52** `startsWith('/')` 返回 `true`），会导致反斜杠开放重定向绕过拦截（打破 `left-center.test.tsx` **L436-L437**），且中文路径未解码交给 `parseFileTarget`（`path-linkifier.ts` L78）会触发 daemon `404 FILE_NOT_FOUND`。
     - **双路拦截与单次解码契约**：为 `<ReactMarkdown>` 传入 `urlTransform={codexMarkdownUrlTransform}`（替代默认清空 `file://`、`D:/x`、`App.tsx:46` 的 `defaultUrlTransform`），在「原始编码值 `trimmed`」与「单次解码值 `decoded = safeDecode(trimmed)`」上**同时**执行黑名单拦截，再委托白名单判定，并对本地文件路径返回解码值：
       ```ts
       function safeDecode(raw: string): string {
         try {
           return decodeURIComponent(raw);
         } catch {
           return raw;
         }
       }

       export function codexMarkdownUrlTransform(rawHref: string): string {
         const trimmed = rawHref.trim();
         if (trimmed.length === 0 || /[\x00-\x20]/.test(trimmed)) return '';
         const decoded = safeDecode(trimmed);
         // react-markdown@10 已对 href 做百分号编码，必须在「原始值」与「解码值」上各判一次
         for (const c of [trimmed, decoded]) {
           // 拦截全部 ASCII 控制字符（0x00-0x1F 与 0x7F；允许 decoded 中由 %20 解码出的合法路径空格 0x20）
           if (/[\x00-\x1F\x7F]/.test(c)) return '';
           if (c.startsWith('//') || c.startsWith('/\\') || c.startsWith('\\')) return '';
           // 高危协议：剥离全部空白后大小写不敏感匹配（覆盖 javascript:alert(1)#L10 / java%09script: / DATA:text/html,x:10）
           if (/^(?:javascript|vbscript|data|blob):/i.test(c.replace(/\s+/g, ''))) return '';
         }
         // 白名单协议与本地路径兜底校验（isSafeMarkdownHref 放宽 L64/L73 对已解码合法空格 0x20 的检查，仍拒 [\x00-\x1F\x7F]；须与 path-linkifier.ts L235 isLocalFileHref 成对同步放宽，见 §3.5.2(1)）
         if (!isSafeMarkdownHref(decoded)) return '';
         // 外部 http/https/mailto 链接保留原始编码（不破坏查询串 ?q=a%26b）；合法本地路径一律返回单次解码值供 parseFileTarget 直接消费
         if (/^(?:https?:|mailto:)/i.test(trimmed)) return trimmed;
         return decoded;
       }
       ```
     - 已实测确认：`react-markdown@10` 默认不启用 `rehype-raw`，对原始 HTML 标签执行实体转义（产出 `&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;`），原生满足 `left-center.test.tsx` **L438-L439**；`remark-gfm` 原生满足 `snake_case` / `foo__bar__baz` / `_hello_world_` 等 **L441-L458** 全部词边界断言，无需额外定制插件。
   - 自定义 `a` 组件收到空 `href`（被拦截链接）时退化渲染为纯 `<span>{children}</span>`（保持与 `left-center.test.tsx` L437 `<span>redirect</span>` 一致；完整五分支路由契约见 §3.5.2(1)）。
3. **标题 `id` 与文内锚点契约（沿用 `slugifyHeading` + `usedSlugs`，零新增依赖）**：
   - `react-markdown@10.1.0` 默认产出的 `<h1>`–`<h6>` 不携带 `id` 属性；为保证 §3.5.2(1) 分支 2 的文内锚点（`[…](#section)`）可达，自定义 `h1`–`h6` 组件必须沿用本仓已导出的 `slugifyHeading`（`packages/web/src/client/lib/path-linkifier.ts` **L328-L337**）+ 单次 `<MarkdownView />` 渲染周期内新建的 `const usedSlugs = new Map<string, number>()` 去重逻辑（对齐 `MarkdownView.tsx` **L657-L671**）：
     - **纯文本提取规则**：通过辅助函数递归遍历 `children` 提取 `string` / `number` 文本（对数组、`Fragment` 及 `<code>`/`<strong>`/`<em>`/`<a>` 等内联元素的 `props.children` 递归拼接，**跳过 `img` 元素与 `null` / `undefined` / `boolean` 节点**），计算 `rawSlug = slugifyHeading(headingText)`，当 `rawSlug.length > 0` 时按 `seen === 0 ? rawSlug : \`\${rawSlug}-\${seen}\`` 挂载 `id` 属性（`rawSlug.length === 0` 时不挂 `id`，零破坏 `file-workbench.test.tsx` **L372** `h1#交付报告`）；
     - **每渲染周期局部实例约束**：**严禁将 `usedSlugs` 实现为 `useRef` 或模块级 Map**，必须在 `<MarkdownView />` 每次函数渲染体内直接 `new Map<string, number>()`，确保重渲染与 React 19 `StrictMode` 双调用下标题 `id` 后缀完全幂等、不发生 `heading → heading-1` 漂移。
   - **明确不引入 `rehype-slug`**（避免为单一 helper 增加第三方依赖，保持与既有 Unicode 标题 slug 规则完全一致）。

#### 3.4.2 流式未闭合语法稳定器 `stabilizeStreamingMarkdown(content, isStreaming)`
当 `isStreaming === true` 时，在送入 AST 解析前对尾部未闭合 token 做无损补全（仅作用于渲染入参，不修改 store 原始文本）：
- 若围栏代码块 ```` ``` ```` 出现奇数次，在末尾补 `\n``` `；
- 若最后一行存在未配对的行内反引号 `` ` `` 或粗体 `**`，临时闭合；
- 若末尾存在半截 Markdown 链接 `[标题](未闭合路径`，暂渲染为纯文本 `标题` 直至 `)` 闭合，消除流式吐字过程中的裸路径闪烁。

#### 3.4.3 Codex 表格、嵌套列表与代码块样式规范（兼容既有工作台 DOM 选择器）
- **GFM 表格（对齐截图 4，保留 `.md-table-wrapper` / `table.md-table` 类名）**：
  - 外层包裹 `<div className="md-table-wrapper markdown-table-wrap" tabIndex={0} role="region" aria-label="数据表格">`，内部为 `<table className="md-table">`（兼容 `file-workbench.test.tsx` L612 与 `file-workbench-e2e.mjs` L298）。
  - **无外框、无竖线**（`border-collapse: collapse; width: 100%`）：表头 `th` 左对齐、`font-weight: 600`、底部 `1px solid var(--border-strong)`；数据行 `td` 底部 `1px solid var(--border-hairline)`，`padding: 10px 12px`，单元格内支持行内代码胶囊与蓝色文件链接。
- **多层级图文/表格嵌套列表与任务列表（对齐截图 4）**：
  - `ol` / `ul` 支持 `li > p + .md-table-wrapper + p` 多块级子节点缩进对齐；任务列表复选框保留 `<input type="checkbox" className="md-task-checkbox" ... />`（兼容 `file-workbench-e2e.mjs` L299）。
- **围栏代码块**：
  - 圆角卡片含浅色顶栏（显示语言名与右上角 `Copy` 图标复制按钮，字号 `>= 13px`）+ `syntax-highlight.ts`（`lowlight` 根入口 + `highlight.js/lib/languages/powershell`）语法高亮代码体。

---

### 3.5 蓝色文件链接双识别与系统提示词注入（Q8, Q11）

#### 3.5.1 通过 `SessionOverlay` 的 `extraInstructions` 追加单行文件引用规范
经核实，`assembleSystemPrompt`（`packages/daemon/src/overlay/prompt-assembler.ts` L85-L154）的实际挂载入口位于 `packages/daemon/src/overlay/session-overlay.ts`（L134-L150），且第 L148 行已原生支持透传 `extraInstructions`（在 `prompt-assembler.ts` L138-L144 按条目 `constraints.map((item) => \`- \${item}\`)` 渲染至 `## Session Constraints` 段落）。
- **两条强制注入约束**：
  1. **严禁改动 `prompt-assembler.ts`，严禁覆盖既有 `internalOpts.extraInstructions`**：在 `packages/daemon/src/server/driver-run-service.ts`（**L878-L881**）构建会话运行叠加层参数时，群聊路径已由 `delta-envelope.ts`（L369/L719/L810/L823/L873 `buildRoomSystemInstructions()`）传入房间角色与参与者指令；因此**必须以数组追加方式合并 `[...(internalOpts?.extraInstructions ?? []), FILE_CITATION_RULE]`**，仅当 `workspace.kind !== 'virtual'` 时追加，绝不可覆盖原数组。
  2. **规则文本必须为严格不含换行符的单行字符串**（防止破坏 `prompt-assembler.ts` L142 的 `- ${item}` 单行列表结构）：
     ```text
     When referencing files or specific code lines from the workspace in your response, format them as Markdown links using workspace-relative forward-slash paths and #L<line> anchors (for example: [请求构造](internal/gateway/idaas.go#L118) or [App.tsx](packages/web/src/client/App.tsx#L46-L60)); keep non-file identifiers, CLI commands, and HTTP route paths (such as /api/health) as regular inline code.
     ```

#### 3.5.2 增量扩展既有 `packages/web/src/client/lib/path-linkifier.ts`（不新建重复解析模块）
复用并在既有 `packages/web/src/client/lib/path-linkifier.ts`（337 行，已实现 `ParsedFileTarget` L1、`parseFileTarget` L78、`foldPathToWorkspaceRelative` L139、`resolveRelativeFilePath` L166、`isLocalFileHref` L203、`isClickableBacktickPath` L244-L316）与 `MarkdownView.tsx` 上做增量升级：

1. **显式 Markdown 链接 `[label](href)` 五分支穷尽契约与 `isLocalFileHref` 成对放宽（保留 `a.md-anchor-link` 与 `a.md-local-file-link` 选择器）**：
   - **强制成对放宽 `isLocalFileHref`（`packages/web/src/client/lib/path-linkifier.ts` L235）**：`isLocalFileHref`（L203-L236）第 **L235** 行必须与 `isSafeMarkdownHref`（`MarkdownView.tsx` **L64/L73**）同步由 `return !/[\x00-\x20]/.test(trimmed);` 放宽为 **`return !/[\x00-\x1F\x7F]/.test(trimmed);`**，使 `docs/my%20file.md#L3` 经 `codexMarkdownUrlTransform` 单次解码出的合法空格路径（`0x20`）可达下方分支 4 蓝色文件链接，同时使 `MarkdownView.tsx` L195 本地带空格图片路径正确命中 `<AuthenticatedWorkspaceImage />`。
   - **自定义 `a` 组件严格按以下五分支顺序穷尽分派（严禁落回 `react-markdown` 默认 `a` 组件产出未审计裸 `href`）**：
     1. **`href` 为空**（被 `codexMarkdownUrlTransform` 拦截）→ `<span>{children}</span>`（§3.4.1(2) 既有，对齐 `left-center.test.tsx` L437 `<span>redirect</span>`）。
     2. **`href` 以 `#` 开头**（文内锚点，配合 §3.4.1(3) `slugifyHeading` 标题 `id`）→ `<a href={href} className="md-anchor-link" onClick={(e) => { e.preventDefault(); if (typeof globalThis.document !== 'undefined') { globalThis.document.getElementById(href.slice(1))?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }); } }}>{children}</a>`（完整保持 `MarkdownView.tsx` **L247-L264** 现有行为）。
     3. **`href` 为 `http://` / `https://` / `mailto:`**（大小写不敏感）→ 外部链接 `<a href={href} target="_blank" rel="noopener noreferrer">{children}</a>`（Codex 蓝，无 `‹/›` 前缀）。
     4. **`isLocalFileHref(href) === true`**（`path-linkifier.ts` L203-L236，覆盖 `file:///...`、Windows 盘符 `D:/...`、含已解码合法空格的本地相对路径及 `#L118` / `#L118-L125` / `:118:5` 锚点）：
        - **禁止二次解码**：自定义 `a` 组件收到的本地 `href` 已由 `codexMarkdownUrlTransform` 完成单次 `safeDecode` 解码，**必须直接原样传给 `resolveTargetWithBase(href, baseFilePath)` 与 `parseFileTarget(href)`，严禁再次调用 `decodeURIComponent`**（防止 `%2520` 类字面百分号文件名发生双重解码错位）；
        - **明确定义 `resolvedTarget`（`onOpenFilePath` 唯一合法入参）**：`const resolvedTarget = resolveTargetWithBase(href, baseFilePath)`（复用 `MarkdownView.tsx` **L148-L163** 既有实现：非 `/` 开头、非 `file://`、非 Windows 盘符时按 `baseFilePath` 所在目录做 `resolveRelativeFilePath` 相对解析，并**原样保留 `#L118` / `#L118-L125` 锚点后缀**）；`onOpenFilePath` 的入参**必须是该 `string`**（`MarkdownViewProps.onOpenFilePath?: (rawTargetPath: string) => void`，`MarkdownView.tsx` **L37**，对齐既有 **L266-L277**），**严禁传入 `parseFileTarget()` 的返回对象或 `parsed.path`**（零破坏 `file-workbench.test.tsx` **L396** 的 `clicked[1] === 'docs/design/SPEC.md#L10'`）；
        - `parseFileTarget(href)`（`path-linkifier.ts` **L78**）**仅用于**提取 `lineStart` / `lineEnd` 以计算显示标签后缀（` (line 118)` 或 ` (lines 118–125)`），**不得**作为 `onOpenFilePath` 入参；
        - 渲染为 `<a href={href} className="md-local-file-link codex-file-link" onClick={(e) => { e.preventDefault(); e.stopPropagation(); onOpenFilePath?.(resolvedTarget); }}>`（保留 `a.md-local-file-link` 以兼容 `file-workbench.test.tsx` L392/L624 与 `file-workbench-e2e.mjs` L357/L361）：颜色 `var(--link-file)`，默认无下划线，`:hover` 显下划线；前置等宽代码符号 `<span className="codex-file-glyph mono" aria-hidden="true">{'‹/›'}</span>`（强制指定 `font-family: var(--font-mono); font-size: var(--fs-code)`，零 Emoji）；主文本为 `label`，若解析出了 `lineStart` 且 `label` 中未包含该行号标记，自动追加 ` (line 118)` 或 ` (lines 118–125)`。
     5. **其余一律退化** → `<span>{children}</span>`（兜底闭合任何非空、非 `#`、非 `http/https/mailto` 且 `isLocalFileHref === false` 的输入，严禁渲染未审计 `<a>`）。
2. **反引号行内代码 `` `token` `` 增量加固（扩展 `isClickableBacktickPath` L244-L316，保留 `button.md-file-chip` 选择器）**：
   - **完整保留既有排除规则**（L250-L297：长度 `<2` 或 `>320`、空白字符、前导 `-` CLI 标志、非 `file://` URI scheme、`COMMON_MIME_TYPES`、不在 `knownTopLevelDirs` 中的 `@scope/pkg` 包名，确保 `file-workbench.test.tsx` L200-L212 全部断言原样通过）。
   - **新增两条精确过滤增量**：
     - **排除引号与 Shell 操作符**：凡包含 `["'|<>&$;]` 的命令片段一律返回 `false`；
     - **排除 `/` 开头的 HTTP API 路由**：当 `trimmed.startsWith('/')`（如 `/saaslogin/oauth2/v1/token`、`/api/workspaces`、`/token`）且剥离锚点后的路径不在当前会话 `knownFiles` 集合中（也非已知存在的本地绝对文件路径）时返回 `false`，保持灰色行内代码胶囊；
     - **Unicode 中文路径与工具 `targetPaths` 聚合**：多段相对路径段校验启用 Unicode `/u` 兼容（支持中文目录/文件名与括号如 `docs/设计方案.md#L12`、`oauth(1).html`），并在 `CenterEditorialStream.tsx` 构造 `knownFiles` 时一并合入 `metadata.timeline[].targetPaths` 与实时流工具 `targetPaths`。
   - 命中时在 `MarkdownView.tsx` 中渲染为 `<button type="button" className="md-file-chip codex-file-link" onClick={(e) => { e.stopPropagation(); onOpenFilePath?.(resolveTargetWithBase(trimmed, baseFilePath)); }}>`（**必须经 `resolveTargetWithBase`（`MarkdownView.tsx` L148-L163，对齐既有 L220-L232）做 `baseFilePath` 相对解析，严禁直接传裸 `trimmed`**，以零破坏 `file-workbench.test.tsx` **L396** 的 `clicked[0] === 'docs/AGENTS.md'`；保留 `button.md-file-chip` 兼容 `file-workbench.test.tsx` L382/L604 与 `file-workbench-e2e.mjs` L336-L346）。

---

### 3.6 右侧双模式工作台复用、安全读文件增量与外部 IDE 行号跳转（Q2, Q7, Q9）

#### 3.6.1 复用并扩展既有 `WorkspaceFileService` 与新增完整工具输出 API
1. **复用并扩展既有 `WorkspaceFileService.getFileContent()` 与 `GET /api/workspaces/:id/files/content`（不新建并行读文件接口）**
   - **架构对齐**：复用已上线的 `packages/daemon/src/services/workspace-file-service.ts`（`resolveEffectiveRoot` L447-L498、`collectExternalProvenanceSet` L572-L625、`resolveTargetFile` L627-L733、`getFileContent` L987-L1125、`getRawImageFile` L1127-L1175）、路由 `packages/daemon/src/server/v4-file-routes.ts`（L141-L164 `GET /api/workspaces/:id/files/content` 与 L167-L207 `GET /api/workspaces/:id/files/raw`）、契约 `packages/shared/src/api/v4-files.ts`（L82-L121）与前端 `packages/web/src/client/lib/api-client.ts`（L875-L905）。
   - **Query 与 Response Schema 可选增量扩展（`packages/shared/src/api/v4-files.ts` L82-L115，双路由同步接线）**：
     - **`/files/content` 与 `/files/raw` 双路由同步接线**：`GetWorkspaceFileContentQuerySchema`（`v4-files.ts` L82-L86）被 `/files/content`（`v4-file-routes.ts` L141-L164）与 `/files/raw`（L167-L207）**两条路由共用**。新增可选参数 `subtaskId: EntityIdSchema.optional()` 与 `runId: EntityIdSchema.optional()` 时，**必须同时更新两处路由与服务方法**：
       1. `/files/content`：`v4-file-routes.ts` **L146** `ensureUniqueQueryParams(ctx.searchParams, ['channelId', 'path', 'subtaskId', 'runId'])` 与 **L149** `rawQuery` 装配循环；
       2. `/files/raw`：`v4-file-routes.ts` **L179** `ensureUniqueQueryParams(ctx.searchParams, ['channelId', 'path', 'subtaskId', 'runId'])` 与 **L182** `rawQuery` 装配循环（确保子任务工作树内 `<AuthenticatedWorkspaceImage />` 加载 `img.md-workspace-img` 命中同一工作树根，并保持重复参数拒绝契约）；
       3. `WorkspaceFileService.getFileContent`（L987）与 `getRawImageFile`（L1127）共用同一扩展后的 `resolveTargetFile` / `resolveEffectiveRoot`，前端 `api-client.ts` 的文本与图片读取方法同步透传 `subtaskId` / `runId`。
     - **`FileContentDirectoryResponseSchema`（L90-L96）与 `FileContentFileResponseSchema`（L98-L114）可选字段扩展**（对既有调用方 100% 向后兼容；注：完整文件原始字节大小直接复用既有 `sizeBytes: NonNegativeSafeIntSchema` L108 / `workspace-file-service.ts` L1040 `stat.size`，**不重复引入冗余字段 `totalBytes`**）：
       ```ts
       export const FilePreviewSourceRootSchema = z.enum([
         'subtask_worktree',
         'channel_worktree',
         'plan_integration_worktree',
         'workspace_repo',
         'inspected_external',
       ]);
       // 并入 FileContentDirectoryResponseSchema (v4-files.ts L90-L96)：
       sourceRoot: FilePreviewSourceRootSchema.optional(),
       degraded: z.boolean().optional(),

       // 并入 FileContentFileResponseSchema (v4-files.ts L98-L114)：
       sourceRoot: FilePreviewSourceRootSchema.optional(),
       degraded: z.boolean().optional(),
       totalLines: NonNegativeSafeIntSchema.optional(),
       ```
   - **新增 `stripWindowsVerbatimPrefix` helper（TS 侧首次引入）**：
     - `stripWindowsVerbatimPrefix` 目前在 TypeScript daemon 中**不存在**（仅存在于 Rust `packages/desktop/src-tauri/src/commands.rs` L100-L109）。本次在 `packages/daemon/src/services/workspace-file-service.ts` 中**新增并 `export function stripWindowsVerbatimPrefix(rawPath: string): string`**（将 `\\?\UNC\server\share\...` 转为 `\\server\share\...`，将 `\\?\D:\...` 转为 `D:\...`），在 `resolveCanonicalPath`（L208-L231）出口与响应 `resolvedPath` 上统一剥离 `\\?\` 前缀。
   - **根目录解析扩展：接入 `subtaskId` 子任务工作树与清理降级标记（扩展 `resolveEffectiveRoot` L447-L498）**：
     - 向 `WorkspaceFileServiceOptions`（L152-L166）可选注入 `subtasksRepo?: SubtasksRepository` 与 `subtaskRunsRepo?: SubtaskRunsRepository`（`packages/daemon/src/db/repositories/plans.ts` L387、L606）：
       1. **`subtaskId` 直查优先**：前端已知子任务上下文（`subtaskDriverRunMetaByRunId`，`chat-store.ts` L892-L895）时传入 `subtaskId`，服务端按 `subtasksRepo.findById(subtaskId)` 直取 `subtaskWorktreePath`（对应 `migrations.ts` L360 `subtask_worktree_path`，同时校验归属当前 `workspace.id`）。
       2. **`runId` 白名单后缀精确匹配兜底**：若未传 `subtaskId` 而仅传入 `runId`，由于 `subtask_runs.id` 为 `sr_*`（`dag-orchestrator.ts` L1238），而 `subtask_runs.process_run_id` 对 Codex app-server / OpenCode serve 分别带 `_appsrv` / `_serve` 后缀（`packages/daemon/src/drivers/_shared/driver-process-info.ts` **L9-L18** 明令 *"Consumers must look this id up VERBATIM; never strip or parse suffixes off it"*），必须通过白名单常量 `DRIVER_PROCESS_RUN_ID_SUFFIXES = ['', '_appsrv', '_serve'] as const` 生成精确候选集 `process_run_id IN (runId, `${runId}_appsrv`, `${runId}_serve`)` 查询 `subtask_runs`（严禁写永不匹配的 `id = runId` 或解析剥离后缀）。
       3. **频道活动快照 → 活动计划集成工作树 → 主工作区优雅降级**：依次检查上述子任务工作树、频道活动 `worktree_snapshots`（L454-L462）、活动计划 `integrationWorktreePath`（L465-L494）；若任一数据库记录存在非空工作树路径但磁盘目录已因合入/丢弃/LRU 回收而不存在（`!fs.existsSync(p)`），自动继续回退至 `workspace.repoPath`，并在文件与目录响应中标注 `sourceRoot: 'workspace_repo'`、`degraded: true`（绝不因工作树回收返回 404）。
   - **`resolveTargetFile`（L627-L733）与 `collectExternalProvenanceSet`（L572-L625）安全补强**：
     > **审计安全禁令**：严禁调用 `fs-security.ts`（L256-L358）中的 `openExistingRegularFileNoFollow`（`win32` 无 `O_NOFOLLOW`、POSIX `assertOwnedByCurrentUid` 误拒跨 UID 仓库文件，且含 `chmod` 能力）；保留 `WorkspaceFileService` 既有 `isSensitiveDeniedPath`（L252）与 `.git` 元数据拦截，并在 `resolveTargetFile()` 内补充以下三项防逃逸检查：
     1. **前置统一 NTFS ADS 与控制字符拦截（位于绝对→相对路径折叠之前）**：在 `stripFileScheme(rawRequestedPath)`（L638）之后、**进入 `isAbsoluteInput(cleaned)` 分支及工作区内绝对→相对路径折叠（L645-L660，覆盖 `v4-file-routes.test.ts` L115-L127 场景）之前**执行统一语法校验：拒绝任何含控制字符（`[\x00-\x1F]`）的请求路径；先仅对起始 Windows 盘符位 `^[A-Za-z]:(?=[\\/])`（首个 `:`）做单次豁免，**其后任何路径段只要包含 `:`（如 `a.txt:secret` 或 `D:\repo\a.txt:secret` 的 NTFS 备用数据流 ADS）一律立即抛出 `400 INVALID_PATH`**；对相对路径同时拒绝独立 `.` 段、盘符前缀与 UNC 前缀。
     2. **逐段 `lstatSync` 拒绝符号链接与 NTFS Junction（`ENOENT` / `ENOTDIR` 必须 `break`）**：参照 `diff-revert-service.ts`（**L217-L230**），对工作区内路径（含 L649-L660 由绝对路径折叠回来的内部路径）从 `realRoot` 起按段逐级拼接并执行 `fs.lstatSync(cur)`：
        - 任一段 `lst.isSymbolicLink() === true`（覆盖 POSIX Symlink 与 Windows Symlink / NTFS Junction）立即抛出 `DaemonServiceError(400, 'SYMLINK_REJECTED', ...)`；
        - **`lstatSync` 抛出 `ENOENT` 或 `ENOTDIR` 时必须立即 `break` 终止段遍历（严禁在此处抛错或映射 `404`）**，与 `diff-revert-service.ts` L217-L230 完全一致——确保磁盘已删除但属于 git 跟踪删除的文件仍能继续进入 `getFileContent`（L993-L1021）计算 `gitStatus === 'deleted'` 并返回 `200 { kind: 'file', exists: false, isDeleted: true }`（零破坏 `v4-file-routes.test.ts` **L198-L210**）；外部绝对路径的逐段 `lstatSync` 非符号链接校验**必须在 `isSensitiveDeniedPath`（L664-L675）与 `collectExternalProvenanceSet` 白名单授权通过（`resolveTargetFile` L677-L686）之后执行**，确保未授权的外部软链路径先返回 `403 PATH_NOT_AUTHORIZED` 而非 `400 SYMLINK_REJECTED`（杜绝未授权外部路径存在性泄露）。
     3. **显式化并加固 `collectExternalProvenanceSet`（L582-L597）的 `realRoot` 基准解析与外部过滤**：在既有 `path.resolve(effectiveRoot, clean)`（L587-L591）与永不抛错的 `resolveCanonicalPath`（L208-L231）基础上，同步纳入 `msg.metadata.timeline` 中 `tool_call` 节点的 `targetPaths`，并显式加固：
        - `abs = isAbsoluteInput(clean) ? path.resolve(clean) : (realRoot !== null ? path.resolve(realRoot, clean) : null)`（保持以规范化 `realRoot` 为基准，绝不相对进程 `cwd`）；
        - **保留既有 L595 原始绝对路径入集项**：当 `realRoot === null || !isPathInsideRoot(abs, realRoot)` 时保留 `allowed.add(normalizeComparablePath(abs))`（确保会话已读外部文件事后被删除时仍通过白名单进入 `statSync` 返回 `404 FILE_NOT_FOUND`，而非退化为 `403 PATH_NOT_AUTHORIZED`）；
        - `let real: string; try { real = stripWindowsVerbatimPrefix(fs.realpathSync.native(abs)); } catch { continue; }`（遇 `ENOENT` / `ENOTDIR` 静默 `continue`，不中断其余白名单条目）；
        - **先剔除工作区内路径**：若 `realRoot !== null && isPathInsideRoot(real, realRoot)` → 已属工作区内路径，无需加入外部白名单集合；其余外部真实路径经 `normalizeComparablePath(real)` 入集比对。
   - **完整 HTTP 错误码映射表（所有 `lstatSync` / `statSync` / `realpathSync.native` / `openSync` 必须各自 `try/catch` 按表映射，严禁冒泡为 `500`）**：

     | 触发条件 | HTTP 状态码 | 错误码 `code` / 响应行为 |
     | :--- | :--- | :--- |
     | `workspace.repoPath === null`（`virtual` 工作空间）且请求相对路径 | `409` | `WORKSPACE_HAS_NO_FILES`（将 `workspace-file-service.ts` L698-L704 原 `400 INVALID_PATH` 升级为语义化 `409`，既有测试无冲突；经 `inspectedFiles` 授权的外部绝对路径仍正常只读） |
     | `path` 缺失/空/含 NUL/控制字符、相对路径含 `.` 段/盘符/UNC、或除起始盘符位外任意段含 `:`（NTFS ADS） | `400` | `INVALID_PATH` |
     | 路径含 `..` 越界遍历、`.git` 元数据路径或命中 `isSensitiveDeniedPath`（`stateDir`/`~/.ssh`/`.env*`） | `403` | `PATH_FORBIDDEN`（与 `v4-file-routes.test.ts:284, 343` 既有契约一致） |
     | 任一段 `lstatSync` 检出符号链接或 Windows NTFS Junction（`isSymbolicLink() === true`） | `400` | `SYMLINK_REJECTED` |
     | **段遍历阶段** `lstatSync` 抛 `ENOENT` 或 `ENOTDIR` | `—` | **不映射错误，立即 `break` 终止段遍历并继续后续流程**（对齐 `diff-revert-service.ts:217-230`，保障已删文件 `gitStatus` 分流可达） |
     | **目标解析后** `statSync`（`getFileContent` L1001 / `getRawImageFile` L1146）或 `openSync`（L1044）抛 `ENOENT` / `ENOTDIR` | `404`（特例 `200`） | `FILE_NOT_FOUND`（特例：非外部路径且 `gitStatus === 'deleted'` 时按 `v4-file-routes.test.ts:198-210` 返回 `200 { kind: 'file', exists: false, isDeleted: true }`） |
     | `statSync` / `openSync` 抛 `EACCES` 或 `EPERM` | `403` | `FILE_PERMISSION_DENIED` |
     | 目标为目录（`stat.isDirectory() === true`） | `200` | `{ kind: 'directory', sourceRoot, degraded, ... }`（与 `v4-file-routes.test.ts:130-139` 及文件树目录联动一致） |
     | **`statSync` 前置判定** `stat.isFile() === false && stat.isDirectory() === false`（FIFO 命名管道 / socket / 字符或块设备） | `400` | `NOT_A_REGULAR_FILE`（**必须在 `getFileContent` L1001 `statSync` 后、`computeFileSha256` L1042 与 `fs.openSync` L1044 之前前置拦截**，`getRawImageFile` L1158 同保前置；**严禁**先 `openSync` 再 `fstatSync(fd)`，否则 `openSync(fifo, 'r')` 会永久阻塞单线程 daemon 事件循环） |
     | 外部绝对路径未命中会话工具 provenance 白名单（`inspectedFiles` / `changedFiles` / `timeline` / 实时流） | `403` | `PATH_NOT_AUTHORIZED`（与 `v4-file-routes.test.ts:293, 311` 既有契约一致） |

2. **新增完整工具输出端点 `GET /api/driver-runs/:runId/tool-calls/:toolCallId/output`**（`auth: 'daemon_bearer'`，可选 query `messageId`，响应契约 `ToolCallFullOutputResponseSchema` 定义于同路由族 `packages/shared/src/api/driver-runs.ts`）
   - **路由归属、查询参数单值守卫与依赖装配定位**：该端点注册于 `packages/daemon/src/server/m5-routes.ts` `createM5Routes`（**L476-L497**），与既有 `GET /api/driver-runs/:runId`（**L482**）同模块同前缀，**严禁落到 `m3-routes.ts`**。处理器入口对可选查询参数必须先执行重复参数守卫 `ensureUniqueQueryParams(ctx.searchParams, ['messageId'])`（即 `ctx.searchParams.getAll('messageId').length > 1` 时返回 `400 INVALID_QUERY`，对齐 `m5-routes.ts` L318-L322 与 `m4-routes.ts` L216-L220）。在 `M5RouteDeps`（`m5-routes.ts` **L32-L51**）新增可选依赖 `readonly eventsLogRepo?: Pick<EventsLogRepository, 'listByRunId'>`、`readonly messagesRepo?: Pick<MessagesRepository, 'findById'>`（及可选 `processRunsRepo` / `secretSource`），并为 `runs` 扩展可选窄访问器 `Pick<DriverRunService, 'getEventsForRun'>`（直接返回内存 `record.events` 只读数组引用，规避 `deps.runs.get(runId)` 触发 `driver-run-service.ts` `toDetail` L497-L512 的 `DriverRunDetailResponseSchema.parse` 无上界全量数组校验），在 `packages/daemon/src/cli/m5-serve-config.ts`（**L1120-L1127** `createM5Routes({...})`）透传 `eventsLogRepo: ctx.store.repos.eventsLog` 与 `messagesRepo: ctx.store.repos.messages`。
   - **`EventsLogRepository` 新增带硬上界的按 `run_id` 查询方法**：在 `packages/daemon/src/db/repositories/events-log.ts`（L58-L203）新增 `listByRunId(runId: string, eventTypes?: readonly string[], options?: { readonly limit?: number; readonly maxPayloadBytes?: number }): { readonly events: EventEnvelope[]; readonly truncated: boolean }`，直接命中既有复合索引 `idx_events_log_run_seq`（`migrations.ts` L66）。
   - **多级数据源聚合顺序**（应对 `driver-run-service.ts` L2118-L2126 `disposeSession` 清理内存 `this.runs`）：
     1. 若 `driverRunService.getEventsForRun(runId)` 命中内存驻留记录且 `events.length <= 5_000`，直接从该只读事件数组聚合对应 `toolCallId`（若 `events.length > 5_000`，跳过内存全量扫描、直接走下方带硬上界的 `events_log` 查询并置 `truncated: true`）；
     2. 否则调用 `eventsLogRepo.listByRunId(runId, ['agent.tool_call_updated', 'agent.tool_call_finished'], { limit: 5_000, maxPayloadBytes: 1_048_576 })`，筛选 `payload.toolCallId === toolCallId`，合并计算 `Σ outputDelta` 与 `normalizeToolOutputForPreview(finished.output)` 中字节更长者；
     3. 若 `events_log` 中该 `run_id` 的事件已被 `pruneBeforeSeq`（`events-log.ts` L186-L190）裁剪淘汰：
        - 若提供了 `messageId` 且消息 `metadata.timeline` 中存有 `8 KiB` 内联 `outputPreview`（比列表默认 `1 KiB` 更完整）且当时 `outputTruncated !== true`，则直接返回该 `8 KiB` 完整输出；
        - 否则若 `process_runs` 或 `messages` 中确认该 `runId` 曾经存在但详细事件已淘汰，返回 **`410 Gone`（错误码 `OUTPUT_EVICTED`）**；若 `runId` 从不存在，返回 `404 RUN_NOT_FOUND`。
   - **强制资源上界与带 `4 KiB` 重叠区的「先裁剪后脱敏」契约（防止超大工具输出阻塞单线程 daemon 事件循环并闭合切口半截密钥窗口）**：
     1. **SQLite 读取上界**：`listByRunId` 的 SQL 强制附带 `AND length(payload_json) <= ? ORDER BY seq_id ASC LIMIT ?`（默认 `maxPayloadBytes = 1_048_576` 即 `1 MiB`，默认查询 `limit + 1 = 5_001` 行以检测溢出；同时统计是否存在因 `length(payload_json) > maxPayloadBytes` 被跳过的行），任一超限即在返回值与 HTTP 响应上置 `truncated: true`，杜绝一次性反序列化数十 MB `events_log` 行；
     2. **头尾各加 `4 KiB` 重叠区 → 先执行 `redactSecrets` → 再按切口侧方向裁回（含 `marker` 总字节恒 `<= 512 KiB`）**：设截断标记 `marker = '\n… [已截断中间输出] …\n'`（`markerBytes = Buffer.byteLength(marker, 'utf8')`）。当聚合出的 `rawOutput` 未超出 `512 KiB` 时直接全量执行显式 `maxLength: Number.MAX_SAFE_INTEGER` 的 `redactSecrets`；当超出 `512 KiB`（置 `truncated: true`）时，先按 §3.2.2(3) 无 `U+FFFD` UTF-8 边界算法在头切片（`384 KiB - markerBytes`）与尾切片（`128 KiB`）向中间切口方向**各额外多取 `4 KiB` 重叠区**（头取 `388 KiB - markerBytes`、尾取 `132 KiB`），分别调用 `redactSecrets(sliceWithOverlap, { secrets, maxLength: Number.MAX_SAFE_INTEGER })`（禁用 `log-redaction.ts` L93-L94 默认 `4096` 截断），**再**按无 `U+FFFD` 行边界将已脱敏的头切片从**末端（切口侧）**裁回 `<= 384 KiB - markerBytes`（保留真实输出头部）、将已脱敏的尾切片从**前端（切口侧）**裁回 `<= 128 KiB`（保留真实输出尾部），最后以 `marker` 拼接（`(384 KiB - markerBytes) + markerBytes + 128 KiB = 512 KiB`，总响应恒严格 `<= 512 KiB`）。
        - *安全性与性能依据*：`log-redaction.ts`（**L73-L95**）实际执行 **4 趟正则 + K 次精确值 `split/join`（K = `options.secrets` 长度，L75-L79）**——即 `BEARER_REGEX`（**L25**）、`SECRET_KEY_VALUE_REGEX`（**L33-L34**）、`LONG_HEX_REGEX`（**L45**，要求 32–128 位 hex）与 `LONG_BASE64URL_REGEX`（**L53** + `isOpaqueBase64url` **L55**，要求恰好 24 位定界 base64url）。`4 KiB` 重叠区远大于所有上述凭据最大长度，确保恰好横跨 `384 KiB` 头切口或 `128 KiB` 尾切口的 hex / base64url / 精确密钥在脱敏阶段保持完整命中并被替换为 `[REDACTED]`，零半截密钥前缀泄露，同时将脱敏扫描总输入严格封顶在 `O(520 KiB)` 常数时间内。

#### 3.6.2 右侧工作台双模式交互：复用既有 `useWorkbenchStore` 与 `FileWorkbenchViewer`（不触碰死状态 `rightTab`）
1. **复用既有 `packages/web/src/client/stores/workbench-store.ts` 标签与四模式体系**：
   - 经核实，`app-store.ts`（L350、L936-L937）与 `stores/types.ts`（L36、L146）中的 `rightTab` 为全仓零组件消费的死状态；右侧工作台的真实生产状态模型为 `useWorkbenchStore`（`workbench-store.ts` **L17** `FileTabMode = 'rendered' | 'source' | 'diff' | 'image'`、**L25-L37** `FileWorkbenchTab { ..., lineStart?, lineEnd?, column?, notice? }`、**L41-L46** `ChannelWorkbenchState { open, tabs, activeTabId, previewTabId }`、**L48-L60** `OpenFileTabRequest`、**L84** `setTabMode`），且由 `RightWorkbench.tsx`（L480-L491、L572-L574、L1098-L1102）驱动 `<FileWorkbenchViewer />`（1108 行）渲染。
   - **蓝色文件引用点击流**：调用既有 `useWorkbenchStore.getState().openFileTab({ channelId, workspaceId, path, intent: 'content', source: 'chat', lineStart, lineEnd, column, effectiveRoot })`（`workbench-store.ts` L187-L260 已内置：带 `lineStart` 锚点自动进入 `'source'` 模式并滚动高亮 `lineStart..lineEnd`、无行号 Markdown 文件进入 `'rendered'` 模式），同时展开右侧面板（`setDiffPaneCollapsed(false)`，窄屏下 `setSplitActivePane('diff')`）。
   - **`ChangedFilesStrip` 与模式切换流**：点击消息底部 `ChangedFilesStrip` 调用 `openFileTab({ ..., intent: 'diff', source: 'chat' })`；在 `FileWorkbenchViewer.tsx` 工具栏保留既有「显示更改」/「预览渲染」/「查看源代码」切换（调用 `setTabMode(channelId, tabId, mode)`，兼容 `file-workbench.test.tsx` L615-L622 与 `file-workbench-e2e.mjs` L379-L384）。
   - **`FileWorkbenchViewer.tsx` 增量补强**：当 `getWorkspaceFileContent` 返回 `degraded === true` 时，在单文件视图顶栏展示轻量信息横幅 `原隔离工作树已清理，当前展示主工作区文件`；当携带 `subtaskId` / `runId` 上下文时透传给 `getWorkspaceFileContent`。
2. **`Ctrl+\` 全局快捷键守卫与频道切换生命周期（`packages/web/src/client/App.tsx` L263-L281、L402-L423）**：
   - **`Ctrl+\` 快捷键（`App.tsx` L263-L281）**：完整保留外层 `state.activeView === 'workspaces' && ws !== undefined` 两个前置条件，并以**当前频道作用域内**是否存在已打开的工作台标签页（`hasOpenWorkbenchTabs`）放宽无改动/虚拟空间收展限制：
     ```ts
     const wb = useWorkbenchStore.getState();
     const hasOpenWorkbenchTabs =
       chId !== null && wb.getChannelState(chId).tabs.length > 0;
     const canToggleRightPane =
       !state.diffPaneCollapsed ||
       hasOpenWorkbenchTabs ||
       (ws.kind !== 'virtual' && hasChanges);
     if (state.activeView === 'workspaces' && ws !== undefined && canToggleRightPane) {
       event.preventDefault();
       const nextOpen = state.diffPaneCollapsed;
       setDiffPaneCollapsed(!nextOpen);
       if (chId !== null) {
         wb.setChannelOpen(chId, nextOpen);
       }
     }
     ```
     由于 `wb.getChannelState(chId).tabs` 天然按 `channelId` 隔离，切到无标签页的 `virtual` 工作空间频道时 `hasOpenWorkbenchTabs === false`，绝不会永久错误解锁 `Ctrl+\`。
   - **频道与工作空间切换清理（`App.tsx` L402-L446）**：
     - 当 `activeChannel === undefined`（L408-L413）时：显式通过 `const wb = useWorkbenchStore.getState()` 执行 `wb.setWorkbenchMaximized(false)` 与 `wb.setQuickOpenPopoverOpen(false)`（`setQuickOpenPopoverOpen` 唯一定义于 `workbench-store.ts` L93/L600），并同步调用 `setDiffPaneCollapsed(true)` 与 **`setSplitActivePane('stream')`**；
     - 当切换至另一频道（`lastChannelIdRef.current !== activeChannel.id`，L415-L422）时：恢复目标频道的 `savedOpen = wb.getChannelState(activeChannel.id).open`、`setDiffPaneCollapsed(!savedOpen)`，且当 `!savedOpen` 时同步将窄屏 `setSplitActivePane('stream')` 复位为 `'stream'`，防止窄屏用户切频道后落入空白右侧面板；
     - 将 `setSplitActivePane` 同步补入该 `useEffect` 的依赖数组（`App.tsx` **L437-L446**）。

#### 3.6.3 Tauri 外部编辑器既有实现复用与增量加固（`commands.rs` & `FileWorkbenchViewer.tsx`）
经核实 `packages/desktop/src-tauri/src/commands.rs`（L40-L65、L124-L229、L328-L395）、`packages/web/src/client/lib/desktop-bridge.ts`（L114-L129）与 `FileWorkbenchViewer.tsx`（L306-L310）**已端到端实现** `line/column: Option<u32>`、`--goto` 行列号跳转以及带括号/空格路径放行（`validate_safe_cmd_arg` L127-L140 明确放行 `(`、`)` 与空格，`build_windows_cmd_raw_args` L162-L174 以单一外层双引号包裹整条命令并通过 `raw_arg` 传入 `cmd.exe /d /s /c`）。因此**不做签名重构、不拆分校验器、不把 `--goto` 改为 `-g`**，仅做以下三项无损增量加固：

1. **严禁在 `.cmd` 分支混用 `.raw_arg` 与独立 `.arg()`（防 `cmd.exe /s /c` 引号剥离崩溃）**：
   - **强制保持 `build_windows_cmd_raw_args()`（`commands.rs` L162-L174）的「单一外层双引号 `raw_arg`」范式不变**（即生成 `"""C:\Program Files (x86)\...\code.cmd" "--goto" "D:\project\app\(auth)\page.tsx:42:1"""` 并一次性通过 `.raw_arg(&raw_cmdline)` 传给 `cmd.exe`）；**严禁将启动器放 `raw_arg` 而把 `--goto` / 目标路径拆到 `.arg()`**，并**保持 `--goto` 标志不变**（零破坏 `commands.rs` L364-L395 既有单测）。
   - 在 `commands.rs` **L213** 将 `.args(["/d", "/s", "/c"])` 纵深加固为 **`.args(["/d", "/v:off", "/s", "/c"])`**（显式关闭延迟环境变量扩展，与 `validate_safe_cmd_arg` L131-L138 对 `%` 和 `!` 的拦截构成双保险）。
2. **`TARGET_NOT_FOUND` 结构化错误前缀与 Tauri 字符串拒绝归一化（`commands.rs` L53-L57 & `FileWorkbenchViewer.tsx` L311-L317）**：
   - 当 `std::fs::canonicalize(&target_path)` 因 `ErrorKind::NotFound` 失败（L53-L54）或 `!canonical.exists()`（L55-L57）时，返回带结构化前缀的 `Result<(), String>` 错误串 `"TARGET_NOT_FOUND: ..."`。
   - **Tauri IPC 错误形态归一化（防止 `undefined.startsWith` 抛 `TypeError`）**：由于 Tauri v2 对 `Result<(), String>` 命令（`commands.rs` L45 / `desktop-bridge.ts` L127-L129）以**原始 `string`**（而非 `Error` 实例）拒绝 Promise，`FileWorkbenchViewer.tsx`（**L311-L317**）的 `catch (err)` 块必须先将 `err` 归一化为字符串再判定前缀：
     ```ts
     } catch (err) {
       const msg =
         typeof err === 'string'
           ? err
           : err instanceof Error
             ? err.message
             : String(err);
       if (msg.startsWith('TARGET_NOT_FOUND:')) {
         onNotify('warning', '目标文件不存在', '目标文件不存在或已被移动，请刷新工作台后重试。');
       } else {
         onNotify('warning', '唤起编辑器失败', msg.length > 0 ? msg : '请确认对应编辑器已安装并在 PATH 中。');
       }
     }
     ```
3. **`agy` 编辑器静态能力表分派（替代不可观测的运行时回退）**：
   - 由于 `spawn_whitelisted_editor`（`commands.rs` L191-L199、L212-L220）采用无阻塞 `Stdio::null()` + `.spawn()` fire-and-forget 模型，无法可靠捕获 `.cmd` 子进程或 GUI 编辑器的未知参数错误；
   - 因此将 `build_editor_args`（`commands.rs` **L142-L159**）签名扩展为 `build_editor_args(exe_stem: &str, clean_target: &str, is_file: bool, line: Option<u32>, column: Option<u32>) -> Vec<String>`，采用**静态能力表**：
     - `"code" | "cursor"`（且 `is_file && line.is_some()`）→ `vec!["--goto", "{clean_target}:{safe_line}:{safe_col}"]`（与现状完全一致）；
     - `"agy"` → 始终返回 `vec![clean_target.to_string()]`（不传 `--goto`），同时在 `FileWorkbenchViewer.tsx`（L299-L318）外部打开菜单中对 `agy` 仅展示“在 Antigravity 中打开文件”（隐藏行号跳转副标题）。

---

## 4. 文件级改动清单（File-by-File Change Map）

| 包 | 文件路径 | 改动类型 | 说明 |
| :--- | :--- | :--- | :--- |
| `shared` | `packages/shared/src/events/canonical-agent-event.ts` | 修改 | `ToolCallUpdatedEventSchema`（L70-L78）新增可选 `input: z.unknown().optional()` 与 `inputTruncated: z.boolean().optional()` |
| `shared` | `packages/shared/src/domain/channels.ts` | 修改 | 新增 `TurnTimelineItemSchema`（`summary: z.string().min(1)`）及 `MessageMetadataSchema` 的 `timeline` / `durationMs` / `toolOnlyTurn` 可选字段 |
| `shared` | `packages/shared/src/api/plans.ts`、`api/channels.ts` & `api/driver-runs.ts` | 修改 | 从 `api/plans.ts`（L20-L23）`export BooleanQueryParamSchema`；在 `api/channels.ts`（L179-L184）`ListChannelMessagesQuerySchema` 新增 `includeTimelineOutput: BooleanQueryParamSchema.optional()`（不用 `.default(false)`）；在既有 `api/driver-runs.ts`（与 `DriverRunDetailResponseSchema` L64-L77 同模块）新增 `ToolCallFullOutputResponseSchema` |
| `shared` | `packages/shared/src/api/v4-files.ts` | 修改 | `GetWorkspaceFileContentQuerySchema`（L82-L86，供 `/files/content` 与 `/files/raw` 共用）新增可选 `subtaskId` / `runId`；`FileContentDirectoryResponseSchema`（L90-L96）扩展可选 `sourceRoot`、`degraded`；`FileContentFileResponseSchema`（L98-L114）扩展可选 `sourceRoot`、`degraded`、`totalLines`（完整字节数直接复用既有 `sizeBytes` L108） |
| `daemon` | `packages/daemon/src/drivers/core/tool-categorizer.ts` & `drivers/claude-code/claude-stream-parser.ts` | 修改 | `tool-categorizer.ts`（L291 同模块）新增并导出 `MAX_TOOL_INPUT_EVENT_BYTES = 65_536` 与 `projectToolInputForEvent`；`claude-stream-parser.ts` 扩展 `ClaudeParserEvent`（L18-L22）纳入 `tool_call_updated`，实现 `input_json_delta` 累积、`message_start` 与 `consumeSteerResult`（L171-L184）清理、`content_block_stop` 幂等、`emitToolCallStarted` 首发标记与 `64 KiB` 投影裁剪 |
| `daemon` | `packages/daemon/src/planner/tool-output-normalizer.ts` | **新增** | `normalizeToolOutputForPreview` 统一处理字符串、Codex `{aggregatedOutput, exitCode}`、`{content}` 数组与对象序列化，封装显式 `maxLength: Number.MAX_SAFE_INTEGER` 的 `redactSecrets` 与无 `U+FFFD` UTF-8 行边界截断 |
| `daemon` | `packages/daemon/src/planner/turn-timeline.ts` | **新增** | 共用 `extractTurnTimeline`（`mergedInput` 合并、固定四级 `summary` 回退链、`Math.round(durationMs)`）、下沉并导出 `normalizeTurnTracePath` / `extractWorkTraceSteps` / `extractFallbackChangedFilesFromEvents`、`TOOL_ONLY_TURN_CONTENT(n)` 合成文案与保留 `toolOnlyTurn` 的 `safeBuildTurnMessageMetadata` |
| `daemon` | `packages/daemon/src/planner/dag-orchestrator.ts` | 修改 | 从 `./turn-timeline.js` 单向导入提取助手；L2644-L2696 直连与 L3404-L3460 规划两处落库接入 `extractTurnTimeline` + `safeBuildTurnMessageMetadata` + `TOOL_ONLY_TURN_CONTENT`；**L2864** `loadMessagesAfter` 传入 `{ fields: 'content_only' }` |
| `daemon` | `packages/daemon/src/group/delta-envelope.ts`、`group-service.ts` & `cli/m5-serve-config.ts` | 修改 | `delta-envelope.ts` 从 `../planner/turn-timeline.js` 单向导入助手，`DeltaEnvelopeRunnerOptions`（**L593-L599** / 构造函数 **L655-L661**）新增可选 `getLastTurnChangedFiles`（在 `m5-serve-config.ts` L951-L957 透传 L884-L904 同一回调），**L667** `loadMessagesAfter` 传入 `{ fields: 'content_only' }`，L950-L989 接入时间线/`changedFiles`/`TOOL_ONLY_TURN_CONTENT`，`buildDeltaTranscript`（L416-L446）过滤 `toolOnlyTurn`；`group-service.ts`（L949-L972，L962 保持 `full`）默认执行 `1 KiB` `outputPreview` 裁剪；`m5-serve-config.ts` **L1120-L1127** `createM5Routes({...})` 同步透传 `eventsLogRepo` / `messagesRepo` |
| `daemon` | `packages/daemon/src/db/repositories/channels.ts` & `events-log.ts` & `plans.ts` | 修改 | `channels.ts`（L577-L592）`listAfterId` 新增 `fields: 'content_only'` 独立 Mapper（提取 `$.toolOnlyTurn`）；`events-log.ts` 新增带硬上界 `limit`（默认 `5_000`）与 `maxPayloadBytes`（默认 `1 MiB`）的 `listByRunId`（走 `idx_events_log_run_seq`）；`plans.ts` `SubtaskRunsRepository` 新增 `process_run_id IN (...)` 白名单后缀查询 |
| `daemon` | `packages/daemon/src/services/workspace-file-service.ts` & `server/v4-file-routes.ts` | 修改 | 新增并导出 `stripWindowsVerbatimPrefix`；`v4-file-routes.ts` 在 `/files/content`（L146/L149）与 `/files/raw`（**L179/L182**）双路由同步接线 `subtaskId` / `runId`；`getFileContent` 与 `getRawImageFile` 共用 `resolveEffectiveRoot` 子任务工作树与 `degraded` 扩展、`statSync` 前置 `NOT_A_REGULAR_FILE` 守卫（早于 L1042/L1044）、折叠前统一 NTFS ADS `:` 拦截与逐段 `lstatSync`（`ENOENT`/`ENOTDIR` `break`，外部路径置于 L677-L686 provenance 授权之后） |
| `daemon` | `packages/daemon/src/server/driver-run-service.ts`、`m4-routes.ts`、`m5-routes.ts` | 修改 | `driver-run-service.ts` L878-L881 在 `workspace.kind !== 'virtual'` 时追加单行 File Citation 规范，L1247 前调用 `projectToolInputForEvent` 执行 `64 KiB` 守卫，新增窄只读访问器 `getEventsForRun(runId)`；`m4-routes.ts` L216-L230 接线 `includeTimelineOutput`；**`m5-routes.ts`**（`createM5Routes` **L476-L497** 路由数组新增 `GET /api/driver-runs/:runId/tool-calls/:toolCallId/output`，`auth: 'daemon_bearer'`，对可选 query 执行 `ensureUniqueQueryParams(ctx.searchParams, ['messageId'])`；`M5RouteDeps` **L32-L51** 新增可选 `eventsLogRepo?: Pick<EventsLogRepository, 'listByRunId'>`、`messagesRepo?: Pick<MessagesRepository, 'findById'>` 及 `runs.getEventsForRun`，并在 `packages/daemon/src/cli/m5-serve-config.ts` **L1120-L1127** `createM5Routes({...})` 透传 `eventsLogRepo: ctx.store.repos.eventsLog` / `messagesRepo: ctx.store.repos.messages`；头尾切片各带 `4 KiB` 重叠区先执行显式 `maxLength` `redactSecrets` 再从切口侧裁回 `(384 KiB - markerBytes)` / `128 KiB`，淘汰返 `410 OUTPUT_EVICTED`） |
| `desktop` | `packages/desktop/src-tauri/src/commands.rs` | 修改 | 保持 `build_windows_cmd_raw_args` 单一外层双引号 `raw_arg` 与 `--goto` 不变；L213 纵深加固 `/v:off`；L53-L57 增加 `TARGET_NOT_FOUND:` 前缀；`build_editor_args`（L142-L159，同步更新 L62/L366/L372 调用点）对 `agy` 静态仅传 `[clean_target]` |
| `web` | `packages/web/package.json` | 修改 | 引入并锁定纯 JS ESM 依赖 `"react-markdown": "10.1.0"`、`"remark-gfm": "4.0.1"`、`"lowlight": "3.3.0"`（保持零原生 `.node` 模块） |
| `web` | `packages/web/src/client/styles/tokens.css`、`components.css`、`workbench.css` | 修改 | 平台原生优先 ClearType 字体栈（禁 `antialiased`）、`.turn-body`（L834）与 `.markdown-view`（L526）改用 `var(--lh-body)`、`880px` 版心、去 `68ch`、Codex 明暗色板、无竖线 `.md-table` 表格、悬浮输入框、`.stream-settle-warning` 与 Shell 卡片样式 |
| `web` | `packages/web/src/client/lib/path-linkifier.ts` | 修改 | `isLocalFileHref`（**L235**）与 `isSafeMarkdownHref` 成对同步放宽为 `return !/[\x00-\x1F\x7F]/.test(trimmed);`（放行 `%20` 单次解码空格路径）；在既有 `isClickableBacktickPath`（L244-L316）增量补充 `/` 开头未索引 HTTP 路由排除、Shell 操作符排除与 Unicode 中文路径段兼容 |
| `web` | `packages/web/src/client/lib/syntax-highlight.ts` | 修改 | 在既有模块上切换至 `lowlight` 根入口 `createLowlight(common)` + `highlight.js/lib/languages/powershell` 显式注册（覆盖 15 种目标语言，同步加宽 L13-L24 `LanguageFamily` 与 L94 `KEYWORDS_BY_LANG`），导出 `MAX_HIGHLIGHT_LINE_LENGTH = 1_000` 并保留 `MAX_HIGHLIGHT_TOTAL_LINES = 5_000`（L10-L11）、`.tok-*` 类名与 `tokenizeCodeLine` / `renderHighlightedLine` |
| `web` | `packages/web/src/client/components/ui/MarkdownView.tsx` | 重构 | `react-markdown` + `remark-gfm` + 双路解码校验 `codexMarkdownUrlTransform` + 五分支自定义 `a` 组件（空 `href → span` / `#` 锚点 `a.md-anchor-link` + `scrollIntoView` / `http\|https\|mailto` 外链 / `isLocalFileHref` 蓝色文件链接且不二次解码、`onOpenFilePath` L37 统一传入 `resolveTargetWithBase` L148-L163 字符串 / 其余退化 `span`）+ 反引号 `button.md-file-chip` 同样传入 `resolveTargetWithBase(trimmed, baseFilePath)` + `h1`–`h6` 递归提取纯文本（跳 `img`）沿用 `slugifyHeading`（`path-linkifier.ts` L328）+ 每渲染新建 `usedSlugs`（L657-L671，禁 `useRef`/模块级 Map）生成标题 `id` + 保留导出 `isSafeMarkdownHref`（L42）、`<AuthenticatedWorkspaceImage />`（透传 `subtaskId`/`runId`）、`.md-table-wrapper`/`table.md-table`/`a.md-local-file-link`/`button.md-file-chip` + 流式稳定器 + 等宽 `‹/› 标题 (line N)` |
| `web` | `packages/web/src/client/components/stream/TurnThinkingHeader.tsx` & `TurnToolGroup.tsx` | **新增** | 顶部默认单行计时折叠思考头 + `lucide-react` 语义聚合工具行与二级可展开 Codex Shell 卡片（替代 `WorkTrace.tsx`） |
| `web` | `packages/web/src/client/components/stream/CenterEditorialStream.tsx` & `UnifiedComposer.tsx` | 修改 | L270-L314 `channelLiveStreams` 接纳 `completed_pending_persist`（不计入 `runningCount`）、L1174-L1193 实时流卡片三态指示（`settling` 显 `正在保存` + `data-stream-phase`）、L1209-L1226 `not_persisted` 顶部 `.stream-settle-warning` 横幅、派生交错时间线与 Steer 切分、1v1 无头栏 / 群聊简版发言者、悬浮消息底栏、删除 L1117-L1136 `.inspected-files-bar`、升级 `880px` 悬浮输入卡片 |
| `web` | `packages/web/src/client/stores/workbench-store.ts`、`components/workbench/FileWorkbenchViewer.tsx`、`layout/RightWorkbench.tsx`、`App.tsx` | 修改 | 复用 `openFileTab` + `setTabMode`；`FileWorkbenchViewer.tsx` 增加 `degraded` 横幅、`agy` 无行号菜单适配与 L311-L317 `typeof err === 'string'` 错误归一化；`App.tsx` L263-L281 按当前频道 `tabs.length > 0` 放宽 `Ctrl+\`，L408-L422 显式经 `useWorkbenchStore.getState()` 清理并复位 `setSplitActivePane('stream')`（补入 L437-L446 依赖数组） |
| `web` | `packages/web/src/client/stores/types.ts`、`chat-store.ts`、`lib/api-client.ts` | 修改 | `RunStreamBuffer`（L66-L85）可选 `markers`、L1031-L1057 孤儿工具事件补建、主对话四态终态机 + 子任务流豁免（L1102-L1105）+ `pendingPersistTimersByRunId`（含 `agent.turn_failed` L1085-L1096 首行清定时器与 `5000ms` 回调状态守卫）+ **新增** `pruneTerminalStreams` 与 **新增** `case 'subtask_run.finished':` + `reset()`（L1142-L1144）清空定时器；`api-client.ts` 扩展 `includeTimelineOutput`、`subtaskId`/`runId` 与完整工具输出拉取 |
| `tests` | 见 §5.1 既有测试套件与新增专项测试 | 修改/新增 | 同步迁移受影响断言并覆盖 §5.2 全部新增安全、性能与状态机边界单测与 E2E |

---

## 5. 受影响的现有测试契约与迁移计划

### 5.1 既有测试契约逐文件核对与迁移矩阵

| 测试文件 | 核实行号与既有断言契约 | 迁移 / 兼容策略 |
| :--- | :--- | :--- |
| `packages/shared/src/api/api.test.ts` | L909-L919（断言 `ListChannelMessagesQuerySchema.parse({})` deepEqual `{}`，以及 `{ afterId: '0', limit: '500' }` deepEqual `{ afterId: 0, limit: 500 }`） | **零破坏直通**：`includeTimelineOutput` **必须定义为 `BooleanQueryParamSchema.optional()` 而严禁使用 `.default(false)`**；新增对 `includeTimelineOutput: 'true' \| 'false' \| true` 的正向解析断言。 |
| `packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts` | L249-L256（L254 断言孤立 `input_json_delta` 返回 `[]`） | 保留“无前置 `tool_use` 起始块的孤立 `input_json_delta` 仍返回 `[]`”断言；新增 `content_block_start -> input_json_delta* -> content_block_stop`、`message_start` / `consumeSteerResult` 跨消息清理、`assistant` 帧防重与 `64 KiB` `inputTruncated` 投影单测。 |
| `packages/daemon/src/server/v4-file-routes.test.ts` | L130-L139（目录返回 `200 kind:'directory'`）、L198-L210（已删文件返回 `200 isDeleted:true`）、L283-L284 & L343（`..` 与敏感路径返回 `403 PATH_FORBIDDEN`）、L293 & L311（未授权外部文件返回 `403 PATH_NOT_AUTHORIZED`） | **零破坏直通**：保留既有状态码与错误码语义，新增逐段软链/Junction（`400 SYMLINK_REJECTED`）、NTFS ADS `a.txt:secret`（`400 INVALID_PATH`）、`virtual` 空间相对路径（`409 WORKSPACE_HAS_NO_FILES`）、`subtaskId` / `runId`（含 `_appsrv` / `_serve`）工作树解析及清理后 `degraded: true` 降级测试。 |
| `packages/web/src/file-workbench.test.tsx` | L175-L224（`parseFileTarget`、`isClickableBacktickPath`、`tokenizeCodeLine` 超长行降级）、L227-L280（`useWorkbenchStore` `openFileTab` / `mode: 'rendered' \| 'diff'` 状态机）、**L344-L400（`MarkdownView GFM rendering & RightWorkbench end-to-end DOM integration`：L372 `h1#交付报告` 标题 `id`、L373-L375 `.md-table-wrapper table.md-table` + `tbody tr`×2、L377-L380 `input[type="checkbox"].md-task-checkbox`×2 与 `checked`、L382-L385 `button.md-file-chip`×2（`AGENTS.md` / `src/app.ts:42`）、L388-L389 `application/json` 保持纯 `<code>`、L391-L396 点击 `chips[0]` + `a.md-local-file-link` 后 `assert.deepEqual(clicked, ['docs/AGENTS.md', 'docs/design/SPEC.md#L10'])`）**、L603-L635（`button.md-file-chip`、`table.md-table`、`显示更改`、`a.md-local-file-link`） | **需按 §3.4.1(3) / §3.5.2 契约实现后直通**：`onOpenFilePath`（`MarkdownView.tsx` L37）入参必须为 `resolveTargetWithBase(..., baseFilePath)`（L148-L163）的 `baseFilePath` 相对解析 + `#L` 锚点保留字符串（L396 钉死，严禁传裸 `trimmed`、`parseFileTarget` 返回对象或 `parsed.path`）；标题 `id` 必须由 `slugifyHeading` + 每渲染新建 `usedSlugs` 生成（L372 钉死）；完整保留 `tokenizeCodeLine`、`MAX_HIGHLIGHT_LINE_LENGTH`、`button.md-file-chip`、`a.md-local-file-link`、`table.md-table`、`input.md-task-checkbox` 选择器；新增 `/` 开头 HTTP 路由排除、中文/空格路径、`degraded` 提示条以及 `openExternalEditor` 以原始字符串 `'TARGET_NOT_FOUND: …'` 拒绝时展示「目标文件不存在」且无 unhandled rejection 的断言。 |
| `packages/web/src/workbench.test.tsx` | L602-L609（断言 `open_external_editor` 调用 `args.editor === 'cursor' && args.targetPath === '/repo/workbench'`） | **零破坏直通**：保持 `open_external_editor` IPC 命令名与 `{ editor, targetPath, line?, column? }` 参数结构不变，无行号目录打开行为完全一致。 |
| `packages/web/src/left-center.test.tsx` | L36-L37（导入 `isSafeMarkdownHref`, `MarkdownView`）；L392-L458（L435-L437 XSS / `/\evil.com` 拦截与 `<span>redirect</span>`、L438-L439 HTML 转义、L441-L458 下划线词边界）；L1922-L1938（禁 `-webkit-font-smoothing: antialiased`、锁 `@media 1319px/1023px` 与 `@container composer`） | **需新增 `urlTransform` 双路解码契约后直通**：`react-markdown@10` 预编码使 `/\evil.com` 变为 `/%5Cevil.com`，L435-L437 依赖 `codexMarkdownUrlTransform` 在原始值与 `safeDecode` 解码值上双路拦截返回 `""` 并退化为 `<span>redirect</span>`；保留 `isSafeMarkdownHref` 导出；原始 HTML 转义（L439）与 `remark-gfm` 下划线词边界（L441-L458）已实测直通；样式严禁写入 `antialiased` 并保留媒体/容器查询。 |
| `packages/web/src/m3-diff-worktree.test.tsx` | L735-L757（校验 `--fs-code: 13px`、`--fs-ui: 14px`、`workbench.css` 与右侧/输入组件源码零 `<13px` 字号、零“沙箱”字样） | 保持全部字号令牌不变；所有新增/修改 TSX 与 CSS 严禁 `<13px` 字号与“沙箱”字样，并将 `TurnThinkingHeader.tsx`、`TurnToolGroup.tsx` 加入静态字号扫描列表。 |
| `packages/web/src/m2-stream-settings.test.tsx` | L23, L455-L515（`WorkTrace` 四态折叠优先级），L899-L908（`ChangedFilesStrip` 独立于折叠块之外） | 将 `WorkTrace` 导入与四态折叠单测平滑迁移至 `TurnToolGroup`（验证 `manualOpen > error/pendingPermission > running > completed` 折叠优先级）+ `TurnThinkingHeader` 默认折叠断言；保留 `ChangedFilesStrip` 位于工具折叠块外部的断言。 |
| `packages/web/src/m4-ux-remediation.test.tsx` | L22, L651, L685-L699（`workTraceSteps` 旧消息降级、折叠按钮 `aria-expanded`、点击读取文件打开右侧工作台），L730-L742，L901-L917（L906 读取 `WorkTrace.tsx` 源码校验零 `<13px`） | 验证旧消息仅含 `workTraceSteps` 时降级渲染为 `TurnToolGroup` 且切换按钮具备正确的 `aria-expanded="false" -> "true"`，点击组内读取文件通过 `openFileTab` 打开右侧文件标签页；更新 L906 静态扫描列表指向新组件文件。 |
| `packages/web/src/phase3-ux.test.tsx` | L793, L977-L982（验证 SQLite 持久化 `thinking` 可见、`.turn-header time` 存在） | 迁移为点击展开 `TurnThinkingHeader` 验证持久化 `thinking` 文本可见；验证 1v1 隐藏 `.turn-header`、时间元素位于 `.turn-hover-toolbar time`（群聊频道仍渲染精简发言者头栏）。 |
| `packages/web/src/stores.test.ts` | L1052-L1089（断言 `stream.text` 与 `stream.inspectedFiles`） | `RunStreamBuffer` 完整保留 `text` 与 `inspectedFiles` 字段（且在 `tool_call_updated.input` 到达时同步合并 `inspectedFiles`），既有测试原样通过。 |
| `packages/web/src/m4-challenger-web.test.tsx` | L293-L320（手写 `RunStreamBuffer` 字面量测后台重启失败卡片与重试） | `RunStreamBuffer.markers` 定义为可选字段，渲染层对 `markers ?? []` 安全兜底，既有夹具无需改写即可编译通过。 |
| `packages/desktop/src-tauri/src/commands.rs` | L62（生产调用）、L127-L140（`validate_safe_cmd_arg`）、L142-L159（`build_editor_args`）、L162-L174（`build_windows_cmd_raw_args`）、L328-L395（L366/L372 既有 4 参单测） | **需同步改写 3 处 `build_editor_args` 调用首参**：生产调用点 **L62** 改为 `build_editor_args(exe_stem, &clean_target, canonical.is_file(), line, column)`，单测 **L366** 与 **L372** 首参补 `"code"`；其余 L328-L395 断言（`validate_safe_cmd_arg` 括号/空格放行、`build_windows_cmd_raw_args` 单一外层双引号 `raw_arg` + `--goto`）**原样通过**；新增 `build_editor_args("agy", r"D:\x\a.ts", true, Some(42), None) == vec![r"D:\x\a.ts"]`、`/v:off` 与 `TARGET_NOT_FOUND:` 前缀断言。 |
| `tests/e2e-wave2/browser-smoke.mjs` | L195-L206（`#view-settings` 禁 `沙箱`）、**L297 & L356**（`#center-stream` 等待 `Wrote src/smoke-*.ts`）、L301-L328（`#btn-toggle-diff` / `.diff-header` / `双栏对比` / `统一视图` / `合入主分支` / `丢弃变更` / `.diff-file-head 还原`） | **必须收窄 L297 / L356 `getByText` 作用域至 `.turn-body`**（Q6 要求运行中展开工具组，`fake-codex` L1004 工具输出与 L1013 正文同时含 `Wrote <path>`，仅靠收起态卸载无法消除运行期 Playwright strict mode 双匹配）：将 **L297** 改为 `page.locator('#center-stream .turn-body').getByText('Wrote src/smoke-m3.ts').waitFor(...)`、**L356** 改为 `page.locator('#center-stream .turn-body').getByText('Wrote src/smoke-discard.ts').waitFor(...)`（**严禁传 `{ exact: true }`**，因正文带 ` (N bytes).` 后缀）；补充展开 Shell 卡片可见 `$ <command>` 与 `成功` 断言；其余 L195-L206 / L301-L328 断言零破坏通过。 |
| `tests/e2e-wave2/file-workbench-e2e.mjs` | L283-L456（`#btn-toggle-workbench`、`.wb-markdown-article table.md-table`、`input.md-task-checkbox`、`img.md-workspace-img` Bearer Blob 零 `?token=`、`.tok-kw`、`button.md-file-chip`、`a.md-local-file-link`、**L369** `Wrote docs/GUIDE.md`、合入迁移与窄屏抽屉） | **必须收窄 L369 `getByText` 作用域至 `.turn-body`**：将 **L369** 改为 `stream.locator('.turn-body').getByText('Wrote docs/GUIDE.md').waitFor({ state: 'visible', timeout: 25_000 })`（**严禁传 `{ exact: true }`**）；其余 L283-L456 全部 DOM 类名与交互断言零破坏直通。 |

### 5.2 新增专项单元测试与集成测试清单

1. **Claude / Codex / Pi / OpenCode 四驱动时间线、输入预算与输出归一化测试**：
   - Claude `input_json_delta` 多分片拼接、`content_block_stop` 幂等发出 `tool_call_updated{input}`、`message_start` 与 `consumeSteerResult` 跨消息清空 `activeToolBlocksByIndex`、`emitToolCallStarted` 非空输入防 `assistant` 帧重发单测；
   - `Write` 工具携带 `3 MB` `content` 的 `input_json_delta` 累积后，发出的 `tool_call_updated.payload.input` 序列化体积 `<= 65_536` 字节、`inputTruncated === true`、保留 `targetPaths`，且 `EventBus` 出站帧远小于 `DEFAULT_MAX_BUFFERED_BYTES`（`1 MiB`）不触发 `slow_consumer_buffer` 单测；
   - Codex 对象型 `output: { exitCode: 1, aggregatedOutput: '...' }` 归一化追加 `[exit 1]`、取 `Σ outputDelta` 与 `finished.output` 较长者、`summary` 四级回退链永不为空、落盘前显式 `maxLength` `redactSecrets` 密钥脱敏、UTF-8 多字节边界切分零 `U+FFFD` 单测。
2. **「富元数据永不阻塞落库」、三处纯工具回合与历史转录防污染测试**：
   - 浮点 `durationMs: 1284.6` 取整、空 `toolCallId` 兜底、人为构造非法 `timeline` 字段触发 `safeBuildTurnMessageMetadata` 告警并无损回退 `legacyBase`（保留 `toolOnlyTurn`）成功落库单测；
   - `dag-orchestrator`（直连 L2644、规划 L3404）与 `delta-envelope`（群聊 L950）三处执行纯工具调用（`trimmedText === ''`）时均写入 `TOOL_ONLY_TURN_CONTENT` + `toolOnlyTurn: true` 成功落库并广播 `message.created` 单测；
   - `listAfterId({ fields: 'content_only' })` 在 `delta-envelope.ts`（L667）与 `dag-orchestrator.ts`（L2864）真实生效、走独立 Mapper 提取 `toolOnlyTurn` 且 `buildDeltaTranscript` / `buildDirectPrompt` 将其改写为中性占位（不注入合成文案）、`includeTimelineOutput` 在 `m4-routes.ts` 拒绝重复参数并在 `group-service.ts` 全部分支默认裁剪 `1 KiB` 单测；
   - `driver-run-service` 在 `workspace.kind === 'git' | 'folder'` 时以追加方式向 `extraInstructions` 注入单行 File Citation 规范（保留群聊原有房间角色指令）、`kind === 'virtual'` 时不注入单测。
3. **前端流终态机、三态头栏、子任务豁免、`reset()` 清理与 Steer 切分测试**：
   - 主对话流 `running -> completed_pending_persist -> message.created(runId)` 期间始终保留在 `CenterEditorialStream` `#center-stream` DOM 中无闪烁，`completed_pending_persist` 态挂载 `data-stream-phase="settling"`、显示 `正在保存` + `status-dot--idle`（不闪脉冲且 `runningChannelStreamCount` 不计入），工具组按完成态收起；
   - 子任务流（`isSubtaskStream === true`）收到 `agent.turn_completed` 豁免 `completed_pending_persist`（直入 `completed` 并随新增 `subtask_run.finished` 处理器调用新增 `pruneTerminalStreams` 回收，零 `not_persisted` 误报、零内存滞留）；
   - `pruneTerminalStreams` 严格保留 `completed_pending_persist` 及其 `5000ms` 定时器；`5000ms` 超时转 `failed(not_persisted)` 时即使 `stream.text` 非空也在 `.turn-body` 上方渲染 `.stream-settle-warning` 告警横幅；排水期竞态单测（`agent.turn_completed` → `agent.turn_failed` → 推进 `5000ms` 定时器，断言 `failureReason` 仍为 `turn_failed` 的原始 `reason` 而未被覆写为 `not_persisted`，且错误卡片未被删除）；WS 重连、`abortChannel` 与 `chat-store.reset()`（L1142）同步清空 `pendingPersistTimersByRunId`；
   - 孤儿 `agent.tool_call_updated` / `agent.tool_call_finished` 自动补建条目与盘中原生 `steered: true` 用户消息切分上下流渲染测试。
4. **Markdown `urlTransform` 预编码双路安全反例、五分支链接/文内锚点与 Unicode/空格文件链接识别测试**：
   - `file:///D:/a.ts#L10`、`D:/repo/oauth(1).html#L426`、`packages/web/src/App.tsx:46`、`docs/设计方案.md#L12`（经 `react-markdown@10` 预编码后再单次解码交 `parseFileTarget`）、`` `AGENTS.md` `` 渲染为蓝色可点击文件引用；
   - `docs/my%20file.md#L3`（经 `react-markdown@10` 预编码 → 单次 `safeDecode` → `isLocalFileHref` L235 放宽后为 `true`）渲染为蓝色可点击文件引用，且 `parseFileTarget` 得到 `path = 'docs/my file.md'`、`lineStart = 3`；`docs/my%2520file.md` 仍得到 `path = 'docs/my%20file.md'`（不发生二次解码）；
   - `[跳转](#some-heading)` 渲染为 `a.md-anchor-link`，点击后调用 `scrollIntoView` 且对应标题经 `slugifyHeading` + `usedSlugs` 携带 `id="some-heading"`；重复标题得到 `-1` 后缀去重 `id`；非空、非 `#`、非 `http/https/mailto` 且 `isLocalFileHref === false` 的未知 `href` 一律退化为 `<span>`；
   - `javascript:alert(1)`、`javascript:alert(1)#L10`、`java%09script:alert(1)`、`data:text/html,<script>:1`、`vbscript:msgbox(1)`、`//evil.com/a.ts`、`/\evil.com`（预编码为 `/%5Cevil.com`）、`\\evil.com`（预编码为 `%5Cevil.com`）全部被拦截并退化为无 `href` 的 `<span>`；`/saaslogin/oauth2/v1/token`、`application/json`、`invalid_client`、`idaas.token_url` 保持灰色 `<code>` 胶囊。
5. **`WorkspaceFileService` 双路由安全增量与完整工具输出端点有界测试**：
   - `/files/content` 与 `/files/raw` 双路由均支持 `subtaskId` 直查与 `runId` 白名单后缀（`''`、`'_appsrv'`、`'_serve'`）解析子任务工作树，且工作树目录删除后文件和目录响应均自动降级主仓库（`sourceRoot: 'workspace_repo', degraded: true`，不返 404）测试；
   - 逐段 `lstatSync` 拒绝 POSIX Symlink 与 Windows NTFS Junction（`400 SYMLINK_REJECTED`）、段遍历遇 `ENOENT` `break` 不破坏 git 已删文件返回 `200 isDeleted: true`、已授权外部文件事后删除仍返回 `404 FILE_NOT_FOUND`（保留 L595 原始绝对路径入集项，而非退化为 `403 PATH_NOT_AUTHORIZED`）、`statSync` 前置拒绝 FIFO/设备特殊节点（`400 NOT_A_REGULAR_FILE`，不触发 `openSync` 阻塞）、折叠前统一拒绝相对与工作区内绝对路径的 NTFS ADS `file.txt:stream`（`400 INVALID_PATH`）、`virtual` 工作空间相对路径返回 `409 WORKSPACE_HAS_NO_FILES`、`EACCES`/`EPERM` 映射 `403 FILE_PERMISSION_DENIED`（零 500 冒泡）、响应 `resolvedPath` 经 `stripWindowsVerbatimPrefix` 剥离 `\\?\` 单测；
   - `GET /api/driver-runs/:runId/tool-calls/:toolCallId/output`（注册于 `m5-routes.ts` `createM5Routes`，拒绝重复 `messageId` 查询参数返回 `400 INVALID_QUERY`，内存分支走窄只读访问器 `getEventsForRun`）头尾切片各带 `4 KiB` 重叠区先执行显式 `maxLength: Number.MAX_SAFE_INTEGER` 的 `redactSecrets`（`> 4096` 字符如 `64 KiB` 输出不发生 `4096` 截断且无尾部伪 `…`）再按无 `U+FFFD` UTF-8 行边界从切口侧裁回（头 `384 KiB - markerBytes` + `marker` + 尾 `128 KiB`，总响应恒 `<= 512 KiB`）、「密钥恰好跨切口」单测（构造 `> 512 KiB` 输出使 64 位 hex token 与 24 位 base64url token 分别跨头/尾切口，断言响应中不出现其 `>= 8` 字符前缀）、`listByRunId` 遵守 `limit = 5_000` 与 `maxPayloadBytes = 1 MiB` 硬上界（超限置 `truncated: true`）及事件裁剪淘汰后返回 `410 OUTPUT_EVICTED` 单测。

---

## 6. 供审核智能体重点核查的问题域（Audit Focus Areas）

1. **既有模块复用一致性**：是否正确复用了 `d30cb77` 已上线的 `WorkspaceFileService`（`/api/workspaces/:id/files/content`）、`useWorkbenchStore`（`openFileTab` / `setTabMode`）、`FileWorkbenchViewer.tsx`、`path-linkifier.ts` 与 `syntax-highlight.ts`，无任何并行安全模型或死状态接入。
2. **数据契约、事件体积与防污染**：`ToolCallUpdatedEventSchema` 的 `64 KiB` `input` 投影预算对 `EventBus` `1 MiB` 慢消费者阈值的保护；三处纯工具回合 `TOOL_ONLY_TURN_CONTENT` 非空落库与 `content_only` 独立 Mapper + `buildDeltaTranscript` `toolOnlyTurn` 过滤。
3. **流式状态机边界与竞态**：`CenterEditorialStream.tsx`（L280-L314）对 `completed_pending_persist` 的保留渲染、子任务流豁免、`pendingPersistTimersByRunId` 注册表以及 `pruneTerminalStreams` 排除待落库流的严密性。
4. **文件系统与外部编辑器安全**：`WorkspaceFileService` 的 `stripWindowsVerbatimPrefix`、`subtaskId` / `_appsrv` / `_serve` 工作树解析、逐段 `lstatSync` 软链/Junction 拦截、NTFS ADS 拦截与无 500 错误码映射；`commands.rs` 保持 `build_windows_cmd_raw_args` 单一外层引号 `raw_arg` + `--goto` + `agy` 静态无行号能力表。
5. **既有门禁与 E2E 回归零破坏**：ClearType 字体规范（禁 `antialiased`）、零 `<13px` 字号、零 Emoji 图标、`api.test.ts`、`v4-file-routes.test.ts`、`file-workbench.test.tsx`、`browser-smoke.mjs` 与 `file-workbench-e2e.mjs` 的兼容性。

---

## 7. 审核修订记录（Round 1 Audit Revision Log）

| 审核编号 | 问题摘要 | 核实源码依据 | 修订章节 |
| :--- | :--- | :--- | :--- |
| **P0-1** | Claude Code 工具输入在 `content_block_start` 为空且 `input_json_delta` 被丢弃 | `claude-stream-parser.ts:18-22, 245-250, 332-412`、`claude-stream-parser.test.ts:254`、`canonical-agent-event.ts:70-78` | §1(3)、§3.2.1、§3.2.2(1,3)、§3.2.3(1)、§4、§5.1、§5.2(1) |
| **P0-2** | `timeline` 或浮点 `durationMs` 校验失败会导致 `MessagesRepository.create` 抛错吞掉整条回复 | `db/repositories/channels.ts:507-535`、`dag-orchestrator.ts:2670-2696, 3433-3460`、`delta-envelope.ts:972-989`、`canonical-agent-event.ts:125`、`codex-notification-mapper.ts:250-275` | §3.2.2(3)、§3.2.4、§4、§5.2(2) |
| **P0-3** | 全局 `-webkit-font-smoothing: antialiased` 违反 Windows ClearType 铁律与测试门禁，且字体顺序未以平台原生优先 | `left-center.test.tsx:1936-1937`、`prototype/DESIGN.md:45-53`、`V4-MASTER-PLAN.md:16`、`V4-ROADMAP.md:35, 119`、`tokens.css:138-140` | §1(4)、§2 注记、§3.1.2、§4、§5.1 |
| **P0-4** | **[Round 2 撤回更正]** 首轮结论“`.cmd` 分支拒绝括号”经核实为**事实错误**：`commands.rs:124-140` `validate_safe_cmd_arg` 明确放行 `(` `)` 与空格（单测 L329-362 已覆盖），`open_external_editor` 已有 `line/column: Option<u32>`（L43-44）与 `--goto`（L142-159），`desktop-bridge.ts:114-129` 与 `FileWorkbenchViewer.tsx:306` 已端到端打通 | `packages/desktop/src-tauri/src/commands.rs:40-65, 124-174, 329-395`、`desktop-bridge.ts:114-129`、`FileWorkbenchViewer.tsx:306` | 本项无括号拦截缺陷，撤回签名/拆分重构，改为在 §3.6.3 仅增量加固 `/v:off`、`TARGET_NOT_FOUND` 错误码前缀与 `agy` 静态能力表 |
| **P0-5** | 读文件逻辑严禁误用 `openExistingRegularFileNoFollow`（win32 无 `O_NOFOLLOW`、POSIX 限 UID、含 `chmod` 能力）；Round 2 对齐合并至既有 `WorkspaceFileService.resolveTargetFile` | `config/fs-security.ts:58-69, 256-358`、`planner/diff-revert-service.ts:192-233`、`services/workspace-file-service.ts:627-733` | §3.6.1(1)、§4、§5.2(5) |
| **P1-1** | 读文件有效根目录覆盖子任务/频道 Worktree 优先级及 Worktree 清理后降级（Round 2 对齐扩展既有 `WorkspaceFileService.resolveEffectiveRoot`） | `services/workspace-file-service.ts:447-498`、`db/migrations.ts:360, 379-404, 508-522` | §3.6.1(1)、§3.6.2(1)、§4、§5.2(5) |
| **P1-2** | `liveStreamsByRunId` 无删除路径、重连未清理 `completed_pending_persist`，且纯工具空文本回合不发 `message.created` | `chat-store.ts:473-498, 539-560`、`dag-orchestrator.ts:2644, 3404`、`delta-envelope.ts:950-963`、`group-service.ts:1562-1565` | §1(3)、§3.2.1、§3.2.2(4)、§3.2.3(3)、§4、§5.2(2,3) |
| **P1-3** | Codex `finished.output` 为结构化对象而非字符串，缺少跨驱动统一输出归一化与长度择优 | `codex-notification-mapper.ts:250-275`、`drivers/_shared/driver-utils.ts:90-113` | §3.2.2(2)、§4、§5.2(1) |
| **P1-4** | 完整输出端点依赖内存记录会随 `disposeSession` 丢失，需走 `events_log` 聚合与 `410 OUTPUT_EVICTED` 降级，并校准 `logPath` 说明 | `driver-run-service.ts:497-512, 2118-2126`、`db/repositories/events-log.ts:58-203` | §3.2.1 说明、§3.3.2(3)、§3.6.1(2)、§4、§5.2(5) |
| **P1-5** | `react-markdown` 默认 `urlTransform` 会清空 `file://`、`D:/x`、`App.tsx:46`，且需兼容现有 `isSafeMarkdownHref` 导出测试 | `MarkdownView.tsx:42-76`、`left-center.test.tsx:36, 392-401, 435-438` | §3.4.1(2)、§5.1、§5.2(4) |
| **P1-6** | 每个 `text_delta` 重建 `timeline` 数组及 `listMessages` / `listAfterId` 全量携带 `8 KiB × N` 输出存在性能瓶颈 | `chat-store.ts:952-1057`、`delta-envelope.ts:667`、`db/repositories/channels.ts:552-592` | §3.2.2(5)、§3.2.3(1)、§4、§5.2(2) |
| **P1-7** | 受影响测试清单补齐 `left-center`、`m3-diff-worktree`、`stores`、`m4-challenger-web` 等套件（Round 2 进一步补齐 5 个新增关联测试文件） | `left-center.test.tsx`、`m3-diff-worktree.test.tsx`、`m4-ux-remediation.test.tsx`、`stores.test.ts`、`m4-challenger-web.test.tsx` | §3.1.1、§4、§5.1 |
| **P1-8** | 群聊 `delta-envelope.ts` 从未提取并写入 `changedFiles` | `delta-envelope.ts:969-980`、`dag-orchestrator.ts:2650-2668` | §1(3)、§3.2.2(4)、§4、§5.2(2) |
| **P1-9** | 系统提示词实际组装入口为 `session-overlay.ts` 且原生具备 `extraInstructions`，不应改动 `prompt-assembler.ts` | `overlay/session-overlay.ts:134-150`、`overlay/prompt-assembler.ts:138-144`、`driver-run-service.ts:878-881` | §1(5)、§2 注记、§3.5.1、§4、§5.2(2) |
| **P2-1** | **[Round 2 更正撤回]** 原拟复用的 `rightTab` 经核实为全仓零组件读取的**死状态**（仅见于 `stores/types.ts:36, 146` 与 `app-store.ts:350, 936-937`）；真实生产模型为 `stores/workbench-store.ts` 的 `tabs` / `activeTabId` / `FileTabMode` | `stores/types.ts:36, 146`、`app-store.ts:350, 936-937`、`stores/workbench-store.ts:17, 25-60, 84`、`RightWorkbench.tsx:480-491` | 撤回死状态扩展方案，在 §2 注记、§3.6.2(1)、§4 全部改为复用既有 `openFileTab` + `setTabMode` |
| **P2-2** | `Ctrl+\` 在当前频道存在已打开工作台文件标签页时放宽 `kind !== 'virtual'` 与 `hasChanges` 限制，并保留外层视图守卫 | `web/src/client/App.tsx:263-281`、`stores/workbench-store.ts:41-46` | §3.6.2(2)、§4 |
| **P2-3** | 遵守 v4 零 Emoji 规则全面改用 `lucide-react` 图标，`‹/›` 强制等宽字体 | `prototype/DESIGN.md:11`、`V4-ROADMAP.md:35` | §2 注记、§3.1.4、§3.3.2、§3.5.2(1) |
| **P2-4** | 同步关联设计文档中与新决策冲突的用户气泡颜色、版心宽度与字体顺序描述 | `V4-MASTER-PLAN.md:16`、`V4-ROADMAP.md:178-179`、`prototype/DESIGN.md:34-35, 46-50, 59, 92-93` | §3.1.3、同步更新关联设计文档 |
| **P2-5** | 文件路径识别支持 Unicode（`[\p{L}\p{N}_.@()-]+`）以覆盖中文目录与文件名（落地于既有 `path-linkifier.ts`） | `packages/web/src/client/lib/path-linkifier.ts:244-316` | §3.5.2(2)、§5.2(4) |
| **P2-6** | `EVENT_DRAIN_GRACE_MS=1000` 下缺失 `tool_call_finished` / `turn_completed` 的封口兜底 | `driver-run-service.ts:66` | §3.2.3(3) |
| **P2-7** | 前端收到孤儿 `tool_call_finished` / `tool_call_updated` 时自动补建工具条目与 marker | `chat-store.ts:1031-1057`、`dag-orchestrator.ts:168-177` | §3.2.3(1)、§5.2(3) |
| **P2-8** | UTF-8 字节截断回退多字节续字节去除尾部 `U+FFFD`，并优先在 `\n` 处切分 | `turn-timeline.ts` / `tool-output-normalizer.ts` 规范 | §3.2.2(3)、§3.6.1(2)、§5.2(1) |
| **P2-9** | `outputPreview` 落盘与完整输出返回前套用显式 `maxLength: Number.MAX_SAFE_INTEGER` 的 `redactSecrets` 密钥脱敏 | `server/log-redaction.ts:73-95` | §3.2.2(3)、§3.6.1(2)、§5.2(1,5) |
| **P2-10** | 盘中原生 Steer 用户消息（`steered: true`）按 `atTextOffset` 切分实时流上下段渲染 | `server/v4-runtime-routes.ts:313-328, 410` | §3.2.3(2)、§5.2(3) |
| **P2-11** | 在既有 `lib/syntax-highlight.ts` 上升级为 `lowlight/lib/core` + 15 种按需语言，保留 `1_000` / `5_000` 降级闸门 | `packages/web/src/client/lib/syntax-highlight.ts:10-11, 26-92`、`packages/web/package.json` | §3.4.1(1)、§4、§5.1 |
| **P2-12** | `agy` CLI 不假设支持 `--goto`，在 `build_editor_args` 中改为静态能力表仅传目标路径 | `packages/desktop/src-tauri/src/commands.rs:142-159, 191-220` | §3.6.3(3)、§5.1 |

---

## 8. Round 2 复审处置记录（Round 2 Re-Audit Disposition Log）

本节逐条对应 `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC-ROUND2-AUDIT.md` 的全部复审项（沿用交接单原始编号 `P0-1~P0-5`、`P1-3~P1-17`、`P2-1~P2-10`，无重新编号；本轮共 30 项全部采纳落地，0 项驳回）：

| 交接单编号 | 复审问题摘要 | 处置方式 | 落地章节与关键契约说明 |
| :--- | :--- | :--- | :--- |
| **P0-1** | §3.6.1(1) 与已上线 `WorkspaceFileService` 全面重复，形成两套并行安全模型 | 已采纳并改写 | **§1(5)、§2 注记、§3.6.1(1)、§4、§5.1** — 删除独立读文件接口方案，全面复用 `WorkspaceFileService.getFileContent()`（`workspace-file-service.ts:987`）与 `GET /api/workspaces/:id/files/content`（`v4-file-routes.ts:141-164`）；在 `FileContentFileResponseSchema`（`v4-files.ts:98-114`）扩展可选 `sourceRoot`/`degraded`/`totalLines`/`totalBytes`，并在 `resolveTargetFile()`（L627-L733）内增量补强逐段 `lstatSync` 软链/Junction 与 NTFS ADS `:` 拦截。 |
| **P0-2** | §3.6.2 建立在死状态 `rightTab` 上，与既有 `workbench-store` 形成并行导航模型 | 已采纳并改写 | **§2 注记、§3.3.2(3)、§3.6.2(1)、§4、§5.1、§7(P2-1)** — 彻底移除死状态扩展与独立预览组件方案，统一复用 `useWorkbenchStore`（`workbench-store.ts:17, 25-60, 84`）的 `openFileTab`、`setTabMode`、`FileTabMode` 及既有 `FileWorkbenchViewer.tsx`（1108 行）；同步改写 §7 `P2-1` 记录。 |
| **P0-3** | §3.6.3(2) `.cmd` 分支混用 `.raw_arg` 与 `.arg()` 触发 `cmd.exe /s /c` 首尾引号剥离崩溃，且改 `-g` 破坏单测 | 已采纳并改写 | **§1(5)、§3.6.3(1,2)、§4、§5.1、§7(P0-4)** — 撤回 §7 `P0-4` 错误结论；§3.6.3 重写为复用既有实现并明文写入「严禁在 `.cmd` 分支混用 `.raw_arg` 与 `.arg()`」，保持 `build_windows_cmd_raw_args()`（`commands.rs:162-174`）单一外层引号 `raw_arg` 与 `--goto`（L142-L159）不变，仅增量加固 `/v:off`（L213）与 `TARGET_NOT_FOUND:` 前缀（L53-L57）。 |
| **P0-4** | §3.2.3(3) 四态机被 `CenterEditorialStream.tsx` L280-L314 `useMemo` 击穿，`completed_pending_persist` 被立即丢弃 | 已采纳并改写 | **§1(3)、§3.2.3(3)、§4、§5.2(3)** — 显式规定修改 `CenterEditorialStream.tsx` **L280-L314** 过滤条件接纳 `status === 'completed_pending_persist'` 进入 `channelStreams`，同时 `runningChannelStreamCount` 仅统计 `status === 'running'`。 |
| **P0-5** | `tool_call_updated.input` 无体积上限，超大补丁触发 `EventBus` `1 MiB` `slow_consumer_buffer` 断连并撑爆 `events_log` | 已采纳并改写 | **§3.2.1(1)、§3.2.2(1)、§3.3.2(3)、§4、§5.2(1)** — `ToolCallUpdatedEventSchema`（`canonical-agent-event.ts:70-78`）新增 `inputTruncated: z.boolean().optional()`；规定 `MAX_TOOL_INPUT_EVENT_BYTES = 65_536`（64 KiB），在发出事件及 `driver-run-service.ts:1247` 入内存/入总线前按 `extractToolTargets`（`tool-categorizer.ts:291`）白名单字段投影并裁剪大文本字段。 |
| **P1-3** | `dag-orchestrator.ts` L2644 / L3404 纯工具无正文回合缺少非空 `content`，触发 `NonEmptyStringSchema` 抛错 | 已采纳并改写 | **§3.2.2(4)、§4、§5.2(2)** — 在 `turn-timeline.ts` 提取共用 `TOOL_ONLY_TURN_CONTENT(toolCallCount)`，强制 `dag-orchestrator.ts`（L2644-L2688、L3404-L3452）与 `delta-envelope.ts`（L950-L989）三处落库点统一写入该非空文案与 `metadata.toolOnlyTurn = true`。 |
| **P1-4** | 合成兜底 `content` 进入 `buildDeltaTranscript` 污染下一轮历史提示词，且 `content_only` 丢失 `toolOnlyTurn` | 已采纳并改写 | **§3.2.2(5)、§3.2.4(1)、§4、§5.2(2)** — `content_only` SQL 投影保留 `json_extract(metadata_json, '$.toolOnlyTurn')`；`safeBuildTurnMessageMetadata` 的 `legacyBase` 保留 `toolOnlyTurn`；`buildDeltaTranscript`（`delta-envelope.ts:416-446` 与 `dag-orchestrator.ts:2457-2473`）对 `toolOnlyTurn === true` 改写为中性系统占位。 |
| **P1-5** | `pruneTerminalStreams` 在同频道新 `turn_started` 时清理会误删尚未落库的 `completed_pending_persist` 流 | 已采纳并改写 | **§3.2.3(3)、§5.2(3)** — 明确 `pruneTerminalStreams` 判定集合严格限定为 `status ∈ {'completed', 'failed'}`，必须排除 `completed_pending_persist` 且不得清除 `pendingPersistTimersByRunId` 中对应的 `5000ms` 定时器。 |
| **P1-6** | 子任务流从不调用 `messagesRepo.create`，进入 `completed_pending_persist` 会全部误报 `not_persisted` | 已采纳并改写 | **§3.2.3(3)、§4、§5.2(3)** — 新增子任务流豁免契约：`isSubtaskStream === true`（对齐 `chat-store.ts:1102-1105`）收到 `agent.turn_completed` 保持 `status: 'completed'`，不启定时器，由 `subtask_run.finished` 驱动 `pruneTerminalStreams` 回收。 |
| **P1-7** | 频道切换无预览清理且 `Ctrl+\` 会在 `virtual` 工作空间永久解锁、窄屏残留 `'diff'` 分栏 | 采纳但方案调整 | **§3.6.2(2)、§4** — 配合 `P0-2` 移除全局单点预览状态后，改为基于天然按 `channelId` 隔离的 `useWorkbenchStore.getState().getChannelState(chId).tabs.length > 0` 判定当前频道是否有打开标签页（切至空 `virtual` 空间频道自动为 `false`），并在 `App.tsx` L408-L422 频道切换/`activeChannel === undefined` 时同步复位窄屏 `setSplitActivePane('stream')`。 |
| **P1-8** | 子任务工作树按 `process_run_id = runId OR id = runId` 查询对 Codex `_appsrv` / OpenCode `_serve` 必然落空 | 已采纳并改写 | **§3.6.1(1)、§4、§5.1、§5.2(5)** — `GetWorkspaceFileContentQuerySchema` 新增可选 `subtaskId`（优先按 `subtasksRepo.findById(subtaskId)` 直取 `subtask_worktree_path`，`migrations.ts:360`）；仅提供 `runId` 时按 `driver-process-info.ts:9-18` 白名单常量 `['', '_appsrv', '_serve']` 执行 `process_run_id IN (...)` 精确查询，移除 `id = runId`。 |
| **P1-9** | `inspectedFiles` 仓库内条目为相对路径，直接 `realpathSync.native` 会相对进程 `cwd` 解析且因 `ENOENT` 中断 | 已采纳并改写 | **§3.6.1(1)、§5.2(5)** — 在 `collectExternalProvenanceSet`（`workspace-file-service.ts:572-625`）中强制以 `realRoot` 为基准执行 `path.resolve(realRoot, p)`，对 `realpathSync.native` 加 `try/catch` 遇 `ENOENT`/`ENOTDIR` 执行 `continue` 跳过，且先剔除落在 `realRoot` 内的路径。 |
| **P1-10** | §3.6.1 未定义不存在文件/权限错误/`virtual` 工作空间的完整 HTTP 错误码映射，存在 500 冒泡风险 | 采纳但方案调整 | **§3.6.1(1)、§5.1、§5.2(5)** — 新增完整 HTTP 错误码映射表并强制 `try/catch` 零 `500` 冒泡（纳入 `409 WORKSPACE_HAS_NO_FILES`、`400 INVALID_PATH`、`400 SYMLINK_REJECTED`、`404 FILE_NOT_FOUND`、`403 FILE_PERMISSION_DENIED`、`400 NOT_A_REGULAR_FILE`）；同时为零破坏兼容已上线 `v4-file-routes.test.ts`（L130-139, 198-210, 284, 293, 311, 343），保留 `..`/`.git` 为 `403 PATH_FORBIDDEN`、未授权外部路径为 `403 PATH_NOT_AUTHORIZED`、目录为 `200 kind:'directory'`。 |
| **P1-11** | `stripWindowsVerbatimPrefix` 在 TypeScript daemon 中不存在（仅存在于 Rust `commands.rs:100-109`） | 已采纳并改写 | **§1(5)、§3.6.1(1)、§4、§5.2(5)** — 明确标注 `stripWindowsVerbatimPrefix` 为在 `packages/daemon/src/services/workspace-file-service.ts` **新增并 `export`** 的 TS 工具函数（语义对齐 `commands.rs:100-109`）。 |
| **P1-12** | 完整工具输出端点未显式指定 `redactSecrets` 的 `maxLength`，`512 KiB` 响应会被默认截断到 `4096` 字符 | 已采纳并改写 | **§3.6.1(2)、§4、§5.2(5)、§7(P2-9)** — 强制规定调用 `redactSecrets(rawOutput, { secrets, maxLength: Number.MAX_SAFE_INTEGER })` 禁用 `log-redaction.ts:93-94` 默认 `4096` 截断，再执行 `512 KiB` UTF-8 换行边界截断，并补充 `> 4096` 字符单测。 |
| **P1-13** | `ClaudeStreamParser` 的 `activeToolBlocksByIndex` 缺少跨消息边界清理与 `content_block_stop` 幂等，且 `ClaudeParserEvent` 缺类型 | 已采纳并改写 | **§3.2.2(1)、§4、§5.1、§5.2(1)** — 扩展 `ClaudeParserEvent`（`claude-stream-parser.ts:18-22`）加入 `tool_call_updated`；补齐 `message_start` 清空、`consumeSteerResult`（L171-L184）清空、`content_block_stop` 缺失静默返回 `[]` 及 `emitToolCallStarted` 首发标记四条硬规则。 |
| **P1-14** | `agy` 运行时回退在 `spawn_whitelisted_editor` fire-and-forget 模型下无失败信号，不可实现 | 已采纳并改写 | **§1(5)、§3.6.3(3)、§4、§5.1、§7(P2-12)** — 删除运行时回退，改为在 `build_editor_args(exe_stem, ...)`（`commands.rs:142-159`）按静态能力表分派：`code`/`cursor` 传 `["--goto", "{target}:{line}:{col}"]`，`agy` 仅传 `[clean_target]` 并在 `FileWorkbenchViewer.tsx` 隐藏 `agy` 行号跳转提示。 |
| **P1-15** | §5.1 遗漏 `api.test.ts`、`file-workbench.test.tsx`、`workbench.test.tsx`、`browser-smoke.mjs`、`file-workbench-e2e.mjs` 5 个受影响测试 | 已采纳并改写 | **§3.2.2(5)、§3.3.2(2)、§3.4.3、§3.5.2、§5.1** — §5.1 表格完整补齐上述 5 个测试文件（外加 `v4-file-routes.test.ts`），明确 `includeTimelineOutput` 用 `.optional()`、`MarkdownView` 保留 `.md-file-chip`/`.md-local-file-link`/`table.md-table`、`TurnToolGroup` 收起卸载子面板并同步 `browser-smoke.mjs` L297/L356 断言策略。 |
| **P1-16** | 新建路径解析器与标注新增 `syntax-highlight.ts` 均与 `d30cb77` 既有模块重复 | 已采纳并改写 | **§2 注记、§3.4.1(1)、§3.5.2、§4、§5.1、§7(P2-5, P2-11)** — 删除重复模块方案，改为在既有 `lib/path-linkifier.ts`（337 行）增量扩展 `isClickableBacktickPath`，在既有 `lib/syntax-highlight.ts`（289 行）修改接入 `lowlight/lib/core` 并保留 `MAX_HIGHLIGHT_LINE_LENGTH = 1_000` 与 `MAX_HIGHLIGHT_TOTAL_LINES = 5_000`（L10-L11）闸门。 |
| **P1-17** | `includeTimelineOutput` 端到端四处接线未闭合，且 §4 写错了 `ListChannelMessagesQuerySchema` 所在文件 | 已采纳并改写 | **§3.2.2(5)、§4、§5.1、§5.2(2)** — 修正 Schema 路径为 `packages/shared/src/api/channels.ts`（L179-L184，从 `api/plans.ts:20-23` `export BooleanQueryParamSchema` 复用）；完整列出 `api/channels.ts`、`m4-routes.ts:216, 221-229`、`group-service.ts:949-972` 全部分支、`api-client.ts:590-593` 四处同步接线。 |
| **P2-1** | §3.2.2(4) `dag-orchestrator.ts` 空文本守卫行号偏差 | 已采纳并改写 | **§1(3)、§3.2.2(4)、§4、§5.2(2)、§7(P1-2)** — 更正为 `dag-orchestrator.ts` **L2644** 与 **L3404**。 |
| **P2-2** | §3.2.3(1) `chat-store.ts` `tool_call_finished` 行号引用错误 | 已采纳并改写 | **§3.2.3(1)、§4、§7(P1-6, P2-7)** — 更正为 `tool_call_started` **L962-L1030**、`tool_call_updated` **L1031-L1043**、`tool_call_finished` **L1044-L1057**。 |
| **P2-3** | `.turn-body` 与 `.markdown-view` 硬编码 `line-height: 1.68` 会屏蔽 `--lh-body: 1.7` | 已采纳并改写 | **§1(1)、§3.1.2、§4** — 明确要求将 `workbench.css` **L834** `.turn-body` 与 `components.css` **L526** `.markdown-view` 的 `line-height` 改为 `var(--lh-body)`。 |
| **P2-4** | `EventsLogRepository` 缺少按 `run_id` 查询方法 | 已采纳并改写 | **§3.6.1(2)、§4** — 在 `packages/daemon/src/db/repositories/events-log.ts` 新增 `listByRunId(runId, eventTypes)`（走 `idx_events_log_run_seq`，`migrations.ts:66`）。 |
| **P2-5** | `extraInstructions` 注入必须「数组追加 + 单行文本」，否则会覆盖群聊角色指令或破坏 Markdown 列表 | 已采纳并改写 | **§2 注记、§3.5.1、§4、§5.2(2)** — 明确在 `driver-run-service.ts` **L878-L881** 以 `[...(internalOpts?.extraInstructions ?? []), FILE_CITATION_RULE]` 追加（不覆盖 `delta-envelope.ts` 群聊指令），且 `FILE_CITATION_RULE` 强制为不含 `\n` 的单行文本（适配 `prompt-assembler.ts:142`）。 |
| **P2-6** | `assistant` 帧兜底会对刚由 `emitToolCallStarted` 带完整 `input` 首发的工具重复发 `tool_call_updated` | 已采纳并改写 | **§3.2.2(1)、§5.2(1)** — 在 `emitToolCallStarted()`（`claude-stream-parser.ts:385-412`）中当 `block['input']`（L408）非空时立即登记 `this.emittedInputCallIds.add(id)`。 |
| **P2-7** | §3.6.2(2) `App.tsx` `Ctrl+\` 补丁行号错且丢失两个外层条件 | 采纳但方案调整 | **§3.6.2(2)、§4、§7(P2-2)** — 行号更正为 `App.tsx` **L263-L281**；完整保留 `if (state.activeView === 'workspaces' && ws !== undefined && canToggleRightPane)` 两个外层条件，并将内层条件对齐 `P0-2` 改为检查当前频道 `wb.getChannelState(chId).tabs.length > 0`。 |
| **P2-8** | §4 改动清单遗漏 `d30cb77` 既有文件工作台核心模块 | 已采纳并改写 | **§4** — 补齐 `workspace-file-service.ts`、`v4-files.ts`、`v4-file-routes.ts`、`workbench-store.ts`、`FileWorkbenchViewer.tsx`、`path-linkifier.ts`、`syntax-highlight.ts`、`events-log.ts` 等既有模块增量改动项。 |
| **P2-9** | §1 现状诊断未反映 `d30cb77` 已上线的表格/高亮/读文件/外部编辑器行号能力，且 `.inspected-files-bar` 行号失准 | 已采纳并改写 | **§1(1-5)、§3.3.2(4)** — §1 全部改为基于 `d30cb77` 的「已有 X，尚缺 Y」精确增量诊断；`CenterEditorialStream.tsx` `.inspected-files-bar` 行号更正为 **L1117-L1136**，`MarkdownView.tsx` `isSafeMarkdownHref` 更正为 **L42-L76**。 |
| **P2-10** | `fields: 'content_only'` 无法复用无条件解析 `metadata_json` 的 `mapMessageRow`（`channels.ts:492-502`） | 已采纳并改写 | **§3.2.2(5)、§4、§5.2(2)** — 明确要求 `content_only` 走独立行映射器 `mapContentOnlyMessageRow`，不读取 `metadata_json` 全列（仅映射单列提取的 `tool_only_turn` 布尔位，其余置 `{}`）。 |

---

## 9. Round 3 终审处置记录（Round 3 Final Audit Disposition Log）

本节逐条对应 `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC-ROUND3-AUDIT.md` 的全部 24 项终审反馈（沿用终审报告原始编号 `P0-R3-1`、`P1-R3-1~P1-R3-11`、`P2-R3-1~P2-R3-12`，无重新编号；其中 23 项采纳落地，1 项纯行号纠偏 `P2-R3-5` 经 `d30cb77` 源码 `grep -n` / `sed -n` 实证核对附证据驳回）：

| 终审编号 | 终审问题摘要 | 处置方式 | 落地章节与关键契约说明 |
| :--- | :--- | :--- | :--- |
| **P0-R3-1** | `react-markdown@10` 在调用 `urlTransform` 前已对 URL 百分号编码（`/\evil.com` → `/%5Cevil.com`、`docs/设计方案.md` → `%E8%AE%BE...`），前缀拦截失效并打破 `left-center.test.tsx` L435-L437 | 已采纳并改写 | **§3.4.1(2)、§3.5.2(1)、§4、§5.1、§5.2(4)** — 新增 `safeDecode`（`decodeURIComponent`）与 `urlTransform` 输入预处理契约：`codexMarkdownUrlTransform` 在「原始值 `trimmed`」与「单次解码值 `decoded`」双路上执行控制字符（`[\x00-\x1F\x7F]`，保留已解码 `%20` 合法空格）、`//` / `/\` / `\` 前缀与 `^(?:javascript\|vbscript\|data\|blob):` 拦截，再经 `isSafeMarkdownHref(decoded)` 白名单校验；外部 `http/https/mailto` 保留原始编码返回，本地路径返回单次解码值且自定义 `a` 组件**严禁二次解码**；§5.1 `left-center.test.tsx` 行更新为「需新增 `urlTransform` 双路解码契约后直通」。 |
| **P1-R3-1** | `subtaskId` / `runId` 仅接线 `/files/content`，遗漏共享同一 `GetWorkspaceFileContentQuerySchema` 的 `/files/raw` | 已采纳并改写 | **§3.4.1(2)、§3.6.1(1)、§4、§5.2(5)** — 明确 `/files/content`（`v4-file-routes.ts` L141-L164：L146 `ensureUniqueQueryParams`、L149 `rawQuery`）与 `/files/raw`（L167-L207：**`d30cb77` 实测 L179 `ensureUniqueQueryParams`、L182 `rawQuery`**，详见表后附注）双路由同步扩展为 `['channelId', 'path', 'subtaskId', 'runId']`，`getFileContent`（L987）与 `getRawImageFile`（L1127）共用同一 `resolveEffectiveRoot`，`<AuthenticatedWorkspaceImage />` 同步透传 `subtaskId` / `runId`。 |
| **P1-R3-2** | `build_editor_args` 由 4 参扩为 5 参会导致 `commands.rs` L62 / L366 / L372 编译失败，与 §5.1「原样通过」矛盾 | 已采纳并改写 | **§4、§5.1** — §5.1 `commands.rs` 行更新为「需同步改写 3 处 `build_editor_args` 调用首参」：生产调用 **L62** 传 `exe_stem`，既有单测 **L366** 与 **L372** 首参补 `"code"`；其余 `validate_safe_cmd_arg` 与 `build_windows_cmd_raw_args` 断言原样通过，并新增 `build_editor_args("agy", ...)` 单测。 |
| **P1-R3-3** | `completed_pending_persist` 在 `CenterEditorialStream.tsx` L1174-L1193 实时流卡片头栏落入 else 分支误显「生成中」+ 脉冲点 | 已采纳并改写 | **§3.2.3(3)、§4、§5.2(3)** — 将 `CenterEditorialStream.tsx` **L1174-L1193**（L1179 状态点、L1181 状态文案）升级为三态 `streamPhase`：`failed → '执行失败' + status-dot--err`、`completed_pending_persist → '正在保存' + status-dot--idle`、`running → '生成中' + status-dot--run status-dot--pulse`，挂载 `data-stream-phase={streamPhase}`，并保持 **L1197** `isRunning={stream.status === 'running'}` 不变。 |
| **P1-R3-4** | `MessagesRepository.listAfterId` 的 `fields: 'content_only'` 无调用点，成为死代码且未达成 P1-6 性能目标 | 已采纳并改写 | **§3.2.2(5)、§4、§5.2(2)** — 强制规定改造两处提示词装配 `loadMessagesAfter` 调用点传入 `{ fields: 'content_only' }`：`packages/daemon/src/group/delta-envelope.ts` **L667** 与 `packages/daemon/src/planner/dag-orchestrator.ts` **L2864**；`group-service.ts` L962-L966（REST `listMessages`）保持 `fields: 'full'` 不动。 |
| **P1-R3-5** | `pruneTerminalStreams` 与 `case 'subtask_run.finished':` 在代码库中均不存在，子任务终态流将永久滞留 `liveStreamsByRunId` | 已采纳并改写 | **§3.2.3(3)、§4、§5.2(3)** — 显式声明在 `stores/types.ts` 与 `chat-store.ts` **新增** `pruneTerminalStreams(channelId?, options?)`（严格限定 `completed \| failed`，排除 `completed_pending_persist` 且绝不清除其定时器）并在 `chat-store.ts` L913 后**新增** `case 'subtask_run.finished':`（消费 `domain-events.ts` L239/L322-L327/L392），按 `payload.subtaskId` 回收已结束子任务流缓冲。 |
| **P1-R3-6** | 错误码表将段遍历 `lstatSync` 的 `ENOENT` 映射为 `404`，提前短路 `gitStatus` 并打破 `v4-file-routes.test.ts` L198-L210 已删文件 `200` 契约 | 已采纳并改写 | **§3.6.1(1)、§4、§5.2(5)** — §3.6.1(1) 安全补强第 2 条明文规定段遍历 `lstatSync` 抛 `ENOENT` / `ENOTDIR` 时**必须立即 `break`（不抛错、不映射 404，对齐 `diff-revert-service.ts:217-230`）**；错误码表拆分为「段遍历阶段 `lstatSync` `ENOENT`/`ENOTDIR` → `break` 继续」与「解析后 `statSync`（L1001）/ `openSync`（L1044）`ENOENT` → `404 FILE_NOT_FOUND`（`gitStatus === 'deleted'` 特例返 `200 isDeleted:true`）」两行。 |
| **P1-R3-7** | `NOT_A_REGULAR_FILE` 置于 `openSync` 之后的 `fstatSync(fd)`，遇 FIFO 命名管道会永久阻塞单线程 daemon 事件循环 | 已采纳并改写 | **§3.6.1(1)、§4、§5.2(5)** — 错误码表改为在 `getFileContent` **L1001** `fs.statSync` 之后、**`computeFileSha256`（L1042）与 `fs.openSync`（L1044）之前**前置判定 `stat.isFile() === false && stat.isDirectory() === false → 400 NOT_A_REGULAR_FILE`（`getRawImageFile` L1158 同保前置），明令禁止先 `openSync` 后 `fstatSync`。 |
| **P1-R3-8** | `delta-envelope.ts` 复用 `dag-orchestrator.ts` 提取函数会导致双向循环依赖，且 `extractFallbackChangedFilesFromEvents` 未导出、`DeltaEnvelopeRunnerOptions` 无注入点 | 已采纳并改写 | **§3.2.2(4)、§4** — 将 `normalizeTurnTracePath`（L94-L115）、`extractWorkTraceSteps`（L117-L188）与 `extractFallbackChangedFilesFromEvents`（L190-L230）整体下沉至新增模块 `packages/daemon/src/planner/turn-timeline.ts` 并 `export`，`dag-orchestrator.ts` 与 `delta-envelope.ts` 均单向导入；`DeltaEnvelopeRunnerOptions`（L636-L661）新增可选 `getLastTurnChangedFiles`，在 `cli/m5-serve-config.ts`（L951-L957）透传 L884-L904 同一回调。 |
| **P1-R3-9** | `file-workbench-e2e.mjs` L369 与 `browser-smoke.mjs` L297/L356 同样存在运行期工具组展开导致的 `Wrote <path>` Playwright strict mode 双匹配风险 | 已采纳并改写 | **§3.3.2(2)、§5.1** — §5.1 将 `browser-smoke.mjs`（**L297 / L356**）与 `file-workbench-e2e.mjs`（**L369**）两行统一改为**必须收窄 `getByText` 作用域至 `.turn-body`**（如 `stream.locator('.turn-body').getByText('Wrote docs/GUIDE.md')`），删除无效「或」分支，明令禁用 `{ exact: true }`，并补充展开 Shell 卡片断言。 |
| **P1-R3-10** | 完整工具输出端点先对无上界输出执行 5 趟 `redactSecrets` 正则再截断，且 `listByRunId` 无 `LIMIT` / 字节上界 | 已采纳并改写 | **§3.6.1(2)、§4、§5.2(5)** — 新增「资源上界与先裁剪后脱敏契约」：① `listByRunId` 增加 `limit`（默认 `5_000`）与 `maxPayloadBytes`（默认 `1 MiB`，SQL `length(payload_json) <= ? ORDER BY seq_id ASC LIMIT ?`），超限置 `truncated: true`；② **先按 UTF-8 行边界裁剪至 `<= 512 KiB`（头 `384 KiB` + 尾 `128 KiB`），再调用显式 `maxLength: Number.MAX_SAFE_INTEGER` 的 `redactSecrets`**，将正则开销封顶在 `O(512 KiB)`。 |
| **P1-R3-11** | Tauri v2 对 `Result<(), String>` 命令以原始 `string` 拒绝 Promise，`err.message.startsWith('TARGET_NOT_FOUND:')` 会抛 `TypeError` | 已采纳并改写 | **§3.6.3(2)、§4、§5.1** — `FileWorkbenchViewer.tsx`（L311-L317）`catch` 块改为先执行 `const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err)` 归一化再匹配 `'TARGET_NOT_FOUND:'`，并在 §5.1 `file-workbench.test.tsx` 增加字符串拒绝无 unhandled rejection 单测。 |
| **P2-R3-1** | Unicode / 括号路径经 `react-markdown@10` 预编码后未解码交给 `parseFileTarget` 导致 404 | 已采纳并改写 | **§3.4.1(2)、§3.5.2(1)、§5.2(4)** — 已并入 `P0-R3-1`：`codexMarkdownUrlTransform` 对合法本地路径返回 `safeDecode(trimmed)`，自定义 `a` 组件原样转交 `parseFileTarget` 不做二次解码。 |
| **P2-R3-2** | §3.6.1(1) 第 3 条「修复 `collectExternalProvenanceSet`」前提部分失真（既有 L587-L591 已用 `effectiveRoot`，`resolveCanonicalPath` 永不抛错） | 已采纳并改写 | **§3.6.1(1)** — 校准措辞为「显式化并加固既有基于 `effectiveRoot`（`realRoot`）解析与 `ENOENT` 容错语义」，并新增 `stripWindowsVerbatimPrefix`、`metadata.timeline[].targetPaths` 纳入及「先剔除落在 `realRoot` 内路径」优化。 |
| **P2-R3-3** | `not_persisted` 的 `errorMessage` 在 `CenterEditorialStream.tsx` L1209-L1226 三元结构中被非空 `stream.text` 遮蔽不可达 | 已采纳并改写 | **§3.2.3(3)、§4、§5.2(3)** — 规定当 `stream.status === 'failed' && stream.failureReason === 'not_persisted'`（或失败流文本非空）时，在 `.turn-body` 上方额外渲染 `.stream-settle-warning` 告警横幅显示 `errorMessage`。 |
| **P2-R3-4** | `chat-store.ts` `reset()` 未清理模块级 `pendingPersistTimersByRunId` 定时器注册表 | 已采纳并改写 | **§3.2.3(3)、§4、§5.2(3)** — 已并入 `P1-R3-5`：`reset()`（`chat-store.ts` **L1142-L1144**）必须遍历调用 `clearPendingPersistTimer` 清空 `pendingPersistTimersByRunId`。 |
| **P2-R3-5** | 终审报告认为 `chat-store.ts` 的 `tool_call_updated` 等行号存在 1–8 行偏差（主张改为 L1030-L1041 / L1094-L1097 / L1136 等） | **附证据驳回** | **保持原规范精确行号（另补充 `turn_completed` L1081-L1084 与 `reset()` L1142-L1144）** — 经在 `d30cb77` 基线源码直接执行含空行真实行号核验，原规范写的 `tool_call_started` **L962-L1030**、`tool_call_updated` **L1031-L1043**、`tool_call_finished` **L1044-L1057**、`isSubtaskStream` **L1102-L1105**、`reset()` **L1142-L1144** 与 `d30cb77` **100% 逐行吻合**（终审报告数值系漏计空行所致；完整可复现命令与源码片段见表后）。 |
| **P2-R3-6** | `syntax-highlight.ts` 的 `LanguageFamily`（L13-L24）为 11 成员封闭联合，扩至 15 语言需同步加宽类型与 `KEYWORDS_BY_LANG`（L94），且 `MAX_HIGHLIGHT_LINE_LENGTH`（L10）未导出 | 已采纳并改写 | **§3.4.1(1)、§4、§5.1** — 明确同步加宽 `LanguageFamily`（L13-L24）覆盖 15 种注册语言 + `'plain'` 并补齐穷尽 `Record<LanguageFamily, ...>`（`KEYWORDS_BY_LANG` L94），同时将 L10 `MAX_HIGHLIGHT_LINE_LENGTH = 1_000` 改为 `export const`。 |
| **P2-R3-7** | `FileContentFileResponseSchema` 新增 `totalBytes` 与既有 `sizeBytes`（`v4-files.ts` L108 / `workspace-file-service.ts` L1040 `stat.size`）语义重复 | 已采纳并改写 | **§3.6.1(1)、§4** — 删除冗余字段 `totalBytes`，仅新增 `sourceRoot`、`degraded`、`totalLines`，完整文件字节数直接复用既有 `sizeBytes`（L108）。 |
| **P2-R3-8** | `FileContentDirectoryResponseSchema`（`v4-files.ts` L90-L96）未同步扩展 `sourceRoot` / `degraded` | 已采纳并改写 | **§3.6.1(1)、§4、§5.2(5)** — 在 `FileContentDirectoryResponseSchema`（L90-L96）与 `getFileContent` 目录分支（L1031-L1038）同步填充可选 `sourceRoot` 与 `degraded`。 |
| **P2-R3-9** | `MAX_TOOL_INPUT_EVENT_BYTES` 定义位置未指定，需同时供 `claude-stream-parser.ts` 与 `driver-run-service.ts` 导入且避免反向依赖 | 已采纳并改写 | **§3.2.2(1)、§4** — 明确定义并导出于 `packages/daemon/src/drivers/core/tool-categorizer.ts`（与 `extractToolTargets` L291 同模块：`MAX_TOOL_INPUT_EVENT_BYTES = 65_536` 与 `projectToolInputForEvent`）。 |
| **P2-R3-10** | `setQuickOpenPopoverOpen` 仅在 `workbench-store`（L93/L600），`App.tsx` L408-L413 分支写法需显式化且依赖数组（L437-L446）缺 `setSplitActivePane` | 已采纳并改写 | **§3.6.2(2)、§4** — 明确在 `App.tsx` L408-L413 通过 `useWorkbenchStore.getState()` 调用 `setWorkbenchMaximized(false)` 与 `setQuickOpenPopoverOpen(false)`，并将 `setSplitActivePane` 补入 **L437-L446** `useEffect` 依赖数组。 |
| **P2-R3-11** | NTFS ADS `:` 拦截在「工作区内绝对路径 + Windows 盘符」场景（`v4-file-routes.test.ts` L115-L127）存在折叠缺口 | 已采纳并改写 | **§3.6.1(1)、§4、§5.2(5)** — 统一前置到 `resolveTargetFile` L638 `stripFileScheme` 之后、**L645-L660 绝对→相对路径折叠之前**：仅豁免起始盘符 `^[A-Za-z]:(?=[\\/])` 首个 `:`，其后任何段含 `:` 一律抛 `400 INVALID_PATH`。 |
| **P2-R3-12** | `prototype/DESIGN.md` L33 仍写「Single disciplined brand accent」，与 `V4-MASTER-PLAN.md` L16 措辞不一致 | 已采纳并改写 | **同步修改 `prototype/DESIGN.md` L33** — 改为 `Primary disciplined brand accent (Architectural Cobalt)` 并注明 `--link-file` 为专用语义文件/链接引用色而非品牌强调色，与 `V4-MASTER-PLAN.md` L16 完全对齐。 |

### 附：`P2-R3-5` 附证据驳回与 `P1-R3-1` 基线行号核实（`d30cb77` 可复现证据）

1. **`P2-R3-5`（`packages/web/src/client/stores/chat-store.ts` 真实行号核验）**：
   - 可复现命令（POSIX `grep -n` / `sed -n` 或 PowerShell `Select-String`）：
     ```bash
     git rev-parse --short HEAD
     grep -n "case 'agent\.tool_call_\|case 'agent\.turn_completed'\|const isSubtaskStream =\|event\.event_type === 'agent\.turn_started'\|reset()" packages/web/src/client/stores/chat-store.ts
     sed -n '1030,1058p;1081,1085p;1101,1116p;1129,1145p' packages/web/src/client/stores/chat-store.ts
     ```
   - `d30cb77` 实测源码输出（逐行一致）：
     ```ts
     // HEAD = d30cb77 (packages/ 工作区零改动)
     962:             case 'agent.tool_call_started': {
     ...
     1030:             }
     1031:             case 'agent.tool_call_updated': {
     ...
     1042:               break;
     1043:             }
     1044:             case 'agent.tool_call_finished': {
     ...
     1056:               break;
     1057:             }
     1081:             case 'agent.turn_completed': {
     1082:               next = { ...prev, status: 'completed', finishedAt: event.created_at };
     1083:               break;
     1084:             }
     1102:           const isSubtaskStream =
     1103:             next.subtaskId !== undefined ||
     1104:             next.sessionId.startsWith('sub_') ||
     1105:             knownSubtaskMeta !== undefined;
     1109:             if (event.event_type === 'agent.turn_started') {
     ...
     1130:             liveStreamsByRunId: {
     1131:               ...state.liveStreamsByRunId,
     1132:               [runId]: next,
     1133:             },
     1142:     reset() {
     1143:       set(toInitialChatSnapshot());
     1144:     },
     ```
   - 结论：规范正文引用的 `L962-L1030`、`L1031-L1043`、`L1044-L1057`、`L1081-L1084`、`L1102-L1105`、`L1142-L1144` 与 `d30cb77` 100% 吻合，故保留真实行号并附证据驳回 `P2-R3-5`。

2. **`P1-R3-1`（`packages/daemon/src/server/v4-file-routes.ts` `/files/raw` 真实行号核验附注）**：
   - 可复现命令：`sed -n '168,188p' packages/daemon/src/server/v4-file-routes.ts`
   - `d30cb77` 实测源码片段：由于 L172-L178 为 `if (ctx.searchParams.has('token'))` 守卫，`/files/raw` 的 `ensureUniqueQueryParams` 实际位于 **L179**、`for (const key of ['channelId', 'path'] as const)` 实际位于 **L182**（较终审报告所写 L177/L180 下移 2 行）；规范正文 §3.6.1(1) 与 §4 已按 `d30cb77` 真实行号 **L179 / L182** 精确写入。

---

## 10. Round 4 终审处置记录（Round 4 Final Audit Disposition Log）

本节逐条对应 `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC-ROUND4-AUDIT.md` 的全部 6 项终审反馈（沿用终审报告原始编号 `P1-R4-1~P1-R4-3`、`P2-R4-1~P2-R4-3`，无重新编号；6 项全部采纳落地，0 项驳回）：

| 终审编号 | 终审问题摘要 | 处置方式 | 落地章节与关键契约说明 |
| :--- | :--- | :--- | :--- |
| **P1-R4-1** | `lowlight@3.3.0` 的 `package.json` `"exports"` 仅暴露根入口 `./index.js`（`lib/` 下无 `core.js`），原定的 `./lib/core` 子路径导入在 `tsc -b`、esbuild 与 WebView2 ESM 运行时均触发 `ERR_PACKAGE_PATH_NOT_EXPORTED` | 已采纳并改写 | **§3.4.1(1)、§3.4.3、§4** — 改为从根入口导入 `import { common, createLowlight } from 'lowlight'`（`common` 覆盖 15 种目标语言中的 14 种）并配对 `import powershell from 'highlight.js/lib/languages/powershell'` 显式执行 `lowlight.register({ powershell })`；§4 依赖行锁定 `"react-markdown": "10.1.0"`、`"remark-gfm": "4.0.1"`、`"lowlight": "3.3.0"`；完整保留 `LanguageFamily`（L13-L24）加宽、`KEYWORDS_BY_LANG`（L94）补键与 `1_000` / `5_000` 降级闸门。 |
| **P1-R4-2** | `/api/driver-runs*` 路由族实际注册在 `m5-routes.ts`（`createM5Routes` L476-L497），而 `M3RouteDeps`（L35-L70）既无该路由前缀也无 `driverRunService` / `eventsLog` / `messagesRepo` 依赖 | 已采纳并改写 | **§3.6.1(2)、§4、§5.2(5)** — 将 `GET /api/driver-runs/:runId/tool-calls/:toolCallId/output` 明确落点至 `packages/daemon/src/server/m5-routes.ts` 的 `createM5Routes`（**L476-L497**，与 **L482** `GET /api/driver-runs/:runId` 同模块同前缀）；`M5RouteDeps`（**L32-L51**）新增可选 `eventsLogRepo?: Pick<EventsLogRepository, 'listByRunId'>` 与 `messagesRepo?: Pick<MessagesRepository, 'findById'>`，并在 `packages/daemon/src/cli/m5-serve-config.ts`（**L1120-L1127**）透传 `ctx.store.repos.eventsLog` 与 `ctx.store.repos.messages`。 |
| **P1-R4-3** | 自定义 `a` 组件缺少「非空、非 `http/mailto` 且 `isLocalFileHref === false`」兜底分支；`path-linkifier.ts` L235 未与 `isSafeMarkdownHref` 成对放宽 `0x20` 导致 `%20` 空格路径失配；文内 `#anchor` 与标题 `id` 生成契约缺失 | 已采纳并改写 | **§3.4.1(2,3)、§3.5.2(1)、§4、§5.2(4)** — ① §3.5.2(1) 补齐五分支穷尽分派（空 `href → span` / `#` 开头 → `a.md-anchor-link` + `preventDefault` + `scrollIntoView` / `http\|https\|mailto` 外链 / `isLocalFileHref === true` → `a.md-local-file-link codex-file-link` / 其余一律 → `span`，严禁落回默认 `a`）；② 强制 `isLocalFileHref`（`path-linkifier.ts` **L235**）与 `isSafeMarkdownHref`（`MarkdownView.tsx` L64/L73）同步放宽为 `return !/[\x00-\x1F\x7F]/.test(trimmed);`；③ §3.4.1(3) 新增 `h1`–`h6` 沿用既有 `slugifyHeading`（`path-linkifier.ts` **L328**）+ `usedSlugs`（`MarkdownView.tsx` **L657-L671**）生成标题 `id`（不引入第三方 slug 插件）；④ §5.2(4) 增补 `docs/my%20file.md#L3`（对比 `docs/my%2520file.md`）与 `[跳转](#some-heading)` 两条断言。 |
| **P2-R4-1** | 完整工具输出「先裁剪后脱敏」在 `384 KiB` / `128 KiB` 切口处可能截断 `>= 32` 位 hex、`24` 位定界 base64url 或精确 `secrets`，造成半截凭据逃逸 | 已采纳并改写 | **§3.6.1(2)、§4、§5.2(5)** — 升级为「头/尾切片各向切口方向多取 `4 KiB` 重叠区（`388 KiB` / `132 KiB`）→ 先执行显式 `maxLength: Number.MAX_SAFE_INTEGER` 的 `redactSecrets` → 再按无 `U+FFFD` 行边界裁回 `384 KiB` / `128 KiB`」（扫描上限恒 `O(520 KiB)`），并在 §5.2(5) 增补 64 位 hex 与 24 位 base64url 密钥恰好跨切口零前缀泄露单测。 |
| **P2-R4-2** | `EVENT_DRAIN_GRACE_MS = 1000` 排水期内若先 `agent.turn_completed`（登记 `5000ms` 定时器）后 `agent.turn_failed`，`turn_failed` 未清理定时器会导致到期后真实错误原因被覆写为 `not_persisted` | 已采纳并改写 | **§3.2.3(3)、§4、§5.2(3)** — 规定 `case 'agent.turn_failed'`（`chat-store.ts` **L1085-L1096**）分支首行必须调用 `clearPendingPersistTimer(runId)`，且 `5000ms` 超时回调入口在 `pendingPersistTimersByRunId.delete(runId)` 后立即加守卫 `if (buf?.status !== 'completed_pending_persist') return;`；§5.2(3) 增补该竞态单测。 |
| **P2-R4-3** | 8 处引用精度与版本锁定细节（`DeltaEnvelopeRunnerOptions` 行号、`DESIGN.md` 行号、`log-redaction.ts` 行号与正则趟数、`RunStreamBuffer` 尾行、`MAX_HIGHLIGHT_LINE_LENGTH` 导出理由、依赖版本锁定、`collectExternalProvenanceSet` L595 保留） | 已采纳并改写 | **§3.1.2、§3.2.2(4)、§3.2.3(1)、§3.4.1(1)、§3.6.1(1,2)、§4、§5.2(5)** — ① `DeltaEnvelopeRunnerOptions` 正文三处引用（§3.2.2(4) 两处、§4 一处）统一校准为 `delta-envelope.ts` **L593-L599**（§9 历史记录保持原文不变）；② `prototype/DESIGN.md` ClearType 禁令校准为 **L53**；③ `log-redaction.ts` 引用校准为 `BEARER_REGEX` **L25**、`SECRET_KEY_VALUE_REGEX` **L33-L34**、`LONG_BASE64URL_REGEX` **L53**、`isOpaqueBase64url` **L55**，脱敏开销表述校准为「4 趟正则 + K 次精确值 `split/join`」；④ `RunStreamBuffer` 校准为 `types.ts` **L66-L85**；⑤ `MAX_HIGHLIGHT_LINE_LENGTH` 导出理由校准为便于后续新增断言引用（`file-workbench.test.tsx` L219-L223 现有硬编码 1200 字符无需改动）；⑥ §3.4.1(1) 与 §4 锁定 `react-markdown@10.1.0`、`remark-gfm@4.0.1`、`lowlight@3.3.0`；⑦ §3.6.1(1) 第 3 条显式保留 `workspace-file-service.ts` **L595** 原始绝对路径入集项并在 §5.2(5) 增补已删授权外部文件仍返 `404` 断言。 |

---

## 11. Round 5 终审处置记录（Round 5 Final Audit Disposition Log）

本节逐条对应 `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC-ROUND5-AUDIT.md` 的全部反馈（沿用终审报告原始编号 `P1-R5-1` 与 `Note-1~Note-8`，无重新编号；1 项阻断级 P1 与 8 项非阻断实施提示全部采纳落地，0 项驳回）：

| 终审编号 | 终审问题摘要 | 处置方式 | 落地章节与关键契约说明 |
| :--- | :--- | :--- | :--- |
| **P1-R5-1** | §3.5.2(2) 反引号 chip 点击直接传入未做 `baseFilePath` 解析的裸 `trimmed`，§3.5.2(1) 分支 4 的 `resolvedTarget` 未定义，且 §5.1 遗漏 `file-workbench.test.tsx` L344-L400，实测破坏 L396 `assert.deepEqual(clicked, ['docs/AGENTS.md', 'docs/design/SPEC.md#L10'])` | 已采纳并改写 | **§3.5.2(1,2)、§4、§5.1** — ① §3.5.2(2) chip `onClick` 改为 `onOpenFilePath?.(resolveTargetWithBase(trimmed, baseFilePath))`（复用 `MarkdownView.tsx` **L148-L163**，严禁传裸 `trimmed`）；② §3.5.2(1) 分支 4 显式定义 `const resolvedTarget = resolveTargetWithBase(href, baseFilePath)`（保留 `#L` 锚点后缀），明确 `onOpenFilePath`（**L37**）入参必须是该 `string`，严禁传入 `parseFileTarget()` 返回对象或 `parsed.path`（`parseFileTarget` L78 仅用于计算 `(line N)` 显示后缀）；③ §5.1 `file-workbench.test.tsx` 行完整补入 **L344-L400**（L372 / L373-L375 / L377-L380 / L382-L385 / L388-L389 / L391-L396）并改写为「需按 §3.4.1(3) / §3.5.2 契约实现后直通」。 |
| **Note-1** | `ToolCallFullOutputResponseSchema` 原拟放在 `api/channels.ts`，而同路由前缀 `/api/driver-runs*` 的响应契约集中在既有 `packages/shared/src/api/driver-runs.ts` | 已采纳并改写 | **§3.6.1(2)、§4** — 改放到既有 `packages/shared/src/api/driver-runs.ts`（与 `DriverRunDetailResponseSchema` L64-L77、`AbortDriverRunResponseSchema` L81-L85 同模块，经 `api/index.ts` L2 统一导出）。 |
| **Note-2** | 完整工具输出端点内存分支若经 `deps.runs.get(runId)` 读取，会触发 `toDetail`（`driver-run-service.ts` L497-L512）全量校验无上界 `record.events` 数组 | 已采纳并改写 | **§3.6.1(2)、§4** — `DriverRunService` 与 `M5RouteDeps.runs` 新增窄只读访问器 `getEventsForRun(runId)` 直接返回内存 `record.events` 引用（跳过 `DriverRunDetailResponseSchema.parse`），且当 `events.length > 5_000` 时直接走带硬上界的 `eventsLogRepo.listByRunId` 并置 `truncated: true`。 |
| **Note-3** | 外部绝对路径逐段 `lstatSync` 软链检查与 `collectExternalProvenanceSet` 授权校验的先后顺序未显式规定 | 已采纳并改写 | **§3.6.1(1)、§4** — 明确外部绝对路径的逐段 `lstatSync` 必须在 `isSensitiveDeniedPath`（L664-L675）与 `collectExternalProvenanceSet` 授权通过（`resolveTargetFile` **L677-L686**）之后执行，确保未授权外部软链路径返回 `403 PATH_NOT_AUTHORIZED` 而非 `400 SYMLINK_REJECTED`。 |
| **Note-4** | `384 KiB + 128 KiB` 再拼接截断 `marker` 会多出 `marker` 字节数，与「总响应恒 `<= 512 KiB`」存在约 33 字节算术差 | 已采纳并改写 | **§3.6.1(2)、§4** — 将头切片目标预算扣减 `markerBytes = Buffer.byteLength(marker, 'utf8')`（重叠抽样取 `388 KiB - markerBytes`，脱敏后裁回 `<= 384 KiB - markerBytes`），使 `(384 KiB - markerBytes) + markerBytes + 128 KiB = 512 KiB` 严格成立。 |
| **Note-5** | 完整工具输出尾切片脱敏后裁回 `<= 128 KiB` 未写明裁剪端方向 | 已采纳并改写 | **§3.6.1(2)** — 明确头切片从**末端（切口侧）**裁回 `<= 384 KiB - markerBytes`（保留真实头部），尾切片从**前端（切口侧）**裁回 `<= 128 KiB`（保留真实输出尾部）。 |
| **Note-6** | 新端点可选查询参数 `messageId` 未显式写出重复参数守卫 | 已采纳并改写 | **§3.6.1(2)、§4** — 明确入口执行 `ensureUniqueQueryParams(ctx.searchParams, ['messageId'])`（重复参数返回 `400 INVALID_QUERY`，对齐 `m5-routes.ts` L318-L322 与 `m4-routes.ts` L216-L220）。 |
| **Note-7** | 自定义 `h1`–`h6` 从 React `children` 提取标题纯文本的递归与跳过规则未显式定义 | 已采纳并改写 | **§3.4.1(3)、§4** — 明确递归遍历 `children` 提取 `string` / `number` 文本，跳过 `img` 元素与 `null` / `undefined` / `boolean` 节点后再送入 `slugifyHeading`。 |
| **Note-8** | `usedSlugs` 虽已锚定 `MarkdownView.tsx` L657 per-render `new Map()`，但未明令禁止 `useRef` 或模块级单例 | 已采纳并改写 | **§3.4.1(3)、§4** — 明令**严禁将 `usedSlugs` 实现为 `useRef` 或模块级 Map**，必须在 `<MarkdownView />` 每次函数渲染体内新建局部实例，确保重渲染与 `StrictMode` 双调用幂等。 |
