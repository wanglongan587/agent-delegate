# 主对话界面对齐 Codex 交互与视觉重构设计方案（Codex Chat UI Redesign Spec）

- **状态**：待跨智能体架构/安全/交互审核（Ready for Peer Agent Audit）
- **适用范围**：`@agent-delegate/shared`、`@agent-delegate/daemon`、`@agent-delegate/web`、`@agent-delegate/desktop`
- **参考基准**：OpenAI Codex Desktop 主对话流、工具调用卡片、GFM 排版与文件跳转交互

---

## 1. 背景与现状根因诊断

当前 `agent-delegate` 主对话界面在实际使用中存在以下五类核心体验缺陷，经排查代码库后定位根因如下：

1. **版心宽度被双重锁死，视觉局促且左右基线错位**
   - `packages/web/src/client/styles/workbench.css`（L753-L759）将 `.stream-inner` 与 `.composer-frame` 限制在 `max-width: 760px`。
   - `packages/web/src/client/styles/components.css`（L524-L530）与 `workbench.css`（L832-L837）又在 `.markdown-view` 和 `.turn-body` 上二次叠加了 `max-width: 68ch`，导致正文宽度明显窄于工具面板和输入框，右侧出现大片不对称空白。
2. **手写 Markdown 解析器能力残缺**
   - `packages/web/src/client/components/ui/MarkdownView.tsx` 为 289 行手写正则解析器，不支持 **GFM 表格**（`|--|--|` 原样裸露输出）、不支持 **多段落/内嵌表格的嵌套列表**、不支持代码块语法高亮与复制按钮，也没有流式未闭合语法的防抖闭合处理。
   - `isSafeMarkdownHref` 仅放行 `http:` / `https:` / `mailto:` 及相对斜杠路径，直接拦截了 `file://` 与 Windows 盘符路径（`D:/...`）。
3. **工具调用、思考过程与正文未按时间交错，且历史输出丢失**
   - 前端 `chat-store.ts`（`RunStreamBuffer`）与后端 `dag-orchestrator.ts` / `delta-envelope.ts` 将整轮输出拍平拆成「顶部单个 `WorkTrace` 大灰框 + 底部单一正文块」，且把整段原始英文 `think` 与 `bash/read` 混排在同一个灰框内，并在消息底部重复渲染 `只读查看 N 个文件`（`.inspected-files-bar`）。
   - `MessageMetadata.workTraceSteps` 仅保存 `{ kind, text (120字截断) }`，不保存命令标准输出/错误输出与交错位置，且群聊（`delta-envelope.ts`）甚至未持久化 `workTraceSteps`。
   - `CenterEditorialStream.tsx` 在 `agent.turn_completed` 触发瞬间即将实时流移出渲染列表，而后端需等待 `git diff` 统计完成后才发出 `message.created`，造成流式结束到落库之间的画面闪烁断档。
4. **字体栈在 Windows WebView2 下中英文粗细割裂、发虚**
   - `packages/web/src/client/styles/tokens.css` 将 `"Segoe UI Variable Text"` 与 `"Noto Sans SC"` 置于中英文首选，缺少抗锯齿渲染校准，在 Windows 桌面端中文字重偏细发虚、中西文混排基线不齐。
5. **缺少蓝色文件引用规范与应用内文件内容预览器**
   - 组装系统提示词（`overlay/prompt-assembler.ts`）未注入文件行号引用格式约定；前端未将文件引用渲染为 Codex 风格的蓝色 `‹/› 标题 (line N)`。
   - 右侧面板 `DiffReviewPane.tsx` 仅支持展示 Git Diff，点击未修改的只读文件只会提示“当前无改动”，且 daemon 尚无安全读取工作区文件内容的 REST 接口；Tauri `open_external_editor` 也不支持传入行号定位（`-g file:line`）。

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

---

## 3. 详细技术架构与交互规范

### 3.1 版心几何、字体栈、色板与主对话周边交互（Q3, Q4, Q5, Q10）

#### 3.1.1 版心与响应式布局（`workbench.css` / `components.css`）
- 新增布局令牌 `--stream-max-w: 880px`。
- `.stream-inner` 与 `.composer-frame` 统一使用 `width: 100%; max-width: var(--stream-max-w); margin: 0 auto;`。
- 移除 `.turn-body`、`.markdown-view`、`.rebuttal-quote` 上的 `max-width: 68ch`，使其 `100%` 贴合 `880px` 主列左右基线。
- 当右侧面板（`RightWorkbench`）展开时，`.center-pane`（`flex: 1; min-width: 420px`）自动收缩，`.stream-scroll` 保留 `padding: 24px clamp(16px, 3vw, 32px) 32px`，确保分栏状态下无横向溢出；`< 1024px` 窄屏继续保持现有的单栏切换（`data-split-pane="stream" | "diff"`）。

#### 3.1.2 字体栈与抗锯齿排版（`tokens.css` / `workbench.css`）
```css
:root {
  --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
  --font-display: var(--font-sans);
  --font-mono: "JetBrains Mono", "Cascadia Mono", "SF Mono", "Consolas", "PingFang SC", "Microsoft YaHei UI", ui-monospace, monospace;

  --fs-heading: 17px;
  --fs-body: 15px;
  --fs-ui: 14px;
  --fs-code: 13px;
  --lh-body: 1.7;
}

html, body {
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-rendering: optimizeLegibility;
  line-height: var(--lh-body);
}
```
- **行内代码胶囊**（非文件链接的普通 `` `code` ``）：
  - `font-family: var(--font-mono); font-size: 0.875em; padding: 2px 6px; border-radius: 6px; background: var(--code-pill-bg); color: var(--text-primary);`

#### 3.1.3 明暗双主题 Codex 色板（`tokens.css`）
- **Light 模式**：
  - 画布 `--bg-canvas-light: #FFFFFF`，侧栏/次级卡片 `--bg-sidebar-light: #F9F9F9`，柔和填充 `--bg-subtle-light: #F3F4F6`
  - 用户气泡 `--user-bubble-bg-light: #F4F4F5`、`--user-bubble-fg-light: #111827`
  - 行内代码底 `--code-pill-bg-light: rgba(15, 23, 42, 0.06)`
  - 文件与链接蓝 `--link-file-light: #0969DA`（hover `#0550AE`，柔和底 `rgba(9, 105, 218, 0.08)`）
- **Dark 模式**：
  - 画布 `--bg-canvas-dark: #0D0D0D`，侧栏/次级卡片 `--bg-sidebar-dark: #141414`，柔和填充 `--bg-subtle-dark: #1E1E1E`
  - 用户气泡 `--user-bubble-bg-dark: #212121`、`--user-bubble-fg-dark: #F3F4F6`
  - 行内代码底 `--code-pill-bg-dark: rgba(255, 255, 255, 0.09)`
  - 文件与链接蓝 `--link-file-dark: #58A6FF`（hover `#79C0FF`，柔和底 `rgba(88, 166, 255, 0.14)`）

#### 3.1.4 回合头栏降噪、悬浮操作栏与悬浮输入框
- **用户消息（`.turn-entry--user`）**：右对齐浅灰圆角胶囊气泡（`border-radius: 18px; padding: 10px 16px; max-width: 78%`），默认不常驻显示时间戳；鼠标悬浮时在气泡下方/侧边浮现轻量操作栏（复制按钮 + 相对/绝对时间）。
- **智能体消息（`.turn-entry`）**：
  - `activeChannel.type === 'planner'`（1v1）：**不渲染 `.turn-header`**，回合直接从顶部思考计时条（若有思考/耗时）或首段内容开始。
  - `activeChannel.type === 'group'`（群聊）：保留单行紧凑发言者名称（`<span class="turn-author-group">{displayName}</span>`），不堆砌 `adapter · model · effort` 技术串。
  - `senderType === 'system'`：保留系统通知/错误横幅与失败重试按钮。
  - **悬浮底栏（`.turn-hover-toolbar`）**：鼠标悬浮（`:hover` 或 `:focus-within`）于智能体/用户消息时渐显（`opacity: 0 -> 1`），包含「复制 Markdown 全文」按钮、时间戳，以及智能体消息的模型/引擎简短标签。
- **输入框（`UnifiedComposer.tsx`）**：
  - 移除 `.composer-wrap` 横跨全宽的 `border-top: 1px solid` 以及 `.composer-footer` 的异色灰底分割框。
  - `.composer-box` 升级为 `880px` 版心内的一体化大圆角悬浮卡片（`border-radius: 18px; border: 1px solid var(--border-hairline); box-shadow: 0 4px 20px rgba(0, 0, 0, 0.05)`），内部上方为自适应多行输入区与锚点胶囊，下方同一底色内排布现有的角色/模型/推理强度胶囊、`@` 与 `/` 选择器、排队与发送/停止按钮。

---

### 3.2 交错式时间线数据模型、持久化与无闪烁流式交接（Q1, Q7）

#### 3.2.1 `@agent-delegate/shared` Schema 扩展（向后兼容）
在 `packages/shared/src/domain/channels.ts` 中新增结构化时间线 Schema，并在 `MessageMetadataSchema` 中作为**可选字段**挂载（确保旧 SQLite 数据零迁移即可通过校验）：

```ts
export const TurnTimelineTextItemSchema = z.object({
  kind: z.literal('text'),
  text: NonEmptyStringSchema,
});

export const TurnTimelineToolCallItemSchema = z.object({
  kind: z.literal('tool_call'),
  toolCallId: NonEmptyStringSchema,
  toolName: NonEmptyStringSchema,
  category: ToolCategorySchema,
  /** 单行语义摘要，例如命令首行或目标相对路径列表 */
  summary: NonEmptyStringSchema,
  /** bash/shell 类工具的完整原始命令字符串（用于 Shell 卡片 `$ ...` 展示） */
  command: z.string().optional(),
  /** read/edit/write/search 关联的规范化路径列表（用于蓝色可点击跳转） */
  targetPaths: z.array(NonEmptyStringSchema).optional(),
  /** 内联持久化的头尾输出预览（上限 8 KiB UTF-8） */
  outputPreview: z.string().optional(),
  /** 输出是否超出 8 KiB 被截断（为 true 时前端展示“查看完整输出”） */
  outputTruncated: z.boolean().optional(),
  isError: z.boolean(),
});

export const TurnTimelineItemSchema = z.discriminatedUnion('kind', [
  TurnTimelineTextItemSchema,
  TurnTimelineToolCallItemSchema,
]);
export type TurnTimelineItem = z.infer<typeof TurnTimelineItemSchema>;
```

在 `MessageMetadataSchema` 中新增可选属性：
- `timeline: z.array(TurnTimelineItemSchema).max(200).optional()`
- `durationMs: NonNegativeSafeIntSchema.optional()`

> **安全约束**：注意 `TurnTimelineToolCallItemSchema` **不向客户端暴露宿主机绝对日志路径 `rawPointer.logPath`**；按需拉取完整输出时仅通过 `message.metadata.runId` + `toolCallId` 向后端鉴权请求，由后端在自身受管状态目录定位日志。

#### 3.2.2 后端时间线提取与双通道统一落库（`dag-orchestrator.ts` & `delta-envelope.ts`）
在 daemon 层抽离共用纯函数 `extractTurnTimeline(events: readonly CanonicalAgentEvent[], repoPath: string | null)`：
1. 按 `events` 原始到达顺序遍历：
   - `text_delta`：若时间线末尾已是 `kind: 'text'`，直接追加字符串；否则在空白非空时新建 `text` 节点（若两段 `text_delta` 中间发生过 `tool_call_started`，自然切分为两段独立 `text` 节点！）。
   - `tool_call_started`：在当前时间线位置插入 `tool_call` 节点（提取 `command`、`targetPaths`、`summary`），通过 `toolCallId -> index` 映射记录位置。
   - `tool_call_updated` / `tool_call_finished`：按 `toolCallId` 原地更新该节点的输出缓冲与 `isError` 状态（不改变其在时间线中的穿插位置）。
2. **输出内联截断策略（`8 KiB` = `8192` UTF-8 字节）**：
   - 若单次工具最终输出（优先取 `finished.output` 规范化文本，若为空则取累积 `outputDelta`）`<= 8192` 字节：完整写入 `outputPreview`，`outputTruncated: false`。
   - 若 `> 8192` 字节：保留头部 `5120` 字节 + `\n… [已截断中间输出] …\n` + 尾部 `2560` 字节（均按 UTF-8 字符与换行安全切分），并标记 `outputTruncated: true`。
   - 单条消息总 `timeline` 节点上限为 `200`（超出时合并尾部摘要，防止极端死循环撑爆单行 JSON），整条消息所有 `outputPreview` 累计字节上限设为 `64 KiB`（超出后后续节点仅保留 `1 KiB` 头尾并置 `outputTruncated: true`），确保 `listMessages(limit: 200)` 响应体积可控。
3. **耗时提取**：优先取 `turn_completed.durationMs`，否则用首尾事件时间戳差值计算 `durationMs`。
4. **双通道一致落库**：
   - `dag-orchestrator.ts`（`planner` 频道直连回复与规划回复）与 `delta-envelope.ts`（`group` 群聊成员回复）**统一写入** `metadata.timeline`、`metadata.durationMs`、`metadata.thinking`、`metadata.inspectedFiles`。
   - `message.content` 保持现有拼接后的纯文本正文不变（若整轮仅有工具调用无正文则写入简短完成摘要），以保证历史增量上下文喂给 CLI 会话（`delta-envelope`）及全文复制不受影响。

#### 3.2.3 前端实时流交错缓冲与零闪烁交接（`chat-store.ts` & `CenterEditorialStream.tsx`）
1. `RunStreamBuffer` 新增 `timeline: readonly LiveTurnTimelineItem[]`（包含实时 `status: 'running' | 'finished'` 与实时累积 `outputDelta`）。
   - 收到 `agent.text_delta` 时追加到末尾 `text` 项（若末尾是 `tool_call` 则开启新 `text` 项）。
   - 收到 `agent.tool_call_started` 时在末尾推入新 `tool_call` 项；`updated` / `finished` 按 `toolCallId` 更新对应项。
2. **消除 `turn_completed` → `message.created` 断档闪烁**：
   - 在 `CenterEditorialStream.tsx` 中，当 `stream.status === 'completed'` 时，**只要当前频道的 `messages` 列表中尚未出现 `m.metadata.runId === stream.runId`（且完成时间距今未超过 `5000ms` 兜底窗口）**，该 `stream` 继续留在渲染列表中原位展示；一旦 `message.created` 到达且 `runId` 匹配，`messages` 接管渲染、实时 `stream` 同帧退场，实现零闪烁无缝切换，同时彻底删除旧的 3 行灰色 `skeleton-block` 骨架条。
3. **历史旧消息兼容降级**：
   - 若旧消息无 `metadata.timeline`，渲染器自动用 `metadata.workTraceSteps`（若有）构造一个已完成折叠工具组 + `parsed.body` 构造一个 `text` 节点，走同一套 Codex 组件渲染。

---

### 3.3 顶部思考计时条与二级 Codex 工具/Shell 卡片（Q6, Q12）

#### 3.3.1 顶部思考计时组件 `TurnThinkingHeader.tsx`
- **触发条件**：
  - 流式进行中（`isRunning`）：始终在回合顶部显示紧凑单行状态头。
  - 已完成回合：当 `thinkingText` 非空，或 `durationMs >= 1000` 且包含思考/工具步骤时显示。
- **折叠与文案规范（Q12）**：
  - **默认折叠**（`defaultOpen = false`，无论流式进行中还是已完成，绝不默认撑开整屏英文思考文本）。
  - 流式进行中：`思考中 · 12s ⌄`（基于 `startedAt` 每秒跳动格式化：`12s`、`1m 05s`）；若当前尚无 `thinking` 文本但正在跑工具，显示 `执行中 · 12s`。
  - 已完成：`用时 12s ⌄` / `用时 10m ⌄`（不足 1 秒显示 `用时 <1s`；仅当存在 `thinkingText` 时显示可展开箭头 `⌄` 并允许点击展开；无 `thinkingText` 时仅作为静态轻量耗时标签 `用时 8s`）。
  - 展开态：左侧柔和竖线引导、次级字色（`--text-secondary`）、`14px` Markdown/段落渲染思考内容。

#### 3.3.2 连续工具聚合与二级 Shell 卡片 `TurnToolGroup.tsx`
在时间线渲染时，将相邻连续的 `tool_call` 节点自动归并为一组 `ToolCallGroup`：
1. **语义化组标题生成**：
   - 按组内工具 `category` 汇总自然中文短语（对齐 Codex 截图 3）：
     - 纯 `bash`：`运行了命令`（若多条：`运行了 3 条命令` 或与 Codex 一致简洁显示 `运行了命令`）
     - 纯 `read`：`已读取 N 个文件`（运行中：`正在读取文件…`）
     - 纯 `search`：`已搜索代码`
     - 纯 `web`：`已搜索网页`
     - 纯 `edit`：`已编辑 N 个文件`
     - 混合类别按出现顺序拼接最多两项核心动作，例如：`运行了命令 · 已搜索网页`、`加载了工具 · 运行了命令`。
2. **四态折叠优先级（Q6）**：
   - `manualOpen !== null`（用户手动点过）→ 遵从用户选择；
   - `hasError || hasPendingPermission` → **自动展开**；
   - `isGroupRunning`（该组仍有工具 `status === 'running'`）→ **保持展开**，实时显示当前正在运行的命令行与滚动输出流；
   - 该组内所有工具均 `finished` 且无报错 → **自动收起**为单行紧凑文字按钮（前导图标 + 语义摘要 + `⌄`）。
3. **展开态二级结构**：
   - 展开组后，列出组内每条工具子项：
     - **Shell / Bash 类**：渲染可折叠子行 `[>_] <单行命令摘要> ⌄`（若组内仅有 1 条命令或该命令正在运行/报错，默认直接展开其 Shell 卡片，免去二次点击）。
       - **Codex Shell 卡片视觉**：圆角边框卡片（`border-radius: 10px; border: 1px solid var(--border-hairline); background: var(--bg-sidebar)`）：
         - 顶栏：左侧 `Shell` 轻量标签，右侧“复制命令”小图标；
         - 命令区：`$ <完整命令文本>`（等宽字体，自动换行）；
         - 输出区：最大高度 `220px` 的纵横向可滚动等宽文本区（`overflow: auto`），实时流期间自动贴底滚动；
         - 底栏：左侧按需显示 `查看完整输出` 按钮（当 `outputTruncated === true` 时），右侧显示状态徽标 `✓ 成功`（柔和灰/绿）或 `✕ 失败`（`--dot-err`）。
     - **文件读取 / 编辑 / 搜索类**：渲染紧凑单行 `[文件图标] <蓝色可点击文件路径> <附加摘要>`，点击路径直接触发右侧面板打开该文件内容预览。
4. **移除底部冗余只读条**：删除 `CenterEditorialStream.tsx` 中的 `.inspected-files-bar`（`只读查看 N 个文件`），仅在 `changedFiles.length > 0` 时渲染 `ChangedFilesStrip`。

---

### 3.4 完整 GFM 流式安全 Markdown 引擎（Q5）

#### 3.4.1 依赖选型与构建兼容性
- 在 `packages/web/package.json` 引入纯 ESM、零 `dangerouslySetInnerHTML` XSS 风险的标准 AST 渲染组合：
  - `react-markdown` + `remark-gfm`（完整支持 GFM 表格、嵌套多段落列表、任务列表 `- [x]`、删除线 `~~`、自动链接）。
  - 轻量语法高亮：采用纯 JS/TS 词法高亮器（如 `prism-react-renderer` 或 `lowlight` + `hast` React 映射，零 WASM/动态 `fs` 依赖），确保与现有 `packages/web/scripts/build-client.mjs`（`esbuild-wasm` 单 bundle 打包）以及 `happy-dom` 单元测试环境 `100%` 零配置兼容。

#### 3.4.2 流式未闭合语法稳定器 `stabilizeStreamingMarkdown(content, isStreaming)`
当 `isStreaming === true` 时，在送入 AST 解析前对尾部未闭合 token 做无损补全（仅作用于内存渲染视图，不修改 store 原始文本）：
- 若围栏代码块 ```` ``` ```` 出现奇数次，在末尾补 `\n``` `；
- 若最后一行存在未配对的行内反引号 `` ` `` 或粗体 `**`，临时闭合；
- 若末尾存在半截 Markdown 链接 `[标题](未闭合路径`，暂渲染为纯文本标题直至 `)` 闭合，杜绝流式吐字过程中的半截裸 URL 闪烁。

#### 3.4.3 Codex 表格、嵌套列表与代码块样式规范
- **GFM 表格（对齐截图 4）**：
  - 外层包裹 `<div class="markdown-table-wrap">`（`overflow-x: auto; max-width: 100%`）。
  - **无外框、无竖线**（`border-collapse: collapse; width: 100%`）：表头 `th` 左对齐、`font-weight: 600`、底部 `1px solid var(--border-strong)`；数据行 `td` 底部 `1px solid var(--border-hairline)`，`padding: 10px 12px`，行高舒适，单元格内完整支持行内代码胶囊与蓝色文件链接。
- **多层级图文/表格嵌套列表（对齐截图 4）**：
  - `ol` / `ul` 支持 `li > p + table + p` 多块级子节点缩进对齐，序号与首行基线严丝合缝，段落间距紧凑自然。
- **围栏代码块**：
  - 圆角卡片含浅色顶栏（显示语言名如 `typescript` / `bash` 与右上角一键复制按钮）+ 语法高亮代码体。

---

### 3.5 蓝色文件链接双识别与系统提示词注入（Q8, Q11）

#### 3.5.1 系统提示词注入文件引用规范（`packages/daemon/src/overlay/prompt-assembler.ts`）
在 `assembleSystemPrompt` 中（当会话绑定了本地工作空间路径，或通过开关默认启用时）追加轻量约定段落（可配置关闭，不影响既有精确字节断言测试或同步更新断言）：

```markdown
## File Citation Convention

When referencing files or specific code lines from the workspace in your response, format them as Markdown links using workspace-relative forward-slash paths and `#L<line>` anchors — for example: `[请求构造](internal/gateway/idaas.go#L118)` or `[App.tsx](packages/web/src/client/App.tsx#L46-L60)`. Keep non-file identifiers, CLI commands, and HTTP route paths (such as `/api/health`) as regular inline code.
```

#### 3.5.2 前端文件链接解析器 `packages/web/src/client/lib/file-link-resolver.ts`
统一处理两类输入并输出标准结构 `{ targetPath: string; startLine?: number; endLine?: number; column?: number; displayLabel: string; lineSuffix: string | null }`：

1. **显式 Markdown 链接 `[label](href)`**：
   - 若 `href` 为 `http://`、`https://`、`mailto:`：按常规外部链接 `<a target="_blank" rel="noopener noreferrer">` 渲染（Codex 蓝，无 `‹/›` 图标）。
   - 若 `href` 为 `file:///...`、Windows 盘符路径（`D:/...`）、相对路径（`./...`、`../...`、`packages/...`、`AGENTS.md`）且携带可选 `#L118` / `#L118-L125` / `:118` / `:118:5`：
     - 解析出干净文件路径与 `startLine` / `endLine`。
     - 渲染为 `<button type="button" className="codex-file-link">`：
       - 颜色 `var(--link-file)`，默认无下划线，`:hover` 显下划线；
       - 前置内联代码文件符号 `‹/›`（`13px` 单色图标）；
       - 主文本为 `label`；若解析出了 `startLine` 且 `label` 中尚未包含 `line 118` / `:118` / `#L118` 字样，自动追加 ` (line 118)`（或范围 ` (lines 118–125)`），精确复刻 Codex 截图 4 的 `‹/› 请求构造 (line 118)`。
2. **反引号行内代码 `` `token` `` 的高置信度文件路径升级**：
   - **严格排除规则（命中任一即保持灰色行内代码胶囊）**：
     - 含空白字符、引号、Shell 操作符（`|`、`&`、`>`、`$`、`;`）；
     - 含 URL scheme（`http://`、`https://`、`ws://` 等）；
     - 以单斜杠 `/` 开头但**不是**已知真实绝对文件路径且无源码扩展名（例如 HTTP 接口路由 `/saaslogin/oauth2/v1/token`、`/api/workspaces`、`/token` **必须保持灰色代码胶囊**）；
     - 纯标识符/配置键（如 `invalid_client`、`grant_type`、`idaas.token_url`——注意 `.token_url` 不是合法已知文件扩展名！）。
   - **正向命中规则（满足其一即转为蓝色可点击文件链接）**：
     - 去除了末尾 `:line[:col]` 或 `#Lline` 后，路径归一化与当前会话已知文件集合匹配（来自当前工作区 `scopedDiff`、消息 `changedFiles` / `inspectedFiles`），或属于标准仓库根级文件名（`AGENTS.md`、`CLAUDE.md`、`README.md`、`SPEC.md`、`GLOSSARY.md`、`package.json`、`pnpm-workspace.yaml`、`Cargo.toml`、`Taskfile.yml`、`Dockerfile`、`Makefile`、`tsconfig.json` 等）；
     - 或者符合标准相对目录文件路径 `^(?:\.\.?\/)?[A-Za-z0-9_@-]+(?:\/[A-Za-z0-9_.@()-]+)+\.([A-Za-z0-9]+)$`（不以 `/` 开头，至少含一级目录 `/`），且扩展名属于白名单源码/文档/配置后缀集合（`ts, tsx, js, jsx, mjs, cjs, rs, go, py, java, kt, c, cc, cpp, h, hpp, cs, rb, php, swift, md, mdx, json, jsonl, yaml, yml, toml, xml, html, css, scss, sql, sh, bash, ps1, vue, svelte, proto, graphql`）。

---

### 3.6 右侧双模式工作台、安全读文件/工具日志 API 与外部 IDE 行号跳转（Q2, Q7, Q9）

#### 3.6.1 Daemon 新增鉴权只读 API
1. **`GET /api/workspaces/:id/file`**（`auth: 'daemon_bearer'`）
   - Query 参数：`path`（必填）、`channelId`（可选，用于解析 Worktree 隔离频道的真实工作树根目录）、`runId`（可选）。
   - **路径解析与安全白名单校验**：
     - 计算当前有效工作目录 `effectiveRoot`：若提供了 `channelId` 且该频道存在活动 Worktree，则取该频道的 Worktree 路径；否则取 `workspace.repoPath`（`virtual` 工作空间无 `repoPath` 时仅允许下文白名单已读文件）。
     - 若传入相对路径（或位于 `effectiveRoot` 下的绝对路径）：使用 `assertPathContained(effectiveRoot, resolvedPath)` 校验不越界，并通过 `openExistingRegularFileNoFollow`（拒绝软链接逃逸、目录、FIFO/设备文件）打开文件描述符；同时对每一级父目录做 `realpathSync` 校验确保无中间目录符号链接越界到 `effectiveRoot` 之外。
     - 若传入工作区外的绝对路径：仅当该规范化路径存在于当前工作空间/频道已记录的 `inspectedFiles`（如智能体本轮读取的本地挂载 `SKILL.md`）中时放行，同样经 `openExistingRegularFileNoFollow` 读取；否则返回 `403 PATH_OUTSIDE_WORKSPACE`。
   - **二进制与超大文件保护**：
     - 先读取前 `8192` 字节检测是否包含 `0x00`（NUL 字节）：若包含则判定 `isBinary: true`，立即关闭 fd 并返回 `{ isBinary: true, content: '', totalBytes, totalLines: 0, truncated: false }`。
     - 单次读取上限 `MAX_PREVIEW_FILE_BYTES = 1_048_576`（`1 MiB`）：超出时仅读取前 `1 MiB` 并在最后一个完整 UTF-8 换行处截断，返回 `truncated: true`。
   - 响应 Schema（`@agent-delegate/shared`）：
     ```ts
     export const WorkspaceFilePreviewResponseSchema = z.object({
       workspaceId: EntityIdSchema,
       resolvedPath: NonEmptyStringSchema,
       displayPath: NonEmptyStringSchema,
       content: z.string(),
       totalLines: NonNegativeSafeIntSchema,
       totalBytes: NonNegativeSafeIntSchema,
       truncated: z.boolean(),
       isBinary: z.boolean(),
       language: z.string(),
     });
     ```

2. **`GET /api/driver-runs/:runId/tool-calls/:toolCallId/output`**（`auth: 'daemon_bearer'`）
   - 用于 Q7 中当历史工具输出超出 `8 KB`（`outputTruncated === true`）时，点击 Shell 卡片“查看完整输出”按需加载。
   - **安全设计**：客户端**不传任何文件路径**，仅传 `runId` 与 `toolCallId`。服务端从受管数据库 `events_log` / `process_runs` 中查找该 `(runId, toolCallId)` 对应的输出帧（最大返回 `512 KiB`，仍超长则附带尾部截断标记），彻底杜绝任意文件读取风险。

#### 3.6.2 右侧工作台双模式交互（`RightWorkbench.tsx` + `FilePreviewPane.tsx` + `DiffReviewPane.tsx`）
- `app-store.ts` 新增状态：
  - `rightPaneMode: 'file' | 'diff'`（默认 `'diff'`）
  - `previewFileTarget: { readonly path: string; readonly startLine?: number; readonly endLine?: number; readonly requestSeq: number } | null`
  - 动作 `openFilePreview(target: { path: string; startLine?: number; endLine?: number }): void`：设置 `previewFileTarget`（自增 `requestSeq` 保证重复点击同一链接也能重新触发滚动定位）、切换 `rightPaneMode = 'file'`、展开右侧面板（`diffPaneCollapsed = false; splitActivePane = 'diff'`）。
- **右侧顶栏双模式切换器**：
  - 在右侧面板顶部提供紧凑分段切换 **`文件内容` | `代码变更 (+A -D)`** 与收起按钮 `×`、拖拽调宽分隔条（两个模式共用同一右侧容器宽度与拖拽手柄）。
  - **`文件内容` 模式（`FilePreviewPane.tsx`）**：
    - 副标题栏显示文件相对路径、总行数、一键复制路径/复制内容按钮；
    - 若当前文件同时存在于 `working_tree` Diff 列表中，显示快捷按钮 **「查看变更 (+A -D)」** 一键切到该文件的 Diff 块；
    - 顶部 **「打开」** 外部编辑器菜单（VS Code / Cursor / Antigravity）：若当前选中或定位了 `startLine`，直接跳转到该文件对应行！
    - 正文区渲染双列行号（`1..N`，支持点击行号更新高亮行）+ 语法高亮代码行；当 `startLine` 存在时，加载完成后自动将目标行平滑居中（`scrollIntoView({ block: 'center' })`），并对 `startLine..endLine` 施加醒目的柔和蓝色/琥珀色左边框与行底色高亮。
  - **`代码变更` 模式（`DiffReviewPane.tsx`）**：
    - 保持现有全部工作树 Diff 审阅、单文件还原/撤销、合入主分支/丢弃变更能力不变；在每个 `DiffFileBlock` 文件头增加一个轻量的「查看全文」小按钮，点击可在 `文件内容` 模式查看完整上下文。

#### 3.6.3 Tauri 外部编辑器带行号跳转（`packages/desktop/src-tauri/src/commands.rs` & `desktop-bridge.ts`）
- 扩展 `open_external_editor` 命令签名：
  ```rust
  #[tauri::command]
  pub fn open_external_editor(
      editor: String,
      target_path: String,
      line: Option<u32>,
      column: Option<u32>,
  ) -> Result<(), String>
  ```
- 先对 `target_path` 原样执行现有的 `std::fs::canonicalize` 与 `validate_safe_arg` / `validate_safe_cmd_arg` 安全校验；
- 当 `line` 为 `Some(l)`（`l >= 1`）时，向白名单编辑器（`code` / `cursor` / `agy` 均基于 VS Code CLI 参数规范）传递 `["-g", &format!("{}:{}:{}", clean_target, l, column.unwrap_or(1))]`（Windows `.cmd` 分支同样对路径做安全拼接）；当 `line` 为 `None` 时保持现有行为打开路径。

---

## 4. 文件级改动清单（File-by-File Change Map）

| 包 | 文件路径 | 改动类型 | 说明 |
| :--- | :--- | :--- | :--- |
| `shared` | `packages/shared/src/domain/channels.ts` | 修改 | 新增 `TurnTimelineItemSchema` 及 `MessageMetadataSchema` 的 `timeline` / `durationMs` 可选字段 |
| `shared` | `packages/shared/src/api/v4-diff.ts`（或新增 `files.ts` 并导出） | 修改/新增 | 新增 `GetWorkspaceFileQuerySchema`、`WorkspaceFilePreviewResponseSchema`、`ToolCallFullOutputResponseSchema` |
| `daemon` | `packages/daemon/src/overlay/prompt-assembler.ts` | 修改 | 注入轻量的 Codex 文件与 `#L行号` 引用格式约定 |
| `daemon` | `packages/daemon/src/planner/turn-timeline.ts` | **新增** | 提取共用的 `extractTurnTimeline`（按序穿插文本与工具、`8 KiB` 头尾输出预览截断、`durationMs` 计算） |
| `daemon` | `packages/daemon/src/planner/dag-orchestrator.ts` | 修改 | 在直连/规划消息落库时调用 `extractTurnTimeline` 写入 `metadata.timeline` 与 `metadata.durationMs` |
| `daemon` | `packages/daemon/src/group/delta-envelope.ts` | 修改 | 群聊回合落库同步写入 `metadata.timeline`、`metadata.durationMs` 与 `workTraceSteps` |
| `daemon` | `packages/daemon/src/server/v4-diff-routes.ts` & `m3-routes.ts` | 修改 | 注册 `GET /api/workspaces/:id/file`（含工作区 + `inspectedFiles` 白名单、`O_NOFOLLOW`、二进制与 `1 MiB` 保护）及 `GET /api/driver-runs/:runId/tool-calls/:toolCallId/output` |
| `desktop` | `packages/desktop/src-tauri/src/commands.rs` | 修改 | `open_external_editor` 支持可选 `line` / `column` 并通过 `-g file:line:col` 唤起外部 IDE |
| `web` | `packages/web/package.json` | 修改 | 引入 GFM Markdown 与轻量纯 JS 代码语法高亮依赖 |
| `web` | `packages/web/src/client/styles/tokens.css` | 修改 | Codex 中英文字体栈、`880px` 版心变量、明暗双主题灰阶与文件蓝色板 |
| `web` | `packages/web/src/client/styles/components.css` | 修改 | 移除 `68ch` 限制；新增 Codex 无竖线表格、嵌套列表、行内代码胶囊、蓝色文件链接样式 |
| `web` | `packages/web/src/client/styles/workbench.css` | 修改 | `880px` 统一列宽、中性浅灰用户气泡、悬浮消息操作栏、Codex 思考条/工具聚合行/Shell 卡片、一体化圆角悬浮输入框与右侧文件预览行号高亮样式 |
| `web` | `packages/web/src/client/lib/file-link-resolver.ts` | **新增** | 显式文件链接（`‹/› 标题 (line N)`）与高置信度反引号仓库路径解析器 |
| `web` | `packages/web/src/client/lib/syntax-highlight.ts` | **新增** | 面向 Markdown 代码块与右侧文件预览器的共用轻量词法高亮工具 |
| `web` | `packages/web/src/client/components/ui/MarkdownView.tsx` | 重构 | 基于 GFM AST 的流式安全渲染器，接入表格、嵌套列表、代码复制与 `file-link-resolver` |
| `web` | `packages/web/src/client/components/stream/TurnThinkingHeader.tsx` | **新增** | 顶部默认单行折叠思考/耗时组件（`思考中 · Xs ⌄` / `用时 Xm ⌄`） |
| `web` | `packages/web/src/client/components/stream/TurnToolGroup.tsx` | **新增** | Codex 语义聚合工具行与二级可展开 Shell 输出卡片（替代旧 `WorkTrace.tsx`） |
| `web` | `packages/web/src/client/components/stream/CenterEditorialStream.tsx` | 修改 | 接入交错时间线渲染、1v1 无头栏 / 群聊简版发言者、悬浮消息底栏、零闪烁 `runId` 流交接，移除 `.inspected-files-bar` |
| `web` | `packages/web/src/client/components/stream/UnifiedComposer.tsx` | 修改 | 保持现有全部功能与快捷键，外观重构为 Codex 同宽圆角悬浮输入卡片 |
| `web` | `packages/web/src/client/components/diff/FilePreviewPane.tsx` | **新增** | 右侧文件内容查看器（行号、语法高亮、目标行自动居中高亮、切 Diff / 跳外部 IDE 某行） |
| `web` | `packages/web/src/client/components/layout/RightWorkbench.tsx` & `DiffReviewPane.tsx` | 修改 | 顶部支持 `文件内容 | 代码变更` 双模式切换与联动 |
| `web` | `packages/web/src/client/stores/types.ts`、`app-store.ts`、`chat-store.ts`、`api-client.ts`、`desktop-bridge.ts` | 修改 | 实时交错 `timeline` 状态、`rightPaneMode` / `previewFileTarget`、读文件与拉取完整工具输出客户端方法、外部编辑器行号透传 |

---

## 5. 受影响的现有测试契约与迁移计划

经扫描现有测试套件，以下测试存在对旧 UI DOM 结构或系统提示词字节数的直接断言，实施时须同步迁移并补充新测试：

1. **`WorkTrace` 与 `.turn-header` 旧选择器断言**：
   - `packages/web/src/m2-stream-settings.test.tsx`（L23, L455-L515, L899-L908）
   - `packages/web/src/m4-ux-remediation.test.tsx`（L22, L603-L745, L906 源码文件存在性检查）
   - `packages/web/src/phase3-ux.test.tsx`（L793, L977-L982 对 `details.work-trace` 和 1v1 `.turn-header time` 的断言）
   - **迁移策略**：将针对 `WorkTrace` 四态折叠优先级的单元测试迁移至 `TurnToolGroup`（同样验证「手动覆盖 > 报错/待审批展开 > 运行中展开 > 完成后自动收起」与 `TurnThinkingHeader` 默认单行折叠）；更新 `phase3-ux.test.tsx` 验证 1v1 隐藏 `.turn-header` 且悬浮操作栏保留 `<time>`、群聊仍显示发言者名称。
2. **`prompt-assembler` 相关测试**：
   - 检查 `packages/daemon` 中对 `assembleSystemPrompt` 空输入输出 `""` 或精确段落快照的单元测试：仅在显式开启文件引用指引（如 `includeFileCitationGuide: true`，由 `driver-run-service` 对话回合挂载传入）时注入 `## File Citation Convention`，从而保证底层 `assembleSystemPrompt` 纯单元测试零破坏！
3. **新增专项测试覆盖**：
   - GFM 表格、多段内嵌表格列表、流式半闭合代码块/链接防闪烁单测；
   - `file-link-resolver` 正反例单测（覆盖 `file://`、`D:/...#L29`、`path/file.go:118`、`` `AGENTS.md` `` 命中为蓝色链接；`/saaslogin/oauth2/v1/token`、`invalid_client`、`https://...` 绝不误判为本地文件）；
   - `GET /api/workspaces/:id/file` 路径穿越（`../`）、软链接逃逸、二进制拦截、`1 MiB` 截断、Worktree 频道文件读取与 `inspectedFiles` 白名单单测；
   - 实时流 `text_delta -> tool_call -> text_delta` 交错渲染及 `turn_completed -> message.created` 零断档交接集成测试；
   - Rust `commands.rs` 对 `-g file:line:col` 参数构造与特殊字符拦截单测。

---

## 6. 供审核智能体重点核查的问题域（Audit Focus Areas）

请审核智能体对照仓库真实源码重点挑战并核查以下方面：
1. **数据契约与历史兼容性**：`MessageMetadataSchema` 扩展与 SQLite 存量数据回放、`EventBus` 的 `payload-sanitizer` 是否会截断或改写工具事件字段。
2. **流式状态机边界与竞态**：断线重连（`reconcileAfterDaemonReconnect` / `resyncAfterReplayTruncated`）、中途 `abortChannel`、群聊多角色并发/接力发言时，交错时间线与 `runId` 去重交接是否存在重复渲染或丢失风险。
3. **文件系统与命令注入安全**：`GET /api/workspaces/:id/file` 在 Windows（大小写不敏感、NTFS Junction、UNC 路径、盘符路径）与 POSIX 下的边界是否严密；`commands.rs` 拼接 `:line:col` 在 Windows `cmd.exe` `.cmd` 启动器下是否有注入或路径带括号/空格（如 `oauth(1).html`！）失效问题。
4. **打包与前端性能**：新增 Markdown / 代码高亮依赖在 `esbuild-wasm`（`build-client.mjs`）下的兼容性、包体积，以及长对话（200 条消息 + 大代码块 + 实时高频 `text_delta`）下的重渲染性能。
5. **交互遗漏**：对照用户原始诉求与 Codex 实际体验，是否还有遗漏的视觉或交互死角。
