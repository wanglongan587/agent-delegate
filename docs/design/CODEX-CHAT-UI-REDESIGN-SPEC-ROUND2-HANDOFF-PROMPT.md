# 交接提示词：修订 CODEX-CHAT-UI-REDESIGN-SPEC（Round 2 复审反馈）

> **用法**：将下方「提示词正文」整段复制给原始规范作者 agent（需具备本仓库读写权限）。
> 交接单全文见 [`CODEX-CHAT-UI-REDESIGN-SPEC-ROUND2-AUDIT.md`](./CODEX-CHAT-UI-REDESIGN-SPEC-ROUND2-AUDIT.md)。

---

## 提示词正文（复制以下全部内容）

```markdown
你之前提交了 `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`（状态 `Revised after Audit (Round 1)`），
并同步更新了 `docs/design/V4-MASTER-PLAN.md`、`docs/design/V4-ROADMAP.md`、`prototype/DESIGN.md`。

第 2 轮只读复审已完成，结论为 **CHANGES_REQUESTED**。完整证据、失败机制与逐条修正方案见：

  docs/design/CODEX-CHAT-UI-REDESIGN-SPEC-ROUND2-AUDIT.md

请**先完整读完该交接单**，再按下述要求修订规范。

## 硬性约束

1. **不得推翻第 2 节 Q1–Q12**。这 12 项是用户已锁定的产品决策，本轮只针对技术落地机制。
2. **只改文档，不改代码**。本轮是规范修订，不得触碰 `packages/**`、`tests/**`、`prototype/*.js|*.css|*.html`。
3. **不得在 §7 修订记录里"挂名式"闭环**。每一条都必须落到规范正文的具体章节，含精确文件路径、行号、常量值、错误码。
4. **凡交接单标记为 ❌「前提不成立 / 方向错误」的条目，必须撤回或改写该条修订记录**，不得在错误前提上叠加新改动。
5. **凡交接单标记为"已在上线代码中实现"的能力，必须改为"复用 + 增量"**，不得新建并行实现。
6. 所有新增/修改的行号引用必须与 `d30cb77` 基线源码 100% 吻合；不确定就 `grep -n` 复核，不要凭记忆写。

## 最重要的三件事（先做这三件）

### ① 撤回两条错误修订记录
- **§7 的 `P0-4`**：首轮结论"`.cmd` 分支拒绝括号"经核实为**事实错误**。
  `packages/desktop/src-tauri/src/commands.rs` L127-140 `validate_safe_cmd_arg` 明确**放行** `(` `)` 与空格，
  L124-126 注释与 L329-362 单测已覆盖；`open_external_editor` 已有 `line/column: Option<u32>`（L43-44）
  与 `--goto`（L142-159）；`desktop-bridge.ts` L114-129 与 `FileWorkbenchViewer.tsx` L306 已端到端打通。
  → 请把该行改写为「本项无缺陷，改为仅加固 `/v:off` 与 `TARGET_NOT_FOUND` 错误码」。
- **§7 的 `P2-1`**：`rightTab` 是**死状态**（`stores/types.ts:36/146` + `app-store.ts:350/936-937`，全仓零组件读取），
  真实模型是 `stores/workbench-store.ts` 的 `tabs` / `activeTabId` / `FileTabMode`（L17/L25-37/L41-60/L84）。
  → 请把该行改写为「更正：`rightTab` 为死状态，方案改为复用 `openFileTab` + `setTabMode`」。

### ② 消除三处"重复造轮子"
- **§3.6.1(1)**：`packages/daemon/src/services/workspace-file-service.ts`（1176 行）**已实现**
  三级根解析（`resolveEffectiveRoot` L447-498，含 `existsSync` 优雅降级）、外部路径白名单
  （`collectExternalProvenanceSet` L572 + 403）、`.git` 元数据拦截、`resolveCanonicalPath`（L206-231，
  对最近存在祖先做 realpath）；`GET /api/workspaces/:id/files/content` 已上线
  （`v4-file-routes.ts` L150-163 / `shared/src/api/v4-files.ts` L83-119 / `api-client.ts` L885）。
  → **删除新建 `/api/workspaces/:id/file` 的方案**，改为「扩展 `FileContentFileResponseSchema` 可选字段
  `sourceRoot` / `degraded` / `totalLines` / `totalBytes`，并在 `resolveTargetFile()` 内补逐段软链与 ADS 拦截」。
- **§3.6.2**：`FileWorkbenchViewer.tsx`（1108 行）+ `workbench-store.ts` 已实现行号定位预览与
  `rendered | source | diff | image` 四模式（`FileWorkbenchTab.lineStart/lineEnd/column`，L25-37）。
  → **删除 `RightWorkbenchTab` 扩展、`previewFileTarget`、`openFilePreview`、`FilePreviewPane.tsx`**，
  改为复用 `openFileTab({ intent:'content'|'diff', source:'chat', lineStart, lineEnd, column })` + `setTabMode`。
- **§3.5.2 / §4**：`lib/path-linkifier.ts`（337 行）已实现 Q8 双识别；`lib/syntax-highlight.ts`（289 行）
  **已存在**且被 `file-workbench.test.tsx` L214-218 断言。
  → **删除新建 `file-link-resolver.ts`**；`syntax-highlight.ts` 行由「新增」改为「修改」。

### ③ 堵住本轮修订自身引入的 5 个 P0 二阶漏洞
- **P0-3**：`cmd.exe /d /s /c` 分支**严禁混用 `.raw_arg` 与独立 `.arg()`**。
  当前 `build_windows_cmd_raw_args()`（`commands.rs` L162-174）的「单一外层引号 `raw_arg`」是唯一正确范式，
  必须保留；`--goto` 不得改为 `-g`（会打破 L364-395 单测）。
- **P0-4**：四态终态机必须同步修改 `CenterEditorialStream.tsx` **L280-314** 的 `useMemo` 过滤
  （当前只保留 `running` / `failed`，`completed_pending_persist` 会被立即丢弃 → 闪烁依旧且新增 5000ms 空窗）。
- **P0-5**：`tool_call_updated.input` 必须加 `MAX_TOOL_INPUT_EVENT_BYTES = 65_536` 投影预算 + `inputTruncated` 字段。
  依据：`payload-sanitizer.ts` 无截断、`event-bus.ts` L29 `DEFAULT_MAX_BUFFERED_BYTES = 1 MiB`、
  L897-910 超限即 `slow_consumer_buffer` **断开 Web 客户端**；`driver-run-service.ts` L1247 同时驻留内存。
- **P0-1 / P0-2**：见上。

## 其余 P1（17 条）/ P2（10 条）

按交接单 §3、§4 逐条处置。其中几条最容易漏：

- `ListChannelMessagesQuerySchema` 在 `packages/shared/src/api/channels.ts` **L179-184**，
  **不在** `domain/channels.ts`（§4 清单写错了文件）。
- `includeTimelineOutput` 必须用 `.optional()` 而非 `.default(false)`（`api.test.ts` L909-919 断言 `parse({}) === {}`）。
- 四处接线缺一不可：`shared/src/api/channels.ts:179-184`、`m4-routes.ts:216`（重复参数守卫数组）
  + `L221-228`（rawQuery 装配）、`group-service.ts:948-969`（三条返回路径都要裁剪）、`api-client.ts:590-593`。
- `redactSecrets` 必须显式传 `maxLength: Number.MAX_SAFE_INTEGER`（`log-redaction.ts` L93-94 默认 4096 会静默截断）。
- `dag-orchestrator.ts` L2644 / L3404 两条路径也必须写合成 `content`（`MessageSchema.content` 是
  `NonEmptyStringSchema`，`domain/channels.ts:125`），否则 `messagesRepo.create` 抛错吞掉整条回复。
- 合成 `content` 会污染 `buildDeltaTranscript`（`delta-envelope.ts` L416-446）历史提示词，
  须在 `content_only` 投影中保留 `toolOnlyTurn` 并在 transcript 中改写为中性占位。
- 子任务流永远收不到 `message.created`（`dag-orchestrator.ts` L1238 / L1831 / L1928 无 `messagesRepo.create`），
  必须豁免 `completed_pending_persist`，否则每个子任务完成都误报 `not_persisted` + 无效拉取 500 条消息。
- `pruneTerminalStreams` 判定集合必须**排除** `completed_pending_persist`（否则丢失用户已见输出）。
- `stripWindowsVerbatimPrefix` 在 TS daemon 中**不存在**（仅 Rust `commands.rs` L100-109），须标注为新增。
- `inspectedFiles` 仓库内条目是**相对路径**（`delta-envelope.ts` L448-471），白名单比对必须以 `realRoot`
  为基准 `path.resolve`，且 `realpathSync.native` 的 ENOENT 要 `continue` 而非中断。
- 子任务工作树查询必须改用 `subtaskId` 参数；`subtask_runs.id` 是 `sr_*`、`process_run_id` 对
  codex app-server / opencode serve 带 `_appsrv` / `_serve` 后缀（`driver-process-info.ts` L9-18 明令
  "never strip or parse suffixes"），`process_run_id = runId OR id = runId` 必然落空。
- `agy` 回退不可实现（`commands.rs` L191-220 fire-and-forget，无失败信号），改为静态能力表。
- §5.1 补 5 个遗漏测试文件：`shared/src/api/api.test.ts`、`web/src/file-workbench.test.tsx`、
  `web/src/workbench.test.tsx`、`tests/e2e-wave2/browser-smoke.mjs`、`tests/e2e-wave2/file-workbench-e2e.mjs`。
  注意 `browser-smoke.mjs` L297 断言字面文本 `Wrote src/smoke-m3.ts`，Q1/Q6 落地后该文本不再出现。

## 交付要求

1. 直接修改 `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`（必要时同步另三份设计文档）。
2. 在规范文末新增一节「**§8 Round 2 复审处置记录**」，用表格逐条列出 P0-1~P0-5、P1-3~P1-17、P2-1~P2-10
   的**处置方式**（已采纳并改写 / 采纳但方案调整 / 附证据驳回）与**落地章节**。
   编号沿用交接单编号，**不要重新编号**。
3. 对每条「附证据驳回」的项，必须给出可复现的 `grep -n` / `sed -n` 命令与源码片段。
4. 完成后按交接单 §5「验收清单」逐项自检，并在回复中给出自检结果。
5. **不要**修改 §2 的 Q1–Q12 原文；**不要**触碰任何源码文件。

请开始。
```

---

## 附：交接单问题编号索引

| 编号 | 主题 | 级别 |
| :--- | :--- | :--- |
| P0-1 | 读文件接口与 `WorkspaceFileService` 重复 | 🔴 阻断 |
| P0-2 | `rightTab` 死状态 + 与 `workbench-store` 冲突 | 🔴 阻断 |
| P0-3 | `cmd.exe /s /c` 混用 `raw_arg`/`arg()` 引号剥离 | 🔴 阻断 |
| P0-4 | 四态机被 `CenterEditorialStream:280-314` 击穿 | 🔴 阻断 |
| P0-5 | `tool_call_updated.input` 无体积上限 → WS 断连 | 🔴 阻断 |
| P1-3 | `dag-orchestrator` 缺非空 `content` | 🟠 |
| P1-4 | 合成 `content` 污染 `buildDeltaTranscript` | 🟠 |
| P1-5 | `pruneTerminalStreams` 误删待落库流 | 🟠 |
| P1-6 | 子任务流误标 `not_persisted` | 🟠 |
| P1-7 | `previewFileTarget` 频道切换无清理 | 🟠 |
| P1-8 | 子任务工作树查询对 Codex/OpenCode 落空 | 🟠 |
| P1-9 | `inspectedFiles` 相对路径 + realpath 抛错 | 🟠 |
| P1-10 | 缺 404 / 权限 / virtual 错误码映射 | 🟠 |
| P1-11 | `stripWindowsVerbatimPrefix` 在 TS 中不存在 | 🟠 |
| P1-12 | `redactSecrets` 默认 4096 静默截断 | 🟠 |
| P1-13 | `activeToolBlocksByIndex` 跨消息 index 串号 | 🟠 |
| P1-14 | `agy` 回退在 fire-and-forget 下不可实现 | 🟠 |
| P1-15 | §5.1 遗漏 5 个测试文件 | 🟠 |
| P1-16 | `file-link-resolver` / `syntax-highlight` 重复 | 🟠 |
| P1-17 | `includeTimelineOutput` 四处接线未闭合 | 🟠 |
| P2-1 ~ P2-10 | 行号偏差 / 清单遗漏 / 诊断失真 | 🟡 |
