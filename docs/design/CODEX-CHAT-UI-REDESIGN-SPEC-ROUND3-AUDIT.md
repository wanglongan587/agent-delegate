# CODEX-CHAT-UI-REDESIGN-SPEC 第 3 轮只读终审报告

- **被审对象**：`docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`（状态 `Revised after Audit (Round 2)`，661 行）
- **关联文档**：`docs/design/V4-MASTER-PLAN.md`、`docs/design/V4-ROADMAP.md`、`prototype/DESIGN.md`
- **核销基准**：`docs/design/CODEX-CHAT-UI-REDESIGN-SPEC-ROUND2-AUDIT.md`
- **复审基线**：`d30cb77`（源码零改动，仅 4 份设计文档在工作区修改）
- **复审性质**：纯只读；除新建本文件外未修改任何源码 / 测试 / 既有设计文档
- **终审结论**：**`CHANGES_REQUESTED`**

---

## 一、终审结论

# ❌ `CHANGES_REQUESTED`

Round 2 的 30 项复审问题**在规范正文中落地质量很高**（27 项完全闭环、3 项残余瑕疵），§5 的 13 项验收清单 13/13 表面满足，Q1–Q12 表格**逐字节未改**。但本轮「三阶衍生隐患排查」发现 **1 项 P0 + 11 项 P1**，其中 P0 已通过**实测可复现**证明规范的安全设计在真实依赖行为下会失效，并直接打破其自称「零破坏直通」的既有单测。

**核心判定**：规范的**架构方向已完全正确**（复用既有模块、消除并行安全模型、四态终态机、64 KiB 事件预算、命令引号策略全部到位），剩余问题是**实施细节契约不完整或与真实依赖行为不符**，属于「实施前必须补齐的补丁」，而非需要重新设计。

---

## 二、Round 2 30 项核销表

| 编号 | 结论 | 核验依据（`d30cb77` 真实源码） |
| :--- | :--- | :--- |
| **P0-1** | ✅ 已闭环 | §1(5)/§2 注记/§3.6.1(1)/§4 全部改为复用 `workspace-file-service.ts`（`resolveEffectiveRoot` L447-L496、`collectExternalProvenanceSet` L572-L625、`resolveTargetFile` L627-L728、`getFileContent` L987-…）与 `v4-file-routes.ts` L141-L164 / `v4-files.ts` L83-L114 / `api-client.ts` L875-L886。全文 grep `FilePreviewPane` / `file-link-resolver` / `previewFileTarget` / `openFilePreview` / `RightWorkbenchTab` / `/api/workspaces/:id/file`（单数）**均 0 命中** |
| **P0-2** | ✅ 已闭环 | §7 `P2-1` 行已改写为「**[Round 2 更正撤回]** …`rightTab` 为死状态」；§3.6.2(1) 复用 `workbench-store.ts` L17/L25-L37/L41-L46/L48-L60/L84 + L187-L260 `openFileTab`。**实测核实**：`rightTab` 全仓仅 4 处（`types.ts:36/146`、`app-store.ts:350/936-937`），零组件消费；`getChannelState` L79/L183、`openFileTab` L80/L187、`setTabMode` L84/L400、`setChannelOpen` L89/L573 均存在 |
| **P0-3** | ✅ 已闭环 | §3.6.3(1) 明文写入「严禁在 `.cmd` 分支混用 `.raw_arg` 与 `.arg()`」，保持 `build_windows_cmd_raw_args()`（`commands.rs` L162-L174）单一外层双引号 `raw_arg` + `--goto`（L142-L159）不变，仅加固 L213 `/v:off`。**核实**：`commands.rs` L212-L214 现为 `.args(["/d","/s","/c"]).raw_arg(&raw_cmdline)` — 已是正确范式 |
| **P0-4** | ✅ 已闭环 | §3.2.3(3) 给出 `CenterEditorialStream.tsx` L280-L314 的精确替换代码，`runningCount` 仅统计 `status === 'running'`。**核实**：实际 `useMemo` 在 L270-L313、过滤循环 L281-L310，`runningCount` L280、`subtaskStreamCount` L281 — 规范引用行号偏差 ≤2 行 |
| **P0-5** | ✅ 已闭环 | §3.2.1(1) 新增 `inputTruncated: z.boolean().optional()`；§3.2.2(1) 定义 `MAX_TOOL_INPUT_EVENT_BYTES = 65_536` + 字段白名单投影 + `__truncated` 占位。**核实依据全部准确**：`payload-sanitizer.ts` 无任何长度守卫（grep `MAX_`/`byteLength`/`truncat` 零命中）、`event-bus.ts` L29 `DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024`、L303 `sanitizeEventPayload`、L304-L310 `eventsLog.append`、L897-L910 `slow_consumer_buffer`、`driver-run-service.ts` L1247 `record.events.push` / L1249-L1252 `publishCanonicalAgentEvent` |
| **P1-3** | ✅ 已闭环 | §3.2.2(4) 提取 `TOOL_ONLY_TURN_CONTENT` 并强制 `dag-orchestrator.ts`（L2644-L2688、L3404-L3452）与 `delta-envelope.ts`（L950-L989）三处写入。**核实**：`MessageSchema.content` 为 `NonEmptyStringSchema`（`domain/channels.ts` L125），`MessagesRepository.create`（`db/repositories/channels.ts` L507-L535）执行 `MessageSchema.parse`；`dag-orchestrator.ts` L3402-L3404 守卫、L2644 守卫；`delta-envelope.ts` L950-L963 返回 `failed` |
| **P1-4** | ✅ 已闭环 | §3.2.2(5) `content_only` 独立 Mapper（`json_extract(metadata_json,'$.toolOnlyTurn')`）+ `buildDeltaTranscript` 中性占位；§3.2.4(1) `legacyBase` 保留 `toolOnlyTurn`。**核实**：`messages.metadata_json` 有 `CHECK (json_valid(...) AND json_type(...)='object')`（`migrations.ts` L227-L230）→ `json_extract` 安全；列名 `id/channel_id/sender_type/sender_agent_id/content/metadata_json/created_at` 与规范 SQL 一致；`buildDeltaTranscript` 在 `delta-envelope.ts` L416-L443 |
| **P1-5** | ⚠️ 残余瑕疵 | 规范正确约束了 `pruneTerminalStreams` 的判定集合，但**该函数在 `packages/web/src` 全仓不存在**（grep 零命中），且 `chat-store.ts` 事件 switch **无 `subtask_run.finished` 分支**（仅 L875 `subtask_run.output`）。见 **新 P1-R3-5** |
| **P1-6** | ✅ 已闭环 | §3.2.3(3) 子任务豁免规则与 `chat-store.ts` L1094-L1097 `isSubtaskStream` 判定一致（规范写 L1102-L1105，行号偏差 8 行）。**核实** `dag-orchestrator.ts` 子任务路径 L1238 `sr_*`、L1261-L1280 `subtask_run.started`、L1831-L1844 / L1928-L1942 `subtask_run.finished`，全程无 `messagesRepo.create` |
| **P1-7** | ✅ 已闭环（方案调整） | §3.6.2(2) 改为 `wb.getChannelState(chId).tabs.length > 0`（天然按 `channelId` 隔离）+ `setSplitActivePane('stream')` 复位。**核实**：`App.tsx` L407-L412 `activeChannel === undefined` 分支、L414-L421 频道切换分支；`setChannelOpen` 存在（`workbench-store.ts` L573）。**额外收益**：规范新增的 `wb.setChannelOpen(chId, nextOpen)` 修复了「频道切换读 `getChannelState().open` 但 `Ctrl+\` 从不写回」的既有不对称 |
| **P1-8** | ✅ 已闭环 | §3.6.1(1) `subtaskId` 优先 + `DRIVER_PROCESS_RUN_ID_SUFFIXES = ['', '_appsrv', '_serve']`。**核实**：`driver-process-info.ts` L10-L14 文档明确 `''` / `_appsrv` / `_serve` 三态且「never strip or parse suffixes」；`SubtasksRepository` L387、`SubtaskRunsRepository` L606、`SubtaskSchema.subtaskWorktreePath` L140、`migrations.ts` L360 `subtask_worktree_path` 均存在；`subtask_runs.process_run_id` 列存在 |
| **P1-9** | ⚠️ 残余瑕疵 | 规范处方正确无害，但**问题前提部分失真**：`collectExternalProvenanceSet`（L585-L594）**已经**用 `path.resolve(effectiveRoot, clean)` 解析相对路径，且 `resolveCanonicalPath`（L208-L229）**永不抛错**（catch 后向上回溯）。见 **新 P2-R3-2** |
| **P1-10** | ⚠️ 残余瑕疵 | 错误码表完整且与 `v4-file-routes.test.ts` L130-139 / L198-210 / L283-284 / L293 / L311 / L343 的既有契约对齐（**核实该测试无 symlink / virtual / 404 / 409 断言**）。但存在两处实施陷阱：**ENOBT 段遍历语义**（见 **新 P1-R3-6**）与 **FIFO 阻塞**（见 **新 P1-R3-7**）；另 `409 WORKSPACE_HAS_NO_FILES` 与既有 `workspace-file-service.ts` L690-L695 的 `400 INVALID_PATH` 冲突（行为变更，无既有测试覆盖） |
| **P1-11** | ✅ 已闭环 | §1(5)/§3.6.1(1)/§4 明确标注 `stripWindowsVerbatimPrefix` 为 TS 侧**新增并 export**。**核实**：全仓仅 Rust `commands.rs` L100-L109 存在该函数；`diff-revert-service.ts` L1528 使用裸 `realpathSync.native`。**额外收益**：`getFileContent` L1010/L1036 的 `resolvedPath: toPosix(...)` 在 Windows 下会产出 `//?/D:/…`，剥离前缀是真实修复 |
| **P1-12** | ✅ 已闭环 | §3.2.2(3) 与 §3.6.1(2) 均显式写 `redactSecrets(raw, { secrets, maxLength: Number.MAX_SAFE_INTEGER })`。**核实**：`log-redaction.ts` L93-L94 `const maxLength = options.maxLength ?? 4096; return out.length > maxLength ? \`${out.slice(0, maxLength)}…\` : out;`。见 **新 P1-R3-10**（输入无上界） |
| **P1-13** | ✅ 已闭环 | §3.2.2(1) 四条硬规则 + `ClaudeParserEvent`（L18-L22）扩展。**逐条核实**：`ingestStreamEvent` L324-L383、L341-L343 `if (eventType !== 'content_block_delta') return []`、`emitToolCallStarted` L385-L412、L395-L400 去重、L408 `input: block['input']`、`consumeSteerResult` L171-L184；**`toolCategories` 确实存在**（L413 `private readonly toolCategories = new Map<string, ToolCategory>()`，L399 写入）— 规范引用准确 |
| **P1-14** | ✅ 已闭环 | §3.6.3(3) 静态能力表替代运行时回退。**核实**：`spawn_whitelisted_editor` L185-L227 为 `.stdin/stdout/stderr(Stdio::null()).spawn()` fire-and-forget，无 `wait()`、无退出码。见 **新 P1-R3-2**（签名变更破坏既有 Rust 单测） |
| **P1-15** | ✅ 已闭环 | §5.1 表格已含 `api.test.ts`（L909-L919）、`file-workbench.test.tsx`（L175-L224/L227-L280/L603-L635）、`workbench.test.tsx`（L602-L609）、`browser-smoke.mjs`（L195-L206/L297/L301-L328/L356）、`file-workbench-e2e.mjs`（L283-L456）5 项 + `v4-file-routes.test.ts`。见 **新 P1-R3-9**（`file-workbench-e2e.mjs` L369 被误标「零破坏直通」） |
| **P1-16** | ✅ 已闭环 | §3.5.2 改为增量扩展 `path-linkifier.ts`（337 行，`isClickableBacktickPath` L244-L316）；§3.4.1(1) 改为在既有 `syntax-highlight.ts`（289 行）上升级，保留 `MAX_HIGHLIGHT_LINE_LENGTH = 1_000`（L10）/ `MAX_HIGHLIGHT_TOTAL_LINES = 5_000`（L11）、`SyntaxTokenKind`（L3）、`tokenizeCodeLine`（L270）、`renderHighlightedLine`（L275）导出。见 **新 P2-R3-6** |
| **P1-17** | ✅ 已闭环 | §3.2.2(5) 四处接线全部列出且行号准确。**核实**：`api/plans.ts` L20-L23 `BooleanQueryParamSchema`（未 export，L108 已被 `statOnly` 使用）、`api/channels.ts` L179-L184 `ListChannelMessagesQuerySchema`、`m4-routes.ts` L216 守卫数组 / L221-L229 `rawQuery` 装配 / L230 `listMessages`、`group-service.ts` L949-L971（`listByChannel` L952 / `listAfterId` L962-L966 / `listRecent` L969 / 兜底 L971）、`api-client.ts` L590-L593。**核实** `api.test.ts` L909-L919 断言 `parse({})` deepEqual `{}` — `.optional()` 策略正确 |
| **P2-1** | ✅ 已闭环 | §3.2.2(4) 更正为 `dag-orchestrator.ts` **L2644** 与 **L3404** — **核实准确**（L3402 `const trimmedText`、L3403 `let createdMessageId`、L3404 `if (trimmedText.length > 0)`） |
| **P2-2** | ⚠️ 残余瑕疵 | 规范写 `tool_call_started` L962-L1030（实际 L962-L1029）、`tool_call_updated` **L1031-L1043**（实际 **L1030-L1041**）、`tool_call_finished` **L1044-L1057**（实际 **L1042-L1054**）；`isSubtaskStream` 规范 L1102-L1105（实际 L1094-L1097）。偏差 1–8 行。见 **新 P2-R3-5** |
| **P2-3** | ✅ 已闭环 | §3.1.2 明确要求 `workbench.css` **L834** `.turn-body` 与 `components.css` **L526** `.markdown-view` 改用 `var(--lh-body)` — **行号核实准确** |
| **P2-4** | ✅ 已闭环 | §3.6.1(2) + §4 新增 `EventsLogRepository.listByRunId`。**核实**：`events-log.ts` 全文 203 行，`EventsLogRepository` L58，方法仅 `append` / `getBySeqId` / `listAfterSeq` / `getLatestSeqId` / `getSequenceBounds` / `pruneBeforeSeq`（L186-L190）/ `deleteBySeqId` / `deleteFromSeq` — **确无 `listByRunId`**；`idx_events_log_run_seq` 在 `migrations.ts` L66 |
| **P2-5** | ✅ 已闭环 | §3.5.1 明确 `[...(internalOpts?.extraInstructions ?? []), FILE_CITATION_RULE]` 追加 + 单行文本。**核实**：`driver-run-service.ts` L878-L881 整包透传、`session-overlay.ts` L148 透传、`prompt-assembler.ts` L138-L144（`item.trim()` L139、`- ${item}` L142） |
| **P2-6** | ✅ 已闭环 | §3.2.2(1) 规则 4：`emitToolCallStarted()` 内 `block['input']` 非空时登记 `emittedInputCallIds`。**核实** L408 `input: block['input']` |
| **P2-7** | ✅ 已闭环（方案调整） | §3.6.2(2) 行号更正为 `App.tsx` **L263-L281**（**核实准确**：`} else if (key === '\\') {` L263、`event.preventDefault()` L279、`setDiffPaneCollapsed` L280、闭合 L281），完整保留 `state.activeView === 'workspaces' && ws !== undefined` 两个外层条件 |
| **P2-8** | ✅ 已闭环 | §4 已补齐 `workspace-file-service.ts`、`v4-files.ts`、`v4-file-routes.ts`、`workbench-store.ts`、`FileWorkbenchViewer.tsx`、`path-linkifier.ts`、`syntax-highlight.ts`、`events-log.ts` |
| **P2-9** | ✅ 已闭环 | §1(1)-(5) 全部改为「已有 X，尚缺 Y」。**逐条核实**：`MarkdownView.tsx` L513-L531 + L698-L748 已有表格、L19-L22 已有高亮、`isSafeMarkdownHref` L42-L76、`path-linkifier.ts` L13-L18 接入；`CenterEditorialStream.tsx` `.inspected-files-bar` **L1117**；`workspace-file-service.ts` + `/files/content` 已上线；`commands.rs` L43-L44 `line/column` + L142-L159 `--goto` 已实现 |
| **P2-10** | ✅ 已闭环 | §3.2.2(5) 明确 `mapContentOnlyMessageRow` 独立映射器。**核实**：`mapMessageRow` 在 `db/repositories/channels.ts` L492-L502，无条件 `parseJsonColumn(row['metadata_json'], 'metadata_json')` |

**统计**：✅ 完全闭环 **27** 项 / ⚠️ 残余瑕疵 **3** 项（P1-5、P1-9、P1-10、P2-2 中的 4 条子项）/ ❌ 未闭环 **0** 项。

---

## 三、§5 验收清单 13 项核销

| # | 验收项 | 结论 | 依据 |
| :--- | :--- | :--- | :--- |
| 1 | §7 `P0-4` 与 `P2-1` 已撤回/改写，无虚假「已修复」记录 | ✅ | §7 L601 `**[Round 2 撤回更正]** 首轮结论…经核实为**事实错误**`；§7 L610 `**[Round 2 更正撤回]** 原拟复用的 rightTab 经核实为…**死状态**` |
| 2 | 全文移除新建 `/file` 路由 / `FilePreviewPane` / `file-link-resolver` / 新增 `syntax-highlight` / 扩展 `RightWorkbenchTab` | ✅ | grep 全部 0 命中；`rightTab` 仅出现在「死状态，不触碰」语境（L458/L460/L610/L632） |
| 3 | §3.6.1 引用 `workspace-file-service`/`v4-files`/`v4-file-routes` 且含 404/409 错误码表 | ⚠️ | 表已含 `404 FILE_NOT_FOUND` / `409 WORKSPACE_HAS_NO_FILES` / `403 FILE_PERMISSION_DENIED` / `400 SYMLINK_REJECTED` / `400 NOT_A_REGULAR_FILE`；但与段遍历语义冲突（**P1-R3-6**）且 FIFO 检查顺序错误（**P1-R3-7**） |
| 4 | §3.6.2 引用 `workbench-store` 的 `openFileTab`/`setTabMode`/`FileTabMode` | ✅ | §3.6.2(1) L460 全部列出且行号准确 |
| 5 | §3.6.3 明令禁止混用 `raw_arg`/`arg()`，保留 `--goto` | ✅ | §3.6.3(1) 加粗禁令 + 「保持 `--goto` 标志不变」 |
| 6 | §3.2.2(1) 含 `MAX_TOOL_INPUT_EVENT_BYTES = 65_536` 与 `inputTruncated` | ✅ | §3.2.2(1) 强制体积契约 3 条 + §3.2.1(1) schema 扩展 |
| 7 | §3.2.2(1) 含 `message_start` / `consumeSteerResult` 清理、`content_block_stop` 幂等、`emitToolCallStarted` 首发标记 | ✅ | §3.2.2(1) 四条强制块索引生命周期规则 |
| 8 | §3.2.3(3) 含过滤扩展、子任务豁免、`pruneTerminalStreams` 排除、定时器注册表 | ⚠️ | 四项全部写入，但 `pruneTerminalStreams` 与 `subtask_run.finished` 处理器**均不存在**（**P1-R3-5**） |
| 9 | §3.2.2(4)(5) 含三处统一合成文案、`toolOnlyTurn` 历史过滤、`includeTimelineOutput` 四处接线 | ⚠️ | 全部写入，但 `fields: 'content_only'` **无任何调用点**（**P1-R3-4**） |
| 10 | §5.1 含 5 个测试文件行 | ✅ | `api.test.ts` / `file-workbench.test.tsx` / `workbench.test.tsx` / `browser-smoke.mjs` / `file-workbench-e2e.mjs` + `v4-file-routes.test.ts` |
| 11 | §4 含 5 个既有文件行 | ✅ | `workspace-file-service.ts` / `v4-files.ts` / `workbench-store.ts` / `FileWorkbenchViewer.tsx` / `events-log.ts` 全部在列 |
| 12 | §1 现状诊断已校准，全部行号已更正 | ⚠️ | §1 校准到位；`chat-store.ts` 系列行号仍有 1–8 行偏差（**P2-R3-5**） |
| 13 | 第 2 节 Q1–Q12 原文一字未改 | ✅ | `diff <(HEAD Q1–Q12 表) <(工作区 Q1–Q12 表)` → **byte-identical**；§2 唯一新增为表后的「审核后技术落地对齐注记」 |

---

## 四、残余问题清单

### 🔴 P0（阻断实施）— 1 项

---

#### **P0-R3-1 · `react-markdown@10` 在调用 `urlTransform` 前已对 URL 做百分号编码，规范的 `/\` 与 `\\` 前缀拦截完全失效，直接打破 `left-center.test.tsx` L435 / L437**

**源码证据（实测可复现）**

在隔离临时目录安装 `react-markdown@10.1.0` + `remark-gfm@4` + `react@19` 后，用 `urlTransform` 探针实测「`urlTransform` 实际收到的字符串」：

| Markdown 源 `href` | `urlTransform` 实收 | 规范 §3.4.1(2) 规则 1 是否命中 |
| :--- | :--- | :--- |
| `/\evil.com` | **`/%5Cevil.com`** | ❌ `startsWith('/\\')` 不匹配 |
| `\\evil.com` | **`%5Cevil.com`** | ❌ `startsWith('\\')` 不匹配 |
| `//evil.com/a.ts` | `//evil.com/a.ts` | ✅ |
| `javascript:alert(1)` | `javascript:alert(1)` | ✅（规则 2） |
| `data:text/html,<script>:1` | `data:text/html,%3Cscript%3E:1` | ✅（规则 2 前缀 `data:` 仍匹配） |
| `docs/设计方案.md#L12` | **`docs/%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md#L12`** | — |
| `a b.ts` | **完全不调用 `urlTransform`** | — |

**失败机制**

1. 规范 §3.4.1(2) 规则 1 写：「去除首尾空白后，凡含控制字符（`[\x00-\x20]`）或以 `//`、`/\\`、`\\` 开头者一律返回 `""`」。`\` 在到达 `urlTransform` 之前已被 react-markdown 编码为 `%5C`，三条前缀断言全部落空。
2. 规则 4 兜底 `isSafeMarkdownHref(rawHref)` 同样救不回来——`MarkdownView.tsx` **L42-L76** 的实现是：
   ```ts
   if (trimmed.startsWith('//') || trimmed.startsWith('/\\') || trimmed.startsWith('\\')) return false;
   if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) return true;
   ```
   `isSafeMarkdownHref('/%5Cevil.com')` 走 `startsWith('/')` 分支 → **返回 `true`（判定安全）**。
3. 结果：`[redirect](/\evil.com)` 渲染为 `<a href="/%5Cevil.com">redirect</a>`（实测输出），而 `left-center.test.tsx` 断言：
   - **L435** `assert.doesNotMatch(html, /evil\.com/)` → **FAIL**
   - **L437** `assert.match(html, /<span>redirect<\/span>/)` → **FAIL**
4. 现状对照：当前手写解析器把 `/\evil.com` 原样传给 `isSafeMarkdownHref`，`startsWith('/\\')` 命中 → `false` → 渲染 `<span>redirect</span>`，测试通过。**回归完全由 react-markdown 迁移引入**。
5. §5.1 的 `left-center.test.tsx` 行声称「**零破坏直通**」，与事实不符。

**同源次生问题（已实测）**：`docs/设计方案.md#L12` 到达 `urlTransform` 时已是 `docs/%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md#L12`。§3.5.2(1) 规定「调用 `parseFileTarget(href)` 解析目标路径」——若直接把编码后的 href 交给 `parseFileTarget`，`path-linkifier.ts` 会产出百分号编码路径，daemon 侧 `resolveTargetFile` 必然 `404 FILE_NOT_FOUND`。§5.2(4) 明确要求 `docs/设计方案.md#L12` 渲染为蓝色可点击文件引用，故必须先解码。

**最小修正补丁**

在 §3.4.1(2) 之前新增一条「**`urlTransform` 输入预处理（实测约束）**」，并改写规则 1/3/4：

```ts
/**
 * react-markdown@10 在调用 urlTransform 之前已对 href 做百分号编码
 * （实测：`/\evil.com` → `/%5Cevil.com`；`docs/设计方案.md` → `docs/%E8%AE%BE…%E6%A1%88.md`）。
 * 因此所有前缀/协议判定必须在「原始值」与「解码值」上各做一次。
 */
function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw); } catch { return raw; }
}

export function codexMarkdownUrlTransform(rawHref: string): string {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) return '';
  const candidates = [trimmed, safeDecode(trimmed)];
  for (const c of candidates) {
    if (/[\x00-\x20]/.test(c)) return '';
    if (c.startsWith('//') || c.startsWith('/\\') || c.startsWith('\\')) return '';
    // 高危协议：去空白后大小写不敏感匹配（覆盖 `javascript:alert(1)#L10` / `DATA:text/html,x:10`）
    if (/^(?:javascript|vbscript|data|blob):/i.test(c.replace(/\s+/g, ''))) return '';
  }
  // 规则 3：合法本地路径一律以「解码值」返回，供自定义 a 组件交给 parseFileTarget
  return safeDecode(trimmed);
}
```

同时在 §3.5.2(1) 补一句：「自定义 `a` 组件拿到的 `href` 已是 `codexMarkdownUrlTransform` 解码后的值，**必须直接传给 `parseFileTarget` / `resolveRelativeFilePath`，不得二次 `decodeURIComponent`**（避免 `%2520` 类双重解码）。」

并在 §5.1 的 `left-center.test.tsx` 行把「零破坏直通」改为：「**需新增 `urlTransform` 解码契约后直通**；L435 / L437 依赖 `urlTransform` 对 `/\evil.com` 返回 `""`」。

---

### 🟠 P1（实施前或实施中必改）— 11 项

---

#### **P1-R3-1 · `subtaskId` / `runId` 查询参数只接线了 `/files/content`，遗漏共享同一 Schema 的 `/files/raw`，导致子任务工作树内的图片静默回退到主仓库**

**源码证据**

- `packages/shared/src/api/v4-files.ts` **L82-L86**：`GetWorkspaceFileContentQuerySchema` 被 `/files/content` 与 `/files/raw` **两条路由共用**（`v4-file-routes.ts` L154-L158 与 L184-L189 均 `parseWithSchema(GetWorkspaceFileContentQuerySchema, rawQuery, …)`）
- `packages/daemon/src/server/v4-file-routes.ts`
  - `/files/content`：**L146** `ensureUniqueQueryParams(ctx.searchParams, ['channelId', 'path'])`、**L149** `for (const key of ['channelId','path'] as const)`
  - `/files/raw`：**L177** `ensureUniqueQueryParams(ctx.searchParams, ['channelId', 'path'])`、**L180** `for (const key of ['channelId','path'] as const)`
- `packages/daemon/src/server/v4-diff-routes.ts` **L193-L199** `ensureUniqueQueryParams` 只拒绝**列表内**键的重复，未列出的键被静默忽略

**失败机制**

规范 §3.6.1(1) 只写「同步加入 `v4-file-routes.ts` **L146/L149** 的 `ensureUniqueQueryParams` 与 `rawQuery` 列表」。实施后：

1. `/files/raw?path=docs/logo.png&subtaskId=st_1` → `subtaskId` 未进 `rawQuery` → `getRawImageFile` 用 `resolveEffectiveRoot(workspace, channelId)` 解析根目录 → **主仓库而非子任务工作树**；
2. `<AuthenticatedWorkspaceImage />`（`MarkdownView.tsx` L78+，产出 `img.md-workspace-img`，被 `file-workbench-e2e.mjs` L283-L456 断言）在子任务上下文中会**渲染主仓库版本的图片**，与 `/files/content` 返回的文本内容不一致 —— 静默正确性缺陷；
3. `/files/raw?subtaskId=a&subtaskId=b` 不再被 `ensureUniqueQueryParams` 拒绝，破坏既有严格单值契约。

**最小修正补丁**

§3.6.1(1) 的「Query 与 Response Schema 可选增量扩展」条目改为：

> 「`GetWorkspaceFileContentQuerySchema` 被 `/files/content`（`v4-file-routes.ts` L141-L164）与 `/files/raw`（L167-L207）**两条路由共用**，因此 `subtaskId` / `runId` 必须**同时**加入两处：
> - `/files/content`：`ensureUniqueQueryParams(ctx.searchParams, ['channelId', 'path', 'subtaskId', 'runId'])`（L146）与 `rawQuery` 装配循环（L149）；
> - `/files/raw`：`ensureUniqueQueryParams(ctx.searchParams, ['channelId', 'path', 'subtaskId', 'runId'])`（**L177**）与 `rawQuery` 装配循环（**L180**）；
> - `WorkspaceFileService.getRawImageFile` 与 `getFileContent` 共用同一 `resolveEffectiveRoot` 扩展，禁止只改其一。」

---

#### **P1-R3-2 · `build_editor_args` 由 4 参扩为 5 参会直接编译失败，且 §5.1 声称「既有 L328-L395 断言原样通过」与事实矛盾**

**源码证据**

- `packages/desktop/src-tauri/src/commands.rs` **L142-L147** 现签名（4 参）：
  ```rust
  fn build_editor_args(clean_target: &str, is_file: bool, line: Option<u32>, column: Option<u32>) -> Vec<String>
  ```
- 既有单测调用点（4 参）：**L366** `build_editor_args(r"D:\project\app\(auth)\page.tsx", true, Some(42), None)`、**L372** `build_editor_args(r"D:\project\my repo", false, Some(10), Some(5))`
- 唯一生产调用点：**L62** `build_editor_args(&clean_target, canonical.is_file(), line, column)`

**失败机制**

规范 §3.6.3(3) 要求签名扩展为 `build_editor_args(exe_stem: &str, clean_target: &str, is_file: bool, line: Option<u32>, column: Option<u32>)`（5 参），而 §5.1 的 `commands.rs` 行写「**零破坏直通**：…既有 L328-L395 断言原样通过」。二者矛盾：Rust 编译器会对 L366 / L372 报 `this function takes 5 arguments but 4 arguments were supplied`，**`cargo test` 直接失败**。

**最小修正补丁**

§5.1 的 `commands.rs` 行迁移策略改为：

> 「**需同步改写 2 处既有调用**：生产调用点 L62 改为 `build_editor_args(exe_stem, &clean_target, canonical.is_file(), line, column)`；单测 L366 改为 `build_editor_args("code", r"D:\project\app\(auth)\page.tsx", true, Some(42), None)`、L372 改为 `build_editor_args("code", r"D:\project\my repo", false, Some(10), Some(5))`。其余 L328-L395 断言（`validate_safe_cmd_arg` 括号/空格放行、`build_windows_cmd_raw_args` 单一外层引号格式）**原样通过**。新增 `build_editor_args("agy", r"D:\x\a.ts", true, Some(42), None) == vec![r"D:\x\a.ts"]` 与 `/v:off` 参数断言。」

---

#### **P1-R3-3 · `completed_pending_persist` 会在实时流卡片头栏渲染 `生成中` + 脉冲状态点，与规范「不误亮运行指示」的意图直接冲突**

**源码证据**

- `packages/web/src/client/components/stream/CenterEditorialStream.tsx` **L1174-L1193**（实时流卡片头栏，独立于 L270-L313 的 `useMemo`）：
  ```tsx
  <span className={`status-dot ${stream.status === 'failed' ? 'status-dot--err' : 'status-dot--run status-dot--pulse'}`} />
  <span>{stream.status === 'failed' ? '执行失败' : '生成中'}</span>
  ```
- 规范 §3.2.3(3) 只规定修改 **L280-L314** 的过滤与 `runningChannelStreamCount` 统计；§4 的 `CenterEditorialStream.tsx` 行也只列「L280-L314 `channelLiveStreams` 过滤扩展接纳 `completed_pending_persist`（不计入 `runningCount`）」

**失败机制**

`completed_pending_persist` 既不是 `'failed'` 也不是 `'running'`，因此 L1179 与 L1183 的三元表达式都会落入 else 分支 → 卡片头栏显示 **「生成中」+ `status-dot--pulse` 脉冲动画**，持续最长 5000ms。这与规范 §3.2.3(3)「`runningChannelStreamCount` 只统计 `status === 'running'`（避免「仍在运行」状态指示在等待落库期间误亮）」的设计意图自相矛盾：外层计数正确了，卡片内层指示仍然误亮。同时 `WorkTrace` / `TurnToolGroup` 的 `isRunning={stream.status === 'running'}`（L1198）会为 `false`，使聚合行在「文本已停止增长但仍在等落库」期间塌缩为完成态，视觉上与头栏「生成中」矛盾。

**最小修正补丁**

§3.2.3(3) 的「`CenterEditorialStream.tsx` 强制渲染过滤扩展（L280-L314）」条目后追加：

> 「**卡片头栏与工具组同步改造**：`CenterEditorialStream.tsx` **L1174-L1193** 的实时流卡片头栏必须把 `completed_pending_persist` 视为第三态：
> ```tsx
> const streamPhase = stream.status === 'failed' ? 'failed'
>   : stream.status === 'completed_pending_persist' ? 'settling'
>   : 'running';
> <span className={`status-dot ${streamPhase === 'failed' ? 'status-dot--err' : streamPhase === 'settling' ? 'status-dot--idle' : 'status-dot--run status-dot--pulse'}`} />
> <span>{streamPhase === 'failed' ? '执行失败' : streamPhase === 'settling' ? '正在保存' : '生成中'}</span>
> ```
> 且 **L1198** 的 `isRunning={stream.status === 'running'}` 保持不变（工具组在等待落库期间按完成态收起），并新增 `data-stream-phase={streamPhase}` 属性供 §5.2(3) 断言。」

---

#### **P1-R3-4 · `fields: 'content_only'` 新增后没有任何调用点，P1-6 的性能目标落空且成为死代码**

**源码证据**

- 规范 §3.2.2(5) 第 1 条：`MessagesRepository.listAfterId`（`db/repositories/channels.ts` **L577-L592**）增加第四可选参数 `options?: { readonly fields?: 'full' | 'content_only' }`
- 全仓 `listAfterId` 调用点（**均为 3 参**）：
  - `packages/daemon/src/group/delta-envelope.ts` **L667** `this.messagesRepo.listAfterId(channelId, cursor, 500)`
  - `packages/daemon/src/planner/dag-orchestrator.ts` **L2864** `this.messagesRepo.listAfterId(channelId, cursor, 500)`
  - `packages/daemon/src/group/group-service.ts` **L962-L966**（`listMessages` API 路径，非提示词路径）
- `loadMessagesAfter` 定义：`delta-envelope.ts` **L663-L679**、`dag-orchestrator.ts` **L2860-L2876**

**失败机制**

规范全文（§3.2.2(5)、§4、§5.2(2)、§7 P1-4、§8 P1-4）均未指示把 `loadMessagesAfter` 改为传入 `{ fields: 'content_only' }`。后果：

1. `content_only` 投影成为**永不执行的死代码**；
2. Round 1 `P1-6` 的性能目标（「`listMessages` / `listAfterId` 全量携带 `8 KiB × N` 输出存在性能瓶颈」）**完全未达成**——提示词装配仍会为每条历史消息反序列化完整 `metadata_json`（含 `timeline[].outputPreview` 8 KiB × N）；
3. `buildDeltaTranscript` 的 `toolOnlyTurn` 过滤功能上仍正确（因为加载了完整 metadata），但依赖的是「本该被优化掉的」全量加载。

**安全性核实（`content_only` 可安全接入）**：`loadMessagesAfter` 的全部下游消费点只使用 `id` / `senderType` / `senderAgentId` / `content`——`delta-envelope.ts` L796-L800（`maxInputMsgId`、`promptMessages` 过滤）、L865-L868（`fullMessages`）、L996-L998（`concurrentUnseen`）；`dag-orchestrator.ts` L2457-L2465、L2607-L2609、L2703-L2706、L3244、L3337、L3467。**无任何调用点读取 `metadata` 的其它字段**，故切换到 `content_only` 零风险。

**最小修正补丁**

§3.2.2(5) 第 1 条后追加第 4 条：

> 「4. **必须同步改造两处 `loadMessagesAfter` 使 `content_only` 真正生效**（否则该选项为死代码，P1-6 性能目标落空）：
>    - `packages/daemon/src/group/delta-envelope.ts` **L667** → `this.messagesRepo.listAfterId(channelId, cursor, 500, { fields: 'content_only' })`；
>    - `packages/daemon/src/planner/dag-orchestrator.ts` **L2864** → 同上；
>    - **不得**改动 `group-service.ts` L962-L966（`listMessages` 是 REST 返回路径，必须保持 `fields: 'full'`）。
>    已核实两处 `loadMessagesAfter` 的全部下游消费点仅使用 `id` / `senderType` / `senderAgentId` / `content`，不读取 `metadata` 其它字段。」

---

#### **P1-R3-5 · `pruneTerminalStreams` 与 `subtask_run.finished` 处理器在代码库中均不存在，子任务流将永久滞留 `liveStreamsByRunId`**

**源码证据**

- `grep -rn "pruneTerminalStreams" packages/web/src` → **零命中**
- `packages/web/src/client/stores/chat-store.ts` 事件 switch 的全部 `case`（`grep -n "case '"`）：`channel.created` L666、`channel.updated` L667、`channel.deleted` L679、`channel.member_added` L716、`channel.member_updated` L717、`channel.member_removed` L732、`message.created` L750、`group.routing_decision` L765、`group.turn_state` L780、`channel.queue_updated` L816、**`subtask_run.output` L875** — **无 `subtask_run.finished`**
- `packages/shared/src/events/domain-events.ts` **L239** `'subtask_run.finished'`、**L392** `SubtaskRunFinishedPayloadSchema`、**L509** payload 映射 —— 事件在 daemon 侧存在，前端未消费
- `liveStreamsByRunId` 全仓**无任何删除路径**：`chat-store.ts` L1130-L1132 仅写 `[runId]: next`；L476-L500（`abortChannel`）与 L542-L562（`reconcileAfterDaemonReconnect`）仅改 `status`，从不 `delete`

**失败机制**

规范 §3.2.3(3) 多处把 `pruneTerminalStreams` 当作既有函数引用（「`pruneTerminalStreams(channelId?: string)`：判定集合严格限定为…」「在收到 `subtask_run.finished` 时触发 `pruneTerminalStreams(channelId)` 回收」），§4 与 §8 也未声明其为新增。后果：

1. 实施者会误以为已存在，或各自即兴创建（判定集合可能不一致）；
2. 子任务流豁免 `completed_pending_persist` 后停留在 `status: 'completed'`，而唯一的回收路径（`subtask_run.finished` → `pruneTerminalStreams`）**两端都不存在** → 每个子任务完成后其 `RunStreamBuffer`（含全部 `toolCalls`、`text`、`inspectedFiles`）**永久驻留 `liveStreamsByRunId`**，长会话内存单调增长；
3. 该泄漏在现状已存在（`completed` 流本就不删），但规范显式承诺了回收机制却未落地，使泄漏从「已知缺陷」变为「规范承诺落空」。

**最小修正补丁**

§3.2.3(3) 末尾新增「**终态流回收实现（新增）**」条目，并在 §4 的 `chat-store.ts` 行补入：

> 「**新增** `pruneTerminalStreams(channelId?: string): void`（`packages/web/src/client/stores/chat-store.ts`），实现为：
> ```ts
> pruneTerminalStreams(channelId) {
>   set((state) => {
>     const next: Record<string, RunStreamBuffer> = {};
>     let changed = false;
>     for (const [runId, buf] of Object.entries(state.liveStreamsByRunId)) {
>       const inScope = channelId === undefined || buf.channelId === channelId;
>       // 严格排除 completed_pending_persist，且不得 clearPendingPersistTimer(runId)
>       const terminal = buf.status === 'completed' || buf.status === 'failed';
>       if (inScope && terminal) { changed = true; continue; }
>       next[runId] = buf;
>     }
>     return changed ? { liveStreamsByRunId: next } : {};
>   });
> }
> ```
> **新增** `case 'subtask_run.finished':` 分支（`chat-store.ts` 事件 switch，当前仅有 L875 `subtask_run.output`），在 `payload.subtaskId` 匹配时调用 `pruneTerminalStreams(channelId)`。
> `reset()`（L1136）必须同步 `clearPendingPersistTimer` 清空 `pendingPersistTimersByRunId`，避免跨测试定时器泄漏。」

---

#### **P1-R3-6 · 错误码表把段遍历 `lstatSync` 的 `ENOENT` 映射为 `404`，会打破 `v4-file-routes.test.ts` L198-L210 的「已删除文件返回 200 `isDeleted: true`」契约**

**源码证据**

- 规范 §3.6.1(1) 错误码表行：「`lstatSync` / `statSync` / `realpathSync.native` / `openSync` 抛 `ENOENT` 或 `ENOTDR` → `404 FILE_NOT_FOUND`（特例 `200`：非外部路径且 `gitStatus === 'deleted'` 时按 `v4-file-routes.test.ts:198-210` 返回 `200 { kind: 'file', exists: false, isDeleted: true }`）」
- 规范 §3.6.1(1) 安全补强第 2 条：「参照 `diff-revert-service.ts`（L217-L230），从 `realRoot` 起按段逐级拼接并执行 `fs.lstatSync(cur)`：任一段 `lst.isSymbolicLink() === true` 立即抛出 `400 SYMLINK_REJECTED`」——**未规定 `lstatSync` 抛 `ENOENT` 时如何处理**
- `packages/daemon/src/planner/diff-revert-service.ts` **L217-L230**（规范引用的范式）实际行为：
  ```ts
  try { const lst = fs.lstatSync(cur); if (lst.isSymbolicLink()) { throw ... } }
  catch (err) {
    if (getErrnoCode(err) === 'ENOENT') { break; }      // ← 段遍历遇到不存在即 break，不抛错
    if (err instanceof DaemonServiceError) { throw err; }
    throw err;
  }
  ```
- `packages/daemon/src/services/workspace-file-service.ts` **L1000-L1026**（`getFileContent`）：`fs.statSync(resolved.resolvedPath)` 的 `ENOENT` **已经**正确分流为「`gitStatus === 'deleted'` → `200 isDeleted:true`」/「否则 `404 FILE_NOT_FOUND`」
- `packages/daemon/src/server/v4-file-routes.test.ts` **L199-L210**：`to-delete.txt` 断言 `status 200` + `exists:false` + `isDeleted:true` + `gitStatus:'deleted'`

**失败机制**

`to-delete.txt` 在磁盘上不存在。逐段 `lstatSync` 走到最后一段时抛 `ENOENT`。若按错误码表字面实施（`lstatSync` ENOENT → `404 FILE_NOT_FOUND`），会在**尚未计算 `gitStatus`** 之前就返回 404（`gitStatus` 需要 `getStatusMap` + `resolved.relativePath`，而 `resolved` 来自 `resolveTargetFile`，该函数内部就会调用段遍历）→ `v4-file-routes.test.ts` L204 `assert.equal(delRes.status, 200)` **FAIL**。规范表中的「特例 200」无法自洽：判定特例所需的 `gitStatus` 正是被 404 提前短路掉的信息。

**最小修正补丁**

§3.6.1(1) 安全补强第 2 条补入 `ENOENT`/`ENOTDIR` 分支，并把错误码表首列拆成两行：

> 「2. **逐段 `lstatSync` 拒绝符号链接与 NTFS Junction**：…任一段 `lst.isSymbolicLink() === true` 立即抛出 `DaemonServiceError(400, 'SYMLINK_REJECTED', ...)`；**`lstatSync` 抛 `ENOENT` 或 `ENOTDIR` 时必须 `break` 终止遍历（不抛错、不映射 404），与 `diff-revert-service.ts` L217-L230 完全一致**——因为目标可能是 git 已删除但仍需返回 `200 isDeleted:true` 的路径。」

错误码表首行改为：

| 触发条件 | HTTP | 错误码 |
| :--- | :--- | :--- |
| **段遍历** `lstatSync` 抛 `ENOENT` / `ENOTDIR` | — | **不映射错误，`break` 继续后续流程**（对齐 `diff-revert-service.ts:217-230`） |
| **解析后** `statSync`（`getFileContent` L1000）/ `openSync` 抛 `ENOENT` | `404`（特例 `200`） | `FILE_NOT_FOUND`；特例：非外部路径且 `gitStatus === 'deleted'` 时返回 `200 { kind:'file', exists:false, isDeleted:true }`（`v4-file-routes.test.ts:198-210`） |

---

#### **P1-R3-7 · 错误码表把 `NOT_A_REGULAR_FILE` 判定放在 `openSync` 之后的 `fstatSync(fd)`，对 FIFO / 设备文件会造成守护进程永久阻塞**

**源码证据**

- 规范 §3.6.1(1) 错误码表行：「`fstatSync(fd).isFile() === false`（非目录特殊节点，如 FIFO / socket / 设备文件）→ `400 NOT_A_REGULAR_FILE`」
- `packages/daemon/src/services/workspace-file-service.ts` **L1031-L1046**：
  ```ts
  if (stat.isDirectory()) { return { kind: 'directory', ... }; }   // L1031-L1038 只挡目录
  const sizeBytes = stat.size;                                     // L1040
  const ext = path.extname(resolved.resolvedPath).toLowerCase();   // L1041
  const diskSha256 = computeFileSha256(resolved.resolvedPath, stat); // L1042  ← 先做全文件 SHA-256
  const fd = fs.openSync(resolved.resolvedPath, 'r');              // L1046  ← 阻塞点
  ```
- `computeFileSha256` 与 `MAX_HASH_BYTES`（L29 `10 * 1024 * 1024`）—— 在 `openSync` 之前已经可能对特殊节点做 I/O

**失败机制**

`fs.openSync(fifoPath, 'r')` 对 **FIFO（命名管道）会阻塞直到有写端出现**，在单线程 Node 守护进程上等于**冻结整个 daemon 事件循环**（所有 HTTP / WS / 定时器停摆）。规范的 `fstatSync(fd).isFile()` 检查发生在 `openSync` **之后**，无法阻止阻塞。仓库内存在 FIFO 即可触发（工具可创建 `mkfifo`）。此外 `computeFileSha256`（L1042）在 `openSync` 之前执行，对 `/dev/zero` 类设备文件会读满 `MAX_HASH_BYTES`。

**最小修正补丁**

§3.6.1(1) 错误码表 `NOT_A_REGULAR_FILE` 行改为：

> 「**`statSync`（`getFileContent` L1000，复用 `stat` 变量）判定 `stat.isFile() === false` 且 `stat.isDirectory() === false`（FIFO / socket / 字符设备 / 块设备）→ `400 NOT_A_REGULAR_FILE`**，且该判定**必须在 `computeFileSha256`（L1042）与 `fs.openSync`（L1046）之前完成**。`getRawImageFile` 与 `getFileContent` 两处均需前置该守卫。**严禁**先 `openSync` 再 `fstatSync(fd)` —— `openSync(fifo, 'r')` 会阻塞至写端出现，冻结 daemon 事件循环。」

---

#### **P1-R3-8 · `delta-envelope.ts` 复用 `dag-orchestrator.ts` 的 `extractWorkTraceSteps` / `extractFallbackChangedFilesFromEvents` 会造成双向循环依赖，且后者未导出、`getLastTurnChangedFiles` 在 `DeltaEnvelope` 中无注入点**

**源码证据**

- `packages/daemon/src/planner/dag-orchestrator.ts` **L62-L70** 已从 `delta-envelope.js` 导入：`buildDeltaTranscript`、`extractInspectedFiles`、`extractThinkingText`、`hasPiSessionFile`、`isPolicyFailureCompletion`、`safeUnlinkPiSessionFile`
- `packages/daemon/src/planner/dag-orchestrator.ts` **L117** `export function extractWorkTraceSteps(events, repoPath)`（已导出）；**L190** `function extractFallbackChangedFilesFromEvents(...)`（**未导出**）
- `packages/daemon/src/planner/dag-orchestrator.ts` **L270 / L507 / L558 / L569**：`getLastTurnChangedFiles` 是 `DagOrchestrator` 的**实例 option / 方法**
- `packages/daemon/src/group/delta-envelope.ts` **L655-L661** `constructor(options: DeltaEnvelopeRunnerOptions)`，仅 5 个字段：`roomAgentSessionsRepo` / `messagesRepo` / `driverRunService` / `statePaths` / `isStoreOpen` —— **无 `getLastTurnChangedFiles`**
- `packages/daemon/src/group/delta-envelope.ts` L1-L23 imports 中**无** `dag-orchestrator`

**失败机制**

规范 §3.2.2(4) 写：「在 `delta-envelope.ts`（L969-L980）补齐与 `dag-orchestrator.ts`（L2650-L2668）完全一致的 `changedFiles` 提取逻辑（优先调用注入的 `getLastTurnChangedFiles`，回退 `extractFallbackChangedFilesFromEvents`）」。按字面实施会同时踩三个坑：

1. **双向循环依赖**：`delta-envelope.ts` 新增 `import { extractWorkTraceSteps, extractFallbackChangedFilesFromEvents } from '../planner/dag-orchestrator.js'`，而 `dag-orchestrator.ts` L62-L70 已反向导入 `delta-envelope.js`。虽然当前跨模块用法都是 hoisted `function` 声明（ESM 可容忍），但 `dag-orchestrator.ts` 顶层还有 `export class DagOrchestrator` 与多个顶层 `const`（如 `MAX_PERSISTED_WORK_TRACE_STEPS`），一旦任何跨模块引用改为 `const`/class 就会变成 `undefined` 运行时崩溃 —— 属高维护风险。
2. **`extractFallbackChangedFilesFromEvents` 未导出** → 编译失败。
3. **`getLastTurnChangedFiles` 无注入点** → `DeltaEnvelopeRunnerOptions` 需新增第 6 个字段，并要在 `envelope-router` / `group-service` 的构造处透传，规范未提及。

**最小修正补丁**

§3.2.2(4) 第 2 条改为：

> 「**共享助手必须下沉到 `packages/daemon/src/planner/turn-timeline.ts`（本方案已新增该文件），严禁 `delta-envelope.ts` 反向导入 `dag-orchestrator.js`**（后者 L62-L70 已正向导入 `delta-envelope.js`，会形成双向循环依赖）：
> 1. 把 `extractWorkTraceSteps`（`dag-orchestrator.ts` L117-L188）与 `extractFallbackChangedFilesFromEvents`（L190-L…，当前**未导出**）**整体迁移**到 `turn-timeline.ts` 并 `export`；
> 2. `dag-orchestrator.ts` 改为 `import { extractWorkTraceSteps, extractFallbackChangedFilesFromEvents } from './turn-timeline.js'`（删除本地定义），`delta-envelope.ts` 从 `../planner/turn-timeline.js` 导入 —— 两个方向均为单向；
> 3. `DeltaEnvelopeRunnerOptions`（`delta-envelope.ts` L655-L661）**新增** `readonly getLastTurnChangedFiles?: (input: { workspaceId: string; channelId: string; runId: string }) => Promise<readonly MessageChangedFileRef[]> | readonly MessageChangedFileRef[]`，并在 `envelope-router` / `group-service` 的 `new DeltaEnvelopeRunner({...})` 构造处透传（复用 `DagOrchestrator` L558 的同一实现）；
> 4. 保留 `dag-orchestrator.ts` L2651 的 `workspace.kind !== 'virtual'` 守卫语义。」

---

#### **P1-R3-9 · `file-workbench-e2e.mjs` L369 与 `browser-smoke.mjs` L297/L356 存在同一 Playwright 严格模式双匹配风险，但前者被误标为「零破坏直通」**

**源码证据**

- `packages/daemon/test-harness/fake-codex` **L1004**：`aggregatedOutput: writeRes.ok ? \`Wrote ${writeRes.relPath}\n\` : …`（**工具输出**含 `Wrote docs/GUIDE.md`）
- `packages/daemon/test-harness/fake-codex` **L1013**：`? \`Wrote ${writeRes.relPath} (${writeRes.bytesWritten} bytes).\``（**助手正文**含 `Wrote docs/GUIDE.md (N bytes).`）
- `tests/e2e-wave2/file-workbench-e2e.mjs` **L369**：`await stream.getByText('Wrote docs/GUIDE.md').waitFor({ state: 'visible', timeout: 25_000 });`
- `tests/e2e-wave2/browser-smoke.mjs` **L297 / L356**：同型 `getByText('Wrote src/smoke-m3.ts')` / `getByText('Wrote src/smoke-discard.ts')`
- 现状为何通过：工具输出当前位于 `details.work-trace`（默认折叠，`m2-stream-settings.test.tsx` L470 断言 `details.open === false`）→ 不可见 → 只有正文 1 个匹配

**失败机制**

Q6 规定「执行中实时展示、完成后自动收起」。运行期间 `TurnToolGroup` 的 `isGroupRunning` → **保持展开**，Shell 卡片的 `outputPreview`（来自 `normalizeToolOutputForPreview(finished.output)` → `aggregatedOutput`）变为**可见**。Playwright `getByText(string)` 为**子串匹配**，`Wrote docs/GUIDE.md` 同时命中：

1. Shell 卡片输出区的 `Wrote docs/GUIDE.md\n[exit 0]`
2. `.turn-body` 的 `Wrote docs/GUIDE.md (123 bytes).`

→ `locator.waitFor()` 触发 **strict mode violation**（resolved to 2 elements）→ E2E 失败。规范 §5.1 对 `browser-smoke.mjs` 识别了该风险（但给出的「或同步校验展开 Shell 卡片」选项**不解决双匹配**），而对 `file-workbench-e2e.mjs` **直接标注「零破坏直通」——与事实矛盾**。

**最小修正补丁**

§5.1 的 `browser-smoke.mjs` 与 `file-workbench-e2e.mjs` 两行统一改为：

> 「**必须收窄 `getByText` 作用域（唯一有效修复）**：`TurnToolGroup` 收起态卸载子面板 DOM **不能**消除运行期双匹配（Q6 要求执行中展开）。
> - `tests/e2e-wave2/browser-smoke.mjs` **L297** → `await page.locator('#center-stream .turn-body').getByText('Wrote src/smoke-m3.ts').waitFor({ state: 'visible', timeout: 25_000 });`；**L356** 同理改为 `.turn-body` 作用域 + `Wrote src/smoke-discard.ts`；
> - `tests/e2e-wave2/file-workbench-e2e.mjs` **L369** → `await stream.locator('.turn-body').getByText('Wrote docs/GUIDE.md').waitFor({ state: 'visible', timeout: 25_000 });`；
> - 三处**不得**使用 `{ exact: true }`（正文带 ` (N bytes).` 后缀，精确匹配会永不命中）；
> - 新增补充断言：展开 Shell 卡片后可见 `$ <command>` 与 `Check` 图标 + `成功`（`TurnToolGroup` 二级卡片）。
> 其余 L195-L206 / L301-L328 / L283-L456 断言零破坏保持通过。」

---

#### **P1-R3-10 · 完整输出端点先对无上界原始输出执行 5 趟 `redactSecrets` 正则再截断到 512 KiB，且 `listByRunId` 无 `LIMIT` / 无字节预算，可被单次工具输出拖垮 daemon 事件循环**

**源码证据**

- `packages/daemon/src/server/log-redaction.ts` **L73-L95** `redactSecrets`：顺序执行 5 趟正则——`BEARER_REGEX`（L24）、`SECRET_KEY_VALUE_REGEX`（L31-L33）、`LONG_HEX_REGEX`（L45）、`LONG_BASE64URL_REGEX`（L52，含逐匹配调用 `isOpaqueBase64url` L54-L56）
- 规范 §3.6.1(2)：「返回前**必须显式传入 `maxLength: Number.MAX_SAFE_INTEGER`** 调用 `redactSecrets(...)`，随后按 §3.2.2(3) 同一无 `U+FFFD` UTF-8 换行边界算法截断至单次响应上限 `512 KiB`」——**先脱敏、后截断**
- 规范 §3.6.1(2) 的 `listByRunId(runId: string, eventTypes?: readonly string[]): EventEnvelope[]` **无 `limit` / 无分页 / 无字节预算**
- `packages/daemon/src/bus/event-bus.ts` **L304-L310**：`events_log.payload_json` 整包 JSON 入 SQLite，`migrations.ts` L57-L65 仅 `CHECK (json_valid(payload_json))`，**无大小约束**
- `ToolCallUpdatedEventSchema.outputDelta: z.string().optional()`（`canonical-agent-event.ts` L76）——**无 `max` 长度**

**失败机制**

1. 单个工具（如 `cat` 一个 50 MB 日志）产生 50 MB `outputDelta` 序列，落入 `events_log`（无大小约束）；
2. 端点 `listByRunId(runId, ['agent.tool_call_updated','agent.tool_call_finished'])` 无 `LIMIT` → 一次性 `SELECT` 全部行并 `JSON.parse` 全部 `payload_json`（含 64 KiB `input` × N）→ 内存峰值 = 行数 × payload 体积;
3. `Σ outputDelta` 拼接出数十 MB 字符串 → `redactSecrets(..., { maxLength: Number.MAX_SAFE_INTEGER })` 对**全量**执行 5 趟正则（`LONG_BASE64URL_REGEX` 对 base64 密集文本可产生数十万次 `isOpaqueBase64url` 调用）→ **在单线程 daemon 上阻塞数百毫秒至数秒**;
4. 之后才截断到 512 KiB —— 截断本可提前 99% 的工作量。

**最小修正补丁**

§3.6.1(2) 新增「**资源上界契约**」条目：

> 「1. **`EventsLogRepository.listByRunId` 必须带硬上界**：`listByRunId(runId, eventTypes, options?: { readonly limit?: number; readonly maxPayloadBytes?: number })`，SQL 追加 `ORDER BY seq_id ASC LIMIT ?`（默认 `limit = 5_000`），并对每行 `payload_json` 做 `length(payload_json) <= maxPayloadBytes`（默认 `1 MiB`）过滤；超限时返回 `{ truncated: true }` 并在响应置 `truncated: true`。
> 2. **先裁剪后脱敏**（顺序不可颠倒）：对聚合出的 `rawOutput` 先按 §3.2.2(3) 的 UTF-8 换行边界算法取「头 `384 KiB` + `\n… [已截断中间输出] …\n` + 尾 `128 KiB`」（合计 ≤ `512 KiB`），**再**对该 ≤ 512 KiB 结果调用 `redactSecrets(raw, { secrets, maxLength: Number.MAX_SAFE_INTEGER })`。
>    - 安全性论证：被裁掉的中间段不会进入响应，故无需脱敏；头/尾切口处的半截密钥仍由 `BEARER_REGEX` / `SECRET_KEY_VALUE_REGEX` / `LONG_HEX_REGEX` 覆盖（`log-redaction.ts` L24/L31/L45 均为前缀或形状匹配，不依赖完整 token）。
>    - 性能论证：正则工作量从 O(原始体积) 降到 O(512 KiB) 常数。
> 3. 保留 §5.2(5) 的「`> 4096` 字符输出不发生 `4096` 截断且无尾部伪 `…`」断言。」

---

#### **P1-R3-11 · `FileWorkbenchViewer.tsx` 的 `err.message.startsWith('TARGET_NOT_FOUND:')` 在 Tauri IPC 下会抛 `TypeError`（`invoke` 以字符串而非 `Error` 拒绝）**

**源码证据**

- `packages/desktop/src-tauri/src/commands.rs` **L45**：`pub fn open_external_editor(...) -> Result<(), String>`（错误为 `String`）
- `packages/desktop/src-tauri/src/commands.rs` **L53-L57**：`Err(format!("Failed to resolve target path '{}': {}", ...))` / `Err(format!("Target path does not exist: {}", ...))`
- `packages/web/src/client/lib/desktop-bridge.ts` **L127-L129**：`await internals.invoke('open_external_editor', { editor, targetPath, line?, column? })` —— Tauri v2 对 `Result<(), String>` 命令以**原始字符串**拒绝 Promise
- `packages/web/src/client/components/workbench/FileWorkbenchViewer.tsx` **L310-L317**：
  ```ts
  } catch (err) {
    onNotify('warning', '唤起编辑器失败',
      err instanceof Error ? err.message : '请确认对应编辑器已安装并在 PATH 中。');
  }
  ```

**失败机制**

规范 §3.6.3(2) 规定「`FileWorkbenchViewer.tsx`（L311-L317）捕获 `err.message.startsWith('TARGET_NOT_FOUND:')` 时展示友好提示」。但 `err` 是 `string`（非 `Error`），`err.message` 为 `undefined` → `undefined.startsWith(...)` 抛 `TypeError`，且该 `TypeError` 发生在 `catch` 块内部 → 变成 **unhandled promise rejection**，`onNotify` 永远不会被调用，用户看不到任何提示。

**最小修正补丁**

§3.6.3(2) 改为：

> 「`FileWorkbenchViewer.tsx` **L310-L317** 的 catch 必须先归一化错误形态（Tauri v2 对 `Result<(), String>` 命令以**原始字符串**拒绝 Promise，`err instanceof Error` 为 `false`）：
> ```ts
> } catch (err) {
>   const msg = typeof err === 'string' ? err
>     : err instanceof Error ? err.message
>     : String(err);
>   if (msg.startsWith('TARGET_NOT_FOUND:')) {
>     onNotify('warning', '目标文件不存在', '目标文件不存在或已被移动，请刷新工作台后重试。');
>   } else {
>     onNotify('warning', '唤起编辑器失败', msg.length > 0 ? msg : '请确认对应编辑器已安装并在 PATH 中。');
>   }
> }
> ```
> 并在 §5.1 的 `commands.rs` / `FileWorkbenchViewer.tsx` 断言中新增：「`openExternalEditor` 以字符串 `'TARGET_NOT_FOUND: …'` 拒绝时，UI 展示『目标文件不存在』提示且不产生 unhandled rejection」。」

---

### 🟡 P2（优化建议）— 12 项

| # | 问题 | 精确证据 | 最小修正 |
| :--- | :--- | :--- | :--- |
| **P2-R3-1** | Unicode / 括号路径经 react-markdown 百分号编码后未解码即交给 `parseFileTarget` | 实测 `docs/设计方案.md#L12` → `urlTransform` 收到 `docs/%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md#L12`；`path-linkifier.ts` L78 `parseFileTarget` 不解码 | 已并入 **P0-R3-1** 补丁：`codexMarkdownUrlTransform` 返回 `safeDecode(trimmed)` |
| **P2-R3-2** | §3.6.1(1) 安全补强第 3 条的「修复」前提失真 | `workspace-file-service.ts` **L585-L594** `collectExternalProvenanceSet` 已用 `path.resolve(effectiveRoot, clean)`；`resolveCanonicalPath` **L208-L229** 永不抛错（catch 后向上回溯） | 把「修复 `collectExternalProvenanceSet` L582-L597」改为「**显式化**既有 `realRoot` 基准解析与 `ENOENT`/`ENOTDIR` `continue` 语义，并新增『先剔除落在 `realRoot` 内的路径』优化」 |
| **P2-R3-3** | `not_persisted` 的 `errorMessage` 在渲染结构中不可达 | `CenterEditorialStream.tsx` **L1210-L1226**：`stream.text.length > 0 ? <MarkdownView/> : stream.status === 'failed' ? <p>{errorMessage}</p> : <skeleton/>` —— 文本非空时只渲染正文，不渲染错误 | §3.2.3(3) 补：「`status === 'failed' && failureReason === 'not_persisted'` 时，必须在 `.turn-body` **上方**额外渲染 `.stream-settle-warning` 横幅显示 `errorMessage`（现有 L1210-L1226 三元结构仅在 `text` 为空时显示错误）」 |
| **P2-R3-4** | `reset()` 未清理模块级定时器注册表 | `chat-store.ts` **L1136** `reset() { set(toInitialChatSnapshot()); }`；`m4-challenger-web.test.tsx` L178 每个用例前调用 `reset()` | 已并入 **P1-R3-5** 补丁：`reset()` 必须 `clearPendingPersistTimer` 清空 `pendingPersistTimersByRunId` |
| **P2-R3-5** | `chat-store.ts` 系列行号仍有 1–8 行偏差 | 实际：`tool_call_started` L962-L1029（规范 L962-L1030）、`tool_call_updated` **L1030-L1041**（规范 L1031-L1043）、`tool_call_finished` **L1042-L1054**（规范 L1044-L1057）、`isSubtaskStream` **L1094-L1097**（规范 L1102-L1105）、`turn_started` activeRunIds **L1103-L1110**（规范 L1109-L1115）、`liveStreamsByRunId` 写回 **L1127-L1132**（规范 L1130-L1133）、`turn_completed` **L1079-L1082** | §3.2.3(1)(3) 与 §1(3) 统一改为实际行号 |
| **P2-R3-6** | `LanguageFamily` 是未导出的 11 成员封闭联合，扩到 15 语言需同时加宽类型；`MAX_HIGHLIGHT_LINE_LENGTH` 未导出 | `syntax-highlight.ts` **L3** `SyntaxTokenKind`（8 成员，已导出）、**L10** `const MAX_HIGHLIGHT_LINE_LENGTH = 1_000`（**未导出**）、**L11** `export const MAX_HIGHLIGHT_TOTAL_LINES = 5_000`、**L12-L23** `type LanguageFamily`（**未导出**，11 成员：`ts/rust/python/json/shell/css/html/sql/yaml/markdown/plain`）、**L94** `KEYWORDS_BY_LANG: Readonly<Record<LanguageFamily, …>>` | §3.4.1(1) 补：「`LanguageFamily`（L12-L23）需加宽为含 `go` / `ini` / `diff` / `powershell` / `javascript` / `xml` 的 15 成员联合，并同步补齐 `KEYWORDS_BY_LANG`（L94）全部键（`Record<LanguageFamily, …>` 为穷尽类型，缺键即编译失败）；`MAX_HIGHLIGHT_LINE_LENGTH`（L10）建议一并 `export` 以便 `file-workbench.test.tsx` L219-L223 直接断言」 |
| **P2-R3-7** | `totalBytes` 与既有 `sizeBytes` 语义重复 | `v4-files.ts` **L106** `sizeBytes: NonNegativeSafeIntSchema`；`workspace-file-service.ts` **L1040** `const sizeBytes = stat.size`（已是完整文件大小） | §3.6.1(1) 删除 `totalBytes`，仅保留 `totalLines`；或明确 `totalBytes` = 截断前原始字节数、`sizeBytes` = 响应内字节数（并同步改 `getFileContent` L1064/L1072） |
| **P2-R3-8** | `FileContentDirectoryResponseSchema` 未扩展 `sourceRoot` / `degraded` | `v4-files.ts` **L91-L96** `FileContentDirectoryResponseSchema { kind, relativePath, resolvedPath, isExternal }` | §3.6.1(1) 补：「`degraded` / `sourceRoot` 对目录目标同样有意义（工作树已清理 → 展示主仓库目录），需同步加入 `FileContentDirectoryResponseSchema`（L91-L96）」 |
| **P2-R3-9** | `MAX_TOOL_INPUT_EVENT_BYTES` 定义位置未指定，但 `claude-stream-parser.ts` 与 `driver-run-service.ts` 两处都需要 | 规范 §3.2.2(1) 要求在 parser 内裁剪 + §3.2.2(1) 又要求在 `driver-run-service.ts` L1247/L1249 前裁剪；§4 两文件均列为修改 | §3.2.2(1) 明确：「`MAX_TOOL_INPUT_EVENT_BYTES` 与投影函数 `projectToolInputForEvent()` 定义在 `packages/daemon/src/drivers/core/tool-categorizer.ts`（与 `extractToolTargets` L291 同模块，避免 `drivers → server` 反向依赖），由 `claude-stream-parser.ts` 与 `driver-run-service.ts` 共同导入」 |
| **P2-R3-10** | `setQuickOpenPopoverOpen` 只存在于 `workbench-store`，§3.6.2(2) 在 `activeChannel === undefined` 分支的写法有歧义 | `workbench-store.ts` **L93 / L600**（唯一实现）；`App.tsx` **L407-L412** 该分支当前不访问 `useWorkbenchStore` | §3.6.2(2) 明确写为 `useWorkbenchStore.getState().setQuickOpenPopoverOpen(false)`，并要求该 effect 的依赖数组补入 `setSplitActivePane`（`App.tsx` L435-L442 当前未含） |
| **P2-R3-11** | ADS `:` 拦截规则对「工作区内绝对路径 + Windows 盘符」存在覆盖缺口 | 规范 §3.6.1(1)：「对工作区内相对路径拒绝…任何包含 `:` 的路径段；对外部绝对路径拒绝除盘符位（`^[A-Za-z]:`）以外的任何 `:`」——**工作区内绝对路径两者都不适用**；`v4-file-routes.test.ts` **L115-L127** 正是「工作区内绝对路径 → 200 `isExternal:false`」 | §3.6.1(1) 补：「统一规则：先对原始输入做 `^[A-Za-z]:` 盘符位豁免（仅首个 `:`），其后任何路径段含 `:` 一律 `400 INVALID_PATH`；**校验必须在 `resolveTargetFile` 的绝对→相对折叠（L645-L658）之前完成**，以覆盖 `v4-file-routes.test.ts:115-127` 的工作区内绝对路径场景」 |
| **P2-R3-12** | 关联文档对「唯一品牌强调色」措辞不一致 | `prototype/DESIGN.md` **L33** 仍写 `**Single disciplined brand accent (Architectural Cobalt)**`；`V4-MASTER-PLAN.md` **L16** 已改为「品牌强调色 Architectural Cobalt（…）**与** Codex 文件链接蓝（…）」 | 把 `prototype/DESIGN.md` L33 改为「主品牌强调色（Architectural Cobalt）；文件引用蓝 `--link-file` 为语义专用色，不参与品牌强调」，与 `V4-MASTER-PLAN.md` L16 对齐 |

---

## 五、仓库红线核验

| 红线 | 结论 | 依据 |
| :--- | :--- | :--- |
| 零原生 `.node` 模块 | ✅ | `grep -rn "\.node\b" packages/*/package.json` → 0 命中；拟引入的 `react-markdown` / `remark-gfm` / `lowlight` 均为纯 JS ESM（`lowlight` 依赖 `highlight.js`，同为纯 JS）。**已实测** `react-markdown@10.1.0` + `remark-gfm@4` 在 Node ESM 下可正常 import 并 `renderToStaticMarkup` |
| `@agent-delegate/shared` 仅依赖 `zod` | ✅ | `packages/shared/package.json` `dependencies: { "zod": "^3.25.76" }`；`api/plans.ts` L1 与 `api/channels.ts` L1 均 `import { z } from 'zod/v4'`（同一 zod 3.25+ 的 v4 子路径，互操作无冲突）；`api/plans.ts` **不**导入 `api/channels.js`（无循环），新增的 `channels.ts → plans.ts` 为单向边 |
| 禁 `-webkit-font-smoothing: antialiased` | ✅ | 全仓仅出现在 `left-center.test.tsx` L1922/L1936/L1937（门禁断言）与 `prototype/DESIGN.md` L53（禁令文本）；`workbench.css` / `tokens.css` 零命中。规范 §3.1.2 明文禁止 |
| 零 `< 13px` 字号 | ✅ | 规范全文 `grep -nE "font-size:\s*(1[0-2]\|[0-9])px\|fontSize:\s*['\"]?(1[0-2]\|[0-9])px"` → 0 命中；§3.1.2 强制行内代码用 `var(--fs-code)` = `13px`；`m3-diff-worktree.test.tsx` L743-L757 静态扫描 8 个 TSX + 2 个 CSS，规范 §5.1 已要求把 `TurnThinkingHeader.tsx` / `TurnToolGroup.tsx` 加入扫描列表 |
| 零 Emoji 图标 | ✅（含受控例外） | 规范正文 L110 明文「DOM 文本中严禁使用 `🔧`、`⛭` 等 Emoji 字符」；`⛭` / `✓` / `✕` 仅出现在 **Q6 锁定原文**（L44）与禁令文本（L110）。§2 注记已声明「§3.3 全量采用 `lucide-react` 矢量图标…统一以第 3 节修订后的技术规范为准」，冲突已显式解决 |
| 零「沙箱」文案 | ✅ | 规范中 `沙箱` 仅出现在 L66 与 L546 的**禁令语句**（「严禁出现“沙箱”字样」） |

---

## 六、准予实施的前置条件

完成以下 **12 项最小补丁**后，本规范即达 `APPROVED_FOR_IMPLEMENTATION`：

| 优先级 | 编号 | 补丁位置 |
| :--- | :--- | :--- |
| 🔴 | P0-R3-1 | §3.4.1(2) 新增 `urlTransform` 输入预处理（原始值 + `decodeURIComponent` 双路判定）；§3.5.2(1) 补「不得二次解码」；§5.1 `left-center.test.tsx` 行改「需新增解码契约后直通」 |
| 🟠 | P1-R3-1 | §3.6.1(1) Query 扩展补 `/files/raw`（`v4-file-routes.ts` L177 / L180） |
| 🟠 | P1-R3-2 | §5.1 `commands.rs` 行改「需同步改写 L62 / L366 / L372 三处 `build_editor_args` 调用」 |
| 🟠 | P1-R3-3 | §3.2.3(3) 补 `CenterEditorialStream.tsx` L1174-L1193 三态头栏 |
| 🟠 | P1-R3-4 | §3.2.2(5) 补 `delta-envelope.ts` L667 / `dag-orchestrator.ts` L2864 传 `{ fields: 'content_only' }` |
| 🟠 | P1-R3-5 | §3.2.3(3) + §4 声明 `pruneTerminalStreams` 与 `case 'subtask_run.finished'` 为**新增**；`reset()` 清定时器 |
| 🟠 | P1-R3-6 | §3.6.1(1) 安全补强第 2 条补「段遍历 `ENOENT`/`ENOTDIR` → `break`」；错误码表首行拆分 |
| 🟠 | P1-R3-7 | §3.6.1(1) 错误码表 `NOT_A_REGULAR_FILE` 改为 `statSync` 前置守卫（`getFileContent` L1000，早于 L1042 / L1046） |
| 🟠 | P1-R3-8 | §3.2.2(4) 改为「助手下沉到 `turn-timeline.ts`」+ `DeltaEnvelopeRunnerOptions` 新增 `getLastTurnChangedFiles` |
| 🟠 | P1-R3-9 | §5.1 两行改为「必须收窄 `getByText` 到 `.turn-body` 作用域」（禁用 `{exact:true}`） |
| 🟠 | P1-R3-10 | §3.6.1(2) 新增「资源上界契约」：`listByRunId` 带 `limit` / `maxPayloadBytes`；**先裁剪后脱敏** |
| 🟠 | P1-R3-11 | §3.6.3(2) catch 改为 `typeof err === 'string'` 优先归一化 |

P2 的 12 项为优化建议，不阻断实施。

---

## 七、复审方法与可复现命令

```bash
# ① 死状态与既有模块复用
grep -rn "rightTab" packages/web/src --include=*.ts --include=*.tsx | grep -v test
grep -n "getChannelState\|openFileTab\|setTabMode\|setChannelOpen" packages/web/src/client/stores/workbench-store.ts

# ② 四态机与渲染层
sed -n '270,313p'  packages/web/src/client/components/stream/CenterEditorialStream.tsx   # useMemo 过滤
sed -n '1174,1193p' packages/web/src/client/components/stream/CenterEditorialStream.tsx  # 卡片头栏（P1-R3-3）
sed -n '1210,1226p' packages/web/src/client/components/stream/CenterEditorialStream.tsx  # failed 分支（P2-R3-3）
grep -rn "pruneTerminalStreams" packages/web/src ; grep -n "subtask_run" packages/web/src/client/stores/chat-store.ts

# ③ content_only 死代码（P1-R3-4）
grep -n "listAfterId" packages/daemon/src/group/delta-envelope.ts packages/daemon/src/planner/dag-orchestrator.ts packages/daemon/src/group/group-service.ts

# ④ /files/raw 接线缺口（P1-R3-1）
sed -n '141,207p' packages/daemon/src/server/v4-file-routes.ts

# ⑤ 段遍历 ENOENT 语义（P1-R3-6）与 FIFO 阻塞（P1-R3-7）
sed -n '192,232p' packages/daemon/src/planner/diff-revert-service.ts
sed -n '1000,1046p' packages/daemon/src/services/workspace-file-service.ts

# ⑥ 循环依赖（P1-R3-8）
sed -n '62,70p' packages/daemon/src/planner/dag-orchestrator.ts
sed -n '655,661p' packages/daemon/src/group/delta-envelope.ts
grep -n "extractWorkTraceSteps\|extractFallbackChangedFilesFromEvents" packages/daemon/src/planner/dag-orchestrator.ts

# ⑦ Rust 签名破坏（P1-R3-2）
grep -n "build_editor_args" packages/desktop/src-tauri/src/commands.rs

# ⑧ Tauri 错误形态（P1-R3-11）
sed -n '40,64p' packages/desktop/src-tauri/src/commands.rs
sed -n '310,317p' packages/web/src/client/components/workbench/FileWorkbenchViewer.tsx

# ⑨ E2E 严格模式（P1-R3-9）
sed -n '1000,1016p' packages/daemon/test-harness/fake-codex
sed -n '367,370p' tests/e2e-wave2/file-workbench-e2e.mjs

# ⑩ urlTransform 百分号编码（P0-R3-1，实测）
mkdir -p /tmp/rmtest && cd /tmp/rmtest && echo '{"name":"t","private":true,"type":"module"}' > package.json
npm i --no-audit --no-fund react-markdown@10 remark-gfm@4 react@19 react-dom@19
node -e "
import('react-markdown').then(async ({default:M})=>{
 const React=await import('react'); const {renderToStaticMarkup}=await import('react-dom/server');
 const seen=[]; const md='[redirect](/\\\\\\\\evil.com)';
 renderToStaticMarkup(React.createElement(M,{urlTransform:(u)=>{seen.push(u);return '';}},md));
 console.log('urlTransform sees:',JSON.stringify(seen));
});"
# 期望输出：urlTransform sees: ["/%5Cevil.com"]  ← 证明规范规则 1 失效
```

**核验环境**：`D:/project/agent-delegate`，基线 `d30cb77`，工作区源码零改动；`react-markdown` 实测在隔离目录 `/tmp/rmtest` 完成，未写入本仓库。
