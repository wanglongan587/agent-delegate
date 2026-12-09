# CODEX-CHAT-UI-REDESIGN-SPEC 第 5 轮只读终审报告（Round 5 Final Audit）

- **被审对象**：`docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`（状态 `Revised after Audit (Round 4)`，**900 行**）+ `prototype/DESIGN.md` / `docs/design/V4-MASTER-PLAN.md` / `docs/design/V4-ROADMAP.md`
- **核销基准**：`CODEX-CHAT-UI-REDESIGN-SPEC-ROUND4-AUDIT.md`（3 项阻断 `P1-R4-1~3` + 3 项非阻断 `P2-R4-1~3`）、`CODEX-CHAT-UI-REDESIGN-SPEC-ROUND4-HANDOFF-PROMPT.md`（§三 8 条验收标准 + §四 自检命令）；历史链 `ROUND2-AUDIT` / `ROUND3-AUDIT` 作防回退对照
- **源码基线**：`HEAD = d30cb77`；工作区源码与测试零改动（`git status --porcelain` 仅 4 个设计文档 `M` + 审计/交接文档 `??`）
- **核验方法**：全部行号用 `grep -n` / `sed -n` / `awk`（含空行真实行号）逐条复核；第三方与渲染行为在仓库外隔离目录实测（`/tmp/rm5`：`react-markdown@10.1.0` + `remark-gfm@4.0.1` + `react@19.3.1`，并直接以 Node 24 类型剥离加载**本仓真实** `packages/web/src/client/lib/path-linkifier.ts`），未改动本仓库任何 `package.json` / `pnpm-lock.yaml` / `node_modules`。

---

## 一、终审结论

# ❌ `CHANGES_REQUESTED`

Round 4 的 **6 项（3 P1 + 3 P2）全部核销通过**，§2 `Q1–Q12` 与 `HEAD` 逐字节一致，§7/§8/§9 原文完整，仓库 6 条红线全部满足；Round 4 交接单 §三 的 8 条验收标准中 **7 条完全满足**。

但**新发现 1 项 P1 阻断级缺陷**：§3.5.2 对 `onOpenFilePath` 的入参契约与既有测试 `file-workbench.test.tsx` **L396** 冲突，**实测可复现既有测试破坏**（两种字面实现均 FAIL），且 §5.1 的 `file-workbench.test.tsx` 行**完全遗漏 L344-L400** 这一整块 `MarkdownView` 端到端断言。

| 编号 | 级别 | 缺陷 | 失败类别 |
| :--- | :--- | :--- | :--- |
| **P1-R5-1** | 🔴 阻断 | §3.5.2(2) 反引号 chip `onClick={() => onOpenFilePath?.(trimmed)}` 丢弃 `resolveTargetWithBase` 的 `baseFilePath` 解析；§3.5.2(1) 分支 4 的 `resolvedTarget` 未定义；§5.1 遗漏 `file-workbench.test.tsx` **L344-L400** → **实测破坏 L396** `assert.deepEqual(clicked, ['docs/AGENTS.md', 'docs/design/SPEC.md#L10'])` | 既有测试破坏（+ 潜在 TS 编译失败） |

另有 8 项非阻断实施提示（Note / P2），均不构成编译、运行时、安全或测试回归问题。

---

## 二、Round 4 全部 6 项逐项实证核销（核对 §3 / §4 / §5 正文，非仅 §10 挂名表）

### 2.1 `P1-R4-1` · `lowlight` 导入路径与版本锁定 —— ✅ **CLOSED**

| 核查点 | 规范落地（真实行号） | 源码/实测证据 | 结论 |
| :--- | :--- | :--- | :--- |
| 彻底移除 `lowlight/lib/core` | §3.4.1(1) L405-L413（`import { common, createLowlight } from 'lowlight'` + `import powershell from 'highlight.js/lib/languages/powershell'` → `createLowlight(common)` → `lowlight.register({ powershell })`）；§3.4.3 L470 同步改为「`lowlight` 根入口 + `highlight.js/lib/languages/powershell`」 | 全文 `grep -n "lowlight/lib/core"` → **0 命中**；实测 `lowlight@3.3.0` `"exports": "./index.js"`、`lib/` 仅 `all/common/index`、`import('lowlight/lib/core')` → `ERR_PACKAGE_PATH_NOT_EXPORTED`（根入口 `all,common,createLowlight` 可用）；`Object.keys(common)`=37 覆盖 14/15，仅缺 `powershell`；`highlight.js/lib/languages/{15 个}.js` 全存在 | ✅ |
| 版本锁定 | §3.4.1(1) L405 + §4 L664 `"react-markdown": "10.1.0"`、`"remark-gfm": "4.0.1"`、`"lowlight": "3.3.0"` | 与 Round 4 实测基线一致（`react-markdown@10.1.0` 为当前 latest） | ✅ |
| `LanguageFamily` 加宽 / `KEYWORDS_BY_LANG` 穷尽键 | §3.4.1(1) L408 | `syntax-highlight.ts` `LanguageFamily` **L13-L24**（11 成员，未导出）、`KEYWORDS_BY_LANG: Readonly<Record<LanguageFamily,…>>` **L94** —— 引用 EXACT | ✅ |
| 两道降级闸门 + 导出 | §3.4.1(1) L416 | `MAX_HIGHLIGHT_LINE_LENGTH` **L10**（未导出 → 改 `export const`）、`MAX_HIGHLIGHT_TOTAL_LINES = 5_000` **L11**（已导出） | ✅ |
| `.tok-*` 类名与导出签名 | §3.4.1(1) L417 | `SyntaxTokenKind` **L3**（8 成员）、`tokenizeCodeLine` **L270**、`renderHighlightedLine` **L275**；`tests/e2e-wave2/file-workbench-e2e.mjs` **L329** 断言 `.wb-source-table .tok-kw` 可见（lowlight `common` 含 `typescript`，`keyword` scope → `tok-kw` 可满足）；`workbench.css` **L3028-L3034** 定义 7 个 `.tok-*` | ✅ |

### 2.2 `P1-R4-2` · 完整工具输出端点路由归属与依赖透传 —— ✅ **CLOSED**

| 核查点 | 规范落地 | 源码证据（`d30cb77`） | 结论 |
| :--- | :--- | :--- | :--- |
| 端点落点改为 `m5-routes.ts` | §3.6.1(2) L571（`createM5Routes` **L476-L497**，与 **L482** `GET /api/driver-runs/:runId` 同模块同前缀，「**严禁落到 `m3-routes.ts`**」）；§4 L662；§5.2(5) L723 | `m3-routes.ts`（413 行，`createM3Routes` **L130**）全文件零 `driver-runs` 命中；`M3RouteDeps` **L35-L70** 仅 `workspaces/roster/skills/doctor/presets`；`m5-routes.ts` **L481-L488** 注册 `/api/driver-runs`（POST）、`/:runId`（GET）、`/:runId/abort`（POST），`createM5Routes` **L476-L497** | ✅ |
| 依赖注入闭环 | §3.6.1(2) L571：`M5RouteDeps`（**L32-L51**）新增可选 `eventsLogRepo?: Pick<EventsLogRepository,'listByRunId'>`、`messagesRepo?: Pick<MessagesRepository,'findById'>`（及可选 `processRunsRepo` / `secretSource`），在 `cli/m5-serve-config.ts` **L1120-L1127** 透传 `ctx.store.repos.eventsLog` / `ctx.store.repos.messages` | `SqliteRepositories`（`db/repositories/index.ts`）确有 `eventsLog: EventsLogRepository`、`messages: MessagesRepository`、`processRuns: ProcessRunsRepository` ✓；`MessagesRepository.findById(id: number): Message \| null` 存在于 `db/repositories/channels.ts` **L541** ✓；`secretSource` 在 `m5-serve-config.ts` **L18** 已 `import { processLiveSecrets }`、**L526-L531** 已有 `ctx.server.setSecretSource(() => [ctx.daemonToken, ...mcpServer.listActiveSessionTokens(), ...processLiveSecrets.list(), ...l2Secrets])` → 零新增管道即可注入 ✓ | ✅ |
| 无跨模块悬空引用 | §3.6.1(2) L571 明确内存事件经既有 `deps.runs.get(runId)` 读取 | `M5RouteDeps.runs` = `Pick<DriverRunService,'abort'\|'create'\|'get'\|'listPermissions'\|'resolvePermission'>`（`m5-routes.ts` **L34-L36**），`buildGetDriverRunHandler` **L284-L296** 用 `deps.runs.get(runId)`；`driver-run-service.ts` `toDetail` **L497-L512** 返回含 `events: record.events`（L507）→ 内存聚合路径可达 ✓ | ✅ |
| 路由器兼容性（任务 2 交叉推演） | 路径 `/api/driver-runs/:runId/tool-calls/:toolCallId/output` | `router.ts` `compilePathPattern` **L47-L110**：`PARAM_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/`（**L45**）→ `runId` / `toolCallId` 合法；`matchSegments` **L158-L160** 非通配路由**要求段数完全相等** → 3 段的 `/api/driver-runs/:runId` 不会抢占 6 段新路径 ✓；`canonicalKey` = `/api/driver-runs/:/tool-calls/:/output` 唯一，`authModeByCanonicalKey`（**L231-L235**）同 `daemon_bearer` 无冲突 ✓；`compareCompiledRoutes` **L199-L211** 按通配/静态段数确定性排序，**不依赖注册顺序** ✓；`ctx.params` 经 `decodeURIComponent`（**L171-L180**）✓ | ✅ |

### 2.3 `P1-R4-3` · 五分支 `a` + `isLocalFileHref` 成对放宽 + 标题 `id` 契约 —— ✅ **CLOSED**

| 核查点 | 规范落地 | 源码/实测证据 | 结论 |
| :--- | :--- | :--- | :--- |
| 穷尽五分支 | §3.5.2(1) L490-L498：① 空 `href → <span>`；② `#` 开头 → `a.md-anchor-link` + `preventDefault` + `globalThis.document.getElementById(href.slice(1))?.scrollIntoView?.(...)`；③ `http/https/mailto` → `target="_blank" rel="noopener noreferrer"`；④ `isLocalFileHref(href) === true` → `a.md-local-file-link codex-file-link` 且**严禁二次 `decodeURIComponent`**；⑤ 其余 → `<span>`（**严禁落回默认 `a`**） | **实测 10/10 PASS**（`/tmp/rm5/run4.mjs`）：`%20` → 蓝链且 `href="docs/my file.md#L3"`、`parseFileTarget` 得 `path='docs/my file.md'`/`lineStart=3`；`%2520` → `docs/my%20file.md`（无二次解码）；`[跳转](#some-heading)` → `a.md-anchor-link` 且 `onClick` 调 `getElementById('some-heading').scrollIntoView`；重复标题 → `id="dup"` + `id="dup-1"`；`ftp://h/p` → `<span>x</span>` 且零 `<a>` | ✅ |
| `isLocalFileHref` L235 成对放宽 | §3.5.2(1) L489 + §4 L667 | `path-linkifier.ts` `isLocalFileHref` **L203-L236**，**L235** `return !/[\x00-\x20]/.test(trimmed);` → 规范要求改为 `!/[\x00-\x1F\x7F]/`，与 `MarkdownView.tsx` **L64/L73** 成对；`grep -rn "isLocalFileHref" packages/web/src/**/*.test.tsx` → **0 命中**（放宽零回归）；另一消费点 `MarkdownView.tsx` **L195**（图片 → `<AuthenticatedWorkspaceImage />`）受益 | ✅ |
| 标题 `id` 契约 | §3.4.1(3) L452-L455：`slugifyHeading`（`path-linkifier.ts` **L328-L337**）+ 单次渲染周期 `usedSlugs = new Map<string, number>()`（对齐 `MarkdownView.tsx` **L657-L671**），`seen === 0 ? rawSlug : \`${rawSlug}-${seen}\``，`rawSlug.length === 0` 不挂 `id`；**明确不引入 `rehype-slug`** | `slugifyHeading` 实际 **L328-L337** ✓ EXACT；`MarkdownView.tsx` **L657** `const usedSlugs = new Map<string, number>();`（组件体内，per-render → StrictMode 双调用幂等 ✓）、**L665-L671** 去重逻辑 ✓；`grep -n "rehype-slug"` 全文仅出现在「明确不引入」语句 ✓ | ✅ |
| §5.2(4) 两条新断言 | §5.2(4) L717-L718 | 两条均已落盘且**实测 PASS**（见上） | ✅ |

### 2.4 `P2-R4-1` · 切口半截密钥窗口闭合 —— ✅ **CLOSED**

- 落地：§3.6.1(2) L581-L582（头 `388 KiB` / 尾 `132 KiB` 含 `4 KiB` 重叠区 → 显式 `maxLength: Number.MAX_SAFE_INTEGER` 的 `redactSecrets` → 按无 `U+FFFD` 行边界裁回 `384 KiB` / `128 KiB` → `\n… [已截断中间输出] …\n` 拼接）；§5.2(5) L723「密钥恰好跨切口」单测；§10 L898。
- **算法自洽性复核（任务 1.4）**：
  1. **半截密钥闭合** ✓：`log-redaction.ts` **L45** `LONG_HEX_REGEX = /[0-9a-f]{32,128}/g`（最大 128 字符）、**L53** `LONG_BASE64URL_REGEX`（恰好 24 定界）、**L75-L79** 精确 `secrets` `split/join` → `4 KiB` 重叠区 ≫ 所有凭据最大长度，跨切口凭据在脱敏阶段完整命中；`SECRET_KEY_VALUE_REGEX`（**L33-L34**）对被切断的引号值亦仍匹配（`(["']?)` + `[^\s"',;&}\]]+` 兜底），实测语义成立。
  2. **二次裁回落入 `[REDACTED]` 边界** ✓：裁回发生在**脱敏之后**，切口最多切出 `[REDACT` / `ED]` 等**字面量碎片**，**不含任何原密钥字符** → 零原密钥泄露成立。
  3. **CPU 上界** ✓：`388 + 132 = 520 KiB` → `O(520 KiB)` 常数时间（规范表述一致）。
  4. **总长度上界** ⚠️：`384 KiB + 128 KiB = 512 KiB`，再加 marker `\n… [已截断中间输出] …\n`（约 25 字节）→ 实际 `≈ 512 KiB + 25 B`，与「总响应恒 `<= 512 KiB`」的措辞差一个 marker 长度 → 见 **Note-4**（非阻断）。
  5. **尾切片裁回方向未指明** ⚠️ → 见 **Note-5**（非阻断，最坏情形仅影响尾部内容完整性，不影响安全性）。
- 未超 `512 KiB` 时走全量脱敏（不裁剪）✓ 覆盖常见路径。

### 2.5 `P2-R4-2` · 四态机 `agent.turn_failed` 残留定时器竞态 —— ✅ **CLOSED**

- 落地：§3.2.3(3) **L314**（`case 'agent.turn_failed'`（`chat-store.ts` **L1085-L1096**）分支**首行**必须 `clearPendingPersistTimer(runId)`）、**L310**（`5000ms` 回调入口守卫 `const buf = get().liveStreamsByRunId[runId]; if (buf?.status !== 'completed_pending_persist') return;` **且** `loadMessages` 异步返回后**再次确认** `status === 'completed_pending_persist'`）、**L349**（`pruneTerminalStreams` 排除集合的收敛点补入 `agent.turn_failed`）、§4 L672、§5.2(3) L713（排水期竞态单测）、§10 L899。
- 源码核对：`chat-store.ts` **L1085-L1096** `case 'agent.turn_failed'` 现状确实无条件覆写 `status/errorMessage/failureReason`；`EVENT_DRAIN_GRACE_MS = 1000` 在 `driver-run-service.ts` **L66** ✓；`loadMessages(channelId, afterId?)` 签名 **L60 / L406** 支持超时重同步 ✓。
- **超出最小补丁的加固**：`loadMessages` 异步返回后的二次状态确认（防 await 期间状态漂移）已写入 ✓。

### 2.6 `P2-R4-3` · 8 项引用精度 / 版本锁定 / L595 保留 —— ✅ **CLOSED（8/8）**

| # | 子项 | 规范现状 | 源码实际 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `DeltaEnvelopeRunnerOptions` | §3.2.2(4) **L221 / L225**、§4 **L659** 均为 `delta-envelope.ts` **L593-L599**（构造函数 L655-L661）；§9 历史行保留 `L636-L661` 原文（§10 L900 明确「§9 历史记录保持原文不变」） | 实际 **L593-L599**（L636-L641 为 `isPolicyFailureCompletion`） | ✅ |
| 2 | `prototype/DESIGN.md` 禁令行 | §3.1.2 **L70** → **L53** | `grep -n "Anti-Aliasing Rule" prototype/DESIGN.md` → **L53** | ✅ |
| 3 | `log-redaction.ts` 行号与趟数 | §3.6.1(2) **L582**：`BEARER_REGEX` **L25**、`SECRET_KEY_VALUE_REGEX` **L33-L34**、`LONG_HEX_REGEX` **L45**、`LONG_BASE64URL_REGEX` **L53** + `isOpaqueBase64url` **L55**、「4 趟正则 + K 次精确值 `split/join`（K = `options.secrets` 长度，L75-L79）」 | 全部 EXACT（`redactSecrets` **L73-L95**，4 次 `.replace` + secrets 循环） | ✅ |
| 4 | `RunStreamBuffer` 尾行 | §3.2.3(1) **L246**、§4 **L672** → `types.ts` **L66-L85** | 接口 `L66` 起、收尾 `}` 在 **L85** | ✅ |
| 5 | `MAX_HIGHLIGHT_LINE_LENGTH` 导出理由 | §3.4.1(1) **L416**：「便于后续新增断言直接引用；`file-workbench.test.tsx` L219-L223 现有断言使用硬编码 1200 字符，无需改动」 | `file-workbench.test.tsx` **L220** 确为 `const huge = 'a'.repeat(1200);`（未引用常量） | ✅ |
| 6 | 依赖锁版本 | §3.4.1(1) **L405**、§4 **L664** | 见 2.1 | ✅ |
| 7 | `collectExternalProvenanceSet` 保留 L595 | §3.6.1(1) 第 3 条 **L552**：「当 `realRoot === null \|\| !isPathInsideRoot(abs, realRoot)` 时保留 `allowed.add(normalizeComparablePath(abs))`（确保会话已读外部文件事后被删除时仍通过白名单进入 `statSync` 返回 `404 FILE_NOT_FOUND`，而非退化为 `403 PATH_NOT_AUTHORIZED`）」 | `workspace-file-service.ts` **L595** `allowed.add(normalizeComparablePath(abs));`、**L596** `allowed.add(normalizeComparablePath(resolveCanonicalPath(abs)));` | ✅ |
| 8 | §5.2(5) 已删授权外部文件 `404` 断言 | §5.2(5) **L722** | 与 L552 契约配套 | ✅ |

---

## 三、五阶衍生隐患排查（任务 2）

### 3.1 标题 `children` 为 `ReactNode` / StrictMode 双调用 —— **无阻断风险**

- `usedSlugs` 明确为「单次 `<MarkdownView />` 渲染周期内的 `new Map<string, number>()`」并锚定 `MarkdownView.tsx` **L657**（组件体内，**非** `useRef`/模块级）→ React 19 StrictMode 双调用各自新建 Map，**后缀幂等** ✓。
- **实测**：`# 交付报告` → `slugifyHeading('交付报告')` = `交付报告` → `id="交付报告"`，满足 `file-workbench.test.tsx` **L372** `querySelector('h1#交付报告')` ✓；`## Some Heading` → `some-heading` ✓；重复 `## Dup` → `dup` / `dup-1` ✓。
- 残留实现细节（**Note-7**，非阻断）：含**链接/图片**的标题，纯文本提取口径与既有 `block.text` 不同（`slugifyHeading` **L332** 剥离 `` `*_~[]() `` 但不剥离 URL 字符 → 旧口径 `[a](http://x/y)` 得 `ahttpxy`，新口径得 `a`）；无任何测试断言标题 `id`（已 `grep` 确认），不构成回归。

### 3.2 分支 4（`isLocalFileHref === true`）在「未传 `onOpenFilePath`」与工作台点击流下的回归 —— **零回归**

- 现有实现 `MarkdownView.tsx` **L265** 的条件是 `ctx.onOpenFilePath !== undefined && isLocalFileHref(rawHref)`；新契约分支 4 去掉 `onOpenFilePath` 守卫（改用 `onOpenFilePath?.(...)`）。
- 全仓 `MarkdownView` 测试用法仅 3 处：`left-center.test.tsx` **L427**（`mdSample`）/ **L445**（`boundarySample`）**均未传** `onOpenFilePath`；`file-workbench.test.tsx` **L364-L370** 传入。
- **实测**：`left-center.test.tsx` 的 `mdSample` 不含任何本地文件链接（仅 `https://example.com` / `javascript:` / `/\evil.com`），**21 条断言（L432-L439 + L446-L457）全部 PASS** ✓；全仓 `grep -rn "_blank" packages/web/src/*.test.tsx tests/e2e-wave2/*.mjs` → **0 命中**，无测试依赖「无 `onOpenFilePath` 时本地路径退化为外链」的旧行为 ✓。
- 工作台点击流：`FileWorkbenchViewer.tsx` **L696-L704**、`CenterEditorialStream.tsx` **L1078-L1085 / L1211-L1218** 均传入 `onOpenFilePath` ✓；`file-workbench.test.tsx` **L624**、**L392** 与 `file-workbench-e2e.mjs` **L357 / L361** 的 `a.md-local-file-link` 选择器保持 ✓（**实测结构断言 PASS**）。

### 3.3 `m5-routes.ts` 新路由的路径匹配 / 注册顺序 / 参数校验 / `secretSource` —— **无阻断风险**

- 路径匹配与注册顺序：见 2.2（段数严格相等、canonicalKey 唯一、静态段数确定性排序、auth 模式无冲突）✓。
- 参数校验：`ctx.params['runId']` / `ctx.params['toolCallId']` 均经 `decodeURIComponent`（`router.ts` **L171-L180**），空段直接 `return null`（**L168-L169 / L177-L179**）✓；`buildGetDriverRunHandler`（**L284-L296**）的 `RUN_NOT_FOUND` 前置校验模式可直接复用 ✓。
- `secretSource`：`m5-serve-config.ts` **L18 / L526-L531** 已有 `processLiveSecrets` + `setSecretSource` 装配点，**零新增管道**即可注入 ✓。
- 残留实现细节（**Note-2 / Note-6**，非阻断）：可选 `messageId` query 未规定 `ensureUniqueQueryParams` 重复参数守卫（`m4-routes.ts` **L216-L220** 有同类守卫）；内存分支经 `deps.runs.get(runId)` 会触发 `toDetail` → `DriverRunDetailResponseSchema.parse` 全量校验 `record.events`（`api/driver-runs.ts` **L73** `events: z.array(CanonicalAgentEventSchema)`，**无 `.max()`**），与「资源上界」目标相悖（但与既有 `GET /api/driver-runs/:runId` 行为一致，非新回归）。

### 3.4 `collectExternalProvenanceSet` 五场景状态码矩阵 —— **与错误码表及既有测试自洽**

| 场景 | 规范契约（§3.6.1(1) 第 3 条 L551-L554） | 推演结果 | 与 §3.6.1(1) 错误码表 / `v4-file-routes.test.ts` |
| :--- | :--- | :--- | :--- |
| 工作区内相对路径 | `abs = path.resolve(realRoot, clean)` → `isPathInsideRoot(abs, realRoot)` → **L595 入集跳过**；`real` 在 root 内 → **剔除** | 不入外部白名单（正确：相对分支 **L697-L732** 本就不查 provenance） | ✅ 自洽 |
| 工作区内绝对路径 | `abs` 在 root 内 → L595 跳过；`real` 在 root 内 → 剔除 | 不入集；`resolveTargetFile` **L649-L660** 先回折为内部相对路径并 early-return | ✅ 零破坏 `v4-file-routes.test.ts` **L115-L127**（`200 isExternal:false`） |
| 工作区外已存在文件 | `abs` 入集（L595）+ `real` 入集 | `normTarget`（canonical）命中 `real` → 通过 provenance → `statSync` 成功 | ✅ 零破坏 **L293 / L311**（未授权 → `403 PATH_NOT_AUTHORIZED`） |
| 工作区外已删除文件 | `abs` 入集（L595）→ `realpathSync.native` 抛 `ENOENT` → `continue`（**不再入 `real`**） | `resolveTargetFile` **L680** `provenance.has(normRawAbs)` 命中 → 通过 → `getFileContent` **L1001** `statSync` `ENOENT` → 因 `isExternal === true` 跳过 **L1004** 的 `200 isDeleted` 特例 → 抛 **`404 FILE_NOT_FOUND`** | ✅ 与 L552 声明、§5.2(5) **L722** 断言一致 |
| 工作区外指向敏感路径 / 软链 | `resolveTargetFile` **L664-L675** `isSensitiveDeniedPath` 在 provenance **之前** → `403 PATH_FORBIDDEN` | 敏感路径先被拒 ✓；软链由 §3.6.1(1) 第 2 条逐段 `lstatSync` 拦截 → `400 SYMLINK_REJECTED` | ✅ `v4-file-routes.test.ts` **L283-L284 / L343** 零破坏；**无任何既有软链断言**（`grep -n "symlink\|SYMLINK" v4-file-routes.test.ts` → 0 命中），故软链拦截的先后顺序不构成测试回归 → 见 **Note-3** |

---

## 四、不变量、历史闭环与仓库 6 条红线（任务 3）

### 4.1 逐字节不变量

| 不变量 | 结果 |
| :--- | :--- |
| §2 `Q1–Q12` 表头 + 12 行与 `HEAD` 逐字节一致 | ✅ 脚本实测：`HEAD sha256[:16] = db30a8616d57950d`（4353 B）≡ 工作区 `db30a8616d57950d`（4353 B，`identical: True`）；唯一差异仍为表后新增的「审核后技术落地对齐注记」块 |
| §7 原文零删改 | ✅ 26 行（`P0-1~P0-5`、`P1-1~P1-9`、`P2-1~P2-12`）完整；`P0-4`（`commands.rs` 括号放行事实更正）与 `P2-1`（`rightTab` 死状态撤回）撤回记录在位 |
| §8 原文零删改 | ✅ 30 行（`P0-1~P0-5`、`P1-3~P1-17`、`P2-1~P2-10`）完整 |
| §9 原文零删改 | ✅ 24 行（`P0-R3-1`、`P1-R3-1~11`、`P2-R3-1~12`）完整；§9 附注（**L840-L885**）的 `d30cb77` 实测输出块与 Round 4 逐行一致（`962 / 1030 / 1031 / 1042 / 1043 / 1044 / 1056 / 1057 / 1081-1084 / 1102-1105 / 1109 / 1130-1133 / 1142-1144`）；§9 与 §10 之间仅新增 `---` 分隔行（**L886-L888**），非 §9 内容改动 |
| §10 体例与状态行 | ✅ 6 行（`P1-R4-1~3`、`P2-R4-1~3`），表头 `终审编号 / 终审问题摘要 / 处置方式 / 落地章节与关键契约说明` 与 §8/§9 一致；首行状态 `Revised after Audit (Round 4)` |

### 4.2 Round 1–3 已闭环核心架构防回退 —— **全部在位**

| 架构项 | 现状核查 |
| :--- | :--- |
| `WorkspaceFileService` 复用 | ✅ §3.6.1(1) 仍为「复用并扩展既有 `getFileContent()` / `getRawImageFile()` 与 `GET /api/workspaces/:id/files/content`（不新建并行读文件接口）」；审计安全禁令（禁 `openExistingRegularFileNoFollow`，`fs-security.ts` L256-L358）保留 |
| `useWorkbenchStore` 复用 | ✅ §3.6.2(1) 仍复用 `openFileTab`（L187-L260）/ `setTabMode`（L84）/ `FileTabMode`（L17），显式标注 `rightTab` 为死状态不触碰 |
| `commands.rs` 单一外层引号 `raw_arg` + `--goto` | ✅ §3.6.3(1) 仍为「强制保持 `build_windows_cmd_raw_args()`（L162-L174）单一外层双引号 `raw_arg` 范式不变…严禁混用 `.raw_arg` 与 `.arg()`…保持 `--goto` 标志不变」 |
| `codexMarkdownUrlTransform` 双路解码校验 | ✅ §3.4.1(2) L432-L450 代码体与 Round 3/4 完全一致（**实测 21 条 `left-center` 断言 PASS**）；新增注释指向 §3.5.2(1) 的成对放宽 |
| 四态终态机 + 子任务豁免 + `pruneTerminalStreams` | ✅ §3.2.3(3) L262-L351 完整（含 `pruneTerminalStreams` 严格 `completed \| failed`、排除 `completed_pending_persist`、不调 `clearPendingPersistTimer`、`subtaskId` 过滤、`case 'subtask_run.finished'`、`reset()` 清定时器） |
| `64 KiB` 工具输入预算 | ✅ §3.2.2(1) `MAX_TOOL_INPUT_EVENT_BYTES = 65_536` + `projectToolInputForEvent`（`tool-categorizer.ts` L291 同模块） |
| `turn-timeline.ts` 单向依赖 | ✅ §3.2.2(4) 第 5 条 + §3.2.2(4) L221（禁 `delta-envelope.ts` 反向导入 `dag-orchestrator.js`） |
| `content_only` 独立 Mapper | ✅ §3.2.2(5) `mapContentOnlyMessageRow` + `delta-envelope.ts` L667 / `dag-orchestrator.ts` L2864 调用点 + `group-service.ts` L962 保 `full` |

### 4.3 仓库 6 条红线

| 红线 | 结论 | 依据 |
| :--- | :--- | :--- |
| ① 零原生 `.node` 模块 | ✅ | `grep -rn '\.node"' packages/*/package.json package.json` → 0；拟引入 `react-markdown@10.1.0` / `remark-gfm@4.0.1` / `lowlight@3.3.0`（依赖 `highlight.js ~11.11.0` / `devlop` / `@types/hast`，全纯 JS ESM） |
| ② `shared` 仅依赖 `zod` | ✅ | `packages/shared/package.json` `dependencies: { zod: ^3.25.76 }`、`devDependencies: None`；`api/plans.ts` 不导入 `api/channels.js`（0 命中），新增 `channels.ts → plans.ts` 为单向边 |
| ③ 禁全局 `-webkit-font-smoothing: antialiased` | ✅ | 样式目录 `grep -rn "font-smoothing"` → 0；仅 `left-center.test.tsx` **L1936-L1937** 门禁与 `prototype/DESIGN.md` **L53** 禁令；§3.1.2 **L70** 明文禁止 |
| ④ 零 `< 13px` 字号 | ✅ | 规范全文 `grep -nE "font-size:\s*(1[0-2]\|[0-9])px\|fontSize:\s*['\"]?(1[0-2]\|[0-9])px"` → **0 命中**；`m3-diff-worktree.test.tsx` **L735-L757** 门禁在位 |
| ⑤ 零 Emoji UI 图标 | ✅（受控例外） | 全文符号扫描仅命中 §2 `Q6`（**L44**：`⌄ ⛭ ✓ ✕`）/`Q12`（**L50**：`⌄`）**锁定原文**、**L110** 禁令语句，以及 `→` 文本箭头与 `①–⑥` 编号（§10 **L897 / L900**）；§3.1.4 / §3.3.2 全量 `lucide-react`（已实测 `lucide-react@1.83.0` 导出 `Terminal/FileText/Search/Globe/Wrench/ChevronDown/Copy/Check/X` 及 `FileEdit` = `FilePen as FileEdit` 兼容别名） |
| ⑥ 零「沙箱」UI 文案 | ✅ | 规范仅 **L66 / L689 / L696** 三处禁令与门禁语句 |

---

## 五、阻断级缺陷：精确源码证据与最小补丁（任务 4）

### **P1-R5-1 · §3.5.2 的 `onOpenFilePath` 入参契约破坏 `file-workbench.test.tsx` L396（实测可复现）**

#### 源码证据

**（a）规范侧**

- `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md` **L505**（§3.5.2(2) 反引号 chip）：
  > 命中时在 `MarkdownView.tsx` 中渲染为 `<button type="button" className="md-file-chip codex-file-link" onClick={() => onOpenFilePath?.(trimmed)}>`（保留 `button.md-file-chip` 兼容 `file-workbench.test.tsx` L604 与 `file-workbench-e2e.mjs` L336-L346）
- 同文件 **L497**（§3.5.2(1) 分支 4）：
  > 调用 `parseFileTarget(href)`（结合 `baseFilePath` 时先经 `resolveRelativeFilePath`）解析目标路径与 `lineStart` / `lineEnd` / `column`；渲染为 `<a href={href} className="md-local-file-link codex-file-link" onClick={(e) => { e.preventDefault(); e.stopPropagation(); onOpenFilePath?.(resolvedTarget); }}>`
  → **`resolvedTarget` 在全文无定义**。
- 同文件 **L686**（§5.1 `file-workbench.test.tsx` 行）只列 `L175-L224` / `L227-L280` / `L603-L635`，处置方式写「**零破坏直通**」，**完全遗漏 L344-L400**。

**（b）源码侧（`d30cb77`）**

- `packages/web/src/client/components/ui/MarkdownView.tsx` **L37**：`readonly onOpenFilePath?: (rawTargetPath: string) => void;` → **入参必须是 string**。
- 同文件 **L148-L163** `resolveTargetWithBase(rawHref, baseFilePath)`：非 `/` 开头、非 `file://`、非盘符时按 `baseFilePath` 目录解析，并**保留 `#L` 锚点**（L157-L160）。
- 同文件 **L220-L232**（chip）：`const target = resolveTargetWithBase(codeText, ctx.baseFilePath);` → `ctx.onOpenFilePath?.(target)`。
- 同文件 **L266-L277**（link）：`const resolved = resolveTargetWithBase(rawHref, ctx.baseFilePath);` → `ctx.onOpenFilePath?.(resolved)`。
- `packages/web/src/file-workbench.test.tsx` **L344-L400**（`MarkdownView GFM rendering & RightWorkbench end-to-end DOM integration`）——**§5.1 未列出的整块断言**：
  - **L372** `assert.ok(dom.container.querySelector('h1#交付报告'));`
  - **L373-L375** `.md-table-wrapper table.md-table` + `tbody tr` × 2
  - **L377-L380** `input[type="checkbox"].md-task-checkbox` × 2（`checked` true/false）
  - **L382-L385** `button.md-file-chip` × 2（`AGENTS.md`、`src/app.ts:42`）
  - **L388-L389** `application/json` 保持纯 `<code>`
  - **L391-L394** 点击 `chips[0]` 与 `a.md-local-file-link`
  - **L396** `assert.deepEqual(clicked, ['docs/AGENTS.md', 'docs/design/SPEC.md#L10']);`

#### 实测证据（`/tmp/rm5`，`react-markdown@10.1.0` + 真实 `path-linkifier.ts`）

以规范 Round-4 契约（5 分支 `a` + 放宽 `isLocalFileHref` + `slugifyHeading` 标题 `id` + 双路 `urlTransform`）构建原型，按 `file-workbench.test.tsx` L391（仅点 `chips[0]`）+ L394（点 local link）复现点击序列：

```
PASS  A. chip=resolveTargetWithBase(trimmed, baseFilePath) + link=resolveTargetWithBase(href, baseFilePath)
        clicked = ["docs/AGENTS.md","docs/design/SPEC.md#L10"]          ← 唯一满足 L396 的实现
FAIL  B. §3.5.2(2) LITERAL: chip onClick = onOpenFilePath(trimmed)
        clicked = ["AGENTS.md","docs/design/SPEC.md#L10"]               ← clicked[0] 丢 baseFilePath 解析
FAIL  C. §3.5.2(1): resolvedTarget = parseFileTarget(href).path
        clicked = ["docs/AGENTS.md","design/SPEC.md"]                   ← clicked[1] 丢 baseFilePath 解析 + 丢 #L10 锚点

L396 expects ["docs/AGENTS.md","docs/design/SPEC.md#L10"]
```

同时该原型的 **结构断言 9/10 PASS**（L372 `h1#交付报告`、L373 表格包装、L375 两行、L377-L380 `md-task-checkbox`×2、L379 checked、L382-L385 chips×2 与文本、L388-L389 plain `<code>`、L392 `a.md-local-file-link`），**仅 L396 点击目标失败**；`left-center.test.tsx` L432-L439 + L446-L457 **21/21 PASS**；§5.2(4) 新增断言 **10/10 PASS**。

#### 失败机制

1. §3.5.2(2) 把 chip 的 `onOpenFilePath` 入参从既有的 `resolveTargetWithBase(codeText, baseFilePath)`（`MarkdownView.tsx` L220-L232）改成 **`trimmed`**，在 `baseFilePath = 'docs/REPORT.md'` 的工作台场景下 `clicked[0]` 由 `'docs/AGENTS.md'` 变为 `'AGENTS.md'` → **L396 FAIL**（实测 B）。
2. §3.5.2(1) 分支 4 的 `resolvedTarget` 未定义，且紧邻的「调用 `parseFileTarget(href)` 解析目标路径与 `lineStart`/`lineEnd`/`column`」诱导实施者把**解析结果**作为入参：
   - 传 `parseFileTarget` 返回对象 → 与 `onOpenFilePath: (rawTargetPath: string) => void`（**L37**）不符 → **TS 编译失败**；
   - 传 `parseFileTarget(href).path` → `clicked[1]` 由 `'docs/design/SPEC.md#L10'` 变为 `'design/SPEC.md'`（丢 base 解析 + 丢锚点）→ **L396 FAIL**（实测 C）。
3. §5.1 未列 L344-L400 并标「零破坏直通」，实施者缺少「此处有 6 类断言、且 L396 钉死点击目标字符串」的信号，回归风险不可见。

#### 最小补丁（3 处，纯文档增量）

1. **§3.5.2(2) L505** 的 chip 渲染改为（对齐 `MarkdownView.tsx` L220-L232）：
   > 命中时在 `MarkdownView.tsx` 中渲染为 `<button type="button" className="md-file-chip codex-file-link" onClick={() => onOpenFilePath?.(resolveTargetWithBase(trimmed, baseFilePath))}>`（**必须经 `resolveTargetWithBase`（`MarkdownView.tsx` **L148-L163**）做 `baseFilePath` 相对解析，严禁直接传 `trimmed`**，以零破坏 `file-workbench.test.tsx` **L396** 的 `clicked[0] === 'docs/AGENTS.md'`；保留 `button.md-file-chip` 兼容 `file-workbench.test.tsx` L604 与 `file-workbench-e2e.mjs` L336-L346）

2. **§3.5.2(1) L497** 分支 4 明确定义 `resolvedTarget`：
   > - **明确定义 `resolvedTarget`**：`const resolvedTarget = resolveTargetWithBase(href, baseFilePath)`（`MarkdownView.tsx` **L148-L163**：非 `/` 开头、非 `file://`、非 Windows 盘符时按 `baseFilePath` 所在目录解析，并**原样保留 `#L118` / `#L118-L125` 锚点后缀**）；`onOpenFilePath` 的入参**必须是该 string**（`MarkdownViewProps.onOpenFilePath: (rawTargetPath: string) => void`，**L37**），**严禁传入 `parseFileTarget()` 的返回对象或 `parsed.path`**（零破坏 `file-workbench.test.tsx` **L396** 的 `clicked[1] === 'docs/design/SPEC.md#L10'`）。
   > - `parseFileTarget(href)`（`path-linkifier.ts` **L78**）**仅用于**计算标签后缀（`lineStart` / `lineEnd` → ` (line 118)` / ` (lines 118–125)`），**不得**作为 `onOpenFilePath` 入参。

3. **§5.1 L686** 的 `file-workbench.test.tsx` 行补齐 L344-L400 并改写处置方式：
   > | `packages/web/src/file-workbench.test.tsx` | L175-L224（…）、L227-L280（…）、**L344-L400（`MarkdownView GFM rendering & RightWorkbench end-to-end DOM integration`：L372 `h1#交付报告` 标题 `id`、L373-L375 `.md-table-wrapper table.md-table` + `tbody tr`×2、L377-L380 `input[type="checkbox"].md-task-checkbox`×2 与 `checked`、L382-L385 `button.md-file-chip`×2（`AGENTS.md` / `src/app.ts:42`）、L388-L389 `application/json` 保持纯 `<code>`、L391-L396 点击 `chips[0]` + `a.md-local-file-link` 后 `assert.deepEqual(clicked, ['docs/AGENTS.md', 'docs/design/SPEC.md#L10'])`）**、L603-L635（…） | **需按 §3.4.1(3) / §3.5.2 契约实现后直通**：…**`onOpenFilePath` 入参必须为 `resolveTargetWithBase(...)` 的 base 解析 + 锚点保留字符串**（L396 钉死）；标题 `id` 必须由 `slugifyHeading` + `usedSlugs` 生成（L372 钉死）；… |

> 上述 3 处均为**规范文本级**修补，不触及任何业务源码；修补后本规范即达 `APPROVED_FOR_IMPLEMENTATION`。

---

## 六、非阻断实施提示（Note / P2，均不构成编译、运行时、安全或测试回归）

| # | 位置 | 提示 | 建议最小动作 |
| :--- | :--- | :--- | :--- |
| **Note-1** | §4 **L653** | 新增 `ToolCallFullOutputResponseSchema` 被放在 `packages/shared/src/api/channels.ts`，但仓库**已存在** `packages/shared/src/api/driver-runs.ts`（`DriverRunDetailResponseSchema` **L64-L77**、`AbortDriverRunResponseSchema` **L81-L85**），且 `api/index.ts` 同时 `export * from './driver-runs.js'` 与 `'./channels.js'`（两者均可被消费，编译无碍） | 改放 `api/driver-runs.ts`，与同前缀 `GET /api/driver-runs/:runId` 的响应 Schema 同模块 |
| **Note-2** | §3.6.1(2) **L571 / L576** | 内存分支经 `deps.runs.get(runId)` 会触发 `driver-run-service.ts` `toDetail`（**L497-L512**）→ `DriverRunDetailResponseSchema.parse` **全量校验 `record.events`**（`api/driver-runs.ts` **L73** `events: z.array(CanonicalAgentEventSchema)`，**无 `.max()`**），与本节「资源上界」目标相悖（与既有 `GET /api/driver-runs/:runId` 行为一致，非新回归） | 在 §3.6.1(2) 补一句：内存分支改用更窄访问器（如 `Pick<DriverRunService, 'getEventsForRun'>`）或在 `record.events.length > 5_000` 时直接跳过内存分支走 `events_log` |
| **Note-3** | §3.6.1(1) 第 2 条 **L547-L549** vs 第 3 条 | 逐段 `lstatSync` 软链拦截与 provenance 授权校验的**先后顺序未规定**；若软链检查先执行，未授权的外部软链路径将返回 `400 SYMLINK_REJECTED` 而非 `403 PATH_NOT_AUTHORIZED`（存在性泄露；该端点需 `daemon_bearer` 鉴权，且 `v4-file-routes.test.ts` 零软链断言 → 无测试回归） | 在 §3.6.1(1) 补一句：外部绝对路径的逐段 `lstatSync` 必须在 `collectExternalProvenanceSet` 授权通过（**L677-L686**）**之后**执行 |
| **Note-4** | §3.6.1(2) **L581** | 上界算术：`384 KiB + 128 KiB = 512 KiB`，再加 marker `\n… [已截断中间输出] …\n`（约 25 字节）→ 实际 `≈ 512 KiB + 25 B`，与「总响应恒 `<= 512 KiB`」措辞差一个 marker 长度 | 改为「头 `384 KiB − marker 字节数`」或把上界表述为「`<= 512 KiB` + marker（`<= 32 B`）」 |
| **Note-5** | §3.6.1(2) **L581** | 「将已脱敏的头/尾切片…裁回 `<= 384 KiB` 与 `<= 128 KiB`」未指明**尾切片从哪一端裁**（应从切口侧/前端裁、保留真实尾部）；最坏情形仅影响尾部内容完整性，**不影响安全性**（裁回发生在脱敏之后） | 补「尾切片从**前端（切口侧）**裁回 `128 KiB`，保留真实输出尾部」 |
| **Note-6** | §3.6.1(2) **L570** | 可选 query `messageId` 未规定重复参数守卫（`m4-routes.ts` **L216-L220** 对 `afterId`/`limit`/`includeTimelineOutput` 有 `getAll(key).length > 1 → 400 INVALID_QUERY` 同类守卫） | 补 `ensureUniqueQueryParams(ctx.searchParams, ['messageId'])` |
| **Note-7** | §3.4.1(3) **L454** | 「从标题子节点提取纯文本」未规定递归与跳过规则；含**链接/图片**的标题与既有 `block.text` 口径不同（`slugifyHeading` **L332** 剥离 `` `*_~[]() `` 但不剥离 URL 字符）；无任何测试断言标题 `id` → 非回归 | 补「递归遍历 `children` 提取 `string`/`number` 文本，跳过 `img` 与 `null`/`boolean` 节点」 |
| **Note-8** | §3.4.1(3) **L454** | 已锚定 `MarkdownView.tsx` **L657** 的 per-render `new Map()`（StrictMode 幂等 ✓），但未显式禁止 `useRef` / 模块级 Map（会导致跨渲染后缀漂移 `heading → heading-1`） | 补「**严禁**将 `usedSlugs` 实现为 `useRef` 或模块级 Map，必须每渲染周期新建」 |

---

## 七、修复后即可签收的判定与分阶段实施签收清单

### 7.1 判定

- Round 4 的 **6 项全部闭环**；§2 逐字节不变量、§7/§8/§9 完整性、6 条红线、防回退架构项 **全部通过**。
- 唯一阻断项 **P1-R5-1** 为**规范文本级**缺陷（3 处文档增量，零源码改动），且已给出可直接粘贴的最小补丁与实测复现证据。
- **修补 P1-R5-1 后，本规范即达 `✅ APPROVED_FOR_IMPLEMENTATION`**；§六 8 项 Note 建议同轮吸收（均为 1–2 行文档补充）。

### 7.2 分阶段代码实施批次（按依赖拓扑排序，待 P1-R5-1 修补后生效）

| Phase | 范围 | 必跑验证门禁 |
| :--- | :--- | :--- |
| **1** | `shared`：`events/canonical-agent-event.ts`（`input`/`inputTruncated`）、`domain/channels.ts`（`TurnTimeline*` + `timeline`/`durationMs`/`toolOnlyTurn` + 新增 `ToolCategorySchema` 导入）、`api/plans.ts`（`export BooleanQueryParamSchema`）、`api/channels.ts`（`includeTimelineOutput`）、**`api/driver-runs.ts`（`ToolCallFullOutputResponseSchema`，Note-1）**、`api/v4-files.ts`（`subtaskId`/`runId`/`sourceRoot`/`degraded`/`totalLines`） | `pnpm --filter @agent-delegate/shared typecheck`；`pnpm --filter @agent-delegate/shared test`（`api.test.ts` **L909-L919** `parse({})` deepEqual `{}` 零破坏） |
| **2** | `daemon` 基础层：`drivers/core/tool-categorizer.ts`（`MAX_TOOL_INPUT_EVENT_BYTES` + `projectToolInputForEvent`）、新增 `planner/tool-output-normalizer.ts`、新增 `planner/turn-timeline.ts`（`extractTurnTimeline` / `safeBuildTurnMessageMetadata` / `TOOL_ONLY_TURN_CONTENT` / 助手下沉）、`db/repositories/channels.ts`（`listAfterId` 第四参 + `mapContentOnlyMessageRow`）、`db/repositories/events-log.ts`（`listByRunId` 硬上界）、`db/repositories/plans.ts`（`process_run_id IN (...)`） | `pnpm --filter @agent-delegate/daemon typecheck`；`pnpm --filter @agent-delegate/daemon test` |
| **3** | `daemon` 驱动与编排：`claude-stream-parser.ts`（四生命周期规则 + `64 KiB` 投影）、`planner/dag-orchestrator.ts`（三处落库 + **L2864** `content_only` + 单向导入）、`group/delta-envelope.ts`（**L667** `content_only` + `getLastTurnChangedFiles` + 时间线/`changedFiles`/`toolOnlyTurn` 过滤）、`server/driver-run-service.ts`（**L878-L881** File Citation + **L1247** 前投影）、`cli/m5-serve-config.ts`（**L884-L904** / **L951-L957** / **L1120-L1127** 透传）、`server/m4-routes.ts`（**L216-L230**）、**`server/m5-routes.ts`（新端点 + `M5RouteDeps` 扩展）**、`group/group-service.ts`（**L949-L972** 全分支 `1 KiB` 裁剪） | `pnpm --filter @agent-delegate/daemon test`（`claude-stream-parser.test.ts` **L249-L256**、`m4-routes.test.ts`、`m5-routes*.test.ts`、`driver-run-service*.test.ts`） |
| **4** | `daemon` 文件安全：`services/workspace-file-service.ts`（`stripWindowsVerbatimPrefix`、子任务工作树 + `degraded`、`statSync` 前置 `NOT_A_REGULAR_FILE`、折叠前 NTFS ADS 拦截、逐段 `lstatSync` `ENOENT`/`ENOTDIR` `break`、**保留 L595**）+ `server/v4-file-routes.ts`（**L146/L149** 与 **L179/L182** 双路由） | `pnpm --filter @agent-delegate/daemon test`（`v4-file-routes.test.ts` **L115-L139 / L198-L210 / L283-L343** 零破坏） |
| **5** | `desktop`：`commands.rs`（**L213** `/v:off`、**L53-L57** `TARGET_NOT_FOUND:`、`build_editor_args` 5 参 + **L62/L366/L372** 同步） | `cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml`（**L328-L395** 既有断言 + 新增 `agy` / `/v:off` / `TARGET_NOT_FOUND:`） |
| **6** | `web` 基础：`styles/tokens.css` `components.css` `workbench.css`、`lib/syntax-highlight.ts`（`lowlight` 根入口 + `powershell`、`LanguageFamily` 加宽、`KEYWORDS_BY_LANG` 补键、`MAX_HIGHLIGHT_LINE_LENGTH` 导出）、`lib/path-linkifier.ts`（**L235 成对放宽** + `/` 开头路由排除 + Shell 操作符排除 + Unicode 段）、`lib/api-client.ts`、`stores/types.ts` + `stores/chat-store.ts`（四态机 + `pruneTerminalStreams` + `subtask_run.finished` + `turn_failed` 清定时器 + 超时守卫 + `reset()` 清定时器） | `pnpm --filter @agent-delegate/web test`（`left-center.test.tsx` **L1922-L1938**、`m3-diff-worktree.test.tsx` **L735-L757**、`stores.test.ts` **L1052-L1089**、`m4-challenger-web.test.tsx` **L293-L309**） |
| **7** | `web` 渲染层：`components/ui/MarkdownView.tsx`（`react-markdown` + `remark-gfm` + `codexMarkdownUrlTransform` + **五分支 `a`（`resolveTargetWithBase` 入参）** + **`h1`–`h6` `slugifyHeading` `id`** + 流式稳定器）、新增 `TurnThinkingHeader.tsx` / `TurnToolGroup.tsx`、`CenterEditorialStream.tsx`（**L270-L314 / L1117-L1136 / L1174-L1193 / L1209-L1226**）、`UnifiedComposer.tsx`、`FileWorkbenchViewer.tsx`（**L311-L317** 归一化 + `degraded` 横幅）、`RightWorkbench.tsx`、`App.tsx`（**L263-L281 / L408-L446**） | `pnpm --filter @agent-delegate/web test`（`left-center.test.tsx` **L392-L458** 全 21 条、**`file-workbench.test.tsx` L175-L224 / L227-L280 / L344-L400 / L603-L635**、`m2-stream-settings.test.tsx` **L455-L908**、`m4-ux-remediation.test.tsx` **L685-L917**、`phase3-ux.test.tsx` **L793-L982**、`workbench.test.tsx` **L602-L609**） |
| **8** | E2E 与全量回归：`browser-smoke.mjs` **L297/L356**、`file-workbench-e2e.mjs` **L369** 收窄至 `.turn-body`（禁 `{ exact: true }`） | `node tests/e2e-wave2/browser-smoke.mjs`；`node tests/e2e-wave2/file-workbench-e2e.mjs`（含 **L329** `.wb-source-table .tok-kw`、**L298-L302** `table.md-table` / `md-task-checkbox` / `img.md-workspace-img`、**L336-L346** `button.md-file-chip`、**L357/L361** `a.md-local-file-link`）；`pnpm -r test` |

---

**核验环境**：`D:/project/agent-delegate`，基线 `d30cb77`；本轮未修改任何业务源码、测试或既有设计文档，仅新建本报告（及配套交接单）。第三方与渲染实测在隔离目录 `/tmp/rm5`（`react-markdown@10.1.0` + `remark-gfm@4.0.1` + `react@19.3.1`，并以 Node 24 类型剥离直接加载本仓真实 `path-linkifier.ts`）完成，未写入本仓库。
