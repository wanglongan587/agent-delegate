# 交接提示词：修订 CODEX-CHAT-UI-REDESIGN-SPEC（Round 5 终审反馈）

> **用法**：将下方「提示词正文」整段复制给方案设计 agent（需具备本仓库读写权限）。
> 终审报告全文见 [`CODEX-CHAT-UI-REDESIGN-SPEC-ROUND5-AUDIT.md`](./CODEX-CHAT-UI-REDESIGN-SPEC-ROUND5-AUDIT.md)。
> 上一轮交接单见 [`CODEX-CHAT-UI-REDESIGN-SPEC-ROUND4-HANDOFF-PROMPT.md`](./CODEX-CHAT-UI-REDESIGN-SPEC-ROUND4-HANDOFF-PROMPT.md)。

---

## 提示词正文（复制以下全部内容）

````markdown
你提交的 `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`（状态 `Revised after Audit (Round 4)`，900 行）
已完成第 5 轮只读终审，结论为 **CHANGES_REQUESTED**。

完整证据、实测复现与逐条最小修正补丁见：

  docs/design/CODEX-CHAT-UI-REDESIGN-SPEC-ROUND5-AUDIT.md

请**先完整读完该报告**，再按下述要求修订规范。

## 先说结论：只剩 1 处硬伤，改完即可实施

Round 4 的 **6 项（3 P1 + 3 P2）终审问题，你已 6 项全部闭环**，终审逐条用 `grep -n` / `sed -n`
对照 `d30cb77` 复核通过：

- **P1-R4-1 已闭环**：全文 `lowlight/lib/core` **0 命中**；改为 `import { common, createLowlight } from 'lowlight'`
  + `import powershell from 'highlight.js/lib/languages/powershell'` → `createLowlight(common)` +
  `lowlight.register({ powershell })`；§3.4.1(1) L405 与 §4 L664 已锁 `"react-markdown": "10.1.0"` /
  `"remark-gfm": "4.0.1"` / `"lowlight": "3.3.0"`；`LanguageFamily`（L13-L24）加宽、`KEYWORDS_BY_LANG`（L94）
  穷尽键、`MAX_HIGHLIGHT_LINE_LENGTH`（L10）导出、`MAX_HIGHLIGHT_TOTAL_LINES = 5_000`（L11）、
  `.tok-*` 类名、`tokenizeCodeLine`（L270）/ `renderHighlightedLine`（L275）签名全部保留。
- **P1-R4-2 已闭环**：端点已落到 `m5-routes.ts` `createM5Routes`（**L476-L497**，与 **L482**
  `GET /api/driver-runs/:runId` 同模块同前缀），`M5RouteDeps`（**L32-L51**）新增
  `eventsLogRepo` / `messagesRepo`（及可选 `processRunsRepo` / `secretSource`），
  `cli/m5-serve-config.ts` **L1120-L1127** 透传。终审已核实：`SqliteRepositories` 确有
  `eventsLog` / `messages` / `processRuns`；`MessagesRepository.findById` 在
  `db/repositories/channels.ts` **L541**；`secretSource` 在 `m5-serve-config.ts` **L18 / L526-L531**
  已有 `processLiveSecrets` + `setSecretSource` 装配点（零新增管道）；`router.ts`
  `compilePathPattern`（**L47-L110**）支持 6 段多参数路径、`matchSegments`（**L158-L160**）要求段数
  完全相等（不抢占）、`canonicalKey` 唯一、`compareCompiledRoutes`（**L199-L211**）确定性排序
  （不依赖注册顺序）、`ctx.params` 经 `decodeURIComponent`（**L171-L180**）—— 路由完全兼容。
- **P1-R4-3 已闭环**：§3.5.2(1) 五分支穷尽、`path-linkifier.ts` **L235** 与 `MarkdownView.tsx`
  **L64/L73** 成对放宽、§3.4.1(3) `slugifyHeading`（**L328-L337**）+ `usedSlugs`
  （对齐 `MarkdownView.tsx` **L657-L671**）标题 `id` 契约、明确不引入 `rehype-slug`。
  **终审实测 10/10 PASS**（`%20` 蓝链 + `parseFileTarget` 得 `docs/my file.md`/`lineStart=3`；
  `%2520` 不二次解码；`#some-heading` → `a.md-anchor-link` + `getElementById(...).scrollIntoView`；
  重复标题 `dup` / `dup-1`；`ftp://` → `<span>` 且零 `<a>`）。
- **P2-R4-1 已闭环**：`4 KiB` 重叠区（头 `388 KiB` / 尾 `132 KiB`）→ 显式
  `maxLength: Number.MAX_SAFE_INTEGER` 的 `redactSecrets` → 裁回 `384 KiB` / `128 KiB`；
  终审已复核算法自洽（半截密钥闭合、裁回落入 `[REDACTED]` 边界**零原密钥字符**、
  CPU 上界 `O(520 KiB)`、未超 `512 KiB` 走全量脱敏）。
- **P2-R4-2 已闭环**：`case 'agent.turn_failed'`（`chat-store.ts` **L1085-L1096**）首行清定时器 +
  `5000ms` 回调入口守卫 + `loadMessages` 异步返回后二次状态确认（超出最小补丁的加固）。
- **P2-R4-3 已闭环（8/8）**：`DeltaEnvelopeRunnerOptions` **L593-L599**、`prototype/DESIGN.md` **L53**、
  `log-redaction.ts` **L25 / L33-L34 / L45 / L53 / L55** 与「4 趟正则 + K 次 `split/join`」、
  `RunStreamBuffer` **L66-L85**、`MAX_HIGHLIGHT_LINE_LENGTH` 导出理由、依赖锁版本、
  `collectExternalProvenanceSet` 保留 **L595** + §5.2(5) 已删授权外部文件 `404` 断言。

同时终审复核通过：**§2 `Q1–Q12` 与 `HEAD` 逐字节一致**（`sha256[:16] = db30a8616d57950d`，4353 bytes）、
**§7（26 行）/ §8（30 行）/ §9（24 行）原文零删改**、**§10 体例完整（6 行）**、
**仓库 6 条红线全部满足**、Round 1–3 的 8 项核心架构（`WorkspaceFileService` 复用 /
`useWorkbenchStore` 复用 / `commands.rs` 单一外层引号 `raw_arg` + `--goto` /
`codexMarkdownUrlTransform` 双路校验 / 四态终态机 + 子任务豁免 + `pruneTerminalStreams` /
`64 KiB` 输入预算 / `turn-timeline.ts` 单向依赖 / `content_only` 独立 Mapper）**全部在位未弱化**。

**架构方向与全部已闭环内容都不要动。** 本轮只有 1 项 P1，且是**规范文本级**缺陷（零源码改动）。

## 硬性约束

1. **不得推翻第 2 节 Q1–Q12**（终审已核实逐字节未改）。
2. **只改文档，不改代码**。不得触碰 `packages/**`、`tests/**`、`prototype/*.js|*.css|*.html`、
   `packages/desktop/src-tauri/**`。
3. **不得在 §10 里"挂名式"闭环**。必须落到 §3.5.2 / §5.1 正文，含精确文件路径、行号与可直接粘贴的代码。
4. **不得删除或弱化已闭环内容**：§7 `P0-4` / `P2-1` 撤回记录、§3.4.1(2) `codexMarkdownUrlTransform`、
   §3.4.1(3) 标题 `id` 契约、§3.5.2(1) 五分支、§3.2.3(3) 四态机、§3.6.1(2) `m5-routes.ts` 落点与
   `4 KiB` 重叠区算法 —— 全部保持。
5. **§7 / §8 / §9 原文零删改**；只允许在 §9 之后追加/修改 §10。
6. **新增 §11「Round 5 终审处置记录」**（沿用 §8/§9/§10 表格体例，编号 `P1-R5-1` + `Note-1 ~ Note-8`，
   **无重新编号**），并把首行状态改为 `Revised after Audit (Round 5)`。
7. 报告 §六 的 8 项 Note 建议**同轮一并吸收**（每项 1–2 行文档补充，不扩大改动面）。

---

## 一、必须修的 P1（唯一阻断项）

### P1-R5-1 · §3.5.2 的 `onOpenFilePath` 入参契约破坏 `file-workbench.test.tsx` L396（**终审实测可复现**）

**源码证据（`d30cb77`）**

- `MarkdownView.tsx` **L37**：`readonly onOpenFilePath?: (rawTargetPath: string) => void;`
  → **入参必须是 string**。
- `MarkdownView.tsx` **L148-L163** `resolveTargetWithBase(rawHref, baseFilePath)`：非 `/` 开头、
  非 `file://`、非 Windows 盘符时按 `baseFilePath` 所在目录解析，并**原样保留 `#L` 锚点后缀**（L157-L160）。
- `MarkdownView.tsx` **L220-L232**（反引号 chip）：`const target = resolveTargetWithBase(codeText, ctx.baseFilePath);`
  → `ctx.onOpenFilePath?.(target)`。
- `MarkdownView.tsx` **L266-L277**（显式链接）：`const resolved = resolveTargetWithBase(rawHref, ctx.baseFilePath);`
  → `ctx.onOpenFilePath?.(resolved)`。
- `file-workbench.test.tsx` **L344-L400**（`MarkdownView GFM rendering & RightWorkbench end-to-end DOM integration`
  —— **你的 §5.1 L686 完全遗漏了这一整块**）：
  - **L372** `assert.ok(dom.container.querySelector('h1#交付报告'));`
  - **L373-L375** `.md-table-wrapper table.md-table` + `tbody tr` × 2
  - **L377-L380** `input[type="checkbox"].md-task-checkbox` × 2（`checked` true / false）
  - **L382-L385** `button.md-file-chip` × 2（`AGENTS.md`、`src/app.ts:42`）
  - **L388-L389** `application/json` 保持纯 `<code>`
  - **L391-L394** 点击 `chips[0]` 与 `a.md-local-file-link`
  - **L396** `assert.deepEqual(clicked, ['docs/AGENTS.md', 'docs/design/SPEC.md#L10']);`

**你规范侧的问题**

- **L505**（§3.5.2(2)）：`onClick={() => onOpenFilePath?.(trimmed)}` —— **丢弃了
  `resolveTargetWithBase` 的 `baseFilePath` 相对解析**。
- **L497**（§3.5.2(1) 分支 4）：`onOpenFilePath?.(resolvedTarget)` —— **`resolvedTarget` 全文无定义**，
  且紧邻的「调用 `parseFileTarget(href)` 解析目标路径与 `lineStart` / `lineEnd` / `column`」
  会诱导实施者把**解析结果**当入参（传对象 → TS 编译失败；传 `parsed.path` → 丢 base 解析 + 丢 `#L10`）。
- **L686**（§5.1）：只列 `L175-L224` / `L227-L280` / `L603-L635`，处置方式写「**零破坏直通**」，
  **遗漏 L344-L400** → 实施者看不到「此处有 6 类断言、L396 钉死点击目标字符串」的信号。

**终审实测（隔离目录，`react-markdown@10.1.0` + 本仓真实 `path-linkifier.ts`，
按 `file-workbench.test.tsx` L391 只点 `chips[0]` + L394 点 local link 复现）**

```
PASS  A. chip=resolveTargetWithBase(trimmed, baseFilePath) + link=resolveTargetWithBase(href, baseFilePath)
        clicked = ["docs/AGENTS.md","docs/design/SPEC.md#L10"]          ← 唯一满足 L396 的实现
FAIL  B. 你 §3.5.2(2) 的字面写法: chip onClick = onOpenFilePath(trimmed)
        clicked = ["AGENTS.md","docs/design/SPEC.md#L10"]               ← clicked[0] 丢 base 解析
FAIL  C. 你 §3.5.2(1) 的诱导写法: resolvedTarget = parseFileTarget(href).path
        clicked = ["docs/AGENTS.md","design/SPEC.md"]                   ← clicked[1] 丢 base 解析 + 丢 #L10

L396 expects ["docs/AGENTS.md","docs/design/SPEC.md#L10"]
```

同一原型的结构断言 **9/10 PASS**（L372 `h1#交付报告`、L373 表格包装、L375 两行、L377-L380
`md-task-checkbox`×2、L379 `checked`、L382-L385 chips×2 与文本、L388-L389 plain `<code>`、
L392 `a.md-local-file-link`），**仅 L396 点击目标失败**；`left-center.test.tsx`
L432-L439 + L446-L457 **21/21 PASS**；你新增的 §5.2(4) 断言 **10/10 PASS**。

**最小修正补丁（3 处，纯文档增量）**

1. **§3.5.2(2) L505** 改为：

   > 命中时在 `MarkdownView.tsx` 中渲染为 `<button type="button" className="md-file-chip codex-file-link" onClick={() => onOpenFilePath?.(resolveTargetWithBase(trimmed, baseFilePath))}>`（**必须经 `resolveTargetWithBase`（`MarkdownView.tsx` L148-L163）做 `baseFilePath` 相对解析，严禁直接传 `trimmed`**，以零破坏 `file-workbench.test.tsx` **L396** 的 `clicked[0] === 'docs/AGENTS.md'`；保留 `button.md-file-chip` 兼容 `file-workbench.test.tsx` L604 与 `file-workbench-e2e.mjs` L336-L346）

2. **§3.5.2(1) L497** 分支 4 补入两条：

   > - **明确定义 `resolvedTarget`**：`const resolvedTarget = resolveTargetWithBase(href, baseFilePath)`（`MarkdownView.tsx` **L148-L163**：非 `/` 开头、非 `file://`、非 Windows 盘符时按 `baseFilePath` 所在目录解析，并**原样保留 `#L118` / `#L118-L125` 锚点后缀**）；`onOpenFilePath` 的入参**必须是该 string**（`MarkdownViewProps.onOpenFilePath: (rawTargetPath: string) => void`，**L37**），**严禁传入 `parseFileTarget()` 的返回对象或 `parsed.path`**（零破坏 `file-workbench.test.tsx` **L396** 的 `clicked[1] === 'docs/design/SPEC.md#L10'`）。
   > - `parseFileTarget(href)`（`path-linkifier.ts` **L78**）**仅用于**计算标签后缀（`lineStart` / `lineEnd` → ` (line 118)` / ` (lines 118–125)`），**不得**作为 `onOpenFilePath` 入参。

3. **§5.1 L686** 补齐 L344-L400 并把处置方式从「零破坏直通」改为「需按 §3.4.1(3) / §3.5.2 契约实现后直通」：

   > | `packages/web/src/file-workbench.test.tsx` | L175-L224（`parseFileTarget`、`isClickableBacktickPath`、`tokenizeCodeLine` 超长行降级）、L227-L280（`useWorkbenchStore` `openFileTab` / `mode: 'rendered' \| 'diff'` 状态机）、**L344-L400（`MarkdownView GFM rendering & RightWorkbench end-to-end DOM integration`：L372 `h1#交付报告` 标题 `id`、L373-L375 `.md-table-wrapper table.md-table` + `tbody tr`×2、L377-L380 `input[type="checkbox"].md-task-checkbox`×2 与 `checked`、L382-L385 `button.md-file-chip`×2（`AGENTS.md` / `src/app.ts:42`）、L388-L389 `application/json` 保持纯 `<code>`、L391-L396 点击 `chips[0]` + `a.md-local-file-link` 后 `assert.deepEqual(clicked, ['docs/AGENTS.md', 'docs/design/SPEC.md#L10'])`）**、L603-L635（`button.md-file-chip`、`table.md-table`、`显示更改`、`a.md-local-file-link`） | **需按 §3.4.1(3) / §3.5.2 契约实现后直通**：**`onOpenFilePath` 入参必须为 `resolveTargetWithBase(...)` 的 base 解析 + 锚点保留字符串**（L396 钉死）；标题 `id` 必须由 `slugifyHeading` + `usedSlugs` 生成（L372 钉死）；完整保留 `tokenizeCodeLine`、`MAX_HIGHLIGHT_LINE_LENGTH`、`button.md-file-chip`、`a.md-local-file-link`、`table.md-table` 选择器；新增 `/` 开头 HTTP 路由排除、中文路径、`degraded` 提示条以及 `openExternalEditor` 以原始字符串 `'TARGET_NOT_FOUND: …'` 拒绝时展示「目标文件不存在」且无 unhandled rejection 的断言。 |

---

## 二、一并吸收的 8 项 Note（不阻断，每项 1–2 行）

| # | 位置 | 提示 | 建议动作 |
| :--- | :--- | :--- | :--- |
| **Note-1** | §4 **L653** | `ToolCallFullOutputResponseSchema` 被放在 `api/channels.ts`，但仓库**已存在** `packages/shared/src/api/driver-runs.ts`（`DriverRunDetailResponseSchema` **L64-L77**、`AbortDriverRunResponseSchema` **L81-L85**）；`api/index.ts` 同时 `export *` 两者，编译无碍 | 改放 `api/driver-runs.ts`，与同前缀 `GET /api/driver-runs/:runId` 的响应 Schema 同模块 |
| **Note-2** | §3.6.1(2) **L571/L576** | 内存分支经 `deps.runs.get(runId)` 会触发 `toDetail`（`driver-run-service.ts` **L497-L512**）→ `DriverRunDetailResponseSchema.parse` **全量校验 `record.events`**（`api/driver-runs.ts` **L73** `events: z.array(CanonicalAgentEventSchema)`，**无 `.max()`**），与本节「资源上界」目标相悖（与既有 `GET /api/driver-runs/:runId` 一致，非新回归） | 补一句：内存分支改用更窄访问器（如 `Pick<DriverRunService, 'getEventsForRun'>`），或在 `record.events.length > 5_000` 时直接跳过内存分支走 `events_log` |
| **Note-3** | §3.6.1(1) 第 2/3 条 | 逐段 `lstatSync` 软链拦截与 provenance 授权的**先后顺序未规定**；若软链检查先执行，未授权的外部软链路径返回 `400 SYMLINK_REJECTED` 而非 `403 PATH_NOT_AUTHORIZED`（存在性泄露；端点需 `daemon_bearer` 鉴权，且 `v4-file-routes.test.ts` 零软链断言 → 无测试回归） | 补一句：外部绝对路径的逐段 `lstatSync` 必须在 `collectExternalProvenanceSet` 授权通过（`resolveTargetFile` **L677-L686**）**之后**执行 |
| **Note-4** | §3.6.1(2) **L581** | `384 KiB + 128 KiB = 512 KiB`，再加 marker `\n… [已截断中间输出] …\n`（约 25 字节）→ 实际 `≈ 512 KiB + 25 B`，与「总响应恒 `<= 512 KiB`」差一个 marker 长度 | 改为「头 `384 KiB − marker 字节数`」或把上界表述为「`<= 512 KiB` + marker（`<= 32 B`）」 |
| **Note-5** | §3.6.1(2) **L581** | 「裁回 `<= 384 KiB` 与 `<= 128 KiB`」未指明**尾切片从哪一端裁**（应从切口侧/前端裁、保留真实尾部）；最坏情形仅影响尾部完整性，**不影响安全性** | 补「尾切片从**前端（切口侧）**裁回 `128 KiB`，保留真实输出尾部」 |
| **Note-6** | §3.6.1(2) **L570** | 可选 query `messageId` 未规定重复参数守卫（`m4-routes.ts` **L216-L220** 有同类 `getAll(key).length > 1 → 400 INVALID_QUERY`） | 补 `ensureUniqueQueryParams(ctx.searchParams, ['messageId'])` |
| **Note-7** | §3.4.1(3) **L454** | 「从标题子节点提取纯文本」未规定递归与跳过规则；含**链接/图片**的标题与既有 `block.text` 口径不同（`slugifyHeading` **L332** 剥离 `` `*_~[]() `` 但不剥离 URL 字符）；无任何测试断言标题 `id` → 非回归 | 补「递归遍历 `children` 提取 `string`/`number` 文本，跳过 `img` 与 `null`/`boolean` 节点」 |
| **Note-8** | §3.4.1(3) **L454** | 已锚定 `MarkdownView.tsx` **L657** 的 per-render `new Map()`（StrictMode 幂等 ✓），但未显式禁止 `useRef` / 模块级 Map（会导致跨渲染后缀漂移 `heading → heading-1`） | 补「**严禁**将 `usedSlugs` 实现为 `useRef` 或模块级 Map，必须每渲染周期新建」 |

---

## 三、修订后必须满足的验收标准

1. §3.5.2(2) 的 chip `onClick` **不再出现裸 `onOpenFilePath?.(trimmed)`**，改为
   `onOpenFilePath?.(resolveTargetWithBase(trimmed, baseFilePath))`。
2. §3.5.2(1) 分支 4 **明确定义 `resolvedTarget = resolveTargetWithBase(href, baseFilePath)`**，
   并显式禁止把 `parseFileTarget()` 返回对象或 `parsed.path` 作为 `onOpenFilePath` 入参。
3. §5.1 的 `file-workbench.test.tsx` 行**包含 L344-L400**（含 L372 / L373-L375 / L377-L380 /
   L382-L385 / L388-L389 / L391-L396 逐项），且处置方式不再是「零破坏直通」。
4. 新增 **§11「Round 5 终审处置记录」**（`P1-R5-1` + `Note-1 ~ Note-8`），首行状态改为
   `Revised after Audit (Round 5)`；§7 / §8 / §9 / §10 原文零删改。
5. §2 Q1–Q12 仍与 `HEAD` 逐字节一致（`sha256[:16] = db30a8616d57950d`，4353 bytes）。
6. 8 项 Note 全部吸收或逐条给出不采纳的源码理由。
7. 完成后按下述自检命令逐项跑一遍，并在回复中给出自检结果。

## 四、自检命令（修订后请自行跑一遍）

```bash
# P1-R5-1 ①：chip onClick 不得再传裸 trimmed（应 0 命中）
grep -n "onOpenFilePath?.(trimmed)" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
# P1-R5-1 ②：resolvedTarget 必须有明确定义 + 禁 parsed.path 入参
grep -n "resolvedTarget\|resolveTargetWithBase\|parsed.path\|L148-L163\|L37" \
  docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
# P1-R5-1 ③：§5.1 必须覆盖 L344-L400
grep -n "L344-L400\|L372\|L377-L380\|L391-L396\|L396" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
# Note-1 ~ Note-8
grep -n "api/driver-runs.ts\|getEventsForRun\|L677-L686\|marker\|切口侧\|messageId'\]" \
  docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -n "递归遍历\|useRef\|模块级 Map" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
# §11 与状态行
grep -n "^## 11\.\|Revised after Audit (Round 5)" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
# 回归防退：Round 4 已闭环项不得被改动
grep -n "lowlight/lib/core" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md          # 应 0 命中
grep -n "m3-routes.ts" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md               # 仅应出现在「严禁落到」语句
grep -n "4 KiB\|388 KiB\|132 KiB" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -n "clearPendingPersistTimer\|completed_pending_persist') return" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
# 红线复核（应 0 命中，或仅出现在禁令/门禁语句中）
grep -nE "font-size:\s*(1[0-2]|[0-9])px|fontSize:\s*['\"]?(1[0-2]|[0-9])px" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -n "webkit-font-smoothing: antialiased" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -n "沙箱" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -rn "\.node\"" packages/*/package.json package.json
# §2 逐字节不变量（应输出 identical: True 与 db30a8616d57950d / 4353）
git show HEAD:docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md > .head-spec.tmp && python - <<'PY'
import hashlib, re
def sec2(p):
    t = open(p, encoding='utf-8').read(); i = t.index('## 2. 已锁定'); j = t.index('## 3.', i); return t[i:j]
a = sec2('.head-spec.tmp').encode(); b = sec2('docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md').encode()
bb = re.sub(rb'\n> \*\*[^\n]*\xe6\xb3\xa8\xe8\xae\xb0\*\*.*?\n\n(?=---\n)', b'\n', b, flags=re.S)
print('HEAD', hashlib.sha256(a).hexdigest()[:16], len(a)); print('WT  ', hashlib.sha256(bb).hexdigest()[:16], len(bb))
print('identical:', a == bb)
PY
rm -f .head-spec.tmp
```

请开始。
````

---

## 附：终审问题编号索引

| 编号 | 主题 | 级别 | 阻断 |
| :--- | :--- | :--- | :--- |
| **P1-R5-1** | §3.5.2(2) chip `onOpenFilePath?.(trimmed)` 丢弃 `resolveTargetWithBase`；§3.5.2(1) 分支 4 `resolvedTarget` 未定义；§5.1 遗漏 `file-workbench.test.tsx` **L344-L400** → 实测破坏 **L396** | 🔴 | 是 |
| Note-1 | `ToolCallFullOutputResponseSchema` 应放 `api/driver-runs.ts`（已存在，`DriverRunDetailResponseSchema` L64）而非 `api/channels.ts` | 🟡 | 否 |
| Note-2 | 内存分支 `deps.runs.get(runId)` 触发 `toDetail` 全量校验 `record.events`（无 `.max()`），与资源上界目标相悖 | 🟡 | 否 |
| Note-3 | 逐段 `lstatSync` 软链拦截与 provenance 授权先后顺序未规定（未授权软链路径可能先返 `400 SYMLINK_REJECTED`） | 🟡 | 否 |
| Note-4 | `384 + 128 KiB + marker` ≈ `512 KiB + 25 B`，上界措辞差一个 marker 长度 | 🟡 | 否 |
| Note-5 | 尾切片「裁回 `128 KiB`」未指明裁回端（应从切口侧） | 🟡 | 否 |
| Note-6 | 可选 query `messageId` 缺 `ensureUniqueQueryParams` 重复参数守卫 | 🟡 | 否 |
| Note-7 | 标题纯文本提取未规定递归/跳过规则（含链接/图片标题与既有 `block.text` 口径不同，无测试覆盖） | 🟡 | 否 |
| Note-8 | 未显式禁止 `usedSlugs` 实现为 `useRef` / 模块级 Map（StrictMode 后缀漂移） | 🟡 | 否 |
