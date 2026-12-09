# CODEX-CHAT-UI-REDESIGN-SPEC 第 2 轮复审交接单

- **被审对象**：`docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`（状态 `Revised after Audit (Round 1)`）
- **同步受审**：`docs/design/V4-MASTER-PLAN.md`、`docs/design/V4-ROADMAP.md`、`prototype/DESIGN.md`
- **复审基线**：`d30cb77 feat(workbench): implement Codex right file workbench (Q1-Q9) and streamlined v4 UI`
- **复审性质**：只读审查，未修改任何代码或文档
- **复审结论**：**`CHANGES_REQUESTED`（需完成补丁修订后实施）**
- **约束**：第 2 节 Q1–Q12 为用户已锁定产品决策，**不得推翻**；本次仅针对技术落地机制

---

## 0. 阅读须知（交给修订方）

本交接单的每一条都给出了**已核验的源码文件与精确行号**。请按「证据 → 机制 → 修正方案」三段式逐条处置，**不要仅在 §7 修订记录里挂名**。

三条硬性原则：

1. **凡证据显示"前提不成立"的条目，必须撤回该条修订记录，而不是叠加新改动。** 本轮有 2 条属于此类（`P0-4`、`P2-1`）。
2. **凡已在上线代码中实现的能力，必须改为"复用 + 增量"，不得新建并行实现。** 本轮有 3 条属于此类（`P0-1`、`P0-2`、`P1-16`）。
3. **凡本轮修订自身引入的"二阶漏洞"，必须在规范正文中补上完整契约（含行号、错误码、预算常量），不得留给实施者"实测验证"。**

---

## 1. 首轮 26 项核销总表

| 编号 | 结论 | 核验要点 |
| :--- | :--- | :--- |
| P0-1 | ⚠️ 部分闭环 | 依据准确；`ClaudeParserEvent` 联合类型（L18-22）缺 `tool_call_updated`；`activeToolBlocksByIndex` 无消息边界清理 |
| P0-2 | ⚠️ 部分闭环 | 依据全部准确；`dag-orchestrator` 侧缺非空 `content` 定义；合成文案污染历史提示词 |
| P0-3 | ✅ 闭环 | `tokens.css:138-140`、`left-center.test.tsx:1936-1937`、`V4-MASTER-PLAN.md:16` 均准确 |
| **P0-4** | ❌ **前提不成立，必须撤回** | `commands.rs:127-140` 明确放行括号，注释 L124-126 + 单测 L329-362 已覆盖；`line/column` 与 `--goto` 已实现 |
| P0-5 | ⚠️ 禁令正确但整体冗余 | 依据准确；整个读文件接口与已上线 `WorkspaceFileService` 重复 |
| P1-1 | ⚠️ 部分闭环 | `migrations.ts:360/379-404/508-522` 准确；子任务工作树查询对 Codex/OpenCode 必然落空 |
| P1-2 | ⚠️ 部分闭环 | 依据准确（行号 ±1）；子任务流与渲染 memo 存在新漏洞 |
| P1-3 | ✅ 闭环 | `codex-notification-mapper.ts:250-275`、`driver-utils.ts:90-113` 完全准确 |
| P1-4 | ⚠️ 部分闭环 | 依据准确；缺 `EventsLogRepository` 按 run_id 查询方法；`redactSecrets` 默认 4096 截断 |
| P1-5 | ⚠️ 方向闭环、前提部分失真 | §1(2)「不支持 GFM 表格/无语法高亮」不成立（`MarkdownView.tsx:513-528/698-746`、`L19-22`）；`isSafeMarkdownHref` 在 L42 非 L10-36 |
| P1-6 | ✅ 闭环 | `chat-store.ts:952-1043`、`delta-envelope.ts:667`、`channels.ts:552-592` 准确 |
| P1-7 | ❌ 未闭环 | 仍遗漏 5 个高危测试文件 |
| P1-8 | ✅ 闭环 | `delta-envelope.ts:969-980`、`dag-orchestrator.ts:2650-2668` 准确 |
| P1-9 | ✅ 闭环（需补 2 条约束） | `session-overlay.ts:134-150`、`prompt-assembler.ts:85-154/138-144` 全部准确 |
| **P2-1** | ❌ **方向错误，必须推翻** | `rightTab` 是死状态；真实模型是 `workbench-store.ts` |
| P2-2 | ⚠️ 部分闭环 | 行号错（实际 L263-281）；补丁丢失两个外层条件 |
| P2-3 | ✅ 闭环 | — |
| P2-4 | ✅ 闭环 | 三份文档 diff 已核实与 §3.1.3 一致 |
| P2-5 | ✅ 闭环 | — |
| P2-6 | ✅ 闭环 | `driver-run-service.ts:66` 准确 |
| P2-7 | ⚠️ 闭环但引用错 | `tool_call_finished` 实际 L1044-1057（规范写 L1018-1031） |
| P2-8 | ✅ 闭环 | — |
| P2-9 | ⚠️ 部分闭环 | 落库路径 ✅；512 KiB 端点遗漏 `maxLength` |
| P2-10 | ✅ 闭环 | `v4-runtime-routes.ts:313-327`、L410 准确 |
| P2-11 | ⚠️ 闭环但文件已存在 | `lib/syntax-highlight.ts` 已存在（289 行），§4 标为「新增」 |
| P2-12 | ❌ 不可实现 | `spawn_whitelisted_editor` 是 fire-and-forget，无失败信号 |

**统计**：✅ 完全闭环 9 项 / ⚠️ 部分闭环 13 项 / ❌ 未闭环或错误 4 项。

---

## 2. P0 阻断项（5 条，必须全部处置）

### P0-1 · §3.6.1(1) 与已上线 `WorkspaceFileService` 全面重复，形成两套并行安全模型

**源码证据**

- `packages/daemon/src/services/workspace-file-service.ts`（1176 行，HEAD 已提交）
  - `resolveEffectiveRoot()` **L447-498**：virtual → `null`；git+channelId → 活动频道 worktree（**`fs.existsSync` 守卫**，L458）→ 活动计划 `integrationWorktreePath`（`existsSync` 守卫，L490）→ `workspace.repoPath`（L497）。**即 §3.6.1(1) 声称要新建的「三级根解析 + Worktree 回收优雅降级」**
  - `resolveTargetFile()` **L627-735**：绝对路径折回相对（L648-658）、`.git` 元数据 `403 PATH_FORBIDDEN`（L652/L712）、外部路径 `collectExternalProvenanceSet()`（**L572**）白名单 + `403`（L671/L682）、`isSensitiveDeniedPath()`（**L252**）拦截 stateDir、遍历 `403`（L709）
  - `resolveCanonicalPath()` **L206-231**：对**最近存在的祖先**跑 `realpathSync.native` —— 即本轮追问的「不存在文件」处理
  - 常量 **L26-28**：`MAX_FULL_READ_BYTES = 1 MiB` / `TRUNCATED_TEXT_BYTES = 256 KiB` / `BINARY_SNIFF_BYTES = 8 KiB`，与规范提出的 `1 MiB` / `8192` 一致
- `packages/daemon/src/server/v4-file-routes.ts` **L150-163**（`GET /api/workspaces/:id/files/content` → `getFileContent`）、**L166-207**（`/files/raw`）
- `packages/shared/src/api/v4-files.ts` **L83-119**：`GetWorkspaceFileContentQuerySchema` / `FileContentFileResponseSchema`（已含 `resolvedPath`/`displayPath`/`isExternal`/`isBinary`/`truncated`/`content`/`diskSha256`/`gitStatus`）
- `packages/web/src/client/lib/api-client.ts` **L885**：前端已在调用

**触发场景与失败机制**

§1(5) 断言「daemon 尚无安全读取工作区/工作树文件内容的 REST 接口」——**事实不成立**。按规范新建 `GET /api/workspaces/:id/file`（与既有 `/files/content`、`/files/raw` 仅差一个字符层级）后，同一能力存在**两套独立安全校验**：既有走 `resolveCanonicalPath` + `isSensitiveDeniedPath` + provenance 集合；新走逐段 `lstatSync` + ADS 拦截 + `inspectedFiles` 白名单。两者对符号链接、UNC、`\\?\` 前缀、外部路径的判定必然漂移，任一侧的后续安全修复都会漏掉另一侧。

**精确修正方案**

1. **删除 §3.6.1(1) 的新建接口方案**，标题下改写为：「复用并扩展既有 `WorkspaceFileService.getFileContent()` 与 `GET /api/workspaces/:id/files/content`；**不新增 `/api/workspaces/:id/file`**。」
2. 新增字段以**可选扩展**并入 `FileContentFileResponseSchema`（`v4-files.ts:98-113`）：`sourceRoot: FilePreviewSourceRootSchema.optional()`、`degraded: z.boolean().optional()`、`totalLines`/`totalBytes`；daemon 侧在 `getFileContent()`（`workspace-file-service.ts:987`）内填充。
3. §3.6.1(1) 中真正有价值的安全增量（**逐段 `lstatSync` 拒软链/Junction、拦截 NTFS ADS `a.txt:secret`**）改为**在 `resolveTargetFile()`（L627）内补强**，保留既有 `isSensitiveDeniedPath` / `isGitMetadataPath` 判定，不重写。
4. §4 改动清单新增两行：
   - `daemon | packages/daemon/src/services/workspace-file-service.ts | 修改 | resolveTargetFile 补逐段软链/ADS 拦截；getFileContent 补 sourceRoot/degraded/totalLines/totalBytes`
   - `shared | packages/shared/src/api/v4-files.ts | 修改 | FileContentFileResponseSchema 扩展可选字段`
   并**删除**原「`packages/shared/src/api/v4-diff.ts`（或新增 `files.ts` 并导出）」条目。
5. §1(5) 现状描述改为：「daemon 已有 `GET /api/workspaces/:id/files/content`（`workspace-file-service.ts`），但**缺少 `sourceRoot`/`degraded` 降级标记、逐段软链与 ADS 拦截**，且前端 `FileWorkbenchViewer` 尚未与蓝色文件引用打通」。

---

### P0-2 · §3.6.2 建立在死状态 `rightTab` 上，将与既有 `workbench-store` 标签体系形成第二套并行导航模型

**源码证据**

- `packages/web/src/client/stores/types.ts` **L36**：`export type RightWorkbenchTab = 'dag' | 'stream' | 'diff';`；**L146**：`readonly rightTab: RightWorkbenchTab;`
- `packages/web/src/client/stores/app-store.ts` **L350** `rightTab: 'dag'`、**L936-937** `setRightTab(rightTab) { set({ rightTab, rightPanelOpen: true, diffPaneCollapsed: false }); }`
- **全仓 grep `rightTab`：仅上述 4 处命中，零组件读取 —— 该状态是死状态**
- 真实模型 `packages/web/src/client/stores/workbench-store.ts`：
  - **L17**：`export type FileTabMode = 'rendered' | 'source' | 'diff' | 'image';`
  - **L25-37**：`FileWorkbenchTab { kind:'file'; path; displayPath; pinned; mode; isExternal; lineStart?; lineEnd?; column?; notice? }` —— **行号定位字段已存在**
  - **L41-46**：`ChannelWorkbenchState { open; tabs; activeTabId; previewTabId }`
  - **L48-60**：`OpenFileTabRequest { intent: 'content' | 'diff'; source: 'chat' | 'tree' | 'quick_open' | 'markdown_link'; lineStart?; lineEnd?; column?; effectiveRoot?; isDeleted? }`
  - **L84**：`setTabMode(channelId, tabId, mode)`
- `packages/web/src/client/components/layout/RightWorkbench.tsx` **L480-491** 消费 `channelWb.tabs` / `activeTabId`；**L572-574** `activeTab.kind === 'file' && activeTab.mode === 'diff'`；**L1098-1102** 渲染 `<FileWorkbenchViewer activeTab={activeTab} …>`
- `packages/web/src/client/components/workbench/FileWorkbenchViewer.tsx`（1108 行，已存在）**L306**：`await openExternalEditor(editor, resolvedDiskPath, { line, column })`
- `packages/web/src/client/components/stream/CenterEditorialStream.tsx` **L1084 / L1217**：`onOpenFilePath={handleOpenContentFile}`
- `packages/web/src/file-workbench.test.tsx` **L227-279**：断言 tab 生命周期、`pinned`、`mode: 'rendered' | 'diff'`

**触发场景与失败机制**

§3.6.2(1) 要求「扩展 `RightWorkbenchTab` 增加 `'file'`」并新增 `openFilePreview()` 设置 `rightTab: 'file'`。实施后：`openFilePreview` 写入的 `rightTab` **没有任何组件读取** → 用户点击蓝色文件链接**不会打开任何面板**；若为「让它生效」而在 `RightWorkbench` 中新增 `rightTab === 'file'` 分支，则与既有 `channelWb.tabs` / `activeTabId` / `FileTabMode` 并存 → 右侧面板出现**两套互不感知的模式切换**（`文件内容 | 代码变更` 分段按钮 vs 既有 tab 栏 + `mode` 切换），状态互相覆盖。§3.6.2(3) 的新建 `FilePreviewPane.tsx` 也与 1108 行的 `FileWorkbenchViewer.tsx` 功能重复。

**精确修正方案**

1. **删除 §3.6.2(1) 全部内容**（含 `RightWorkbenchTab` 扩展、`previewFileTarget`、`openFilePreview`），改写为：
   > 「右侧双模式**复用既有 `useWorkbenchStore`**：`FileWorkbenchTab.mode`（`workbench-store.ts:17`）已支持 `'rendered' | 'source' | 'diff' | 'image'`。点击蓝色文件引用时调用既有 `openFileTab({ channelId, workspaceId, path, intent: 'content', source: 'chat', lineStart, lineEnd, column })`（`workbench-store.ts:48-60`），并 `setTabMode(tabId, 'rendered')`；点击 `ChangedFilesStrip` 时调用 `openFileTab({ …, intent: 'diff' })`。**不新增 `rightTab` 值、不新增 `previewFileTarget`、不新增 `FilePreviewPane.tsx`**。」
2. **删除 §3.6.2(3) 中 `FilePreviewPane.tsx` 的新建条目**；`FileWorkbenchViewer.tsx` 已有行号列与 `lineStart/lineEnd` 高亮，仅需补「`degraded === true` 时显示主工作区降级提示条」与「`查看变更` 一键切 `mode: 'diff'`」。
3. **§7 修订记录 P2-1 行必须改写**为：「~~复用 `RightWorkbenchTab`~~ → **更正：`rightTab` 为死状态（`app-store.ts:350/936` 无消费者），真实模型为 `workbench-store.ts` `tabs`/`FileTabMode`；方案改为复用 `openFileTab` + `setTabMode`**」。
4. §4 中 `web | …/stores/types.ts` 的 `RightWorkbenchTab` 改动条目删除，改为 `web | packages/web/src/client/stores/workbench-store.ts | 修改 | openFileTab 补充 source:'chat' 蓝色引用入口与 degraded 提示`。

---

### P0-3 · §3.6.3(2) 的 `.cmd` 分支混用 `.raw_arg` 与独立 `.arg()`，会触发 `cmd.exe /s /c` 首尾引号剥离导致启动失败

**源码证据**

- `packages/desktop/src-tauri/src/commands.rs`
  - **L162-174** `build_windows_cmd_raw_args()`：把**整条命令行**包成**单个外层双引号**的 `raw_arg`：
    ```rust
    Ok(format!("\"{}\"", quoted_parts.join(" ")))
    // → """C:\Program Files (x86)\...\code.cmd" "--goto" "D:\project\app\(auth)\page.tsx:42:1"""
    ```
  - **L212-214**：`Command::new(comspec).args(["/d","/s","/c"]).raw_arg(&raw_cmdline)` —— **当前实现已是正确范式**
  - **L124-126** 文档注释：`Parentheses ( and ) are safe literal characters inside double quotes`
  - **L127-140** `validate_safe_cmd_arg()`：拒绝 `& | < > ^ % ! " \r \n \0`，**放行 `(`、`)`、空格**
  - **L142-159** `build_editor_args()`：使用 **`--goto`**（非 `-g`）
  - **L329-362** 单测：断言 `C:\Program Files (x86)\...\code.cmd` 与 `D:\project\app\(auth)\page.tsx:42:1` **通过校验**
  - **L364-395** 单测：断言 `--goto` 与上述外层引号格式
  - **L40-45** `open_external_editor(editor, target_path, line: Option<u32>, column: Option<u32>)` —— **签名已是规范提议的形态**
- `packages/web/src/client/lib/desktop-bridge.ts` **L114-129**：已传 `{ editor, targetPath, line?, column? }`
- `packages/web/src/client/components/workbench/FileWorkbenchViewer.tsx` **L306**：已带 `line/column` 调用

**触发场景与失败机制**

§3.6.3(2) 要求「`.cmd` 启动器路径继续经 `raw_arg`，`-g` 与 `goto_target` 作为独立 `Command::arg` 传入」。Rust 标准库的 Windows 引号规则与 `cmd.exe /s /c` 剥离规则叠加后产生两种失败：

- **情形 A（全部走 `.arg()`）**：拼出 `cmd.exe /d /v:off /s /c -g "D:\dir\oauth(1).html:426:1"`。`/c` 之后首字符是 `-g` 而非 `"`，`/s` 不触发剥离，cmd 把 `-g` 当命令名 → `'-g' is not recognized as an internal or external command` → **启动失败**。
- **情形 B（启动器 `raw_arg` + 其余 `.arg()`，即规范原文）**：拼出 `cmd.exe /d /v:off /s /c "C:\Program Files\Microsoft VS Code\bin\code.cmd" -g "D:\dir\oauth(1).html:426:1"`。首字符是 `"`，`/s` 规则**剥掉首引号与全串最后一个引号** → `C:\Program Files\Microsoft VS Code\bin\code.cmd" -g "D:\dir\oauth(1).html:426:1`，启动器路径的**闭合引号被当成「最后一个引号」吃掉** → cmd 解析出错误 token → **启动失败**。

规范 §3.6.3(2) 的「实现细节注意」把风险推给「在 Rust 单元测试中实测验证」，**这不是设计决策**。同时规范提议把 `--goto` 改为 `-g`，会直接打破 L364-395 既有单测。

**精确修正方案**

1. **§3.6.3 整节重写为「已实现，仅做增量加固」**，删除签名重构、`-g` 切换、`validate_safe_target_arg` 拆分。保留内容仅：
   - **保持 `build_windows_cmd_raw_args()`（L162-174）的「单一外层引号 `raw_arg`」策略不变**；在 §3.6.3(2) 明确写入禁令：「**严禁在 `.cmd` 分支混用 `.raw_arg` 与 `.arg()`；`-g`/`--goto` 与目标路径必须全部由 `build_windows_cmd_raw_args` 拼入同一个外层引号串后再 `raw_arg` 一次传入**」。
   - 保留 `--goto`（**不改 `-g`**），避免破坏 `commands.rs:364-395` 单测。
   - `["/d","/s","/c"]` → `["/d","/v:off","/s","/c"]`（L213）作为**可选加固**保留；因 `validate_safe_cmd_arg`（L131-138）已拦截 `!` 与 `%`，`/v:off` 属纵深防御。
   - `TARGET_NOT_FOUND` 结构化前缀：把 L54/L56 错误串改为 `"TARGET_NOT_FOUND: {…}"`（`desktop-bridge.ts:121` 已有 `throw new Error(...)` 通道，可直接 `startsWith` 判断）。
2. **§7 修订记录 P0-4 行必须撤回并改写**为：「**首轮结论错误**。`commands.rs:127-140` `validate_safe_cmd_arg` 放行括号，注释 L124-126 与单测 L329-362 已覆盖；`open_external_editor` 已有 `line/column`（L43-44）与 `--goto`（L142-159），`desktop-bridge.ts:114-129` 与 `FileWorkbenchViewer.tsx:306` 已端到端打通。**本项无缺陷，改为仅加固 `/v:off` 与 `TARGET_NOT_FOUND` 错误码**」。
3. §5.1 中 `commands.rs` 行改为「**L127-140**（`validate_safe_cmd_arg`）/ **L162-174**（`build_windows_cmd_raw_args`）/ **L328-395**（既有单测）」，迁移策略改为「**零破坏直通**：新增断言覆盖 `/v:off` 参数与 `TARGET_NOT_FOUND` 前缀；既有 L329-395 断言原样通过」。

---

### P0-4 · §3.2.3(3) 四态终态机被 `CenterEditorialStream` 既有 `useMemo` 击穿，`completed_pending_persist` 会被立即移出渲染

**源码证据**

- `packages/web/src/client/components/stream/CenterEditorialStream.tsx` **L280-314**（`useMemo`）：
  ```ts
  for (const stream of Object.values(liveStreamsByRunId)) {
    if (stream.channelId !== activeChannel.id) continue;
    const isSubtaskStream = stream.subtaskId !== undefined || stream.sessionId.startsWith('sub_');
    if (stream.status === 'running') { … channelStreams.push(stream); continue; }
    if (stream.status === 'failed' && !isSubtaskStream) { …superseded 检查… channelStreams.push(stream); }
    // ← status === 'completed' 与新增的 'completed_pending_persist' 均无分支，直接被丢弃
  }
  ```
- `packages/web/src/client/stores/chat-store.ts` **L1081-1084**：`agent.turn_completed` → `status: 'completed'`（现状）
- `packages/web/src/client/stores/chat-store.ts` **L750-764**：`message.created` 只 `upsertMessage`，**不触碰 `liveStreamsByRunId`**（P1-2 原始缺陷确认存在）

**触发场景与失败机制**

§3.2.3(3) 要求 `turn_completed` 后置为 `completed_pending_persist` 并「保持原位渲染（消除断档闪烁）」。但 §3.2.3 与 §4 **均未提及修改 L280-314 的过滤逻辑**。实施后：流一旦进入 `completed_pending_persist`，`channelStreams` 立刻不再包含它 → 实时流从 DOM 消失 → 5000ms 后或 `message.created` 到达时才由落库消息补位。**设计目标（消除闪烁）100% 落空，且新增 5000ms 空窗期，比现状更差**。

**精确修正方案**

§3.2.3(3) 的 `running → completed_pending_persist` 条目下新增**强制渲染契约**：

> 「`CenterEditorialStream.tsx` **L280-314** 的 `channelLiveStreams` 过滤必须同步扩展为：
> ```ts
> if (stream.status === 'running' || stream.status === 'completed_pending_persist') {
>   if (isSubtaskStream) { subtaskStreamCount += 1; } else { runningCount += 1; channelStreams.push(stream); }
>   continue;
> }
> ```
> 且 `runningChannelStreamCount` **只统计 `status === 'running'`**（避免「仍在运行」徽标在等待落库期间误亮）。§4 的 `CenterEditorialStream.tsx` 行须显式列出「L280-314 终态过滤扩展」。」

§5.2(3) 新增用例：「`completed_pending_persist` 流在 `message.created` 到达前始终保留在 `#center-stream` DOM 中，且不计入运行计数」。

---

### P0-5 · `tool_call_updated.input` 无体积上限，超大编辑补丁会触发 EventBus 慢消费者断连并撑爆 `events_log`

**源码证据**

- `packages/daemon/src/bus/payload-sanitizer.ts` **L40-196** `sanitizeEventPayload()`：O(V+E) 深拷贝，**无任何长度/字节截断**；对非 JSON 结构（`Date`/`Map`/`Buffer`/class 实例/循环引用/自有 `toJSON`）**抛 `TypeError`**（L34-38 文档、L100-160 各分支）
- `packages/daemon/src/bus/event-bus.ts`
  - **L29**：`export const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024; // 1 MiB`
  - **L303-307**：`publish()` → `sanitizeEventPayload` → `eventsLog.append(payload)`（**整包 JSON 入 SQLite**）
  - **L313**：逐订阅者发送序列化帧
  - **L897-910** `sendSerializedFrame()`：`currentBuffered + frameBytes > maxBufferedBytes` → **`closeAndDetachSubscriber(sub, 'slow_consumer_buffer', …)`**
  - **L608-609**：`maxClientFrameBytes = 16_384`（`security/ws-auth.ts:13`）**仅约束入站客户端帧，不约束出站**
- `packages/daemon/src/server/driver-run-service.ts` **L1247-1252**：`record.events.push(ev)` 后 `publishCanonicalAgentEvent(ev, …)` —— 事件同时驻留内存与落盘
- `packages/daemon/src/drivers/claude-code/claude-stream-parser.ts` **L385-412** `emitToolCallStarted()`：**L408** `input: block['input']` 直传
- `packages/daemon/src/db/migrations.ts` **L57-69**：`events_log.payload_json TEXT NOT NULL CHECK (json_valid(payload_json))`（无大小约束）

**触发场景与失败机制**

§3.2.2(1) 要求在 `content_block_stop` 发出**携带完整 `input`** 的 `tool_call_updated`。Claude Code 的 `Write`（整文件 `content`）、`Edit`/`MultiEdit`（`old_string`/`new_string`）、`NotebookEdit` 的 `input` 可达数百 KB 至数 MB。规范对 `outputPreview` 设了 8 KiB 落盘预算，**对 `input` 未设任何上限**。后果链：

1. `sanitizeEventPayload` 深拷贝数 MB 对象（CPU 尖峰）；
2. `events_log.payload_json` 写入数 MB 行（表体积暴涨，`pruneBeforeSeq` 前持续占用）；
3. 出站帧 > 1 MiB 或叠加缓冲后 > 1 MiB → **Web 客户端 WebSocket 被 `slow_consumer_buffer` 关闭**，本轮流式输出在用户眼前中断；
4. `record.events` 内存常驻，`disposeSession`（L2118-2126）前不释放。

**精确修正方案**

§3.2.2(1) 的 `content_block_stop` 条目后新增**强制体积契约**：

> 「发出 `tool_call_updated{input}` 前必须做**投影 + 预算裁剪**：
> 1. 序列化预算 `MAX_TOOL_INPUT_EVENT_BYTES = 65_536`（64 KiB UTF-8）。先 `JSON.stringify(mergedInput)`，超预算则**按字段白名单投影**：仅保留 `extractToolTargets()`（`drivers/core/tool-categorizer.ts:291`）读取的 `PATH_INPUT_KEYS` / `CWD_INPUT_KEYS` / `command` 字段；`old_string`/`new_string`/`content`/`patch` 等大文本字段替换为 `{ __truncated: true, originalBytes: N, head: <前 2048 UTF-8 字节，UTF-8 安全切分> }`。
> 2. 新增可选字段 `inputTruncated: z.boolean()`（与 `input` 一并加入 `canonical-agent-event.ts:70-78`），置 `true` 时前端 Shell 卡片显示「参数过长已省略」。
> 3. `daemon` 在 `publishCanonicalAgentEvent` 之前完成裁剪（`driver-run-service.ts:1248` 之前），确保 `events_log` 与 WS 广播均不携带原始 MB 级 payload。」

§5.2(1) 新增用例：「`Write` 工具 3 MB `content` 的 `input_json_delta` 累积后，发出的 `tool_call_updated.payload.input` 序列化后 ≤ 64 KiB 且 `inputTruncated === true`；`EventBus` 出站帧字节数 < `DEFAULT_MAX_BUFFERED_BYTES`」。

---

## 3. P1 项（17 条，实施前必须补丁）

### P1-3 · `dag-orchestrator` 的「仅有工具无正文」回合缺少非空 `content`，会直接抛错吞掉整条回复

- **证据**：`packages/shared/src/domain/channels.ts` **L119-130** `MessageSchema`、**L125** `content: NonEmptyStringSchema`；`packages/daemon/src/db/repositories/channels.ts` **L510-517** `MessageSchema.parse({ …, content: input.content, … })`；`packages/daemon/src/planner/dag-orchestrator.ts` **L2644** / **L3404** `if (trimmedText.length > 0)`、**L2684** / **L3448** `content: trimmedText`
- **机制**：§3.2.2(4) 只为 `delta-envelope.ts` 规定了合成文案 `已完成 ${toolCallCount} 项工具操作。`，对 `dag-orchestrator` 两条落库路径**未作规定**。放宽守卫后 `trimmedText === ''` 传入 `create()` → `MessageSchema.parse` 抛 `NonEmptyString` → 整条回复丢失（正是 P0-2 要防的失败模式）
- **修正**：§3.2.2(4) 补：「**`dag-orchestrator.ts` L2644 与 L3404 两条路径必须与 `delta-envelope.ts` 采用同一合成文案与 `metadata.toolOnlyTurn = true`**：`content = \`已完成 ${toolCallCount} 项工具操作。\``，并把该常量提取到 `packages/daemon/src/planner/turn-timeline.ts` 的 `TOOL_ONLY_TURN_CONTENT(toolCallCount)` 供三处共用。」

### P1-4 · 合成兜底 `content` 会污染下一轮增量转录与提示词历史

- **证据**：`packages/daemon/src/group/delta-envelope.ts` **L416-446** `buildDeltaTranscript()`（**L437** `blocks.push(\`[${getName(msg.senderAgentId)}]: ${msg.content}\`)`）、**L681-682** `buildPrompt()`、**L664-680** `loadMessagesAfter()`（**L667** `listAfterId(channelId, cursor, 500)`）；`packages/daemon/src/planner/dag-orchestrator.ts` **L2457-2473**（`buildDirectPrompt` → `buildDeltaTranscript`）、**L2607-2609**（stale-session 全量重放 `loadMessagesAfter(rawChannel.id, 0)`）、**L2703** / **L3467** `concurrentUnseen`
- **机制**：§3.2.2(5) 要求 `fields: 'content_only'`（`metadata` 置 `{}`）。合成文案会以**智能体第一人称**进入下一轮 transcript，模型可能误以为上一轮自己说过这句话；同时 `content_only` 投影丢弃 `metadata.toolOnlyTurn`，调用方**无法识别并过滤**这类消息。§3.2.4 的 `safeBuildTurnMessageMetadata` 退回 `legacyBase` 时还会丢掉 `toolOnlyTurn`，进一步掩盖该标记
- **修正**：§3.2.2(5) 新增：「`fields: 'content_only'` 投影必须**保留 `metadata.toolOnlyTurn` 布尔位**（SQL 侧 `json_extract(metadata_json, '$.toolOnlyTurn')` 或投影中单列）；`buildDeltaTranscript`（`delta-envelope.ts:416`）与 `buildDirectPrompt`（`dag-orchestrator.ts:2467`）对 `metadata.toolOnlyTurn === true` 的消息**渲染为 `[<name>]: （本轮仅执行了工具操作，无自然语言输出）`**，不注入合成文案。」§3.2.4 的 `legacyBase` 回退清单补入 `toolOnlyTurn`

### P1-5 · `pruneTerminalStreams` 在「新 `turn_started`」时清理会误删尚未落库的 `completed_pending_persist` 流

- **证据**：§3.2.3(3) 原文「在同一频道收到新用户消息或新 `agent.turn_started` 时，清除已过期的终态流条目」；`packages/web/src/client/stores/chat-store.ts` **L1109-1115**（`turn_started` 追加 `activeRunIdsByChannel`）、**L1130-1133**（写回 `liveStreamsByRunId`）
- **机制**：`completed_pending_persist` 是「待落库」而非「终态」。若被当终态清除，其 5000ms 定时器被 `clearTimeout` → 若 `message.created` 永不达（daemon 落库失败），**用户已看到的输出静默消失**，违反 §3.2.3(3) 「不让用户已看到的内容凭空消失」的承诺
- **修正**：§3.2.3(3) 明确：「`pruneTerminalStreams` 的判定集合为 `status ∈ {'completed','failed'}`，**`completed_pending_persist` 必须排除**，且不得清除其定时器；`completed_pending_persist` 仅由 `message.created`（runId 命中）、5000ms 超时、`abortChannel`、`reconcileAfterDaemonReconnect` 四条路径收敛。」

### P1-6 · 子任务流永远不会收到 `message.created`，四态机将把它们全部误标为 `not_persisted`

- **证据**：`packages/daemon/src/planner/dag-orchestrator.ts` **L1238** `subtaskRunId = EntityIdSchema.parse(\`sr_${this.idGenerator()}\`)`、**L1261-1280** 发布 `subtask_run.started`、**L1831-1844** / **L1928-1942** 发布 `subtask_run.finished`；**L1244-1844 区间内无 `messagesRepo.create`**（仅 L2342/L2680/L3146/L3444 四处，均非子任务路径）；`packages/shared/src/events/domain-events.ts` **L236-240** 子任务事件族；`packages/web/src/client/stores/chat-store.ts` **L875-912**（`subtask_run.output` 更新 `liveStreamsByRunId[driverRunId]`）、**L1102-1105** `isSubtaskStream`
- **机制**：子任务流确实驻留在 `liveStreamsByRunId` 且会收到 `agent.turn_completed`。按 §3.2.3(3) 进入 `completed_pending_persist` → 5000ms 后 `loadMessages(channelId, lastKnownMsgId)`（`chat-store.ts:406-409`，`limit: 500`）→ 必然未命中 → 转为 `failed(not_persisted)` 并显示「本轮响应未能完成落库」。**每个子任务完成都会产生一次误报 + 一次 500 条消息的无效拉取**
- **修正**：§3.2.3(3) 新增：「**子任务流豁免**：`isSubtaskStream === true`（`subtaskId !== undefined || sessionId.startsWith('sub_') || knownSubtaskMeta !== undefined`，同 `chat-store.ts:1102-1105`）的流**不进入 `completed_pending_persist`**，收到 `agent.turn_completed` 后保持既有 `status: 'completed'` 行为，并由 `subtask_run.finished` 驱动 `pruneTerminalStreams(channelId)` 回收。」

### P1-7 · `previewFileTarget` / 文件预览态在频道切换时无清理，`Ctrl+\` 会在 `virtual` 工作空间永久解锁

- **证据**：`packages/web/src/client/App.tsx` **L402-446** 频道切换 effect：**L408-413**（`activeChannel === undefined` → `setDiffPaneCollapsed(true)`，**未清 `previewFileTarget`**）、**L415-422**（频道变更 → `setDiffPaneCollapsed(!savedOpen)`，**未清 `previewFileTarget` / 未重置 `rightTab`**）；**L165-212** 窄屏 effect（**L175/L183** `setDiffPaneCollapsed(true)`，同样无清理）；**L263-281** `Ctrl+\` 守卫
- **机制**：① 切到新频道后 `previewFileTarget` 仍指向旧频道 worktree 下的路径，`FilePreviewPane` 会用新 `channelId` 重新解析 → 404 或错误降级；② §3.6.2(2) 新守卫使 `virtual` 工作空间（`repoPath === null`，`workspace.ts:17-18`）在点过一次文件链接后**永久允许 `Ctrl+\` 展开右侧面板**，而该空间本无文件可读；③ `openFilePreview` 设 `splitActivePane: 'diff'`（窄屏），切换频道时不复位，用户会落在空的 Diff 面板上
- **修正**：§3.6.2 新增第 4 条「**预览态生命周期**」：
  > 「`selectChannel` / 工作空间切换 / `activeChannel === undefined`（`App.tsx:408`）时必须同步：`previewFileTarget = null`、`rightTab: 'file' → 'diff'`（若采纳 P0-2 的 `workbench-store` 方案，则由其 `setChannelState` 清理 `previewTabId`）、窄屏下 `splitActivePane = 'stream'`。`Ctrl+\` 守卫改为 `state.activeView === 'workspaces' && ws !== undefined && (!state.diffPaneCollapsed || (state.previewFileTarget !== null && state.previewFileTarget.workspaceId === ws.id))`。」

### P1-8 · §3.6.1(1) 步骤 1 的子任务工作树查询对 Codex / OpenCode 必然落空

- **证据**：`packages/daemon/src/planner/dag-orchestrator.ts` **L1238**（`subtask_runs.id = sr_*`）、**L1471-1480**（`subtaskRunsRepo.update(subtaskRun.id, { processRunId: info.processRunId })`）；`packages/daemon/src/drivers/_shared/driver-process-info.ts` **L9-18**：`processRunId`「equals the daemon `runId` for single-process drivers (claude-code, pi, codex exec fallback, opencode run fallback), `${runId}_appsrv` for the codex app-server transport and `${runId}_serve` for the opencode serve transport. **Consumers must look this id up VERBATIM; never strip or parse suffixes off it.**」；`packages/daemon/src/db/migrations.ts` **L379-404**（`subtask_runs` 无 `driver_run_id` 列）
- **机制**：`WHERE process_run_id = ? OR id = ?`：① `id = runId` 永不匹配（`sr_*` 前缀）；② `process_run_id = runId` 仅对 claude-code / pi / codex-exec-fallback / opencode-run-fallback 成立，**对 codex app-server 与 opencode serve 必然落空** → 静默降到频道工作树 → 用户看到错误文件版本（隔离分支 vs 主仓库），且 `sourceRoot` 误报为 `channel_worktree`
- **修正**：§3.6.1(1) 步骤 1 改为：「新增**必填**查询参数 `subtaskId`（前端已有 `subtaskDriverRunMetaByRunId`，`chat-store.ts:892-895`）。服务端按 `subtasks.id = subtaskId` 直取 `subtask_worktree_path`（`migrations.ts:360`）。**若仅提供 `runId`**，则按 `process_run_id IN (runId, runId || '_appsrv', runId || '_serve')` 查询（后缀集合来自 `driver-process-info.ts:11-13`，须以**白名单常量**而非字符串解析实现）。移除 `id = runId` 条件。」

### P1-9 · `inspectedFiles` 白名单比对会因相对路径 + `realpathSync.native` 抛错而失效

- **证据**：`packages/daemon/src/group/delta-envelope.ts` **L448-471** `normalizeInspectedPath()`：repo 内 → **workspace 相对 POSIX 路径**（**L459-464** `path.relative`）；repo 外或 `repoPath === null` → **L467-470** 回退为 `trimmed.replace(/\\/g,'/').replace(/^\.\//,'')`（保留绝对形态）；**L477-508** `extractInspectedFiles()`；`packages/daemon/src/planner/dag-orchestrator.ts` **L2648** / **L3411** 复用同一函数
- **机制**：§3.6.1(1) 步骤 3 要求「收集 `inspectedFiles`，逐一经 `realpathSync.native` 规范化后与 `realTarget` 比对」。但仓库内条目是**相对路径**（如 `src/foo.ts`），`fs.realpathSync.native('src/foo.ts')` 会**相对 daemon 进程 `cwd` 解析**（不是 workspace root）→ 路径错位，且大概率抛 `ENOENT`（规范未定义该错误处理）→ 真正的外部文件白名单可能因异常中断整个校验，或仓库内文件被误判为「外部未授权」
- **修正**：§3.6.1(1) 步骤 3 改为：
  > 「对每个 `inspectedFiles` 条目 `p`：
  > 1. `abs = isAbsolute(p) ? p : path.resolve(realRoot, p)`（**必须以 `realRoot` 为基准，而非进程 cwd**）；
  > 2. `try { real = stripWindowsVerbatimPrefix(fs.realpathSync.native(abs)) } catch (ENOENT/ENOTDIR) { continue }`（**条目不存在则跳过，不得中断校验**）；
  > 3. 若 `isPathInsideRoot(real, realRoot)` → 归入步骤 2（工作区内路径），不参与外部白名单；
  > 4. 仅步骤 3 未覆盖的条目与 `realTarget` 比对（`win32` 下 `normalizeComparablePath` 大小写不敏感，POSIX 精确）；
  > 5. 未命中 → `403 PATH_OUTSIDE_WORKSPACE`。」

### P1-10 · §3.6.1 未定义不存在文件 / 权限错误的 HTTP 映射，且未处理 `virtual` 工作空间

- **证据**：`packages/daemon/src/services/workspace-file-service.ts` **L206-231** `resolveCanonicalPath()`、**L429-441** `requireWorkspace()`（`404 WORKSPACE_NOT_FOUND` / `400 INVALID_ID`）、**L640**（`400 INVALID_PATH`）、**L652/671/682/709/712**（`403 PATH_FORBIDDEN`）；`packages/daemon/src/planner/diff-revert-service.ts` **L217-230**（逐段 `lstatSync`，`ENOENT` 时 `break`，不报错）；`packages/shared/src/domain/workspace.ts` **L17-18** `repoPath: NonEmptyStringSchema.nullable()`
- **机制**：§3.6.1(1) 只定义了 `400 SYMLINK_REJECTED` / `403 PATH_OUTSIDE_WORKSPACE` / `400 NOT_A_REGULAR_FILE`，**完全没有 `404`**。而规范自身要求「最终路径经 `fs.realpathSync.native(fullPath)` 后再次校验包含性」——该调用对不存在的文件**抛 `ENOENT`**，未捕获则冒泡为 `500`。`openSync` 的 `ENOENT`/`EACCES`/`EPERM`、`lstatSync` 的 `ENOTDIR`（中间段是文件）均无映射。`virtual` 工作空间 `repoPath === null` 时步骤 3 兜底无值，也未定义行为
- **修正**：§3.6.1(1) 新增「**错误码映射表**」：

  | 触发 | HTTP | code |
  | :--- | :--- | :--- |
  | `workspace.repoPath === null`（virtual） | `409` | `WORKSPACE_HAS_NO_FILES` |
  | query `path` 缺失/空/含 NUL/含控制字符 | `400` | `INVALID_PATH` |
  | 含 `..`/`.`/盘符前缀/UNC/`.git` 元数据/段内 `:`（ADS） | `400` | `INVALID_PATH` |
  | 任一段 `lstatSync` 为符号链接/Junction | `400` | `SYMLINK_REJECTED` |
  | `lstatSync`/`realpathSync.native`/`openSync` 抛 `ENOENT`/`ENOTDIR` | `404` | `FILE_NOT_FOUND` |
  | `openSync` 抛 `EACCES`/`EPERM` | `403` | `FILE_PERMISSION_DENIED` |
  | `fstatSync(fd).isFile() === false` | `400` | `NOT_A_REGULAR_FILE` |
  | 外部绝对路径未命中 `inspectedFiles` | `403` | `PATH_OUTSIDE_WORKSPACE` |

  并要求「`realpathSync.native` 与 `openSync` 必须各自 `try/catch` 并按上表映射，**禁止冒泡为 500**」

### P1-11 · `stripWindowsVerbatimPrefix` 在 TypeScript daemon 中不存在

- **证据**：全仓 grep `stripWindowsVerbatimPrefix` → 仅 `packages/desktop/src-tauri/src/commands.rs` **L100-109**（Rust）。`packages/daemon/src/planner/diff-revert-service.ts` **L1528** 使用裸 `fs.realpathSync.native(context.targetPath)`，**无前缀剥离**
- **机制**：§3.6.1(1) 多处把 `stripWindowsVerbatimPrefix(...)` 当作既有可复用工具（并归因于 `diff-revert-service.ts` 的「实战验证范式」）。实施时会误以为已存在；实际需新建，且 §4 改动清单未列出
- **修正**：§3.6.1(1) 首次出现处加注：「`stripWindowsVerbatimPrefix` 为**新增** helper（TS 版语义对齐 `commands.rs:100-109`：`\\?\UNC\x` → `\\x`，`\\?\x` → `x`），落位于 `packages/daemon/src/services/workspace-file-service.ts` 并 `export`」；§4 清单在 `workspace-file-service.ts` 行补「新增 `stripWindowsVerbatimPrefix`」

### P1-12 · 完整输出端点未指定 `redactSecrets` 的 `maxLength`，512 KiB 响应会被静默截断到 4 KiB

- **证据**：`packages/daemon/src/server/log-redaction.ts` **L73-95** `redactSecrets()`；**L93-94**：`const maxLength = options.maxLength ?? 4096; return out.length > maxLength ? \`${out.slice(0, maxLength)}…\` : out;`
- **机制**：§3.6.1(2) 只写「返回前统一执行 `redactSecrets` 脱敏，单次响应上限 `512 KiB`」。按默认调用，输出被截到 **4096 个 UTF-16 码元 + `…`**，远小于 512 KiB，且前端无从得知被截断（`truncated` 仍为 `false`）
- **修正**：§3.6.1(2) 改为：「`redactSecrets(raw, { secrets, maxLength: Number.MAX_SAFE_INTEGER })`（**必须显式传 `maxLength`**，禁用 4096 默认值），随后按 §3.2.2(3) 的无 `U+FFFD` UTF-8 换行边界算法截到 `512 KiB` 并置 `truncated: true`。」§5.2(5) 加用例：「> 4096 字符的完整输出经端点返回后长度 > 4096 且无尾部 `…`」

### P1-13 · `ClaudeStreamParser` 的 `activeToolBlocksByIndex` 生命周期不严密，跨消息 `index` 冲突会导致工具参数串号

- **证据**：`packages/daemon/src/drivers/claude-code/claude-stream-parser.ts` **L145-153**（实例字段）、**L171-184** `consumeSteerResult()`（**仅重置** `result` / `sawTextDeltaForMessage` / `sawThinkingDeltaForMessage`，**不重置** `startedToolCalls` / `toolCategories`）、**L324-383** `ingestStreamEvent()`（**L341-343** `if (eventType !== 'content_block_delta') return []` → **`content_block_stop` 与 `message_start` 都被丢弃**）、**L385-412** `emitToolCallStarted()`（**L398-400** 去重、**L408** `input: block['input']`）、**L18-22** `ClaudeParserEvent` 联合类型
- **机制**：`event.index` 是**每条 assistant 消息内**的块序号，跨消息从 0 重新开始。若某条消息的 `content_block_start(tool_use, index=0)` 已记录但 `content_block_stop` 未到达（流中断 / steer 注入 / abort），下一条消息的 `index=0` 会命中**上一条消息的残留记录**；§3.2.2(1) 规定 `content_block_delta`「追加到对应 `event.index` 的 `partialJson` 缓冲」→ **新工具的 `partial_json` 被拼到旧工具缓冲上** → `JSON.parse` 失败走 `{rawPartialJson}` 兜底，或解析出**属于另一个工具的参数**（错误的 `command` / `targetPaths` → 错误的蓝色文件链接与 Shell 命令行）。Map 同时无限增长
- **修正**：§3.2.2(1) 新增四条强制规则：
  > 1. **`message_start` 边界清理**：在 `ingestStreamEvent` 中显式处理 `eventType === 'message_start'` → `this.activeToolBlocksByIndex.clear()`（当前 L341 会把它丢弃，必须新增分支）。
  > 2. **`consumeSteerResult()`（L171-184）必须同步** `this.activeToolBlocksByIndex.clear()`；`startedToolCalls` / `toolCategories` 保持不清（tool_use id 全局唯一，见 L398-400 去重逻辑）。
  > 3. **`content_block_stop` 幂等**：`const rec = this.activeToolBlocksByIndex.get(index); if (rec === undefined) return [];`（缺失记录必须静默返回 `[]`，不抛错）。
  > 4. **`emitToolCallStarted()` 内标记**：当 `block['input']`（L408）已是非空对象时，`this.emittedInputCallIds.add(id)`，避免 `assistant` 帧兜底对「本次刚由 assistant 帧首发」的工具重复发一条 `tool_call_updated`。
  并把 `ClaudeParserEvent`（**L18-22**）扩展为含 `Extract<CanonicalAgentEvent, { type: 'tool_call_updated' }>`，在 §4 的 `claude-stream-parser.ts` 行显式注明「扩展 `ClaudeParserEvent` 联合类型（L18-22）」

### P1-14 · `agy -g` 回退在当前 fire-and-forget 启动模型下不可实现

- **证据**：`packages/desktop/src-tauri/src/commands.rs` **L191-199**（`.exe` 分支）与 **L212-220**（`.cmd` 分支）：`.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()` —— **不 `wait()`、不捕获退出码、stderr 丢弃**
- **机制**：§3.6.3(3) 要求「若带 `-g` 启动进程失败（或探测不兼容），自动回退为不带 `-g` 仅打开 `clean_target`」。`spawn()` 成功只代表进程被创建；`.cmd` 启动器会立即返回 0，`agy` 对不支持的 `--goto` 可能忽略或弹 GUI 错误 —— **没有任何可观测的失败信号**，「探测不兼容」也未定义探测方式。该回退无法落地，会被实现成永不触发的死代码
- **修正**：§3.6.3(3) 改为**静态能力表**：
  > 「在 `build_editor_args()`（L142）按编辑器分派：`code` / `cursor` → `["--goto", "{target}:{line}:{col}"]`（与现状一致）；`agy` → **`[clean_target]`（不传任何行号标志）**，并在 `FileWorkbenchViewer.tsx:306` 侧对 `agy` 隐藏「跳转到行」提示。移除运行时探测/回退逻辑。」
  并在 §5.1 的 `commands.rs` 行加断言：「`build_editor_args(..., is_file=true, Some(42), None)` 对 `code`/`cursor` 返回 `["--goto", …]`，对 `agy` 返回 `[clean_target]`」—— 需要把 `editor` 参数传入 `build_editor_args`（当前签名 L142-147 无 `editor`）

### P1-15 · §5.1 仍遗漏 5 个会被本次改动打破的测试文件

| 遗漏文件 | 会被打破的断言 | 触发改动 |
| :--- | :--- | :--- |
| `packages/shared/src/api/api.test.ts` **L909-919** | `assert.deepEqual(ListChannelMessagesQuerySchema.parse({}), {})`；`parse({afterId:'0',limit:'500'})` deepEqual `{afterId:0,limit:500}` | §3.2.2(5) 若给 `includeTimelineOutput` 加 `.default(false)` → `parse({})` 变成 `{includeTimelineOutput:false}` → **测试失败** |
| `packages/web/src/file-workbench.test.tsx` **L175-279** | `isClickableBacktickPath` 语义（L200-211）、`syntax-highlight` 分词（L214-218）、tab 生命周期与 `mode: 'rendered'/'diff'`（L227-279） | §3.5.2 新建 `file-link-resolver.ts`、§3.4.1 换 `lowlight`、§3.6.2 新建 `FilePreviewPane` |
| `packages/web/src/workbench.test.tsx` **L602-609** | `c.cmd === 'open_external_editor' && args.editor === 'cursor' && args.targetPath === '/repo/workbench'` | §3.6.3 改签名/改参数 |
| `tests/e2e-wave2/browser-smoke.mjs` **L297** | `page.locator('#center-stream').getByText('Wrote src/smoke-m3.ts')` | Q1/Q6 删除顶部 `WorkTrace` 灰框、改为语义聚合行 + Shell 卡片 → **该字面文本不再出现**；另 **L195-196 / L205-206** 断言 `#view-settings` 不含 `沙箱`，**L301-324** 断言 `#btn-toggle-diff` / `.diff-header` / `双栏对比` / `统一视图` / `合入主分支` / `丢弃变更` / `.diff-file-head 还原` |
| `tests/e2e-wave2/file-workbench-e2e.mjs` | 文件工作台 E2E | §3.6.2 |

**修正**：§5.1 表格新增上述 5 行；`api.test.ts` 行的迁移策略写明：「`includeTimelineOutput` **必须用 `.optional()` 而非 `.default(false)`**（保持 `parse({}) === {}`），默认值在 `m4-routes.ts` 侧以 `query.includeTimelineOutput === true` 判定」；`browser-smoke.mjs` 行写明「L297 改为断言 Shell 卡片展开后可见 `$ <命令>` 与 `✓ 成功`；其余 L195-206 / L301-324 断言零破坏」

### P1-16 · `file-link-resolver.ts` / `syntax-highlight.ts` 与既有模块重复

- **证据**：`packages/web/src/client/lib/path-linkifier.ts`（337 行）**L1** `ParsedFileTarget`、**L78** `parseFileTarget`、**L139** `foldPathToWorkspaceRelative`、**L166** `resolveRelativeFilePath`、**L203** `isLocalFileHref`、**L244** `isClickableBacktickPath(rawToken, knownFiles?, knownTopLevelDirs?)`、**L318-333** `isImageFilePath`/`isMarkdownFilePath`/`slugifyHeading`；`packages/web/src/client/lib/syntax-highlight.ts`（289 行）**L3-8** `SyntaxTokenKind`、**L10-11** `MAX_HIGHLIGHT_LINE_LENGTH = 1_000` / `MAX_HIGHLIGHT_TOTAL_LINES = 5_000`、**L22** `detectLanguageFromPathOrHint`；`packages/web/src/client/components/ui/MarkdownView.tsx` **L13-22** 已同时导入两者
- **机制**：§3.5.2 新建 `file-link-resolver.ts`、§4 标注 `syntax-highlight.ts` 为「**新增**」—— 前者与 `path-linkifier.ts` 职责重叠（后者已实现 Q8 双识别并被 `MarkdownView` 消费），后者**已存在**且被 `file-workbench.test.tsx:214-218` 断言。实施会产生两套路径识别 + 两套高亮
- **修正**：
  1. §3.5.2 标题改为「**扩展 `packages/web/src/client/lib/path-linkifier.ts`**」，删除 `file-link-resolver.ts` 新建条目；把 Unicode 正则（§3.5.2(2)）与 `targetPaths` 聚合改为 `isClickableBacktickPath` 的**增量规则**（`path-linkifier.ts:244`），保留既有 L250-289 的排除规则
  2. §4 的 `syntax-highlight.ts` 行由「**新增**」改为「**修改**：`detectLanguageFromPathOrHint`（L22）扩到 15 语言；`renderHighlightedLine` 改为委托 `lowlight/lib/core`」，并在 §5.1 补 `file-workbench.test.tsx:214-218` 迁移策略
  3. §3.4.1(1) 补：「`lowlight` 替换需保留 `MAX_HIGHLIGHT_TOTAL_LINES = 5_000` 与 `MAX_HIGHLIGHT_LINE_LENGTH = 1_000`（`syntax-highlight.ts:10-11`）两道降级闸门，避免超长行/超多行卡死渲染」

### P1-17 · `includeTimelineOutput` 的端到端接线未闭合（严格单值校验、路由装配、客户端）

- **证据**：`packages/daemon/src/server/m4-routes.ts` **L216-220**（`for (const key of ['afterId','limit'] as const)` 重复参数守卫）、**L221-228**（`rawQuery` 手工装配）、**L230-233**（`listMessages` + `sendJson`）；`packages/daemon/src/group/group-service.ts` **L948-969**（`safeParse` → `listAfterId` / `listRecent` / `listByChannel` 三分支）；`packages/shared/src/api/channels.ts` **L157-184**（`NonNegativeIntQueryParamSchema` / `PositiveIntQueryParamSchema` / `ListChannelMessagesQuerySchema`）；`packages/shared/src/api/plans.ts` **L20-23**（已有 `BooleanQueryParamSchema`，**未导出**）；`packages/web/src/client/lib/api-client.ts` **L586-598**（`buildQueryString({ afterId, limit })`）
- **机制**：四处必须同步：① 不加入 L216 数组 → `?includeTimelineOutput=true&includeTimelineOutput=false` 静默取第一个值，**破坏既有严格单值策略**；② 不加入 L221-228 → 参数被丢弃；③ `group-service.ts:954` 的 `safeParse` 走 `z.object` 默认 strip → 未加 schema 字段则静默丢弃；④ `api-client.ts:590` 不加则前端无法请求完整预览
- **修正**：§3.2.2(5) 明确列出四处改动：
  > 1. `packages/shared/src/api/channels.ts:179-184`：`includeTimelineOutput: BooleanQueryParamSchema.optional()`（**从 `api/plans.ts:20-23` 提取并 `export` 该 schema**，禁止重复定义；**用 `.optional()` 不用 `.default(false)`**，见 P1-15）；
  > 2. `packages/daemon/src/server/m4-routes.ts:216`：数组改为 `['afterId', 'limit', 'includeTimelineOutput']`；**L221-228** 增 `const ito = ctx.searchParams.get('includeTimelineOutput'); if (ito !== null) rawQuery['includeTimelineOutput'] = ito;`；
  > 3. `packages/daemon/src/group/group-service.ts:948-969`：`listMessages` **三条返回路径（`listAfterId` / `listRecent` / `listByChannel`）都必须**在 `includeTimelineOutput !== true` 时套用 1 KiB `outputPreview` 裁剪；
  > 4. `packages/web/src/client/lib/api-client.ts:590-593`：`buildQueryString` 增 `includeTimelineOutput: query?.includeTimelineOutput`。
  并把 §4 中 `shared | packages/shared/src/domain/channels.ts` 行的 `ListChannelMessagesQuerySchema` 描述**改为 `packages/shared/src/api/channels.ts`（L179-184）**

---

## 4. P2 项（10 条，文档/实现精度）

| # | 问题 | 证据 | 修正 |
| :--- | :--- | :--- | :--- |
| P2-1 | §3.2.2(4) 引用行号偏差 | `dag-orchestrator.ts` 空文本守卫实际在 **L2644** 与 **L3404**（规范写 L2643 / L3406）；`let createdMessageId` 在 L2643 / L3403 | 改为 L2644 / L3404 |
| P2-2 | §3.2.3(1) 引用行号错误 | `chat-store.ts` 的 `tool_call_finished` 在 **L1044-1057**（规范写 L1018-1031；§7 P2-7 写 L1005-1031）；`tool_call_updated` 在 **L1031-1043** | 改为 L1044-1057（`tool_call_started` L962-1030、`tool_call_updated` L1031-1043） |
| P2-3 | `--lh-body: 1.7` 不会生效 | `workbench.css:834` `.turn-body{line-height:1.68}`、`components.css:526` `.markdown-view{line-height:1.68}` 硬编码 | §3.1.2 补：「`.turn-body`（L834）与 `.markdown-view`（L526）的 `line-height` 必须改为 `var(--lh-body)`」 |
| P2-4 | `EventsLogRepository` 无按 run_id 查询方法 | `packages/daemon/src/db/repositories/events-log.ts` **L59-202**：仅 `append` / `getBySeqId` / `listAfterSeq` / `getLatestSeqId` / `getSequenceBounds` / `pruneBeforeSeq` / `deleteBySeqId` / `deleteFromSeq` | §4 清单新增 `daemon | packages/daemon/src/db/repositories/events-log.ts | 修改 | 新增 listByRunId(runId, eventTypes[])（走 idx_events_log_run_seq，migrations.ts:66）` |
| P2-5 | `extraInstructions` 注入须「追加 + 单行」 | `driver-run-service.ts` **L878-881** 整包透传 `internalOpts.extraInstructions`；群聊已由 `delta-envelope.ts:369/719/810/823/873` `buildRoomSystemInstructions()` 填充；`prompt-assembler.ts` **L142** `constraints.map(item => \`- ${item}\`)` | §3.5.1 补：「**必须 `[...internalOpts.extraInstructions, FILE_CITATION_RULE]` 追加**，禁止覆盖（否则群聊角色/参与者指令全丢）；且该规则文本**必须是单行**（`prompt-assembler.ts:142` 按条目加 `- `，多行会破坏列表）」 |
| P2-6 | `assistant` 帧兜底会重复发 `tool_call_updated` | §3.2.2(1) 仅规定「id 已在 `startedToolCalls` 中」时补发；`claude-stream-parser.ts:398-400` `emitToolCallStarted` 对新 id 会**首次发出带完整 input 的 `tool_call_started`**，随后兜底逻辑看到「已在 startedToolCalls 且不在 emittedInputCallIds」会再发一条 | 见 P1-13 修正第 4 条（`emitToolCallStarted` 内标记 `emittedInputCallIds`） |
| P2-7 | §3.6.2(2) 补丁丢失两个外层条件 | `App.tsx` **L273-278** 实际守卫为 `state.activeView === 'workspaces' && ws !== undefined && ws.kind !== 'virtual' && (!state.diffPaneCollapsed \|\| hasChanges)`；规范给的新表达式只保留后两项 | 改为：`const canToggleRightPane = !state.diffPaneCollapsed \|\| state.previewFileTarget !== null \|\| (ws.kind !== 'virtual' && hasChanges);` 并**保留** `if (state.activeView === 'workspaces' && ws !== undefined && canToggleRightPane)`；行号由 L249-267 更正为 **L263-281** |
| P2-8 | §4 清单遗漏既有工作台文件 | `packages/web/src/client/components/workbench/FileWorkbenchViewer.tsx`（1108 行）、`FileExplorerSidebar.tsx`、`QuickFilePickerPopover.tsx`、`packages/web/src/client/stores/workbench-store.ts`、`packages/daemon/src/services/workspace-file-service.ts`、`packages/shared/src/api/v4-files.ts`、`packages/daemon/src/server/v4-file-routes.ts` | §4 表格补齐（配合 P0-1 / P0-2 的复用方案） |
| P2-9 | §1 现状诊断需整体校准 | §1(2) 称 MarkdownView「不支持 GFM 表格/无语法高亮」（实为 `MarkdownView.tsx:513-528/698-746` 已有表格、L19-22 已有高亮）；§1(5) 称「daemon 尚无安全读文件 REST 接口」（实为 `workspace-file-service.ts` + `/files/content`）；§1(5) 称 `open_external_editor`「不支持 `-g` 行号跳转」（实为 L43-44 / L142-159 已支持 `--goto`）；`CenterEditorialStream.tsx` 的 `.inspected-files-bar` 实际在 **L1117**（规范写 L1013-1034） | §1 各条改为「已有 X，缺 Y」的增量表述；行号更正 |
| P2-10 | `fields: 'content_only'` 与 `mapMessageRow` 不兼容 | `packages/daemon/src/db/repositories/channels.ts` **L492-502** `mapMessageRow` 无条件 `parseJsonColumn(row['metadata_json'])` | §3.2.2(5) 补：「`content_only` 投影必须走**独立 mapper**（不复用 `mapMessageRow`），对未选中的 `metadata_json` 直接置 `{}`，避免 `parseJsonColumn(undefined)` 抛错」 |

---

## 5. 修订完成后的验收清单（交给复审方）

修订方提交新版规范后，逐条自检并在文末附「处置说明」：

- [ ] §7 中 `P0-4` 与 `P2-1` 两行已**撤回/改写**，无「已修复」虚假记录
- [ ] 全文**不再出现**新建 `GET /api/workspaces/:id/file`、`FilePreviewPane.tsx`、`file-link-resolver.ts`、新建 `syntax-highlight.ts`、扩展 `RightWorkbenchTab`
- [ ] §3.6.1 引用 `workspace-file-service.ts` / `v4-files.ts` / `v4-file-routes.ts`，并含完整错误码映射表（含 `404 FILE_NOT_FOUND`、`409 WORKSPACE_HAS_NO_FILES`）
- [ ] §3.6.2 引用 `workbench-store.ts` 的 `openFileTab` / `setTabMode` / `FileTabMode`
- [ ] §3.6.3 明确写入「严禁混用 `raw_arg` 与 `arg()`」，保留 `--goto`
- [ ] §3.2.2(1) 含 `MAX_TOOL_INPUT_EVENT_BYTES = 65_536` 与 `inputTruncated`
- [ ] §3.2.2(1) 含 `message_start` 清理、`consumeSteerResult` 清理、`content_block_stop` 幂等、`emitToolCallStarted` 标记四条
- [ ] §3.2.3(3) 含 `CenterEditorialStream.tsx:280-314` 过滤扩展、子任务流豁免、`pruneTerminalStreams` 排除 `completed_pending_persist`、定时器注册表
- [ ] §3.2.2(4)(5) 含三处统一合成文案常量、`toolOnlyTurn` 历史过滤、`includeTimelineOutput` 四处接线
- [ ] §5.1 含 `api.test.ts`、`file-workbench.test.tsx`、`workbench.test.tsx`、`browser-smoke.mjs`、`file-workbench-e2e.mjs` 五行
- [ ] §4 含 `workspace-file-service.ts`、`v4-files.ts`、`workbench-store.ts`、`FileWorkbenchViewer.tsx`、`events-log.ts` 五行
- [ ] §1 现状诊断已按 P2-9 校准，全部行号按 P2-1 / P2-2 / P2-7 / P2-9 更正
- [ ] 第 2 节 Q1–Q12 原文**一字未改**

---

## 6. 复审方法与可复现命令

```bash
# 死状态验证
grep -rn "rightTab" packages/web/src --include=*.ts --include=*.tsx | grep -v test

# 既有读文件能力
grep -n "resolveEffectiveRoot\|resolveTargetFile\|resolveCanonicalPath" packages/daemon/src/services/workspace-file-service.ts
grep -n "files/content\|files/raw" packages/daemon/src/server/v4-file-routes.ts

# Tauri 括号放行证据
sed -n '124,140p;329,362p' packages/desktop/src-tauri/src/commands.rs

# EventBus 慢消费者阈值
grep -n "DEFAULT_MAX_BUFFERED_BYTES\|slow_consumer_buffer" packages/daemon/src/bus/event-bus.ts

# 渲染层终态过滤
sed -n '280,314p' packages/web/src/client/components/stream/CenterEditorialStream.tsx
```

**核验环境**：`D:/project/agent-delegate`，基线提交 `d30cb77`，工作区仅 4 个设计文档被修改，源码零改动。
