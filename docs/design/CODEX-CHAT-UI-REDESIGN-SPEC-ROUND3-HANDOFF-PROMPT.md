# 交接提示词：修订 CODEX-CHAT-UI-REDESIGN-SPEC（Round 3 终审反馈）

> **用法**：将下方「提示词正文」整段复制给方案设计 agent（需具备本仓库读写权限）。
> 终审报告全文见 [`CODEX-CHAT-UI-REDESIGN-SPEC-ROUND3-AUDIT.md`](./CODEX-CHAT-UI-REDESIGN-SPEC-ROUND3-AUDIT.md)。
> 上一轮交接单见 [`CODEX-CHAT-UI-REDESIGN-SPEC-ROUND2-AUDIT.md`](./CODEX-CHAT-UI-REDESIGN-SPEC-ROUND2-AUDIT.md)。

---

## 提示词正文（复制以下全部内容）

```markdown
你提交的 `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`（状态 `Revised after Audit (Round 2)`，661 行）
已完成第 3 轮只读终审，结论为 **CHANGES_REQUESTED**。

完整证据、失败机制与逐条最小修正补丁见：

  docs/design/CODEX-CHAT-UI-REDESIGN-SPEC-ROUND3-AUDIT.md

请**先完整读完该报告**，再按下述要求修订规范。

## 先说结论：你的方案方向已经对了

Round 2 的 30 项复审问题，你已 **27 项完全闭环、0 项未闭环**；§5 验收清单 13 项中 9 项完全满足；
Q1–Q12 表格**逐字节未改**（终审已用 `diff` 核实）。仓库 6 条红线全部通过。

架构方向——复用既有 `WorkspaceFileService`、消除并行安全模型、四态终态机、64 KiB 事件预算、
`cmd.exe` 单一外层引号 `raw_arg` 策略——**全部正确，不要推翻重来**。

剩余的 **1 项 P0 + 11 项 P1** 都是「实施细节契约不完整或与真实依赖行为不符」，
属于实施前必须补齐的补丁。请**只做增量补丁，不要重构已闭环的章节**。

## 硬性约束

1. **不得推翻第 2 节 Q1–Q12**。这 12 项是用户已锁定的产品决策。终审已核实表格逐字节未改，请保持。
2. **只改文档，不改代码**。不得触碰 `packages/**`、`tests/**`、`prototype/*.js|*.css|*.html`、
   `packages/desktop/src-tauri/**`。
3. **不得在 §7/§8/§9 里"挂名式"闭环**。每一条都必须落到规范正文的具体章节，
   含精确文件路径、行号、常量值、错误码、代码片段。
4. **不得删除或弱化已闭环的内容**。§7 的 `P0-4` / `P2-1` 撤回记录、§3.6.1 的 `WorkspaceFileService`
   复用、§3.6.2 的 `workbench-store` 复用、§3.6.3 的 `raw_arg` 禁令等，全部保持原样。
5. 所有新增/修改的行号引用必须与 `d30cb77` 基线源码 100% 吻合；不确定就 `grep -n` / `sed -n` 复核，
   不要凭记忆写。终审报告已给出全部实际行号，可直接采用。
6. 报告中标记为 **P2** 的 12 项是优化建议，**不阻断实施**；请一并采纳但不要因此扩大改动面。

---

## 一、必须先修的 P0（唯一阻断项）

### P0-R3-1 · `react-markdown@10` 在调用 `urlTransform` 前已对 URL 做百分号编码，你的 `/\` 与 `\\` 前缀拦截完全失效

**这是终审实测可复现的结论，不是推测。** 在隔离目录安装 `react-markdown@10.1.0` + `remark-gfm@4` +
`react@19` 后，用 `urlTransform` 探针测得：

| Markdown 源 `href` | `urlTransform` 实际收到 | 你的规则 1 是否命中 |
| :--- | :--- | :--- |
| `/\evil.com` | **`/%5Cevil.com`** | ❌ `startsWith('/\\')` 不匹配 |
| `\\evil.com` | **`%5Cevil.com`** | ❌ `startsWith('\\')` 不匹配 |
| `//evil.com/a.ts` | `//evil.com/a.ts` | ✅ |
| `javascript:alert(1)` | `javascript:alert(1)` | ✅（规则 2） |
| `data:text/html,<script>:1` | `data:text/html,%3Cscript%3E:1` | ✅（`data:` 前缀仍匹配） |
| `docs/设计方案.md#L12` | **`docs/%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md#L12`** | — |

**为什么你的规则 4 兜底也救不回来**：`isSafeMarkdownHref('/%5Cevil.com')` 走
`MarkdownView.tsx` **L49** 的 `startsWith('/')` 分支 → **返回 `true`（判定安全）**。

**实际后果**：`[redirect](/\evil.com)` 渲染为 `<a href="/%5Cevil.com">redirect</a>`，
而 `left-center.test.tsx` 断言：
- **L435** `assert.doesNotMatch(html, /evil\.com/)` → FAIL
- **L437** `assert.match(html, /<span>redirect<\/span>/)` → FAIL

而你的 §5.1 对该文件写的是「**零破坏直通**」。现状（手写解析器）之所以通过，是因为它把原始
`/\evil.com` 交给 `isSafeMarkdownHref`，`startsWith('/\\')` 命中 → `false` → 渲染 `<span>`。
**回归完全由 react-markdown 迁移引入。**

**次生问题**：`docs/设计方案.md#L12` 编码后交给 `parseFileTarget`（`path-linkifier.ts` L78，不解码）
→ daemon `resolveTargetFile` 必然 `404 FILE_NOT_FOUND`，与你 §5.2(4)「中文路径渲染为蓝色可点击引用」矛盾。

**必须落地的修正**：在 §3.4.1(2) 之前新增「**`urlTransform` 输入预处理（实测约束）**」条目，
并把规则 1/3/4 改写为：

```ts
function safeDecode(raw: string): string { try { return decodeURIComponent(raw); } catch { return raw; } }

export function codexMarkdownUrlTransform(rawHref: string): string {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) return '';
  // react-markdown@10 已对 href 做百分号编码，必须在「原始值」与「解码值」上各判一次
  for (const c of [trimmed, safeDecode(trimmed)]) {
    if (/[\x00-\x20]/.test(c)) return '';
    if (c.startsWith('//') || c.startsWith('/\\') || c.startsWith('\\')) return '';
    if (/^(?:javascript|vbscript|data|blob):/i.test(c.replace(/\s+/g, ''))) return '';
  }
  // 规则 3：合法本地路径一律以「解码值」返回，供自定义 a 组件交给 parseFileTarget
  return safeDecode(trimmed);
}
```

并在 §3.5.2(1) 补一句：「自定义 `a` 组件拿到的 `href` 已是 `codexMarkdownUrlTransform` 解码后的值，
**必须直接传给 `parseFileTarget` / `resolveRelativeFilePath`，不得二次 `decodeURIComponent`**
（避免 `%2520` 类双重解码）。」

§5.1 的 `left-center.test.tsx` 行把「零破坏直通」改为「**需新增 `urlTransform` 解码契约后直通**；
L435 / L437 依赖 `urlTransform` 对 `/\evil.com` 返回 `""`」。

> **顺便确认两件已实测通过的事，不要再改**：
> ① `react-markdown@10` 对原始 HTML 是**转义**（产出 `&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;`）
>    而非丢弃，故 `left-center.test.tsx` **L439** 可安全通过；
> ② `remark-gfm` 下 `snake_case` / `foo__bar__baz` / `_hello_world_` / `__hello_world__` /
>    `**bold snake_case**` 共 **12 项词边界断言全部 PASS**，§3.4.1 无需为此加任何 hack。

---

## 二、必须修的 11 项 P1（实施前必改）

按下列顺序处理，每条都已给出精确行号与最小补丁：

### P1-R3-1 · `/files/raw` 查询参数接线缺口
`GetWorkspaceFileContentQuerySchema`（`v4-files.ts` L82-L86）被 `/files/content`（`v4-file-routes.ts`
L141-L164）与 `/files/raw`（L167-L207）**两条路由共用**。你只写了 L146/L149。
→ 必须在 §3.6.1(1) 补：`/files/raw` 的 `ensureUniqueQueryParams`（**L177**）与 `rawQuery` 装配循环（**L180**）
同样扩为 `['channelId','path','subtaskId','runId']`；并声明 `getRawImageFile` 与 `getFileContent`
共用同一 `resolveEffectiveRoot` 扩展。
**后果**：子任务工作树内的图片会静默渲染主仓库版本（`img.md-workspace-img`），
且 `subtaskId=a&subtaskId=b` 不再被严格单值校验拒绝。

### P1-R3-2 · `build_editor_args` 4→5 参直接编译失败
`commands.rs` 现签名 4 参（**L142-L147**）；既有单测调用 **L366**、**L372** 与生产调用 **L62** 均为 4 参。
你 §3.6.3(3) 要求扩为 5 参，但 §5.1 却写「既有 L328-L395 断言原样通过」——**自相矛盾**。
→ §5.1 该行改为「**需同步改写 3 处调用**」：L62 加 `exe_stem`；L366/L372 加 `"code"` 首参；
其余 `validate_safe_cmd_arg` / `build_windows_cmd_raw_args` 断言原样通过；
新增 `build_editor_args("agy", r"D:\x\a.ts", true, Some(42), None) == vec![r"D:\x\a.ts"]`。

### P1-R3-3 · `completed_pending_persist` 在实时流卡片头栏误显「生成中」+ 脉冲
`CenterEditorialStream.tsx` **L1179** `status-dot--err : status-dot--run status-dot--pulse`、
**L1183** `'执行失败' : '生成中'` 只二分 `failed`。你只改了 L280-L314。
→ §3.2.3(3) 追加三态头栏：`failed → '执行失败'`、`completed_pending_persist → '正在保存' + status-dot--idle`、
`running → '生成中' + pulse`，并新增 `data-stream-phase` 属性供 §5.2(3) 断言。
**注意**：L1198 的 `isRunning={stream.status === 'running'}` 保持不变（工具组在等待落库期间按完成态收起）。

### P1-R3-4 · `fields: 'content_only'` 无任何调用点（死代码）
`listAfterId` 全部 3 参调用：`delta-envelope.ts` **L667**、`dag-orchestrator.ts` **L2864**、
`group-service.ts` L962-L966（REST 路径，须保持 `full`）。
→ §3.2.2(5) 补第 4 条：`delta-envelope.ts` L667 与 `dag-orchestrator.ts` L2864 改为
`listAfterId(channelId, cursor, 500, { fields: 'content_only' })`。
**已核实零风险**：两处 `loadMessagesAfter` 的全部下游只使用 `id` / `senderType` / `senderAgentId` / `content`。
**后果**：不改则 Round 1 `P1-6` 的性能目标完全落空（提示词装配仍为每条历史消息反序列化 8 KiB × N）。

### P1-R3-5 · `pruneTerminalStreams` 与 `subtask_run.finished` 处理器均不存在
`grep -rn "pruneTerminalStreams" packages/web/src` **零命中**；`chat-store.ts` switch 只有 L875
`subtask_run.output`，**无 `subtask_run.finished`**（事件在 `domain-events.ts` L239/L392/L509 已存在）；
`liveStreamsByRunId` **全仓无删除路径**（L1130-L1132 只写、L476-L500 / L542-L562 只改 status）。
→ §3.2.3(3) + §4 必须声明二者为**新增**，并给出实现：
`pruneTerminalStreams(channelId?)` 判定 `status === 'completed' || status === 'failed'`
（**严格排除 `completed_pending_persist` 且不得 `clearPendingPersistTimer`**）；
新增 `case 'subtask_run.finished':` 在 `payload.subtaskId` 匹配时调用它；
`reset()`（**L1136**）必须同步清空 `pendingPersistTimersByRunId`（避免跨测试定时器泄漏，
`m4-challenger-web.test.tsx` L178 每个用例前都调 `reset()`）。
**后果**：子任务流豁免后停在 `completed`，唯一回收路径两端都不存在 → 永久驻留，长会话内存单调增长。

### P1-R3-6 · 段遍历 `lstatSync` 的 `ENOENT` 映射 404 会打破「已删文件 200」契约
你的错误码表把 `lstatSync` ENOENT → 404，但你引用的范式 `diff-revert-service.ts` **L217-L230**
实际是 `ENOENT → break`（不抛错）；`workspace-file-service.ts` **L1000-L1026** 已在 `statSync` 层
正确分流。`v4-file-routes.test.ts` **L199-L210** 断言 `to-delete.txt` 返回 `200 + isDeleted:true`。
→ §3.6.1(1) 安全补强第 2 条补「**`lstatSync` 抛 `ENOENT` 或 `ENOTDIR` 必须 `break` 终止遍历
（不抛错、不映射 404）**」；错误码表首行拆成两行：
「段遍历 `lstatSync` ENOENT/ENOTDIR → 不映射错误，`break` 继续」与
「解析后 `statSync`（L1000）/ `openSync` ENOENT → 404（特例 `gitStatus === 'deleted'` 时 200）」。
**关键**：你表里的「特例 200」无法自洽——判定它所需的 `gitStatus` 正是被 404 提前短路的信息。

### P1-R3-7 · `NOT_A_REGULAR_FILE` 判定放在 `openSync` 之后会冻结 daemon
`workspace-file-service.ts` **L1031-L1038** 只挡目录、**L1042** `computeFileSha256`、
**L1046** `fs.openSync(path, 'r')`。你的表写 `fstatSync(fd).isFile() === false`（在 open 之后）。
→ 改为「**`statSync`（L1000，复用 `stat` 变量）判定 `!isFile() && !isDirectory()` → `400 NOT_A_REGULAR_FILE`，
必须在 `computeFileSha256`（L1042）与 `openSync`（L1046）之前**」；`getRawImageFile` 同加前置守卫。
**后果**：`openSync(fifo, 'r')` 阻塞至写端出现 → 单线程 Node 冻结整个事件循环（HTTP/WS/定时器全停）。

### P1-R3-8 · `delta-envelope` 复用 `dag-orchestrator` 助手会造成双向循环依赖
`dag-orchestrator.ts` **L62-L70** 已正向导入 `delta-envelope.js`；`extractWorkTraceSteps`（**L117**）已导出，
但 `extractFallbackChangedFilesFromEvents`（**L190**）**未导出**；`getLastTurnChangedFiles`
是 `DagOrchestrator` 的实例 option（**L270/L507/L558/L569**），而 `DeltaEnvelopeRunnerOptions`
（`delta-envelope.ts` **L655-L661**）只有 5 个字段，**无该注入点**。
→ §3.2.2(4) 改为「**助手必须下沉到 `packages/daemon/src/planner/turn-timeline.ts`（你已新增该文件）**」：
① 把 `extractWorkTraceSteps`（L117-L188）与 `extractFallbackChangedFilesFromEvents`（L190+）整体迁移并 `export`；
② `dag-orchestrator.ts` 与 `delta-envelope.ts` **均从 `turn-timeline.js` 单向导入**（严禁 `delta-envelope` 反向导入 `dag-orchestrator`）；
③ `DeltaEnvelopeRunnerOptions` 新增 `getLastTurnChangedFiles?`，在 `envelope-router` / `group-service`
的 `new DeltaEnvelopeRunner({...})` 处透传（复用 `DagOrchestrator` L558 的同一实现）；
④ 保留 `dag-orchestrator.ts` L2651 的 `workspace.kind !== 'virtual'` 守卫语义。

### P1-R3-9 · `file-workbench-e2e.mjs` L369 被误标「零破坏直通」
`fake-codex` **L1004** 工具输出 `aggregatedOutput: \`Wrote ${relPath}\n\`` 与 **L1013** 助手正文
`\`Wrote ${relPath} (${bytes} bytes).\`` **双源**都含 `Wrote docs/GUIDE.md`。
`file-workbench-e2e.mjs` **L369** 与 `browser-smoke.mjs` **L297/L356** 同型 `getByText('Wrote …')`。
现状靠 `details.work-trace` 默认折叠（`m2-stream-settings.test.tsx` L470）才只 1 匹配。
→ §5.1 两行统一改为「**必须收窄 `getByText` 作用域（唯一有效修复）**」：
三处改为 `…locator('.turn-body').getByText('Wrote …')`；**禁用 `{ exact: true }`**
（正文带 ` (N bytes).` 后缀会永不命中）；补充断言展开 Shell 卡片可见 `$ <command>` 与 `成功`。
**注意**：你提出的「`TurnToolGroup` 收起态卸载子面板 DOM」**不能**消除运行期双匹配——
Q6 要求执行中保持展开。§5.1 里 `browser-smoke.mjs` 行给的「或同步校验展开 Shell 卡片」选项同样不解决双匹配，请删掉该「或」。

### P1-R3-10 · 完整输出端点资源无上界
`log-redaction.ts` **L73-L95** 有 5 趟正则（`LONG_BASE64URL_REGEX` L52 含逐匹配 `isOpaqueBase64url`）；
你要求**先脱敏后截断**；`listByRunId(runId, eventTypes?)` 无 `limit`；`events_log.payload_json`
（`migrations.ts` L57-L65）无大小约束；`outputDelta`（`canonical-agent-event.ts` L76）无 `max`。
→ §3.6.1(2) 新增「**资源上界契约**」：
① `listByRunId(runId, eventTypes, options?: { limit?: number; maxPayloadBytes?: number })`，
SQL 加 `ORDER BY seq_id ASC LIMIT ?`（默认 5000）+ `length(payload_json) <= ?`（默认 1 MiB），超限置 `truncated: true`；
② **先裁剪后脱敏**（顺序不可颠倒）：先按 UTF-8 换行边界取「头 384 KiB + `\n… [已截断中间输出] …\n` + 尾 128 KiB」
（合计 ≤ 512 KiB），**再**对该 ≤ 512 KiB 结果调 `redactSecrets(raw, { secrets, maxLength: Number.MAX_SAFE_INTEGER })`；
③ 安全性论证：被裁中间段不进响应故无需脱敏，切口半截密钥仍由 `BEARER_REGEX` L24 /
`SECRET_KEY_VALUE_REGEX` L31 / `LONG_HEX_REGEX` L45 的前缀/形状匹配覆盖；
④ 保留 §5.2(5) 的「`> 4096` 字符不发生 4096 截断且无尾部伪 `…`」断言。
**后果**：50 MB 工具输出会让单线程 daemon 阻塞数百 ms 至数秒。

### P1-R3-11 · `err.message.startsWith('TARGET_NOT_FOUND:')` 会抛 `TypeError`
`commands.rs` **L45** `-> Result<(), String>`；Tauri v2 以**原始字符串**拒绝 Promise；
`FileWorkbenchViewer.tsx` **L310-L317** `err instanceof Error ? err.message : '…'`。
→ §3.6.3(2) 的 catch 改为先归一化：
```ts
const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
if (msg.startsWith('TARGET_NOT_FOUND:')) { onNotify('warning', '目标文件不存在', '…'); }
else { onNotify('warning', '唤起编辑器失败', msg.length > 0 ? msg : '请确认对应编辑器已安装并在 PATH 中。'); }
```
**后果**：`err.message` 为 `undefined` → `undefined.startsWith(...)` 抛 `TypeError`，
且发生在 `catch` 块内 → unhandled rejection，`onNotify` 永不调用。

---

## 三、顺手采纳的 12 项 P2（不阻断实施）

报告 §4 的 P2 表已逐条给出证据与最小修正，请一并采纳但**不要因此扩大改动面**。要点：

- **P2-R3-2**：§3.6.1(1) 第 3 条的「修复 `collectExternalProvenanceSet` L582-L597」前提失真——
  `workspace-file-service.ts` **L585-L594** 已用 `path.resolve(effectiveRoot, clean)`，
  `resolveCanonicalPath` **L208-L229** 永不抛错。改为「**显式化**既有语义 + 新增『先剔除落在 `realRoot` 内路径』优化」。
- **P2-R3-3**：`not_persisted` 的 `errorMessage` 在 `CenterEditorialStream.tsx` **L1210-L1226** 的三元结构中不可达
  （`text.length > 0` 时只渲染正文）。补「`failed && failureReason === 'not_persisted'` 时在 `.turn-body` **上方**
  额外渲染 `.stream-settle-warning` 横幅」。
- **P2-R3-5**：`chat-store.ts` 行号仍有 1–8 行偏差，请统一改为实际值：
  `tool_call_updated` **L1030-L1041**、`tool_call_finished` **L1042-L1054**、
  `isSubtaskStream` **L1094-L1097**、`turn_started` activeRunIds **L1103-L1110**、
  `liveStreamsByRunId` 写回 **L1127-L1132**、`turn_completed` **L1079-L1082**。
- **P2-R3-6**：`syntax-highlight.ts` 的 `LanguageFamily`（**L12-L23**，未导出）是 11 成员封闭联合，
  扩到 15 语言需同时加宽类型并补齐 `KEYWORDS_BY_LANG`（**L94**，`Record<LanguageFamily,…>` 为穷尽类型，缺键即编译失败）；
  `MAX_HIGHLIGHT_LINE_LENGTH`（**L10**）建议一并 `export`。
- **P2-R3-7**：`totalBytes` 与既有 `sizeBytes`（`v4-files.ts` **L106** / `workspace-file-service.ts` **L1040** `stat.size`）语义重复。
- **P2-R3-8**：`FileContentDirectoryResponseSchema`（`v4-files.ts` **L91-L96**）也需 `sourceRoot` / `degraded`。
- **P2-R3-9**：`MAX_TOOL_INPUT_EVENT_BYTES` 与投影函数应定义在 `packages/daemon/src/drivers/core/tool-categorizer.ts`
  （与 `extractToolTargets` L291 同模块，避免 `drivers → server` 反向依赖），供 parser 与 `driver-run-service.ts` 共用。
- **P2-R3-10**：`setQuickOpenPopoverOpen` 仅存在于 `workbench-store`（**L93/L600**）；
  §3.6.2(2) 在 `App.tsx` **L407-L412** 分支的写法要写全 `useWorkbenchStore.getState().…`，
  并把 `setSplitActivePane` 补入 **L435-L442** 的依赖数组。
- **P2-R3-11**：ADS `:` 拦截对「工作区内绝对路径 + 盘符」有覆盖缺口（`v4-file-routes.test.ts` **L115-L127**）。
  统一为「先豁免 `^[A-Za-z]:` 首个 `:`，其后任何段含 `:` → `400 INVALID_PATH`」，且**校验必须在
  `resolveTargetFile` L645-L658 的绝对→相对折叠之前完成**。
- **P2-R3-12**：`prototype/DESIGN.md` **L33** 仍写「Single disciplined brand accent」，
  与 `V4-MASTER-PLAN.md` **L16** 的「…与 Codex 文件链接蓝」不一致，请对齐措辞。
- **P2-R3-1 / P2-R3-4**：已分别并入 P0-R3-1 与 P1-R3-5 补丁。

---

## 四、交付要求

1. 直接修改 `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`；若 P2-R3-12 涉及措辞，同步改
   `prototype/DESIGN.md`（必要时 `V4-MASTER-PLAN.md` / `V4-ROADMAP.md`）。
2. 在规范文末新增一节「**§9 Round 3 终审处置记录**」，用表格逐条列出
   `P0-R3-1`、`P1-R3-1~P1-R3-11`、`P2-R3-1~P2-R3-12` 的**处置方式**
   （已采纳并改写 / 采纳但方案调整 / 附证据驳回）与**落地章节**。
   **编号沿用终审报告编号，不要重新编号。**
3. 对每条「附证据驳回」的项，必须给出可复现的 `grep -n` / `sed -n` 命令与源码片段。
4. 完成后按终审报告 §6「准予实施的前置条件」12 项逐项自检，并在回复中给出自检结果。
5. **不要**修改 §2 的 Q1–Q12 原文；**不要**触碰任何源码文件；
   **不要**删除或弱化 §7 `P0-4` / `P2-1` 的撤回记录与已闭环的复用方案。

## 五、自检命令（修订后请自行跑一遍）

```bash
# P0-R3-1：确认 urlTransform 解码契约已落地
grep -n "safeDecode\|decodeURIComponent" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R3-1：/files/raw 接线
grep -n "L177\|L180\|files/raw" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R3-2：Rust 签名改写
grep -n "L366\|L372\|build_editor_args" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R3-3：卡片头栏三态
grep -n "L1174\|L1179\|L1183\|data-stream-phase\|正在保存" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R3-4：content_only 调用点
grep -n "L667\|L2864\|content_only" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R3-5：pruneTerminalStreams 与 subtask_run.finished 声明为新增
grep -n "pruneTerminalStreams\|subtask_run.finished\|新增" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R3-6 / P1-R3-7：错误码表拆分与 statSync 前置
grep -n "break\|statSync\|NOT_A_REGULAR_FILE\|openSync" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R3-8：turn-timeline.ts 单向依赖
grep -n "turn-timeline\|getLastTurnChangedFiles\|DeltaEnvelopeRunnerOptions" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R3-9：E2E 作用域收窄
grep -n "turn-body\|exact: true\|L369\|L297\|L356" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R3-10：资源上界
grep -n "maxPayloadBytes\|先裁剪后脱敏\|LIMIT" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R3-11：Tauri 错误归一化
grep -n "typeof err === 'string'\|TARGET_NOT_FOUND" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# 红线复核（应全部 0 命中或仅出现在禁令语句中）
grep -nE "font-size:\s*(1[0-2]|[0-9])px|fontSize:\s*['\"]?(1[0-2]|[0-9])px" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -n "webkit-font-smoothing: antialiased" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -n "沙箱" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
```

请开始。
```

---

## 附：终审问题编号索引

| 编号 | 主题 | 级别 | 阻断 |
| :--- | :--- | :--- | :--- |
| **P0-R3-1** | `react-markdown@10` 预编码使 `urlTransform` 前缀拦截失效，打破 `left-center.test.tsx` L435/L437 | 🔴 | 是 |
| P1-R3-1 | `/files/raw` 未接线 `subtaskId`/`runId`（`v4-file-routes.ts` L177/L180） | 🟠 | 是 |
| P1-R3-2 | `build_editor_args` 4→5 参破坏 `commands.rs` L366/L372 | 🟠 | 是 |
| P1-R3-3 | `completed_pending_persist` 在卡片头栏误显「生成中」（`CenterEditorialStream.tsx` L1179/L1183） | 🟠 | 是 |
| P1-R3-4 | `fields: 'content_only'` 无调用点（`delta-envelope` L667 / `dag-orchestrator` L2864） | 🟠 | 是 |
| P1-R3-5 | `pruneTerminalStreams` + `subtask_run.finished` 处理器不存在 | 🟠 | 是 |
| P1-R3-6 | 段遍历 `lstatSync` ENOENT→404 破坏已删文件 200 契约 | 🟠 | 是 |
| P1-R3-7 | `NOT_A_REGULAR_FILE` 置于 `openSync` 之后致 FIFO 冻结 daemon | 🟠 | 是 |
| P1-R3-8 | `delta-envelope` ↔ `dag-orchestrator` 双向循环依赖 + 未导出函数 + 无注入点 | 🟠 | 是 |
| P1-R3-9 | `file-workbench-e2e.mjs` L369 Playwright strict mode 双匹配 | 🟠 | 是 |
| P1-R3-10 | 完整输出端点 `redactSecrets` 输入无上界 + `listByRunId` 无 `LIMIT` | 🟠 | 是 |
| P1-R3-11 | Tauri `Result<(), String>` 使 `err.message` 为 `undefined` | 🟠 | 是 |
| P2-R3-1 ~ P2-R3-12 | Unicode 解码 / 前提失真 / 错误横幅不可达 / `reset()` 清定时器 / 行号偏差 / 类型加宽 / 字段重复 / 目录响应 / 常量位置 / store 歧义 / ADS 缺口 / 文档措辞 | 🟡 | 否 |
