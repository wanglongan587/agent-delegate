# CODEX-CHAT-UI-REDESIGN-SPEC 第 4 轮只读终审报告

- **被审对象**：`docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`（状态 `Revised after Audit (Round 3)`）+ `prototype/DESIGN.md` / `docs/design/V4-MASTER-PLAN.md` / `docs/design/V4-ROADMAP.md`
- **对照基准**：`docs/design/CODEX-CHAT-UI-REDESIGN-SPEC-ROUND3-AUDIT.md`（§六 12 项前置条件 + §四 24 项残余问题）
- **源码基线**：`HEAD = d30cb77`；工作区源码与测试零改动（`git status --porcelain` 仅 4 个设计文档 `M` + 5 个 `??` 审计文档）
- **核验方法**：全部行号用 `grep -n` / `sed -n` / `awk`（含空行真实行号）逐条复核；第三方库行为在隔离目录实测（`/tmp/rmchk` 装 `react-markdown@10.1.0`+`remark-gfm@4.0.1`+`react@19.3.1`；`/tmp/lwchk` 装 `lowlight@3.3.0`），未写入本仓库。

---

## 一、终审结论

# ❌ `CHANGES_REQUESTED`

Round 3 的 **24 项（1 P0 + 11 P1 + 12 P2）全部核销通过**（含 `P2-R3-5` 附证据驳回成立、`P1-R3-1` 行号校准 100% 吻合），§2 `Q1–Q12` 逐字节未改，6 条仓库红线全部满足。

但本轮补丁**自身新引入 3 项 P1 阻断级缺陷**（2 项为真实可复现的编译/运行时失败，1 项为规范内部自相矛盾导致的静默功能回归），必须修复后方可进入代码实施：

| 编号 | 级别 | 缺陷 | 失败类别 |
| :--- | :--- | :--- | :--- |
| **P1-R4-1** | 🔴 阻断 | §3.4.1(1) 强制 `lowlight/lib/core` 导入路径在 `lowlight@3.3.0` 中**不存在且不可导入**（实测 `ERR_PACKAGE_PATH_NOT_EXPORTED`） | 编译 + 运行时 |
| **P1-R4-2** | 🔴 阻断 | §4 将新增完整工具输出端点落在 `m3-routes.ts`，但 `/api/driver-runs*` 路由族实际归属 `m5-routes.ts`，且 `M3RouteDeps` 无 `driverRunService`/`eventsLog`/`messagesRepo` | 编译 + 接线错误 |
| **P1-R4-3** | 🟠 阻断 | §3.5.2(1) 自定义 `a` 组件缺「非 http/mailto 且非本地文件」分支；`isLocalFileHref`（`path-linkifier.ts` L235）仍拒 `0x20`，与 §3.4.1(2) 只放宽 `isSafeMarkdownHref` L64/L73 自相矛盾；文内锚点（`#anchor`）与 `slugifyHeading` 标题 `id` 契约整体缺失 | 运行时静默回归 |

另有 3 项 P2（非阻断）：切口处半截密钥泄露窗口、四态机 `turn_failed` 定时器残留竞态、若干引用行号/版本锁定瑕疵。

---

## 二、Round 3 全部 24 项逐项核销表

### 2.1 P0（1 项）

| 编号 | Round 3 要求 | 规范落地位置 | 源码/实测证据 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **P0-R3-1** | §3.4.1(2) 新增 `urlTransform` 双路（原始值 + `decodeURIComponent`）判定；§3.5.2(1) 禁二次解码；§5.1 `left-center` 行改「需新增解码契约后直通」 | §3.4.1(2)（`safeDecode` + `codexMarkdownUrlTransform` 完整代码）、§3.5.2(1)（禁止二次 `decodeURIComponent`）、§4、§5.1、§5.2(4) | **实测复现通过**：① 预编码确认 `/\evil.com`→`/%5Cevil.com`、`\\evil.com`→`%5Cevil.com`、`docs/设计方案.md#L12`→`docs/%E8%AE%BE…%E6%A1%88.md#L12`；② 用规范原样 transform + 空 `href` 退化 `<span>` 的 `a` 组件渲染 `left-center.test.tsx` 的 `mdSample`，**L432-L439 与 L446-L457 共 21 条断言全部 PASS**（含 L435 `doesNotMatch(/evil\.com/)`、L437 `<span>redirect</span>`）；③ 危险集全部拦截为 `""`：`/\evil.com`、`\\evil.com`、`//evil.com/a.ts`、`javascript:alert(1)`、`javascript:alert(1)#L10`、`java%09script:alert(1)`、`DATA:text/html,<script>:1`、`data:…`、`vbscript:msgbox(1)`、`ftp://x/y`；④ 合法集正确：中文路径解码、`D:/repo/oauth(1).html#L426`、`file:///D:/a.ts#L10`、`App.tsx:46`、`https://x.com/?q=a%26b`（保留原始编码）、`mailto:`、`%2520`→`%20`（单次解码，无双重解码） | ✅ **CLOSED** |

### 2.2 P1（11 项）

| 编号 | Round 3 要求 | 规范落地位置 | 源码核验（`d30cb77` 真实行号） | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **P1-R3-1** | §3.6.1(1) Query 扩展补 `/files/raw`（审计原写 L177/L180） | §3.4.1(2)、§3.6.1(1)、§4、§5.2(5)、§9 附注 2 | `v4-file-routes.ts`：`/files/content` **L146** `ensureUniqueQueryParams`、**L149** `for (const key of ['channelId','path'])`；`/files/raw` 路由块 **L167-L207**，L172-L178 为 `token` 守卫，**L179** `ensureUniqueQueryParams`、**L182** `rawQuery` 装配 —— 与规范校准值 100% 吻合（审计值下移 2 行成立）；`getRawImageFile` **L1127**、`statSync` **L1146**、既有 `NOT_A_REGULAR_FILE` **L1158**；`api-client.ts` `getWorkspaceFileBlob` **L892-L908** | ✅ **CLOSED** |
| **P1-R3-2** | §5.1 `commands.rs` 行改「需同步改写 L62 / L366 / L372 三处 `build_editor_args` 调用」 | §4、§5.1、§9 | `commands.rs`：`build_editor_args` 定义 **L142-L159**（4 参）；生产调用 **L62**；单测调用 **L366** / **L372**；`grep -n` 全仓仅这 3 处调用点（另有 L307 测试模块 import）→ 「3 处」完整无遗漏 | ✅ **CLOSED** |
| **P1-R3-3** | §3.2.3(3) 补 `CenterEditorialStream.tsx` L1174-L1193 三态头栏 | §3.2.3(3) 第 2 条（含 `streamPhase` / `data-stream-phase` 代码）、§4、§5.2(3) | 卡片头栏 **L1174-L1193**：状态点 **L1179**、状态文案 **L1181**；`WorkTrace isRunning={stream.status === 'running'}` 在 **L1197**（规范要求保持不变 ✓）；`<article>` 在 L1171-L1175（`data-stream-phase` 挂载点可达） | ✅ **CLOSED** |
| **P1-R3-4** | §3.2.2(5) 补 `delta-envelope.ts` L667 / `dag-orchestrator.ts` L2864 传 `{ fields: 'content_only' }` | §3.2.2(5) 第 4 条、§4、§5.2(2) | `delta-envelope.ts` `loadMessagesAfter` **L663-L678**、`listAfterId` **L667** ✓；`dag-orchestrator.ts` `loadMessagesAfter` **L2860-L2875**、`listAfterId` **L2864** ✓；`group-service.ts` **L962-L966** 保持 `full` ✓；**下游消费点全核实**：`delta-envelope.ts` L796-L802 / L865-L868 / L996-L998 与 `buildDeltaTranscript` **L416-L446** 仅读 `id`/`senderType`/`senderAgentId`/`content`（全仓 `grep '\.metadata'` 在该文件仅命中 L514 注释）→ `content_only` 零副作用成立 | ✅ **CLOSED** |
| **P1-R3-5** | §3.2.3(3)+§4 声明 `pruneTerminalStreams` 与 `case 'subtask_run.finished'` 为新增；`reset()` 清定时器 | §3.2.3(3)（含 `pruneTerminalStreams` 完整实现与 `subtaskId` 过滤）、§4、§5.2(3) | `grep -rn "pruneTerminalStreams" packages/web/src` → **0 命中**（确为新增）；`chat-store.ts` 外层 switch 仅 **L875** `case 'subtask_run.output'`，无 `subtask_run.finished`；**L913** 为该 case 收尾 `}`、L914 `default:` → 「L913 之后新增」插入点合法；`domain-events.ts` **L239**（类型联合）、**L322-L327**（`SubtaskRunFinishedPayloadSchema`，含顶层 `subtaskId`）、**L392**、**L509** 全部吻合；`reset()` **L1142-L1144**；`subtaskDriverRunMetaByRunId` 写入点 **L892-L895**；`failureReason` 字段已存在（`types.ts` **L82**），`not_persisted` 无需扩类型 | ✅ **CLOSED** |
| **P1-R3-6** | 段遍历 `lstatSync` `ENOENT`/`ENOTDIR` → `break`；错误码表首行拆分 | §3.6.1(1) 安全补强第 2 条、错误码表（拆为「段遍历 `break`」与「解析后 `statSync`/`openSync` → 404」两行）、§4、§5.2(5) | `diff-revert-service.ts` **L217-L230**：`lstatSync` → `isSymbolicLink()` 抛 `SYMLINK_REJECTED`，`ENOENT` → `break` ✓；`getFileContent` **L1001-L1021**：`statSync` `ENOENT` 且 `!isExternal && gitStatus === 'deleted'` → `200 {exists:false,isDeleted:true}`；`v4-file-routes.test.ts` **L198-L210** 断言 `200 / isDeleted:true / gitStatus:'deleted'` ✓ 完全自洽（段遍历 `break` 后该分流仍可达） | ✅ **CLOSED** |
| **P1-R3-7** | `NOT_A_REGULAR_FILE` 改为 `statSync` 前置守卫（早于 L1042/L1044） | §3.6.1(1) 错误码表（明令禁止先 `openSync` 后 `fstatSync`）、§4、§5.2(5) | `getFileContent`：`statSync` **L1001**、目录分支 **L1031-L1038**、`computeFileSha256` **L1042**、`openSync` **L1044** → 前置插入点 L1039 可达；`getRawImageFile` **L1158-L1160** 已存在同款前置 `!stat.isFile() → 400 NOT_A_REGULAR_FILE`（规范「同保前置」描述准确） | ✅ **CLOSED** |
| **P1-R3-8** | 助手下沉到 `turn-timeline.ts` + `DeltaEnvelopeRunnerOptions` 新增 `getLastTurnChangedFiles` | §3.2.2(4) 第 5 条（单向依赖契约 4 点）、§4、§9 | `dag-orchestrator.ts`：**L63-L70** 已正向 `import … from '../group/delta-envelope.js'`（禁止反向成立）；`normalizeTurnTracePath` **L94-L115**、`extractWorkTraceSteps` **L117-L188**（已 export）、`extractFallbackChangedFilesFromEvents` **L190-L230**（未 export ✓）；`getLastTurnChangedFiles` 已在 `DagOrchestratorOptions` **L270-L275** / 赋值 **L558** / setter **L561**；`m5-serve-config.ts` **L884-L904** `orchestrator.setGetLastTurnChangedFiles(...)` ✓ EXACT、**L951-L957** `new DeltaEnvelopeRunner({...})` ✓ EXACT；`delta-envelope.ts` 构造函数 **L655-L661** ✓ EXACT。⚠️ 唯一瑕疵：规范三处把 `DeltaEnvelopeRunnerOptions` 写成 **L636-L645**，实际为 **L593-L599**（L636-L641 是 `isPolicyFailureCompletion`）→ 见 P2-R4-2 | ✅ **CLOSED**（含 1 处引用瑕疵） |
| **P1-R3-9** | §5.1 两行改为「必须收窄 `getByText` 到 `.turn-body`」（禁用 `{exact:true}`） | §3.3.2(2)、§5.1（`browser-smoke.mjs` 与 `file-workbench-e2e.mjs` 两行） | `browser-smoke.mjs` **L297** / **L356** 现状 `page.locator('#center-stream').getByText('Wrote src/smoke-*.ts')` ✓；`file-workbench-e2e.mjs` **L369** `stream.getByText('Wrote docs/GUIDE.md')` ✓；`fake-codex` **L1004** 工具输出 `Wrote ${relPath}\n` 与 **L1013** 正文 `Wrote ${relPath} (${bytes} bytes).` 同时含该串 → strict-mode 双匹配风险成立，且 `{exact:true}` 必失败（正文带 ` (N bytes).` 后缀）✓；`.turn-body` 在历史消息（`CenterEditorialStream.tsx` **L1077**）与实时流（**L1210** / **L1221**）均存在，且 `WorkTrace`（L1195-L1207）是 `.turn-body` 的兄弟节点 → 收窄作用域可排除工具输出 ✓ | ✅ **CLOSED** |
| **P1-R3-10** | §3.6.1(2) 新增资源上界：`listByRunId` 带 `limit`/`maxPayloadBytes`；先裁剪后脱敏 | §3.6.1(2)「强制资源上界与先裁剪后脱敏契约」第 1/2 条、§4、§5.2(5) | `events-log.ts` `EventsLogRepository` **L58-L203**、`pruneBeforeSeq` **L186-L190**；`migrations.ts` **L66** `CREATE INDEX idx_events_log_run_seq ON events_log (run_id, seq_id)`、`events_log` 具备 `run_id` / `seq_id` / `payload_json`（L57-L65）→ SQL `length(payload_json) <= ? ORDER BY seq_id ASC LIMIT ?` 可执行且走索引；`log-redaction.ts` `redactSecrets` **L73-L95**、默认 `maxLength ?? 4096` 在 **L93-L94** → 显式 `Number.MAX_SAFE_INTEGER` 必要 ✓。⚠️ 「先裁剪后脱敏」引入切口半截密钥窗口 → 见 P2-R4-1 | ✅ **CLOSED**（含 1 项 P2 残留） |
| **P1-R3-11** | §3.6.3(2) catch 改为 `typeof err === 'string'` 优先归一化 | §3.6.3(2)（完整 `catch` 代码）、§4、§5.1 | `FileWorkbenchViewer.tsx` `handleOpenInEditor` **L299-L318**、`openExternalEditor(...)` **L306-L310**、`catch (err)` **L311-L317**（现状 `err instanceof Error ? err.message : …`）✓；`desktop-bridge.ts` `openExternalEditor` **L114-L129**，直接 `internals.invoke('open_external_editor', …)`（L123-L128）→ Tauri v2 对 `Result<(), String>` 以原始 string 拒绝，`commands.rs` **L45** `-> Result<(), String>` ✓；规范新增的 `msg.startsWith('TARGET_NOT_FOUND:')` 已置于归一化之后 → 不会抛 `TypeError` | ✅ **CLOSED** |

### 2.3 P2（12 项）

| 编号 | Round 3 要求 | 规范落地 | 核验证据 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **P2-R3-1** | Unicode/括号路径解码（并入 P0-R3-1） | §3.4.1(2)、§3.5.2(1)、§5.2(4) | 实测 `docs/%E8%AE%BE…%E6%A1%88.md#L12` → transform 返回 `docs/设计方案.md#L12`；`D:/repo/oauth(1).html#L426` 原样返回；`isLocalFileHref`（`path-linkifier.ts` L203-L236）对中文/括号路径返回 `true`（无 `[\x00-\x20]`） | ✅ |
| **P2-R3-2** | `collectExternalProvenanceSet` 措辞改「显式化」+ 新增剔除工作区内路径 | §3.6.1(1) 第 3 条 | `resolveCanonicalPath` **L208-L231**（`try realpathSync.native` / `catch` 向上回溯，**永不抛错** ✓）；`collectExternalProvenanceSet` **L572-L625**，`addCandidate` **L582-L597** 已用 `path.resolve(effectiveRoot, clean)`（**L589-L591** ✓）→ 审计指出的「前提失真」已校准 | ✅ |
| **P2-R3-3** | `not_persisted` 错误横幅在 `.turn-body` 上方可达 | §3.2.3(3) 第 3 条、§4、§5.2(3) | `CenterEditorialStream.tsx` **L1209-L1226**：`stream.text.length > 0 ? <MarkdownView/> : stream.status === 'failed' ? <p>{errorMessage}</p> : <skeleton/>` → 文本非空时错误不可达（审计成立）；规范要求额外渲染 `.stream-settle-warning` 于 `.turn-body` 上方，可达 | ✅ |
| **P2-R3-4** | `reset()` 清模块级定时器 | §3.2.3(3) 末条、§4、§5.2(3) | `chat-store.ts` **L1142-L1144** `reset() { set(toInitialChatSnapshot()); }`；`m4-challenger-web.test.tsx` **L178** `useChatStore.getState().reset()` 每用例前调用 → 跨测试定时器串扰风险成立，规范已覆盖 | ✅ |
| **P2-R3-5** | 审计主张 `chat-store.ts` 行号有 1–8 行偏差；规范附证据驳回 | §9 表 + §9 附注 1（可复现命令 + 实测输出） | **逐条复核全部成立**：`tool_call_started` **L962**（case 起）…**L1030**（`}`）；`tool_call_updated` **L1031-L1043**；`tool_call_finished` **L1044-L1057**；`turn_completed` **L1081-L1084**；`isSubtaskStream` **L1102-L1105**；`liveStreamsByRunId` 写回 **L1130-L1133**；`reset()` **L1142-L1144** —— 规范行号与 `d30cb77` **100% 逐行吻合**，审计数值确系漏计空行 | ✅ **驳回成立** |
| **P2-R3-6** | `LanguageFamily` 加宽 + `KEYWORDS_BY_LANG` 补键 + `MAX_HIGHLIGHT_LINE_LENGTH` 导出 | §3.4.1(1)、§4、§5.1 | `syntax-highlight.ts`（289 行）：`SyntaxTokenKind` **L3**（8 成员，已导出）、`MAX_HIGHLIGHT_LINE_LENGTH` **L10**（未导出）、`MAX_HIGHLIGHT_TOTAL_LINES` **L11**（已导出）、`LanguageFamily` **L13-L24**（11 成员，未导出）、`detectLanguageFromPathOrHint` **L26-L92**、`KEYWORDS_BY_LANG: Readonly<Record<LanguageFamily,…>>` **L94**、`tokenizeCodeLine` **L270**、`renderHighlightedLine` **L275** —— 全部 EXACT | ✅ |
| **P2-R3-7** | 删除冗余 `totalBytes` | §3.6.1(1)、§4 | `v4-files.ts` **L108** `sizeBytes: NonNegativeSafeIntSchema`；`workspace-file-service.ts` **L1040** `const sizeBytes = stat.size`；规范已删除 `totalBytes` 并注明复用 `sizeBytes` | ✅ |
| **P2-R3-8** | 目录响应同步扩展 `sourceRoot` / `degraded` | §3.6.1(1)、§4、§5.2(5) | `v4-files.ts` `FileContentDirectoryResponseSchema` **L90-L96** ✓；`getFileContent` 目录分支 **L1031-L1038** ✓ | ✅ |
| **P2-R3-9** | `MAX_TOOL_INPUT_EVENT_BYTES` 定义位置 | §3.2.2(1)、§4 | `tool-categorizer.ts` `extractToolTargets` **L291**（同模块 ✓）；`claude-stream-parser.ts`（`packages/daemon/src/drivers/claude-code/`）与 `driver-run-service.ts`（`packages/daemon/src/server/`）同属 daemon 且 `drivers → server` 反向依赖被规避 ✓ | ✅ |
| **P2-R3-10** | `App.tsx` L408-L413 显式化 + 依赖数组补 `setSplitActivePane` | §3.6.2(2)、§4 | `App.tsx` **L408-L413** 当前仅 `setWorkbenchMaximized(false)` + `setDiffPaneCollapsed(true)`（未访问 `useWorkbenchStore`、未调 `setQuickOpenPopoverOpen`、未复位 `setSplitActivePane`）；**L415-L422** 频道切换分支已用 `wb.setQuickOpenPopoverOpen(false)`（L419）；依赖数组 **L437-L446** 确无 `setSplitActivePane`（审计写 L435-L442 略偏，规范用 L437-L446 正确）；`setSplitActivePane` 在 `App.tsx` **L67** 已在作用域；`workbench-store.ts` **L93**（接口）/ **L600**（实现） | ✅ |
| **P2-R3-11** | NTFS ADS `:` 拦截统一前置到绝对→相对折叠之前 | §3.6.1(1) 安全补强第 1 条、§4、§5.2(5) | `resolveTargetFile` **L638** `stripFileScheme`、**L645-L660** 绝对→相对折叠（**L649-L660** 为 `isPathInsideRoot` 回折分支）→ 规范插入点（L638 之后 / L645 之前）同时覆盖相对路径与工作区内绝对路径；`v4-file-routes.test.ts` **L115-L127**「工作区内绝对路径 → 200 `isExternal:false`」场景 ✓ | ✅ |
| **P2-R3-12** | `prototype/DESIGN.md` L33 措辞对齐 | 同步文档已改 | `git diff prototype/DESIGN.md`：**L33** 由 `**Single disciplined brand accent (Architectural Cobalt)**` 改为 `**Primary disciplined brand accent (Architectural Cobalt)** … (`--link-file` is a dedicated semantic file/link citation color, not a brand accent)`，并新增 `--link-file` 令牌行；`V4-MASTER-PLAN.md` **L16** 已同步为「品牌强调色 Architectural Cobalt … 与 Codex 文件链接蓝」 | ✅ |

---

## 三、四阶衍生隐患与红线复核结果

### 3.1 本轮补丁新引入的阻断级缺陷（3 项 P1）

#### **P1-R4-1 · §3.4.1(1) 强制的 `lowlight/lib/core` 导入路径在 `lowlight@3.3.0` 中不存在且被 `exports` 禁止（编译 + 运行时失败）**

**实测证据（隔离目录 `/tmp/lwchk`，`npm i lowlight@3.3.0`）**

```
node_modules/lowlight/package.json  →  "exports": "./index.js"
node_modules/lowlight/lib/          →  all.js  all.d.ts  common.js  common.d.ts  index.js  index.d.ts   （无 core.js / 无 core/ 目录）
node_modules/lowlight/index.js      →  export {grammars as all} from './lib/all.js'
                                        export {grammars as common} from './lib/common.js'
                                        export {createLowlight} from './lib/index.js'
```

```
OK   lowlight                 -> exports: all,common,createLowlight
FAIL lowlight/lib/core        -> ERR_PACKAGE_PATH_NOT_EXPORTED  Package subpath './lib/core' is not defined by "exports"
FAIL lowlight/lib/core.js     -> ERR_PACKAGE_PATH_NOT_EXPORTED
FAIL lowlight/lib/common.js   -> ERR_PACKAGE_PATH_NOT_EXPORTED
OK   highlight.js/lib/core    -> exports: HighlightJS,default
```

**失败机制**：规范 §3.4.1(1) 写「引入 **`lowlight` 按需核心包（`lowlight/lib/core`）** 并显式注册 15 种高频语言」，§4 依赖行亦只写 `lowlight`。实施后 `import { createLowlight } from 'lowlight/lib/core'` 在 `tsc -b`（`moduleResolution` 遵循 `exports`）、`esbuild` 打包与 Tauri WebView2 ESM 运行时三处同时失败（`ERR_PACKAGE_PATH_NOT_EXPORTED`）。`lowlight@3.3.0` 是当前唯一 3.x 版本，无 `lib/core` 实体文件，因此该路径不可通过锁版本绕过。

**最小补丁（已实测可用）**——§3.4.1(1) 与 §4 改为：

```ts
// packages/web/src/client/lib/syntax-highlight.ts
import { common, createLowlight } from 'lowlight';            // 根入口（唯一被 exports 暴露的子路径）
import powershell from 'highlight.js/lib/languages/powershell'; // common 覆盖 15 种中的 14 种，仅缺 powershell

const lowlight = createLowlight(common);
lowlight.register({ powershell });
```

实测 `Object.keys(common)` 共 37 项，15 种目标语言中 **14 种命中**（`typescript/javascript/xml/css/json/bash/python/rust/go/sql/yaml/ini/markdown/diff`），**仅 `powershell` 缺失**；`highlight.js/lib/languages/{typescript,javascript,xml,css,json,bash,powershell,python,rust,go,sql,yaml,ini,markdown,diff}.js` **15 个全部存在**。同时 §4 依赖行建议锁定 `"lowlight": "3.3.0"`（见 P2-R4-2）。

#### **P1-R4-2 · §4 把新增完整工具输出端点落在 `m3-routes.ts`，但 `/api/driver-runs*` 路由族实际归属 `m5-routes.ts`（编译 + 接线错误）**

**源码证据（`d30cb77`）**

- `packages/daemon/src/server/m3-routes.ts`（413 行）`createM3Routes`（**L130**）注册的路径全部为 `/api/workspaces*`、`/api/workspaces/:id/memory*`、`/api/roster-agents*`、`/api/skills*` 等；**全文件零 `driver-runs` 命中**。
- `M3RouteDeps`（**L35-L70+**）仅有 `workspaces` / `roster` / `skills` / `doctor` / `presets` / `defaultBodyMaxBytes…`，**无 `driverRunService`、无 `eventsLog` 仓储、无 `messagesRepo`**。
- `/api/driver-runs*` 实际注册在 `packages/daemon/src/server/m5-routes.ts` `createM5Routes`（**L476-L497**）：
  - **L481** `POST /api/driver-runs`
  - **L482** `GET /api/driver-runs/:runId` → `buildGetDriverRunHandler`（**L284-L296**，`deps.runs.get(runId)`）
  - **L483-L488** `POST /api/driver-runs/:runId/abort`
- `M5RouteDeps`（**L32-L51**）的 `runs` 为 `Pick<DriverRunService, 'abort' | 'create' | 'get' | 'listPermissions' | 'resolvePermission'>`，同样**尚无 `eventsLogRepo` / `messagesRepo`**。
- 两者在同一处装配：`packages/daemon/src/cli/m5-serve-config.ts` **L1120-L1127** `createM5Routes({ doctor, runs, mcpServer, quotaClient, getLatestSeqId, getActivePlanRunsCount })`，**L1130** `createM3Routes({...})`。

**失败机制**：规范 §4 改动清单写「`packages/daemon/src/server/driver-run-service.ts`、`m4-routes.ts`、`m3-routes.ts` | … `m3-routes.ts` 新增完整工具输出端点」。实施者按此落点将被迫向 `M3RouteDeps` 注入 `driverRunService` / `eventsLogRepo` / `messagesRepo`（规范未描述该跨模块依赖扩张），并把同一 `/api/driver-runs*` 路由族拆散到两个模块；或因 `createM3Routes` 未挂载该前缀而使端点**根本不注册**（前端「查看完整输出」恒定失败）。§3.6.1(2) 描述的多级数据源（内存 `record.events` → `eventsLogRepo.listByRunId` → `messageId` 兜底 → `410 OUTPUT_EVICTED`）所需依赖在 `m3-routes.ts` 全部不可得。

**最小补丁**——§4 该行改为：

> `packages/daemon/src/server/driver-run-service.ts`、`m4-routes.ts`、**`m5-routes.ts`** | 修改 | … **`m5-routes.ts`**（`createM5Routes` **L476-L497** 路由数组新增 `GET /api/driver-runs/:runId/tool-calls/:toolCallId/output`，`auth: 'daemon_bearer'`；`M5RouteDeps` **L32-L51** 新增可选 `eventsLogRepo?: Pick<EventsLogRepository, 'listByRunId'>` 与 `messagesRepo?: Pick<MessagesRepository, 'findById'>`，并在 `packages/daemon/src/cli/m5-serve-config.ts` **L1120-L1127** `createM5Routes({...})` 透传 `eventsLogRepo: ctx.store.repos.eventsLog` / `messagesRepo: ctx.store.repos.messages`）

#### **P1-R4-3 · §3.5.2(1) 自定义 `a` 组件缺「非 http/mailto 且 `isLocalFileHref === false`」分支，且 `isLocalFileHref` 仍拒 `0x20`（与 §3.4.1(2) 自相矛盾）；文内锚点与标题 `id` 契约整体缺失**

**源码 + 实测证据**

1. **当前实现的四分支**（`MarkdownView.tsx` **L247-L290**）：
   - L247 `rawHref.startsWith('#')` → `a.md-anchor-link`（`preventDefault` + `getElementById(anchorId)?.scrollIntoView`）
   - L265 `ctx.onOpenFilePath !== undefined && isLocalFileHref(rawHref)` → `a.md-local-file-link`
   - L282 `isSafeMarkdownHref(rawHref)` → 外部 `<a target="_blank" rel="noopener noreferrer">`
   - L288 `else` → `<span>{label}</span>`
2. **规范 §3.5.2(1) 只定义两支**（http/https/mailto 外链；`isLocalFileHref === true` 蓝色文件链接），加上 §3.4.1(2) 的「空 `href` → `<span>`」。**第三类（非空 href、非 http/mailto、`isLocalFileHref === false`）完全未定义**。
3. **实测该第三类真实存在且非空**（`/tmp/rmchk`，`react-markdown@10.1.0`）：

   | Markdown 源 | `urlTransform` 实收 | 规范 transform 返回 | `isLocalFileHref`（`path-linkifier.ts` L203-L236） | 结果 |
   | :--- | :--- | :--- | :--- | :--- |
   | `docs/my%20file.md#L3` | `docs/my%20file.md#L3` | `docs/my file.md#L3`（放宽版） | **false**（L235 `return !/[\x00-\x20]/.test(trimmed)` 含 `0x20`） | 落入未定义分支 |
   | `[x](#section)` | `#section` | `#section`（`isSafeMarkdownHref` L51 `startsWith('#')` → true） | **false**（L205 `trimmed.startsWith('#')` → return false） | 落入未定义分支 |

4. **规范只放宽了 `isSafeMarkdownHref`**：§3.4.1(2) 明确「`isSafeMarkdownHref` 放宽 **L64/L73** 对已解码合法空格 `0x20` 的检查，仍拒 `[\x00-\x1F\x7F]`」——但 §3.5.2(1) 实际使用的门禁是 `path-linkifier.ts` **L235** 的同款 `[\x00-\x20]` 检查，规范**未要求同步放宽**。实测：严格版 `isSafeMarkdownHref` 会把 `docs/my%20file.md#L3` 直接拦成 `""`（退化为 `<span>`），放宽版则放行后被 `isLocalFileHref` 拒掉——两种组合都得不到蓝色文件链接，且第二种落入未定义分支。
5. **文内锚点契约整体缺失**：规范全文 `grep` 无 `slugifyHeading` / `md-anchor-link` / 标题 `id` 相关条目；`slugifyHeading` 当前唯一消费点为 `MarkdownView.tsx` **L665**（配合 **L657** `usedSlugs` 去重生成标题 `id`）。**实测 `react-markdown@10.1.0` 默认不产出标题 `id`**（渲染结果为 `<h1>Heading One</h1>`，无 `id`），且 §4 依赖行未引入 `rehype-slug`。→ 迁移后 `[…](#section)` 链接静默失效（无目标元素、无平滑滚动）。
6. **无任何测试覆盖**：`grep -rn "md-anchor-link\|slugifyHeading\|](#"` 在 `packages/web/src/**/*.test.tsx`、`tests/e2e-wave2/*.mjs`、`packages/daemon/test-harness/*` 中 **0 命中**；§5.2(4) 新增测试清单亦无 `%20` 空格路径与文内锚点用例。

**最小补丁**——§3.5.2(1) 补齐为四分支并同步门禁：

> 1. `href` 为空（被 `codexMarkdownUrlTransform` 拦截）→ `<span>{children}</span>`（§3.4.1(2) 既有）。
> 2. `href` 以 `#` 开头 → `<a href={href} className="md-anchor-link" onClick={(e) => { e.preventDefault(); document.getElementById(href.slice(1))?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }); }}>{children}</a>`（保持 `MarkdownView.tsx` L247-L264 行为）。
> 3. `href` 为 `http://` / `https://` / `mailto:` → 外部链接 `<a target="_blank" rel="noopener noreferrer">`。
> 4. `isLocalFileHref(href) === true` → 蓝色文件链接 `a.md-local-file-link`（既有）。
> 5. 其余 → `<span>{children}</span>`（禁止落回 react-markdown 默认 `a`，避免未审计的裸 `href`）。
>
> 并在 §3.5.2(1) 增加一条强制项：**`isLocalFileHref`（`path-linkifier.ts` L235）必须与 `isSafeMarkdownHref`（`MarkdownView.tsx` L64/L73）同步放宽为 `return !/[\x00-\x1F\x7F]/.test(trimmed);`**，以使 `%20` 解码出的合法空格路径可达蓝色文件链接分支（`isLocalFileHref` 无任何测试断言引用，已核实放宽零回归）。
>
> 并在 §3.4.1 新增一条：**`h1`–`h6` 自定义组件必须沿用 `slugifyHeading`（`path-linkifier.ts` L328）+ `usedSlugs` 去重（`MarkdownView.tsx` L657-L671）为标题生成 `id`**，或在 §4 依赖行补 `rehype-slug`（二选一，禁止两者皆无）。

### 3.2 非阻断 P2（3 项）

#### **P2-R4-1 · 「先裁剪后脱敏」在切口处存在半截密钥泄露窗口**

- 证据：`log-redaction.ts` **L73-L95** —— 精确密钥 `options.secrets` 走 `split/join`（**L75-L79**）、`BEARER_REGEX`（**L25**）、`SECRET_KEY_VALUE_REGEX`（**L33-L34**）、`LONG_HEX_REGEX = /[0-9a-f]{32,128}/g`（**L45**）、`LONG_BASE64URL_REGEX`（**L53**，**恰好 24 字符且需定界**）。
- §3.6.1(2) 声称「头尾切口处的半截凭据仍由 `BEARER_REGEX` / `SECRET_KEY_VALUE_REGEX` / `LONG_HEX_REGEX` 的前缀/形状匹配覆盖」——对 `LONG_HEX`（需 ≥32）与 `LONG_BASE64URL`（需 =24）**不成立**，对被切断的精确 `secrets` 亦不成立：切口落在密钥前 31 个 hex / 前 23 个 base64url 字符内时，剩余前缀不再命中任何规则。
- 最小缓解（任选其一，CPU 上界不变）：① 头/尾切片各向外多取 `4 KiB` 重叠区 → 先 `redactSecrets` → 再裁回 `384 KiB` / `128 KiB`；② `Buffer.byteLength(rawOutput) <= 1 MiB` 时走「先脱敏后裁剪」，仅超限时走「先裁剪后脱敏」。并在 §5.2(5) 增补「密钥恰好跨切口」单测。

#### **P2-R4-2 · 四态机残留竞态：`completed_pending_persist` 期间收到 `agent.turn_failed` 未清定时器**

- 证据：`chat-store.ts` **L1085-L1096** `case 'agent.turn_failed'` 无条件覆写 `status:'failed'` / `errorMessage` / `failureReason`；规范 §3.2.3(3) 列出的定时器清理点仅含「`message.created` 命中 / `5000ms` 超时 / `abortChannel` / `reconcileAfterDaemonReconnect` / `reset()`」，**不含 `turn_failed`**。
- 触发路径：`EVENT_DRAIN_GRACE_MS = 1000`（`driver-run-service.ts` **L66**）排水期内先 `turn_completed`（→ `completed_pending_persist` + 5000ms 定时器）后 `turn_failed`（→ `failed`）时，残留定时器到期后按规范会把真实失败原因覆写为 `failureReason: 'not_persisted'`（错误横幅文案被替换），或在 `loadMessages` 命中时直接删除该错误卡片。
- 最小补丁：`case 'agent.turn_failed'` 分支首行 `clearPendingPersistTimer(runId)`；`5000ms` 回调入口加 `if (buf?.status !== 'completed_pending_persist') return;`。§5.2(3) 增补该竞态单测。

#### **P2-R4-3 · 引用精度与版本锁定瑕疵（不影响实施）**

| # | 规范写法 | `d30cb77` / 实测实际 | 影响 |
| :--- | :--- | :--- | :--- |
| 1 | `DeltaEnvelopeRunnerOptions`（`delta-envelope.ts` **L636-L645**）×3 处 | **L593-L599**（L636-L641 为 `isPolicyFailureCompletion`） | 定位偏差 43 行；接口名唯一，编译期可自纠 |
| 2 | `prototype/DESIGN.md` **L52**（ClearType 禁令） | **L53** | 引用偏差 1 行 |
| 3 | `BEARER_REGEX`（`log-redaction.ts` **L24**）、`LONG_BASE64URL_REGEX`（**L52**） | **L25**、**L53**（`isOpaqueBase64url` 在 **L55**） | 论证引用偏差 |
| 4 | `RunStreamBuffer`（`types.ts` **L66-L84**） | **L66-L85**（收尾 `}` 在 L85） | 区间尾差 1 行 |
| 5 | §3.6.1(2)「5 趟正则（含 `LONG_BASE64URL_REGEX`）」 | `redactSecrets` 实为 **4 趟正则 + K 次精确值 `split/join`** | 性能论证措辞不精确（结论不变） |
| 6 | §3.4.1(1)「`MAX_HIGHLIGHT_LINE_LENGTH` 改为 `export` 供 `file-workbench.test.tsx` **L219-L223** 直接引用断言」 | L219-L223 实际用硬编码 `'a'.repeat(1200)`，**未引用该常量**（该说法源自 Round 3 审计 P2-R3-6） | 导出本身无害；理由失真 |
| 7 | §4 依赖行未锁版本 | P0-R3-1 结论建立在 `react-markdown@10.1.0` 实测（当前 latest 即 10.1.0）；`lowlight` 当前 3.3.0 | 建议写 `"react-markdown": "10.1.0"`、`"remark-gfm": "4.0.1"`、`"lowlight": "3.3.0"` 以保证可复现（双路校验对 v11 仍安全，但不应依赖） |
| 8 | §3.6.1(1) 第 3 条改写 `collectExternalProvenanceSet` | 现状 **L595** 额外入集 `normalizeComparablePath(abs)`（原始绝对路径）、**L596** 入集规范化路径；规范改写只保留 `realpathSync.native` 且不存在即 `continue` | 已删除/未创建的外部文件将从 `404 FILE_NOT_FOUND` 变为 `403 PATH_NOT_AUTHORIZED`（更严格、无安全回归），建议保留 L595 或在 §5.2(5) 补断言 |

### 3.3 四阶终态机专项复核（除 P2-R4-2 外全部自洽）

| 边界 | 规范条款 | 复核结论 |
| :--- | :--- | :--- |
| 子任务流豁免 | `isSubtaskStream === true`（对齐 `chat-store.ts` **L1102-L1105**）不进入 `completed_pending_persist`、不启定时器 | ✅ 自洽：子任务执行路径不调用 `messagesRepo.create`（`dag-orchestrator.ts` L1238 `sr_*`、L1261-L1280、L1831-L1844 / L1928-L1942），永远不会收到 `message.created`；由新增 `case 'subtask_run.finished'` → `pruneTerminalStreams(channelId, { subtaskId })` 回收 |
| `pruneTerminalStreams` 严格性 | 判定集合严格 `completed \| failed`，排除 `completed_pending_persist`、不调 `clearPendingPersistTimer` | ✅ 自洽：`subtaskId` 过滤（`buf.subtaskId` 或 `subtaskDriverRunMetaByRunId[runId]?.subtaskId`）不会误删同频道主对话尚未被取代的 `failed` 卡片（如 `not_persisted`）；且主对话流按规范只会处于 `running` / `completed_pending_persist` / `failed`（`completed` 仅子任务流可达），故「同频道新用户 `message.created` → `pruneTerminalStreams(channelId)`」与 `CenterEditorialStream.tsx` **L296-L307** 既有 `senderType === 'user' && createdAt > startedAt` 取代语义一致 |
| 渲染层过滤 | `CenterEditorialStream.tsx` **L270-L314**（过滤循环 **L281-L308**）接纳 `completed_pending_persist` 且只把 `running` 计入 `runningChannelStreamCount` | ✅ 与源码结构逐行吻合；`isSubtaskStream`（**L285-L286**）与 `failed && !isSubtaskStream` 取代分支（**L296-L307**）保留 |
| `message.created` 先于 `turn_completed` | 直接收敛删除 | ✅ `case 'message.created'` 存在于 `chat-store.ts` **L750**，`loadMessages(channelId, afterId?)` 签名（**L60** / **L406**）支持 `5000ms` 超时重同步 |
| `reset()` / `abortChannel` / `reconcileAfterDaemonReconnect` | 三处均清定时器 | ✅ `abortChannel` **L472-L500**、`reconcileAfterDaemonReconnect` **L539-L562**、`reset()` **L1142-L1144**；`stores.test.ts` **L2459**（`failureReason === 'aborted'`）与 **L3004-L3008**（`daemon_restarted`）均基于 `status:'running'` 夹具，不受四态扩展影响；`m4-challenger-web.test.tsx` **L292-L309** 手写 `RunStreamBuffer` 字面量无 `markers` / `editedFiles` → `markers?` 可选化保证编译通过 |
| 手工夹具兼容 | `markers` 设为可选 | ✅ `types.ts` `RunStreamBuffer`（**L66-L85**）新增 `readonly markers?: …`，`stores.test.ts` L1052-L1089 / L2420-L2429 / L2980-L2992 与 `m4-challenger-web.test.tsx` L293-L308 全部零改动可编译 |

### 3.4 仓库 6 条红线复核

| 红线 | 结论 | 依据 |
| :--- | :--- | :--- |
| 零原生 `.node` 模块 | ✅ | `grep -rn '\.node"' packages/*/package.json package.json` → 0 命中；`packages/web/package.json` 现有依赖仅 `lucide-react` / `react` / `react-dom` / `zustand` / `@agent-delegate/shared`；拟引入 `react-markdown` / `remark-gfm` / `lowlight`（`lowlight@3.3.0` 依赖 `highlight.js ~11.11.0`、`devlop`、`@types/hast`，全为纯 JS ESM） |
| `@agent-delegate/shared` 仅依赖 `zod` | ✅ | `packages/shared/package.json` `dependencies: { "zod": "^3.25.76" }`，`devDependencies` 为空；`api/plans.ts` **不**导入 `api/channels.js`（实测 0 命中），新增 `channels.ts → plans.ts` 为单向边；`domain/channels.ts` 需新增 `ToolCategorySchema`（`domain/enums.ts` **L17**，同包内部模块）导入，不引入新外部依赖 |
| 禁 `-webkit-font-smoothing: antialiased` | ✅ | `grep -rn "font-smoothing" packages/web/src/client/styles/` → 0 命中；仅出现在门禁 `left-center.test.tsx` **L1936-L1937** 与 `prototype/DESIGN.md` **L53** 禁令文本；规范 §3.1.2 明文禁止并给出平台原生优先字体栈（`tokens.css` **L138-L140** 现状确将 `"Noto Sans SC"` 排在 `"PingFang SC"` / `"Microsoft YaHei UI"` 之前） |
| 零 `< 13px` 字号 | ✅ | 规范全文 `grep -nE "font-size:\s*(1[0-2]\|[0-9])px\|fontSize:\s*['\"]?(1[0-2]\|[0-9])px"` → 0 命中；§3.1.2 强制行内代码胶囊用 `var(--fs-code)` = `13px`；`m3-diff-worktree.test.tsx` **L735-L757**（`--fs-code: 13px` **L739**、`--fs-ui: 14px` **L740**、`workbench.css` 零 `<13px` **L741-L742**、8 个 TSX 扫描列表 **L744-L757**），§5.1 已要求把 `TurnThinkingHeader.tsx` / `TurnToolGroup.tsx` 纳入扫描 |
| 零 Emoji UI 图标 | ✅（含受控例外） | 规范全文 Emoji/符号扫描仅命中：§2 `Q6`（**L44**：`⌄ ⛭ ✓ ✕`）与 `Q12`（**L50**：`⌄`）——**锁定原文，不得改动**；**L110** 为禁令语句（「DOM 文本中严禁使用 `🔧`、`⛭` 等 Emoji 字符」）；其余为 `→` 文本箭头与 `①②` 编号。§3.1.4 / §3.3.2 全量改用 `lucide-react`；已核实 `lucide-react@1.83.0` 实际导出 `Terminal` / `FileText` / `Search` / `Globe` / `Wrench` / `ChevronDown` / `Copy` / `Check` / `X`，以及 `FileEdit`（`FilePen as FileEdit` 兼容别名，`dist/esm/lucide-react.mjs` 运行时同样导出）→ §3.3.2 图标清单无缺失 |
| 零「沙箱」UI 文案 | ✅ | 规范中 `沙箱` 仅出现在 **L66**、**L673**、**L680** 三处禁令/门禁语句 |

### 3.5 §2 `Q1–Q12` 逐字节一致性（`diff` 核实）

```
python: 提取两版「## 2. 已锁定 …」至「## 3.」区间，剔除工作区新增的「审核后技术落地对齐注记」块后比较
HEAD sha256[:16] = db30a8616d57950d   (4353 bytes)
WT   sha256[:16] = db30a8616d57950d   (4353 bytes)
table rows Q1..Q12 identical: True
```

- 结论：**§2 表头 + Q1–Q12 全部 12 行与 `HEAD` 逐字节一致**；唯一差异是工作区在表后新增的 2 行「审核后技术落地对齐注记」块（属 §2 之外的附加说明，不改动任何锁定原文）。
- 同步文档：`prototype/DESIGN.md` / `V4-MASTER-PLAN.md` / `V4-ROADMAP.md` 的改动（`git diff`）均只涉及 §7 `P2-4` / `P2-R3-12` 要求的色板、字体栈、版心宽度、组件命名对齐，未回退任何已锁定决策。
- §7 已闭环约束未被弱化：`P0-4`（`commands.rs` 括号放行事实更正，`validate_safe_cmd_arg` **L127-L140** 放行 `(` `)` 与空格、`build_windows_cmd_raw_args` **L162-L174** 单一外层双引号 + `.raw_arg` **L214** + `--goto` **L142-L159**）与 `P2-1`（`rightTab` 死状态撤回，改用 `workbench-store.ts` **L17 / L25-L60 / L84**）在 §3.6.3 / §3.6.2 中均以「严禁改动」措辞保留。

---

## 四、阻断级缺陷的精确源码证据与最小补丁汇总

| 编号 | 阻断类别 | 精确证据 | 最小补丁 |
| :--- | :--- | :--- | :--- |
| **P1-R4-1** | 编译 + 运行时（`ERR_PACKAGE_PATH_NOT_EXPORTED`） | `lowlight@3.3.0` `package.json` → `"exports": "./index.js"`；`lib/` 仅 `all.js` / `common.js` / `index.js`；实测 `import('lowlight/lib/core')` 与 `import('lowlight/lib/core.js')` 均 `ERR_PACKAGE_PATH_NOT_EXPORTED`；`Object.keys(common)` 37 项覆盖 15 语言中的 14 项（缺 `powershell`）；`highlight.js/lib/languages/*.js` 15 个全部存在 | §3.4.1(1) + §4：改用 `import { common, createLowlight } from 'lowlight'` + `import powershell from 'highlight.js/lib/languages/powershell'` → `createLowlight(common)` → `lowlight.register({ powershell })`；依赖行写 `"lowlight": "3.3.0"` |
| **P1-R4-2** | 编译 + 路由接线 | `m3-routes.ts`（413 行，`createM3Routes` **L130**）零 `driver-runs` 命中；`M3RouteDeps` **L35-L70** 无 `driverRunService`/`eventsLog`/`messagesRepo`；`/api/driver-runs*` 实际在 `m5-routes.ts` **L481-L488**（`createM5Routes` **L476-L497**），`M5RouteDeps` **L32-L51** `runs` 为 `Pick<DriverRunService,'abort'\|'create'\|'get'\|'listPermissions'\|'resolvePermission'>`；装配点 `cli/m5-serve-config.ts` **L1120-L1127**（M5）/ **L1130**（M3） | §4 该行 `m3-routes.ts` → `m5-routes.ts`：在 `createM5Routes` 路由数组新增 `GET /api/driver-runs/:runId/tool-calls/:toolCallId/output`（`auth: 'daemon_bearer'`），`M5RouteDeps` 新增可选 `eventsLogRepo` / `messagesRepo`，并在 `m5-serve-config.ts` **L1120-L1127** 透传 `ctx.store.repos.eventsLog` / `ctx.store.repos.messages` |
| **P1-R4-3** | 运行时静默回归（未定义分支 + 文内锚点失效） | `MarkdownView.tsx` 现为四分支（**L247** `#anchor` / **L265** `isLocalFileHref` / **L282** `isSafeMarkdownHref` / **L288** `else → <span>`）；§3.5.2(1) 仅两支；`path-linkifier.ts` **L235** `return !/[\x00-\x20]/.test(trimmed)` 仍拒 `0x20`（与 §3.4.1(2) 只放宽 `isSafeMarkdownHref` L64/L73 矛盾）；实测 `docs/my%20file.md#L3` → transform 返回 `docs/my file.md#L3` 但 `isLocalFileHref === false`；`#section` 同样落入未定义分支；实测 `react-markdown@10.1.0` 输出 `<h1>Heading One</h1>`（无 `id`），规范全文无 `slugifyHeading` / `md-anchor-link` / `rehype-slug`；`slugifyHeading` 唯一消费点 `MarkdownView.tsx` **L665**（+ **L657** `usedSlugs`）；相关测试/E2E 零覆盖 | §3.5.2(1) 补齐四分支（空 href → `span`；`#` → `a.md-anchor-link` + `preventDefault` + `scrollIntoView`；http/https/mailto → 外链；`isLocalFileHref` → 蓝色文件链接；其余 → `span`，禁止落回默认 `a`）；新增强制项：`isLocalFileHref`（`path-linkifier.ts` L235）同步放宽为 `!/[\x00-\x1F\x7F]/`；§3.4.1 新增「`h1`–`h6` 沿用 `slugifyHeading` + `usedSlugs` 生成 `id`，或 §4 依赖行补 `rehype-slug`（二选一）」；§5.2(4) 增补 `%20` 空格路径与文内锚点两条断言 |

### 修复后即可签收的判定

以上 3 项 P1 均为**规范文本级**修补（不触及任何业务代码），且每项都给出了 `d30cb77` 精确行号与已实测通过的替换代码。修补完成后本规范即达 `APPROVED_FOR_IMPLEMENTATION`；3 项 P2 可在同一轮一并吸收（尤其 P2-R4-1 的切口重叠区与 P2-R4-2 的 `turn_failed` 清定时器，均为 1–3 行改动）。

### 附：修复后建议的代码实施批次（待 P1-R4-1~3 修复后生效）

| Phase | 范围（按模块依赖顺序） | 必跑验证命令 |
| :--- | :--- | :--- |
| **1** | `shared`：`canonical-agent-event.ts`（`input`/`inputTruncated`）、`domain/channels.ts`（`TurnTimeline*` + `timeline`/`durationMs`/`toolOnlyTurn`）、`api/plans.ts`（export `BooleanQueryParamSchema`）、`api/channels.ts`（`includeTimelineOutput` + `ToolCallFullOutputResponseSchema`）、`api/v4-files.ts`（`subtaskId`/`runId`/`sourceRoot`/`degraded`/`totalLines`） | `pnpm --filter @agent-delegate/shared test`（含 `api.test.ts` L909-L919 零破坏）；`pnpm --filter @agent-delegate/shared typecheck` |
| **2** | `daemon` 基础层：`tool-categorizer.ts`（`MAX_TOOL_INPUT_EVENT_BYTES` + `projectToolInputForEvent`）、新增 `planner/tool-output-normalizer.ts`、新增 `planner/turn-timeline.ts`（含 `safeBuildTurnMessageMetadata` / `TOOL_ONLY_TURN_CONTENT` / 提取助手下沉）、`db/repositories/channels.ts`（`content_only` + `mapContentOnlyMessageRow`）、`db/repositories/events-log.ts`（`listByRunId` 硬上界）、`db/repositories/plans.ts`（`process_run_id IN (...)`） | `pnpm --filter @agent-delegate/daemon test`；`pnpm --filter @agent-delegate/daemon typecheck` |
| **3** | `daemon` 驱动与编排：`claude-stream-parser.ts`（四生命周期规则 + `64 KiB` 投影）、`dag-orchestrator.ts`（三处落库 + L2864 `content_only` + 单向导入）、`delta-envelope.ts`（L667 `content_only` + `getLastTurnChangedFiles` + 时间线/`changedFiles`/`toolOnlyTurn` 过滤）、`driver-run-service.ts`（L878-L881 File Citation + L1247 前投影）、`cli/m5-serve-config.ts`（L884-L904 / L951-L957 / L1120-L1127 透传）、`server/m4-routes.ts`（L216-L230）、**`server/m5-routes.ts`**（完整工具输出端点）、`group/group-service.ts`（L949-L972 全分支 `1 KiB` 裁剪） | `pnpm --filter @agent-delegate/daemon test`（含 `claude-stream-parser.test.ts` L249-L256、`m4-routes.test.ts`、`m5-routes*.test.ts`、`driver-run-service*.test.ts`） |
| **4** | `daemon` 文件安全：`services/workspace-file-service.ts`（`stripWindowsVerbatimPrefix`、子任务工作树 + `degraded`、`statSync` 前置 `NOT_A_REGULAR_FILE`、折叠前 NTFS ADS 拦截、逐段 `lstatSync` `ENOENT`/`ENOTDIR` `break`）+ `server/v4-file-routes.ts`（L146/L149 与 L179/L182 双路由） | `pnpm --filter @agent-delegate/daemon test`（`v4-file-routes.test.ts` L115-L139 / L198-L210 / L283-L343 零破坏） |
| **5** | `desktop`：`commands.rs`（L213 `/v:off`、L53-L57 `TARGET_NOT_FOUND:`、`build_editor_args` 5 参 + L62/L366/L372 同步） | `cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml`（L328-L395 断言 + 新增 `agy` / `/v:off` / `TARGET_NOT_FOUND:`） |
| **6** | `web` 基础：`styles/tokens.css` `components.css` `workbench.css`（字体栈 / `var(--lh-body)` / `880px` / 去 `68ch` / 色板）、`lib/syntax-highlight.ts`（**`lowlight` 根入口 + `powershell`**、`LanguageFamily` 加宽、`KEYWORDS_BY_LANG` 补键、`MAX_HIGHLIGHT_LINE_LENGTH` 导出）、`lib/path-linkifier.ts`（`/` 开头路由排除、Shell 操作符排除、Unicode 段校验、**L235 放宽**）、`lib/api-client.ts`、`stores/types.ts` + `stores/chat-store.ts`（四态机 + `pruneTerminalStreams` + `subtask_run.finished` + `reset()` 清定时器） | `pnpm --filter @agent-delegate/web test`（`left-center.test.tsx` L1922-L1938、`m3-diff-worktree.test.tsx` L735-L757、`stores.test.ts` L1052-L1089、`m4-challenger-web.test.tsx` L293-L309） |
| **7** | `web` 渲染层：`components/ui/MarkdownView.tsx`（`react-markdown` + `remark-gfm` + `codexMarkdownUrlTransform` + **四分支 `a`** + **`h1`–`h6` `slugifyHeading` `id`** + 流式稳定器）、新增 `TurnThinkingHeader.tsx` / `TurnToolGroup.tsx`、`CenterEditorialStream.tsx`（L270-L314 / L1117-L1136 / L1174-L1193 / L1209-L1226）、`UnifiedComposer.tsx`、`FileWorkbenchViewer.tsx`（L311-L317 归一化 + `degraded` 横幅）、`RightWorkbench.tsx`、`App.tsx`（L263-L281 / L408-L446） | `pnpm --filter @agent-delegate/web test`（`left-center.test.tsx` L392-L458 全 21 条、`file-workbench.test.tsx` L175-L635、`m2-stream-settings.test.tsx` L455-L908、`m4-ux-remediation.test.tsx` L685-L917、`phase3-ux.test.tsx` L793-L982、`workbench.test.tsx` L602-L609） |
| **8** | E2E 与全量回归：`browser-smoke.mjs` L297/L356、，`file-workbench-e2e.mjs` L369 收窄至 `.turn-body`（禁 `{exact:true}`） | `node tests/e2e-wave2/browser-smoke.mjs`；`node tests/e2e-wave2/file-workbench-e2e.mjs`；`pnpm -r test` |

---

**核验环境**：`D:/project/agent-delegate`，基线 `d30cb77`；本轮未修改任何业务代码、测试或既有设计文档，仅新建本报告。第三方实测在隔离目录 `/tmp/rmchk`（`react-markdown@10.1.0` + `remark-gfm@4.0.1` + `react@19.3.1`）与 `/tmp/lwchk`（`lowlight@3.3.0`）完成，未写入本仓库。
