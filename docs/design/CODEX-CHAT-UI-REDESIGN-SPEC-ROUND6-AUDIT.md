# CODEX-CHAT-UI-REDESIGN-SPEC 第 6 轮只读终审签收报告（Round 6 Final Sign-off Audit）

- **被审对象**：`docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`（状态 `Revised after Audit (Round 5)`，**921 行**）+ `prototype/DESIGN.md` / `docs/design/V4-MASTER-PLAN.md` / `docs/design/V4-ROADMAP.md`
- **核销基准**：`CODEX-CHAT-UI-REDESIGN-SPEC-ROUND5-AUDIT.md`（唯一阻断项 `P1-R5-1` + 8 项非阻断 `Note-1~Note-8`）、`CODEX-CHAT-UI-REDESIGN-SPEC-ROUND5-HANDOFF-PROMPT.md`（§五 7 条验收标准 + §六 自检命令）；历史链 `ROUND2/3/4-AUDIT` 作防回退对照
- **源码基线**：`HEAD = d30cb77`；工作区源码与测试零改动（`git status --porcelain` 仅 4 个设计文档 `M` + 审计/交接文档 `??`；`packages/**`、`tests/**` 零改动）
- **核验方法**：全部行号用 `grep -n` / `sed -n` / `awk`（含空行真实行号）逐条复核；渲染与算术行为在仓库外隔离目录 `/tmp/rm5`（`react-markdown@10.1.0` + `remark-gfm@4.0.1` + `react@19.3.1`，并以 Node 24 类型剥离直接加载**本仓真实** `packages/web/src/client/lib/path-linkifier.ts`）实测，未改动本仓任何依赖与锁文件。

---

## 一、终审签收结论

# ✅ `APPROVED_FOR_IMPLEMENTATION`

Round 5 唯一阻断项 **`P1-R5-1` 已彻底闭环**（实测 **25/25 PASS**），8 项非阻断 `Note-1 ~ Note-8` **全部落地**；本轮新补丁未引入任何编译、运行时、安全或既有测试破坏硬伤。§2 `Q1–Q12` 与 `HEAD` 逐字节一致，§7/§8/§9/§10 原文零删改，§11 体例完整，仓库 6 条红线全部满足，Round 1–4 全部核心架构无回退。

**准予进入代码实施。** 实施批次与验证门禁见本报告 §五；§四 附 2 条非阻断实施提示（不影响签收）。

---

## 二、任务 1：Round 5 `P1-R5-1` 与 `Note-1 ~ Note-8` 逐条实证核销（核对 §3/§4/§5 正文）

### 2.1 `P1-R5-1` · `onOpenFilePath` 入参契约与 `file-workbench.test.tsx` L344-L400 覆盖 —— ✅ **CLOSED**

| 核查点 | 规范落地（真实行号） | 核验结果 |
| :--- | :--- | :--- |
| 反引号 chip 移除裸 `trimmed` | §3.5.2(2) **L508**：`onClick={(e) => { e.stopPropagation(); onOpenFilePath?.(resolveTargetWithBase(trimmed, baseFilePath)); }}`，并注明「必须经 `resolveTargetWithBase`（`MarkdownView.tsx` **L148-L163**，对齐既有 **L220-L232**）做 `baseFilePath` 相对解析，**严禁直接传裸 `trimmed`**，零破坏 L396 `clicked[0] === 'docs/AGENTS.md'`」 | 全文 `grep -n "onOpenFilePath?.(trimmed)"` → **0 命中** ✅ |
| 分支 4 `resolvedTarget` 显式定义 | §3.5.2(1) **L498**：`const resolvedTarget = resolveTargetWithBase(href, baseFilePath)`（保留 `#L118` / `#L118-L125` 锚点后缀），入参必须是该 `string`（`MarkdownView.tsx` **L37**），**严禁传入 `parseFileTarget()` 返回对象或 `parsed.path`**；**L499** 明确 `parseFileTarget(href)`（L78）仅用于计算 `(line N)` 标签后缀 | ✅ 与 `MarkdownView.tsx` L37 / L148-L163 / L266-L277 逐一吻合 |
| `file-workbench.test.tsx` L344-L400 实测 | 以修订后字面契约构建原型（`react-markdown@10.1.0` + 真实 `path-linkifier.ts`） | **25/25 PASS**：L372 `h1#交付报告`、L373 `.md-table-wrapper table.md-table`、L375 `tbody tr`×2、L377-L380 `md-task-checkbox`×2、L382-L385 `md-file-chip`×2（`AGENTS.md` / `src/app.ts:42`）、L388-L389 `application/json` 纯 `<code>`、L392 `a.md-local-file-link`、**L396 `deepEqual(clicked, ['docs/AGENTS.md','docs/design/SPEC.md#L10'])`**、L396 下游 `parseFileTarget` 恢复 `path='docs/design/SPEC.md'`/`lineStart=10`；`left-center.test.tsx` L432-L439 与 L449/L453/L456/L457 全过 |
| 无 `baseFilePath` 主对话流场景 | 同上原型，`baseFilePath === undefined` | **PASS**：chip 返回原始 `trimmed`（`AGENTS.md`）；链接保留 `packages/web/src/App.tsx#L46`；下游 `parseFileTarget` 恢复 `path`/`lineStart=46`（`resolveTargetWithBase` L162 在 `baseFilePath === undefined` 时原样返回 `trimmed`） |
| §5.1 覆盖与处置方式 | §5.1 **L689**：完整补入 **L344-L400**（L372 / L373-L375 / L377-L380 / L382-L385 / L388-L389 / L391-L396 逐项），处置方式改为「**需按 §3.4.1(3) / §3.5.2 契约实现后直通**」并显式禁止传裸 `trimmed` / `parseFileTarget` 对象 / `parsed.path` | ✅ 不再是「零破坏直通」 |

### 2.2 `Note-1 ~ Note-8` —— ✅ **全部 CLOSED（8/8）**

| 编号 | 落地位置（§3/§4/§5 正文） | 核验结果 |
| :--- | :--- | :--- |
| **Note-1** | §3.6.1(2) **L573**（`ToolCallFullOutputResponseSchema` 定义于同路由族 `packages/shared/src/api/driver-runs.ts`）、§4 **L656**（与 `DriverRunDetailResponseSchema` L64-L77 同模块，经 `api/index.ts` L2 统一导出） | ✅ `api/driver-runs.ts` 真实存在且含 `DriverRunDetailResponseSchema`（L64-L77）/`AbortDriverRunResponseSchema`（L81-L85）；`api/index.ts` L2 `export * from './driver-runs.js'` |
| **Note-2** | §3.6.1(2) **L574**（`runs` 扩展**可选**窄访问器 `Pick<DriverRunService, 'getEventsForRun'>`，规避 `toDetail` L497-L512 全量 `parse`）、**L577**（`events.length <= 5_000` 走内存；`> 5_000` 跳过内存走 `events_log` 并置 `truncated: true`）、§4 **L665**（`driver-run-service.ts` 新增 `getEventsForRun`） | ✅ 与 `driver-run-service.ts` `toDetail`（L497-L512）/`api/driver-runs.ts` L73 `events: z.array(CanonicalAgentEventSchema)`（无 `.max()`）的问题描述一致，窄访问器方案成立 |
| **Note-3** | §3.6.1(1) **L552**：外部绝对路径逐段 `lstatSync` **必须在 `isSensitiveDeniedPath`（L664-L675）与 `collectExternalProvenanceSet` 授权通过（`resolveTargetFile` L677-L686）之后执行**，未授权外部软链路径先返 `403 PATH_NOT_AUTHORIZED`；§4 **L664** 同步 | ✅ 与 `workspace-file-service.ts` `resolveTargetFile` L664-L686 的实际顺序吻合 |
| **Note-4** | §3.6.1(2) **L584**：`markerBytes = Buffer.byteLength(marker, 'utf8')`，头切片目标扣减为 `384 KiB - markerBytes`（重叠抽样 `388 KiB - markerBytes`），拼接式 `(384 KiB - markerBytes) + markerBytes + 128 KiB = 512 KiB`；§4 **L665**、§5.2(5) **L726** 同步 | ✅ 实测 `markerBytes = 33`，总字节恒 `= 524288 = 512 KiB`（见 §三） |
| **Note-5** | §3.6.1(2) **L584**：头切片从**末端（切口侧）**裁回 `<= 384 KiB - markerBytes`（保留真实头部）、尾切片从**前端（切口侧）**裁回 `<= 128 KiB`（保留真实尾部）；§11 **L918** | ✅ 裁回方向明确，实测无重复文本 |
| **Note-6** | §3.6.1(2) **L574**：入口执行 `ensureUniqueQueryParams(ctx.searchParams, ['messageId'])`（重复参数 `400 INVALID_QUERY`，对齐 `m5-routes.ts` **L318-L322** 与 `m4-routes.ts` **L216-L220**）；§4 **L665**、§5.2(5) **L726**（拒绝重复 `messageId` 断言） | ✅ 语义与本仓既有内联守卫一致（见 §四 Note-R6-2 的实现提示） |
| **Note-7** | §3.4.1(3) **L455**：递归遍历 `children` 提取 `string`/`number` 文本（对数组、`Fragment` 及 `<code>`/`<strong>`/`<em>`/`<a>` 等内联元素的 `props.children` 递归拼接），**跳过 `img` 元素与 `null`/`undefined`/`boolean` 节点**；§4 **L671** | ✅ 实测 `# 交付报告` → `id="交付报告"`（L372 零破坏） |
| **Note-8** | §3.4.1(3) **L456**：**严禁将 `usedSlugs` 实现为 `useRef` 或模块级 Map**，必须每次函数渲染体内 `new Map<string, number>()`，确保重渲染与 React 19 `StrictMode` 双调用幂等；§4 **L671** | ✅ 与 `MarkdownView.tsx` **L657** 既有 per-render 写法一致 |

---

## 三、任务 2：本轮新补丁自洽性与边界交叉复核

### 3.1 `M5RouteDeps.runs` 可选扩展与既有最小测试桩兼容 —— ✅ **兼容**

- 规范 §3.6.1(2) **L574** 明确为 `runs` 扩展**可选**窄访问器（`& { readonly getEventsForRun?: DriverRunService['getEventsForRun'] }` 形态）。
- `m5-routes.ts` **L27-L36** 注释明确「tests may pass minimal structural stubs」；既有最小桩 `m6-error-provenance.test.ts` **L91-L99** 的 `const runs: M5RouteDeps['runs']` 仅提供 `create`/`abort`/`get`/`listPermissions`/`resolvePermission` 五个必选方法 → **可选扩展不破坏该桩的类型匹配**（结构子类型不变）。
- 生产装配 `cli/m5-serve-config.ts` **L1122** 传入完整 `DriverRunService` 实例 → 新增 `getEventsForRun` 方法后天然满足。
- 既有 `createM5Routes({...})` 调用点（`m6-runtime-status.test.ts` **L277-L284**、生产 **L1120-L1127**）均无需改动。

### 3.2 超 `512 KiB`（含 `513 KiB` 临界）裁剪算术 —— ✅ **实测 11/11 PASS**

按 §3.6.1(2) **L584** 的字面算法，对 `L ∈ {512.001, 512.01, 512.1, 513, 514, 516, 520, 521, 600, 1024, 4096} KiB` 逐组复算：

```
markerBytes = 33
PASS L=512.001 KiB | head=[0,393183] tail=[393217,524289] | dup=0 | total=524288 | sampleOverlap=8158
PASS L=513 KiB     | head=[0,393183] tail=[394240,525312] | dup=0 | total=524288 | sampleOverlap=7135
PASS L=520 KiB     | head=[0,393183] tail=[401408,532480] | dup=0 | total=524288 | sampleOverlap=0
PASS L=4096 KiB    | head=[0,393183] tail=[4063232,4194304]| dup=0 | total=524288 | sampleOverlap=0
...（11 组全部 PASS）
```

- **无越界**：`384 KiB - markerBytes > 0`、`128 KiB < L` 恒成立（`L > 512 KiB`）。
- **无重复文本**：裁回后 `head = [0, 384K - m]`、`tail = [L - 128K, L]`，不重叠的充要条件 `L - 128K ≥ 384K - m` ⇔ `L ≥ 512K - m`，由 `L > 512K` 恒成立 → `dup = 0`。
- **总字节恒 `<= 512 KiB`**：`(384K - m) + m + 128K = 512K = 524288 B`，逐组实测相等。
- **抽样区间重叠是刻意设计**：`sampleOverlap`（最大 8158 B）为跨切口脱敏保护窗口，重叠文本在「从切口侧裁回」时被丢弃，不进入响应；CPU 上界仍为 `O(520 KiB)` 常数时间，与 §3.6.1(2) **L585** 的性能论证一致。

### 3.3 `resolveTargetWithBase` 两类上下文与下游衔接 —— ✅ **完全衔接**

| 上下文 | `resolveTargetWithBase` 返回（`MarkdownView.tsx` **L148-L163**） | 下游链路 | 结果 |
| :--- | :--- | :--- | :--- |
| 主对话流（`baseFilePath === undefined`） | L162 原样返回 `trimmed`（含 `#L` 锚点） | `CenterEditorialStream.handleOpenContentFile`（**L554-L566**）→ `openFileTab({ path: rawPath, intent: 'content', effectiveRoot })` → `workbench-store.openFileTab` **L188** `parseFileTarget(req.path)` | 实测 `AGENTS.md`、`packages/web/src/App.tsx#L46` → 恢复 `path` + `lineStart=46` ✅ |
| 工作台 Markdown 预览（`baseFilePath = 'docs/REPORT.md'`） | L150-L161 按 base 目录 `resolveRelativeFilePath` 解析并保留 `#L` 锚点 | `FileWorkbenchViewer`（**L703**）→ `RightWorkbench.onOpenFilePath`（**L1142-L1152**）→ `openFileTab` **L188-L193**（`parseFileTarget` 提取 `lineStart`/`lineEnd`/`column`，`foldPathToWorkspaceRelative` 折叠） | 实测 `docs/AGENTS.md`、`docs/design/SPEC.md#L10` → 恢复 `path='docs/design/SPEC.md'` + `lineStart=10`，**L396 精确命中** ✅ |

`openFileTab` 内部统一 `parseFileTarget(req.path)`（`workbench-store.ts` **L188**）意味着「`resolveTargetWithBase` 输出保留 `#L` 锚点的字符串」是**正确且必需**的入参形态，与规范 §3.5.2(1)/(2) 修订后契约完全一致。

---

## 四、任务 3：逐字节不变量、历史闭环与仓库 6 条红线

### 4.1 逐字节不变量与章节完整性

| 项 | 结果 |
| :--- | :--- |
| §2 `Q1–Q12` 表头 + 12 行与 `HEAD` 逐字节一致 | ✅ `HEAD sha256[:16] = db30a8616d57950d`（4353 B）≡ 工作区 `db30a8616d57950d`（4353 B），`identical: True` |
| §7 原文零删改 | ✅ 26 行（`P0-1~P0-5`、`P1-1~P1-9`、`P2-1~P2-12`）完整 |
| §8 原文零删改 | ✅ 30 行（`P0-1~P0-5`、`P1-3~P1-17`、`P2-1~P2-10`）完整 |
| §9 原文零删改 | ✅ 24 行（`P0-R3-1`、`P1-R3-1~11`、`P2-R3-1~12`）+ 附注块完整 |
| §10 原文零删改 | ✅ 6 行（`P1-R4-1~3`、`P2-R4-1~3`）完整 |
| §11 体例与状态行 | ✅ 9 行（`P1-R5-1` + `Note-1~Note-8`），表头 `终审编号 / 终审问题摘要 / 处置方式 / 落地章节与关键契约说明` 与 §8/§9/§10 一致；首行状态 `Revised after Audit (Round 5)`；§11 序言明确「1 项阻断级 P1 与 8 项非阻断实施提示全部采纳落地，0 项驳回」 |

### 4.2 Round 1–4 核心架构防回退 —— ✅ **全部在位**

| 架构项 | 核查结果 |
| :--- | :--- |
| `WorkspaceFileService` 复用（含禁 `openExistingRegularFileNoFollow`） | ✅ §3.6.1(1) 复用 + 审计安全禁令保留 |
| `useWorkbenchStore` 复用（不触碰死状态 `rightTab`） | ✅ §3.6.2(1) `openFileTab`/`setTabMode`/`FileTabMode` |
| `commands.rs` 单一外层引号 `raw_arg` + `--goto` | ✅ §3.6.3(1) 禁令保留（`raw_arg` 全文 8 处均为契约表述） |
| `codexMarkdownUrlTransform` 双路解码校验 | ✅ §3.4.1(2) 代码体与 Round 3/4/5 一致（实测 `left-center` 21 条断言 PASS） |
| 五分支 `a` + L235 成对放宽 | ✅ §3.5.2(1) 五分支穷尽 + `path-linkifier.ts` L235 与 `MarkdownView.tsx` L64/L73 成对放宽 |
| `lowlight` 根入口 + `powershell` + 锁版本 | ✅ §3.4.1(1) L407-L413 / §4 L664；`lowlight/lib/core` **仅出现于 §7 P2-11 与 §8 P1-16 的历史记录原文**（历史记录依法不得改动，§3/§4 正文已彻底移除，非回退）；`rehype-slug` 仅出现于「明确不引入」语句 |
| `m5-routes.ts` 落点 + `4 KiB` 重叠区脱敏 | ✅ §3.6.1(2) L574/L584 + §4 L665；`m3-routes.ts` 仅出现于「严禁落到」语句 |
| 四态终态机 + `turn_failed` 清定时器 + 子任务豁免 | ✅ §3.2.3(3)（`clearPendingPersistTimer` 9 处、`pruneTerminalStreams` 11 处均为契约表述） |
| `64 KiB` 工具输入预算 | ✅ §3.2.2(1) `MAX_TOOL_INPUT_EVENT_BYTES = 65_536`（6 处） |
| `turn-timeline.ts` 单向依赖 | ✅ §3.2.2(4)（8 处，禁反向导入） |
| `content_only` 独立 Mapper | ✅ §3.2.2(5)（15 处，`mapContentOnlyMessageRow` + L667/L2864 调用点 + `group-service.ts` L962 保 `full`） |

### 4.3 仓库 6 条红线 —— ✅ **全部满足**

| 红线 | 结论 | 依据 |
| :--- | :--- | :--- |
| ① 零原生 `.node` 模块 | ✅ | `grep -rn '\.node"' packages/*/package.json package.json` → 0 命中；拟引入 `react-markdown@10.1.0` / `remark-gfm@4.0.1` / `lowlight@3.3.0`（依赖 `highlight.js` / `devlop` / `@types/hast`，全纯 JS ESM） |
| ② `shared` 仅依赖 `zod` | ✅ | `packages/shared/package.json` `dependencies: { zod: ^3.25.76 }`、`devDependencies: None` |
| ③ 禁全局 `-webkit-font-smoothing: antialiased` | ✅ | 样式目录 `grep -rn "font-smoothing"` → 0 命中；仅 `left-center.test.tsx` L1936-L1937 门禁与 `prototype/DESIGN.md` L53 禁令 |
| ④ 零 `< 13px` 字号 | ✅ | 规范全文 `grep -cE "font-size:\s*(1[0-2]\|[0-9])px\|fontSize:\s*['\"]?(1[0-2]\|[0-9])px"` → **0** |
| ⑤ 零 Emoji UI 图标 | ✅（受控例外） | 符号扫描仅命中：§2 `Q6`（L44 `⌄ ⛭ ✓ ✕`、`①②`）/ `Q12`（L50 `⌄`）**锁定原文**、L110 禁令语句（`⛭ 🔧`）、§8/§9/§10/§11 表格中的 `①–⑦` 编号（L828/L900/L903/L913）；§3.1.4 / §3.3.2 全量 `lucide-react` |
| ⑥ 零「沙箱」UI 文案 | ✅ | 规范仅 L66 / L692 / L699 三处禁令与门禁语句 |

关联文档同步无回退：`prototype/DESIGN.md` L33 已为 `Primary disciplined brand accent … (--link-file is a dedicated semantic file/link citation color)`；`V4-MASTER-PLAN.md` L16 与 `V4-ROADMAP.md` L178 均引用主规范并保持 880px 版心 / 中性灰气泡 / 字阶与 ClearType 禁令一致。

---

## 五、任务 4：非阻断实施提示（Note，不影响签收）与分阶段实施签收清单

### 5.1 非阻断实施提示（2 项，实施者按本仓惯例处理即可）

| 编号 | 位置 | 提示 | 常规处理方式 |
| :--- | :--- | :--- | :--- |
| **Note-R6-1** | §3.6.1(2) **L574/L577** | `getEventsForRun` 声明为**可选**访问器，规范未显式写「未提供时如何降级」 | 多级数据源聚合顺序（L576-L581）已隐含降级：当 `runs.getEventsForRun === undefined` 或其返回 `null` 时，直接走第 2 条 `eventsLogRepo.listByRunId` 硬上界分支（与 `events.length > 5_000` 同一降级路径）。实施时在内存分支入口加 `typeof deps.runs.getEventsForRun === 'function'` 守卫即可，零类型/运行时风险 |
| **Note-R6-2** | §3.6.1(2) **L574**（Note-6） | `ensureUniqueQueryParams` 在 `m5-routes.ts` 中**并不存在**（该 helper 是 `v4-file-routes.ts` **L75-L81** / `v4-diff-routes.ts` L193 / `v4-runtime-routes.ts` L125 / `m5-plan-routes.ts` L121 的**模块私有未导出**函数） | 规范已给出完整等价语义（`ctx.searchParams.getAll('messageId').length > 1` → `400 INVALID_QUERY`），且 `m5-routes.ts` **L318-L322**（`buildListPermissionsHandler`）与 `m4-routes.ts` **L216-L220** 均为**内联 for 循环**先例 → 实施者按本模块惯例内联 `for (const key of ['messageId'] as const) { if (ctx.searchParams.getAll(key).length > 1) throw new HttpRequestError(400, 'INVALID_QUERY', ...); }` 即可，**不要去 import 未导出的 helper** |

### 5.2 分阶段代码实施批次与验证门禁（按依赖拓扑排序）

| Phase | 范围 | 必跑验证门禁 |
| :--- | :--- | :--- |
| **1** | `shared`：`events/canonical-agent-event.ts`（`input`/`inputTruncated`）、`domain/channels.ts`（`TurnTimeline*` + `timeline`/`durationMs`/`toolOnlyTurn` + `ToolCategorySchema` 导入）、`api/plans.ts`（`export BooleanQueryParamSchema`）、`api/channels.ts`（`includeTimelineOutput`，禁 `.default(false)`）、**`api/driver-runs.ts`（`ToolCallFullOutputResponseSchema`）**、`api/v4-files.ts`（`subtaskId`/`runId`/`sourceRoot`/`degraded`/`totalLines`） | `pnpm --filter @agent-delegate/shared typecheck`；`pnpm --filter @agent-delegate/shared test`（`api.test.ts` **L909-L919** `ListChannelMessagesQuerySchema.parse({})` deepEqual `{}` 零破坏） |
| **2** | `daemon` 基础层：`drivers/core/tool-categorizer.ts`（`MAX_TOOL_INPUT_EVENT_BYTES = 65_536` + `projectToolInputForEvent`）、新增 `planner/tool-output-normalizer.ts`、新增 `planner/turn-timeline.ts`（`extractTurnTimeline` / `safeBuildTurnMessageMetadata` / `TOOL_ONLY_TURN_CONTENT` / 提取助手下沉）、`db/repositories/channels.ts`（`listAfterId` 第四参 + `mapContentOnlyMessageRow`）、`db/repositories/events-log.ts`（`listByRunId` 硬上界）、`db/repositories/plans.ts`（`process_run_id IN (...)`） | `pnpm --filter @agent-delegate/daemon typecheck`；`pnpm --filter @agent-delegate/daemon test` |
| **3** | `daemon` 驱动与编排：`claude-stream-parser.ts`（四生命周期规则 + `64 KiB` 投影）、`planner/dag-orchestrator.ts`（三处落库 + **L2864** `content_only` + 单向导入）、`group/delta-envelope.ts`（**L667** `content_only` + `getLastTurnChangedFiles` + 时间线/`changedFiles`/`toolOnlyTurn` 过滤）、`server/driver-run-service.ts`（**L878-L881** File Citation + **L1247** 前投影 + **`getEventsForRun`**）、`cli/m5-serve-config.ts`（**L884-L904** / **L951-L957** / **L1120-L1127** 透传）、`server/m4-routes.ts`（**L216-L230**）、**`server/m5-routes.ts`（新端点 + `M5RouteDeps` 扩展 + 内联 `messageId` 守卫）**、`group/group-service.ts`（**L949-L972** 全分支 `1 KiB` 裁剪） | `pnpm --filter @agent-delegate/daemon test`（`claude-stream-parser.test.ts` **L249-L256**、`m4-routes.test.ts`、`m5-routes*.test.ts`、`driver-run-service*.test.ts`、`m6-error-provenance.test.ts` 最小桩兼容） |
| **4** | `daemon` 文件安全：`services/workspace-file-service.ts`（`stripWindowsVerbatimPrefix`、子任务工作树 + `degraded`、`statSync` 前置 `NOT_A_REGULAR_FILE`、折叠前 NTFS ADS 拦截、逐段 `lstatSync` `ENOENT`/`ENOTDIR` `break`（**外部路径置于 L677-L686 授权之后**）、**保留 L595**）+ `server/v4-file-routes.ts`（**L146/L149** 与 **L179/L182** 双路由） | `pnpm --filter @agent-delegate/daemon test`（`v4-file-routes.test.ts` **L115-L139 / L198-L210 / L283-L343** 零破坏） |
| **5** | `desktop`：`commands.rs`（**L213** `/v:off`、**L53-L57** `TARGET_NOT_FOUND:`、`build_editor_args` 5 参 + **L62/L366/L372** 同步；保持单一外层引号 `raw_arg` + `--goto`） | `cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml`（**L328-L395** 既有断言 + 新增 `agy` / `/v:off` / `TARGET_NOT_FOUND:`） |
| **6** | `web` 基础：`styles/tokens.css` `components.css` `workbench.css`、`lib/syntax-highlight.ts`（**`lowlight` 根入口 + `powershell`**、`LanguageFamily` 加宽、`KEYWORDS_BY_LANG` 补键、`MAX_HIGHLIGHT_LINE_LENGTH` 导出）、`lib/path-linkifier.ts`（**L235 成对放宽** + `/` 开头路由排除 + Shell 操作符排除 + Unicode 段）、`lib/api-client.ts`、`stores/types.ts` + `stores/chat-store.ts`（四态机 + `pruneTerminalStreams` + `subtask_run.finished` + `turn_failed` 清定时器 + 超时守卫 + `reset()` 清定时器） | `pnpm --filter @agent-delegate/web test`（`left-center.test.tsx` **L1922-L1938**、`m3-diff-worktree.test.tsx` **L735-L757**、`stores.test.ts` **L1052-L1089**、`m4-challenger-web.test.tsx` **L293-L309**） |
| **7** | `web` 渲染层：`components/ui/MarkdownView.tsx`（`react-markdown` + `remark-gfm` + `codexMarkdownUrlTransform` + **五分支 `a`（`resolveTargetWithBase` 入参）** + **反引号 chip 同样经 `resolveTargetWithBase`** + **`h1`–`h6` 递归提取纯文本 + 每渲染新建 `usedSlugs` 生成 `id`** + 流式稳定器）、新增 `TurnThinkingHeader.tsx` / `TurnToolGroup.tsx`、`CenterEditorialStream.tsx`（**L270-L314 / L1117-L1136 / L1174-L1193 / L1209-L1226**）、`UnifiedComposer.tsx`、`FileWorkbenchViewer.tsx`（**L311-L317** 归一化 + `degraded` 横幅）、`RightWorkbench.tsx`、`App.tsx`（**L263-L281 / L408-L446**） | `pnpm --filter @agent-delegate/web test`（`left-center.test.tsx` **L392-L458** 全 21 条、**`file-workbench.test.tsx` L175-L224 / L227-L280 / L344-L400 / L603-L635**、`m2-stream-settings.test.tsx` **L455-L908**、`m4-ux-remediation.test.tsx` **L685-L917**、`phase3-ux.test.tsx` **L793-L982**、`workbench.test.tsx` **L602-L609**） |
| **8** | E2E 与全量回归：`browser-smoke.mjs` **L297/L356**、`file-workbench-e2e.mjs` **L369** 收窄至 `.turn-body`（禁 `{ exact: true }`） | `node tests/e2e-wave2/browser-smoke.mjs`；`node tests/e2e-wave2/file-workbench-e2e.mjs`（含 **L329** `.wb-source-table .tok-kw`、**L298-L302** `table.md-table` / `md-task-checkbox` / `img.md-workspace-img`、**L336-L346** `button.md-file-chip`、**L357/L361** `a.md-local-file-link`）；`pnpm -r test` |

---

**核验环境**：`D:/project/agent-delegate`，基线 `d30cb77`；本轮未修改任何业务源码、测试或既有设计文档，仅新建本报告。渲染与算术实测在隔离目录 `/tmp/rm5` 完成（`react-markdown@10.1.0` + `remark-gfm@4.0.1` + `react@19.3.1`，并以 Node 24 类型剥离直接加载本仓真实 `path-linkifier.ts`），未写入本仓库。

**签收**：本规范已达到 `APPROVED_FOR_IMPLEMENTATION`，可按 §5.2 的 8 个阶段进入代码实施。
