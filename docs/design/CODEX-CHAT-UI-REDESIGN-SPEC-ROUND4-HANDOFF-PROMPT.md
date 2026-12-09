# 交接提示词：修订 CODEX-CHAT-UI-REDESIGN-SPEC（Round 4 终审反馈）

> **用法**：将下方「提示词正文」整段复制给方案设计 agent（需具备本仓库读写权限）。
> 终审报告全文见 [`CODEX-CHAT-UI-REDESIGN-SPEC-ROUND4-AUDIT.md`](./CODEX-CHAT-UI-REDESIGN-SPEC-ROUND4-AUDIT.md)。
> 上一轮交接单见 [`CODEX-CHAT-UI-REDESIGN-SPEC-ROUND3-HANDOFF-PROMPT.md`](./CODEX-CHAT-UI-REDESIGN-SPEC-ROUND3-HANDOFF-PROMPT.md)。

---

## 提示词正文（复制以下全部内容）

````markdown
你提交的 `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`（状态 `Revised after Audit (Round 3)`，867 行）
已完成第 4 轮只读终审，结论为 **CHANGES_REQUESTED**。

完整证据、失败机制与逐条最小修正补丁见：

  docs/design/CODEX-CHAT-UI-REDESIGN-SPEC-ROUND4-AUDIT.md

请**先完整读完该报告**，再按下述要求修订规范。

## 先说结论：你的方案已经基本可以实施，只剩 3 处「补丁自身引入」的硬伤

Round 3 的 **24 项（1 P0 + 11 P1 + 12 P2）终审问题，你已 24 项全部闭环**（终审逐条用
`grep -n` / `sed -n` 复核通过）：

- **P0-R3-1 已实测闭环**：终审在隔离目录装 `react-markdown@10.1.0` + `remark-gfm@4.0.1` + `react@19.3.1`，
  用你写的 `codexMarkdownUrlTransform` 原样渲染 `left-center.test.tsx` 的 `mdSample`，
  **L432-L439 与 L446-L457 共 21 条断言全部 PASS**（含 L435 `doesNotMatch(/evil\.com/)`、
  L437 `<span>redirect</span>`）；`/\evil.com`、`\\evil.com`、`//evil.com`、`java%09script:`、
  `DATA:`/`data:`、`vbscript:`、`ftp://` 全部被拦成 `""`；中文路径、`oauth(1).html`、
  `?q=a%26b`、`%2520` 单次解码全部行为正确。**这一段不要动。**
- **P1-R3-1 ~ P1-R3-11 全部闭环**：`v4-file-routes.ts` L179/L182 行号校准 100% 吻合；
  `commands.rs` L62/L366/L372 三处调用点完整；`CenterEditorialStream.tsx` L1174-L1193 三态头栏 +
  L1197 `isRunning` 保持不变；`delta-envelope.ts` L667 / `dag-orchestrator.ts` L2864 已接线且
  `group-service.ts` L962 保 `full`；`pruneTerminalStreams` + `case 'subtask_run.finished'` 已声明为新增
  且插入点（`chat-store.ts` L913 之后）合法；段遍历 `ENOENT` `break` 与 `statSync` 前置
  `NOT_A_REGULAR_FILE` 均与 `diff-revert-service.ts` L217-L230 / `workspace-file-service.ts`
  L1001/L1042/L1044/L1158 自洽；`turn-timeline.ts` 单向依赖 + `m5-serve-config.ts` L884-L904 /
  L951-L957 注入点精确；E2E 三处 `.turn-body` 收窄与 `fake-codex` L1004/L1013 双匹配事实吻合；
  `listByRunId` 硬上界与「先裁剪后脱敏」已落地；Tauri 原始字符串归一化已消除 `TypeError`。
- **P2-R3-1 ~ P2-R3-12 全部闭环**（含 `P2-R3-5` 附证据驳回成立、`P2-R3-12` 已同步
  `prototype/DESIGN.md` L33）。
- **§2 Q1–Q12 逐字节未改**（终审已用 sha256 比对：HEAD 与工作区均为 `db30a8616d57950d` / 4353 bytes）。
- **仓库 6 条红线全部满足**（零 `.node`、`shared` 仅 `zod`、禁 `antialiased`、零 `<13px`、
  零 Emoji、零「沙箱」）。

**架构方向全部正确，不要推翻重来**：复用既有 `WorkspaceFileService`、消除并行安全模型、
四态终态机 + 子任务豁免、64 KiB 事件预算、`cmd.exe` 单一外层引号 `raw_arg`、
`turn-timeline.ts` 单向依赖、`content_only` 独立 Mapper —— 全部保持。

剩余的 **3 项 P1** 都是「你这一轮新增/改写的补丁本身与真实依赖行为或真实源码结构不符」，
其中 2 项会直接导致**编译期/运行期失败**。请**只做增量补丁**。

## 硬性约束

1. **不得推翻第 2 节 Q1–Q12**（用户已锁定决策，终审已核实逐字节未改）。
2. **只改文档，不改代码**。不得触碰 `packages/**`、`tests/**`、`prototype/*.js|*.css|*.html`、
   `packages/desktop/src-tauri/**`。本轮**唯一允许新建**的文件是本交接单与终审报告本身。
3. **不得在 §9 里"挂名式"闭环**。每一条都必须落到规范正文的具体章节（§3 / §4 / §5），
   含精确文件路径、行号、常量值、错误码、可直接粘贴的代码片段。
4. **不得删除或弱化已闭环的内容**：§7 的 `P0-4` / `P2-1` 撤回记录、§3.6.1 的
   `WorkspaceFileService` 复用、§3.6.2 的 `workbench-store` 复用、§3.6.3 的 `raw_arg` 禁令、
   §3.4.1(2) 的 `codexMarkdownUrlTransform` 双路校验、§3.2.3(3) 的四态机与 `pruneTerminalStreams`
   严格性 —— 全部保持原样。
5. **本轮新增/修改的行号引用必须与 `d30cb77` 100% 吻合**。终审报告已给出全部实际行号，
   可直接采用；不要凭记忆写，不确定就 `grep -n` / `sed -n` 复核。
6. **新增 §10「Round 4 终审处置记录」**（沿用 §8/§9 的表格体例，编号 `P1-R4-1 ~ P1-R4-3`、
   `P2-R4-1 ~ P2-R4-3`，**无重新编号**），并把首行状态改为 `Revised after Audit (Round 4)`。
7. 报告中标记为 **P2** 的 3 项不阻断实施，但请一并采纳（改动量都在 5 行以内）。

---

## 一、必须修的 3 项 P1（阻断实施）

### P1-R4-1 · §3.4.1(1) 强制的 `lowlight/lib/core` 导入路径在 `lowlight@3.3.0` 中不存在且被 `exports` 禁止

**这是终审实测结论，不是推测。** 隔离目录 `npm i lowlight@3.3.0` 后：

```
node_modules/lowlight/package.json  →  "exports": "./index.js"
node_modules/lowlight/lib/          →  all.js  common.js  index.js (+ .d.ts)   ← 无 core.js / 无 core/ 目录
node_modules/lowlight/index.js      →  export {grammars as all} from './lib/all.js'
                                        export {grammars as common} from './lib/common.js'
                                        export {createLowlight} from './lib/index.js'

OK   lowlight                -> exports: all,common,createLowlight
FAIL lowlight/lib/core       -> ERR_PACKAGE_PATH_NOT_EXPORTED  Package subpath './lib/core' is not defined by "exports"
FAIL lowlight/lib/core.js    -> ERR_PACKAGE_PATH_NOT_EXPORTED
FAIL lowlight/lib/common.js  -> ERR_PACKAGE_PATH_NOT_EXPORTED
OK   highlight.js/lib/core   -> exports: HighlightJS,default
```

**失败机制**：你在 §3.4.1(1) 写「引入 **`lowlight` 按需核心包（`lowlight/lib/core`）** 并显式注册
15 种高频语言」，§4 依赖行也只写 `lowlight`。实施后 `import { createLowlight } from 'lowlight/lib/core'`
会在 `tsc -b`（`moduleResolution` 遵循 `exports`）、esbuild 打包、Tauri WebView2 ESM 运行时三处同时失败。
`lowlight@3.3.0` 是当前唯一 3.x 版本且**无 `lib/core` 实体文件**，锁版本无法绕过。

**最小修正补丁**（已实测可用）——把 §3.4.1(1) 的依赖选型条目与 §4 的 `packages/web/package.json`
行改为：

```ts
// packages/web/src/client/lib/syntax-highlight.ts
import { common, createLowlight } from 'lowlight';              // 根入口是 exports 唯一暴露的子路径
import powershell from 'highlight.js/lib/languages/powershell';  // common 覆盖 15 种中的 14 种，仅缺 powershell

const lowlight = createLowlight(common);
lowlight.register({ powershell });
```

终审已实测：`Object.keys(common)` 共 **37** 项，15 种目标语言中 **14 种命中**
（`typescript / javascript / xml / css / json / bash / python / rust / go / sql / yaml / ini / markdown / diff`），
**仅 `powershell` 缺失**；`highlight.js/lib/languages/{typescript,javascript,xml,css,json,bash,powershell,
python,rust,go,sql,yaml,ini,markdown,diff}.js` **15 个全部存在**。

同时请在 §4 依赖行**锁定版本**（见 P2-R4-3 第 7 条）：
`"react-markdown": "10.1.0"`、`"remark-gfm": "4.0.1"`、`"lowlight": "3.3.0"`
（`P0-R3-1` 的全部实测结论都建立在 `react-markdown@10.1.0` 上；你的双路校验对 v11 仍安全，
但不应依赖未锁定的解析结果）。

> §3.4.1(1) 里「`LanguageFamily`（L13-L24）加宽为 15 种 + `'plain'`」「`KEYWORDS_BY_LANG`（L94）
> 补齐穷尽键」「`MAX_HIGHLIGHT_LINE_LENGTH`（L10）改为 `export const`」「保留
> `MAX_HIGHLIGHT_TOTAL_LINES = 5_000`（L11）、`.tok-*` 类名、`tokenizeCodeLine`（L270）/
> `renderHighlightedLine`（L275）导出签名」—— 这些终审已逐行核对为 **100% 精确**，保持不变。

---

### P1-R4-2 · §4 把新增完整工具输出端点落在 `m3-routes.ts`，但 `/api/driver-runs*` 路由族实际归属 `m5-routes.ts`

**源码证据（`d30cb77`）**

- `packages/daemon/src/server/m3-routes.ts`（413 行）的 `createM3Routes`（**L130**）注册的路径全部是
  `/api/workspaces*`、`/api/workspaces/:id/memory*`、`/api/roster-agents*`、`/api/skills*` 等；
  **全文件零 `driver-runs` 命中**。
- `M3RouteDeps`（**L35-L70**）只有 `workspaces` / `roster` / `skills` / `doctor` / `presets` /
  `defaultBodyMaxBytes…`，**没有 `driverRunService`、没有 `eventsLog` 仓储、没有 `messagesRepo`**。
- `/api/driver-runs*` 实际注册在 `packages/daemon/src/server/m5-routes.ts` 的 `createM5Routes`
  （**L476-L497**）：
  - **L481** `POST /api/driver-runs`
  - **L482** `GET /api/driver-runs/:runId` → `buildGetDriverRunHandler`（**L284-L296**，`deps.runs.get(runId)`）
  - **L483-L488** `POST /api/driver-runs/:runId/abort`
- `M5RouteDeps`（**L32-L51**）的 `runs` 是
  `Pick<DriverRunService, 'abort' | 'create' | 'get' | 'listPermissions' | 'resolvePermission'>`，
  同样**尚无 `eventsLogRepo` / `messagesRepo`**。
- 两者在同一处装配：`packages/daemon/src/cli/m5-serve-config.ts` **L1120-L1127**
  `createM5Routes({ doctor, runs, mcpServer, quotaClient, getLatestSeqId, getActivePlanRunsCount })`，
  **L1130** `createM3Routes({...})`。

**失败机制**：你在 §4 改动清单写「`packages/daemon/src/server/driver-run-service.ts`、`m4-routes.ts`、
`m3-routes.ts` | … `m3-routes.ts` 新增完整工具输出端点」。实施者按此落点将被迫向 `M3RouteDeps`
注入 `driverRunService` / `eventsLogRepo` / `messagesRepo`（你在规范里没有描述这处跨模块依赖扩张），
并把同一个 `/api/driver-runs*` 路由族拆散到两个模块；或因 `createM3Routes` 未挂载该前缀而使端点
**根本不注册**（前端「查看完整输出」恒定失败）。§3.6.1(2) 描述的多级数据源
（内存 `record.events` → `eventsLogRepo.listByRunId` → `messageId` 兜底 → `410 OUTPUT_EVICTED`）
所需依赖在 `m3-routes.ts` 全部不可得。

**最小修正补丁**——§4 该行改为：

> | `daemon` | `packages/daemon/src/server/driver-run-service.ts`、`m4-routes.ts`、**`m5-routes.ts`** | 修改 | `driver-run-service.ts` L878-L881 在 `workspace.kind !== 'virtual'` 时追加单行 File Citation 规范，L1247 前调用 `projectToolInputForEvent` 执行 `64 KiB` 守卫；`m4-routes.ts` L216-L230 接线 `includeTimelineOutput`；**`m5-routes.ts`**（`createM5Routes` **L476-L497** 路由数组新增 `GET /api/driver-runs/:runId/tool-calls/:toolCallId/output`，`auth: 'daemon_bearer'`，可选 query `messageId`；`M5RouteDeps` **L32-L51** 新增可选 `eventsLogRepo?: Pick<EventsLogRepository, 'listByRunId'>` 与 `messagesRepo?: Pick<MessagesRepository, 'findById'>`，并在 `packages/daemon/src/cli/m5-serve-config.ts` **L1120-L1127** `createM5Routes({...})` 透传 `eventsLogRepo: ctx.store.repos.eventsLog` / `messagesRepo: ctx.store.repos.messages`；**先裁剪至 `512 KiB` 后执行显式 `maxLength` `redactSecrets`**，淘汰返 `410 OUTPUT_EVICTED`） |

并在 §3.6.1(2) 标题行后补一句定位说明：
「该端点注册于 `packages/daemon/src/server/m5-routes.ts` `createM5Routes`（**L476-L497**），
与既有 `GET /api/driver-runs/:runId`（**L482**）同模块同前缀，**严禁落到 `m3-routes.ts`**。」

---

### P1-R4-3 · §3.5.2(1) 自定义 `a` 组件缺「非 http/mailto 且 `isLocalFileHref === false`」分支；`isLocalFileHref`（`path-linkifier.ts` L235）未与 `isSafeMarkdownHref` 同步放宽；文内锚点与标题 `id` 契约整体缺失

**源码 + 实测证据**

1. 当前实现的四分支（`MarkdownView.tsx` **L247-L290**）：
   **L247** `rawHref.startsWith('#')` → `a.md-anchor-link`（`preventDefault` + `getElementById(anchorId)?.scrollIntoView`）；
   **L265** `ctx.onOpenFilePath !== undefined && isLocalFileHref(rawHref)` → `a.md-local-file-link`；
   **L282** `isSafeMarkdownHref(rawHref)` → 外部 `<a target="_blank" rel="noopener noreferrer">`；
   **L288** `else` → `<span>{label}</span>`。
2. 你的 §3.5.2(1) **只定义两支**（http/https/mailto 外链；`isLocalFileHref === true` 蓝色文件链接），
   加上 §3.4.1(2) 的「空 `href` → `<span>`」。**第三类（非空 href、非 http/mailto、
   `isLocalFileHref === false`）完全未定义。**
3. **终审实测该第三类真实存在且非空**（`react-markdown@10.1.0`）：

   | Markdown 源 | `urlTransform` 实收 | 你的 transform 返回 | `isLocalFileHref`（`path-linkifier.ts` L203-L236） | 结果 |
   | :--- | :--- | :--- | :--- | :--- |
   | `docs/my%20file.md#L3` | `docs/my%20file.md#L3` | `docs/my file.md#L3`（放宽版） | **false**（L235 `return !/[\x00-\x20]/.test(trimmed)` 含 `0x20`） | 落入未定义分支 |
   | `[x](#section)` | `#section` | `#section`（`isSafeMarkdownHref` L51 `startsWith('#')` → true） | **false**（L205 `trimmed.startsWith('#')` → return false） | 落入未定义分支 |

4. **你只放宽了 `isSafeMarkdownHref`**：§3.4.1(2) 明确写「`isSafeMarkdownHref` 放宽 **L64/L73**
   对已解码合法空格 `0x20` 的检查，仍拒 `[\x00-\x1F\x7F]`」——但 §3.5.2(1) 实际使用的门禁是
   `path-linkifier.ts` **L235** 的同款 `[\x00-\x20]` 检查，你**没有要求同步放宽**。
   实测：严格版 `isSafeMarkdownHref` 会把 `docs/my%20file.md#L3` 直接拦成 `""`（退化为 `<span>`），
   放宽版则放行后被 `isLocalFileHref` 拒掉 —— **两种组合都得不到蓝色文件链接**，
   且第二种落入未定义分支。
5. **文内锚点契约整体缺失**：规范全文无 `slugifyHeading` / `md-anchor-link` / 标题 `id` /
   `rehype-slug` 任何条目；`slugifyHeading` 当前唯一消费点是 `MarkdownView.tsx` **L665**
   （配合 **L657** `usedSlugs` 去重生成标题 `id`）。**实测 `react-markdown@10.1.0` 默认不产出标题
   `id`**（渲染结果为 `<h1>Heading One</h1>`，无 `id`），而 §4 依赖行未引入 `rehype-slug`
   → 迁移后 `[…](#section)` 静默失效（无目标元素、无平滑滚动）。
6. **无任何测试覆盖**：`grep -rn "md-anchor-link\|slugifyHeading\|](#"` 在
   `packages/web/src/**/*.test.tsx`、`tests/e2e-wave2/*.mjs`、`packages/daemon/test-harness/*`
   中 **0 命中**；你的 §5.2(4) 新增测试清单也没有 `%20` 空格路径与文内锚点用例。

**最小修正补丁（4 处，全部为增量）**

1. **§3.5.2(1) 补齐为五分支**（保持既有选择器与类名不变）：
   > 1. `href` 为空（被 `codexMarkdownUrlTransform` 拦截）→ `<span>{children}</span>`（§3.4.1(2) 既有，对齐 `left-center.test.tsx` L437）。
   > 2. `href` 以 `#` 开头 → `<a href={href} className="md-anchor-link" onClick={(e) => { e.preventDefault(); document.getElementById(href.slice(1))?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }); }}>{children}</a>`（保持 `MarkdownView.tsx` L247-L264 现有行为）。
   > 3. `href` 为 `http://` / `https://` / `mailto:` → 外部链接 `<a target="_blank" rel="noopener noreferrer">`（Codex 蓝，无 `‹/›` 前缀）。
   > 4. `isLocalFileHref(href) === true` → 蓝色文件链接 `a.md-local-file-link codex-file-link`（既有契约，兼容 `file-workbench.test.tsx` L624 与 `file-workbench-e2e.mjs` L357/L361）。
   > 5. **其余一律 → `<span>{children}</span>`**（**严禁落回 react-markdown 默认 `a` 组件**，避免产出未审计的裸 `href`）。

2. **§3.5.2(1) 新增一条强制项**：
   > **`isLocalFileHref`（`packages/web/src/client/lib/path-linkifier.ts` L235）必须与
   > `isSafeMarkdownHref`（`MarkdownView.tsx` L64/L73）同步放宽为
   > `return !/[\x00-\x1F\x7F]/.test(trimmed);`**，使 `%20` 解码出的合法空格路径可达蓝色文件链接分支。
   > 终审已核实 `isLocalFileHref` **无任何测试断言引用**（`grep -rn "isLocalFileHref" packages/web/src/**/*.test.tsx` → 0 命中），放宽零回归；`isLocalFileHref` 的另一消费点 `MarkdownView.tsx` L195（图片 `src` → `<AuthenticatedWorkspaceImage />`）同样受益（`docs/my%20img.png` 可正确落到 daemon 读取真实带空格文件名）。

3. **§3.4.1 新增一条「标题 `id` 与文内锚点契约」**（零新增依赖，**明确拒绝** `rehype-slug`）：
   > 自定义 `h1`–`h6` 组件必须沿用 `slugifyHeading`（`path-linkifier.ts` **L328**）+
   > `usedSlugs` 去重（`MarkdownView.tsx` **L657-L671**：`seen === 0 ? rawSlug : `${rawSlug}-${seen}``，
   > `rawSlug.length === 0` 时不挂 `id`）为标题生成 `id`，以保证 §3.5.2(1) 分支 2 的文内锚点可达。
   > **不引入 `rehype-slug`**（避免为 1 个 helper 增加依赖；`slugifyHeading` 是本仓已导出且已测试的既有实现）。

4. **§5.2(4) 增补两条断言**：
   > - `docs/my%20file.md#L3`（经 `react-markdown@10` 预编码 → 单次 `safeDecode` → `isLocalFileHref` 放宽后为 `true`）渲染为蓝色可点击文件引用，且 `parseFileTarget` 得到 `path = 'docs/my file.md'`、`lineStart = 3`；`docs/my%2520file.md` 仍得到 `path = 'docs/my%20file.md'`（不发生二次解码）。
   > - `[跳转](#some-heading)` 渲染为 `a.md-anchor-link`，点击后调用 `scrollIntoView` 且对应标题携带 `id="some-heading"`；重复标题得到 `-1` 后缀去重 `id`。

---

## 二、一并采纳的 3 项 P2（不阻断，但改动量都在 5 行以内）

### P2-R4-1 · 「先裁剪后脱敏」在切口处存在半截密钥泄露窗口（§3.6.1(2) 第 2 条）

`log-redaction.ts` **L73-L95** 的实际规则：精确密钥 `options.secrets` 走 `split/join`（**L75-L79**）、
`BEARER_REGEX`（**L25**）、`SECRET_KEY_VALUE_REGEX`（**L33-L34**）、
`LONG_HEX_REGEX = /[0-9a-f]{32,128}/g`（**L45**）、
`LONG_BASE64URL_REGEX`（**L53**，**恰好 24 字符且需定界**）。

你在 §3.6.1(2) 写「头尾切口处的半截凭据仍由 `BEARER_REGEX` / `SECRET_KEY_VALUE_REGEX` /
`LONG_HEX_REGEX` 的前缀/形状匹配覆盖」—— 对 `LONG_HEX`（需 ≥32）与 `LONG_BASE64URL`（需 =24）
**不成立**，对被切断的精确 `secrets` 也不成立：切口落在密钥前 31 个 hex / 前 23 个 base64url
字符内时，剩余前缀不再命中任何规则。

**最小修正**：把该条改为二选一策略（CPU 上界不变）——
> ① 头/尾切片各向外多取 `4 KiB` 重叠区 → 先执行 `redactSecrets` → 再裁回 `384 KiB` / `128 KiB`；
> 或 ② `Buffer.byteLength(rawOutput, 'utf8') <= 1_048_576` 时走「先脱敏后裁剪」，
> 仅超限时走「先裁剪后脱敏」。
并在 §5.2(5) 增补「密钥恰好跨切口」单测（构造 `512 KiB` 输出，使一个 64 位 hex token 与一个
24 位 base64url token 分别跨头/尾切口，断言响应中不出现其 ≥8 字符前缀）。

### P2-R4-2 · 四态机残留竞态：`completed_pending_persist` 期间收到 `agent.turn_failed` 未清定时器（§3.2.3(3)）

`chat-store.ts` **L1085-L1096** 的 `case 'agent.turn_failed'` 无条件覆写
`status:'failed'` / `errorMessage` / `failureReason`；而你在 §3.2.3(3) 列出的定时器清理点只有
「`message.created` 命中 / `5000ms` 超时 / `abortChannel` / `reconcileAfterDaemonReconnect` /
`reset()`」，**不含 `turn_failed`**。在 `EVENT_DRAIN_GRACE_MS = 1000`
（`driver-run-service.ts` **L66**）排水期内先 `turn_completed`（→ `completed_pending_persist`
+ 5000ms 定时器）后 `turn_failed`（→ `failed`）时，残留定时器到期会按你的规范把真实失败原因
覆写为 `failureReason: 'not_persisted'`，或在 `loadMessages` 命中时直接删除该错误卡片。

**最小修正**：§3.2.3(3) 补两条——
> - `case 'agent.turn_failed'`（`chat-store.ts` L1085-L1096）分支首行必须调用 `clearPendingPersistTimer(runId)`；
> - `5000ms` 超时回调入口必须加守卫 `if (buf?.status !== 'completed_pending_persist') return;`（先 `pendingPersistTimersByRunId.delete(runId)`）。
并在 §5.2(3) 增补该竞态单测（`turn_completed` → `turn_failed` → 推进 5000ms → 断言 `failureReason` 仍为 `turn_failed` 的原始 `reason`、错误卡片未被删除）。

### P2-R4-3 · 引用精度与版本锁定瑕疵（逐条改即可）

| # | 你的写法 | `d30cb77` / 实测实际 | 修正动作 |
| :--- | :--- | :--- | :--- |
| 1 | `DeltaEnvelopeRunnerOptions`（`delta-envelope.ts` **L636-L645**）×3 处（§3.2.2(4) 两处、§9 `P1-R3-8`） | **L593-L599**（L636-L641 是 `isPolicyFailureCompletion`） | 三处统一改为 **L593-L599**（构造函数 L655-L661 保持正确） |
| 2 | §3.1.2「`prototype/DESIGN.md` **L52**」 | Anti-Aliasing Rule 实际在 **L53** | 改为 L53 |
| 3 | §3.6.1(2)「`BEARER_REGEX`（`log-redaction.ts` **L24**）」「`LONG_BASE64URL_REGEX`（**L52**）`isOpaqueBase64url`」 | **L25**、**L53**（`isOpaqueBase64url` 在 **L55**） | 改为 L25 / L53 / L55 |
| 4 | §3.2.3(1)「`RunStreamBuffer`（`types.ts` **L66-L84**）」 | **L66-L85**（收尾 `}` 在 L85） | 改为 L66-L85 |
| 5 | §3.6.1(2)「5 趟正则（含 `LONG_BASE64URL_REGEX`）」 | `redactSecrets` 实为 **4 趟正则 + K 次精确值 `split/join`** | 改为「4 趟正则 + K 次精确值 `split/join`（K = `options.secrets` 长度）」 |
| 6 | §3.4.1(1)「`MAX_HIGHLIGHT_LINE_LENGTH` 改为 `export const` 供 `file-workbench.test.tsx` **L219-L223** 直接引用断言」 | L219-L223 实际用硬编码 `'a'.repeat(1200)`，**未引用该常量** | 理由改为「便于后续新增断言直接引用；`file-workbench.test.tsx` L219-L223 现有断言使用硬编码 1200 字符，无需改动」 |
| 7 | §4 `packages/web/package.json` 行未锁版本 | P0-R3-1 全部实测建立在 `react-markdown@10.1.0`（当前 latest）；`lowlight` 当前 3.3.0 | 依赖行写 `"react-markdown": "10.1.0"`、`"remark-gfm": "4.0.1"`、`"lowlight": "3.3.0"`（保持零原生 `.node`） |
| 8 | §3.6.1(1) 第 3 条改写 `collectExternalProvenanceSet` | 现状 **L595** 额外入集 `normalizeComparablePath(abs)`（原始绝对路径）、**L596** 入集规范化路径；你的改写只保留 `realpathSync.native` 且不存在即 `continue` | 已删除/未创建的外部文件将从 `404 FILE_NOT_FOUND` 变为 `403 PATH_NOT_AUTHORIZED`（更严格、无安全回归）。请在该条补一句「**保留既有 L595 原始绝对路径入集项**」，或在 §5.2(5) 增补「外部文件删除后仍返回 404 而非 403」断言（二选一） |

---

## 三、修订后必须满足的验收标准

1. §3.4.1(1) 与 §4 **不再出现 `lowlight/lib/core`**，改为 `lowlight` 根入口 + `highlight.js/lib/languages/powershell`。
2. §4 与 §3.6.1(2) **不再把完整工具输出端点指向 `m3-routes.ts`**，改为 `m5-routes.ts`
   （`createM5Routes` L476-L497 + `M5RouteDeps` L32-L51 + `m5-serve-config.ts` L1120-L1127）。
3. §3.5.2(1) 为**五分支**（空 href / `#` 锚点 / http-https-mailto / `isLocalFileHref` / 其余 → `span`），
   且 `path-linkifier.ts` L235 的放宽与 `MarkdownView.tsx` L64/L73 **成对出现**。
4. §3.4.1 含**标题 `id` 契约**（`slugifyHeading` + `usedSlugs`），且 §4 依赖行**不含** `rehype-slug`。
5. §5.2(4) 含 `%20` 空格路径与文内锚点两条新断言；§5.2(5) 含切口密钥断言（或 P2-R4-1 的重叠区策略）；
   §5.2(3) 含 `turn_failed` 竞态断言。
6. 新增 **§10「Round 4 终审处置记录」**（`P1-R4-1 ~ P1-R4-3`、`P2-R4-1 ~ P2-R4-3`，6 项全部「已采纳并改写」，
   逐条给出落地章节），首行状态改为 `Revised after Audit (Round 4)`。
7. §2 Q1–Q12 仍与 `HEAD` 逐字节一致；§7 / §8 / §9 原文**零删改**（只允许在 §9 末尾之后追加 §10）。
8. 完成后按本交接单「四、自检命令」逐项跑一遍，并在回复中给出自检结果。

## 四、自检命令（修订后请自行跑一遍）

```bash
# P1-R4-1：确认 lowlight 导入路径已修正（应 0 命中 lowlight/lib/core）
grep -n "lowlight/lib/core\|lowlight/lib/common\|from 'lowlight'\|createLowlight\|highlight.js/lib/languages/powershell" \
  docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R4-2：确认端点落点已改为 m5-routes.ts（m3-routes.ts 不应再与该端点同现）
grep -n "m3-routes.ts\|m5-routes.ts\|createM5Routes\|M5RouteDeps\|L1120\|L476-L497\|L32-L51" \
  docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P1-R4-3：五分支 + 成对放宽 + 标题 id 契约
grep -n "md-anchor-link\|isLocalFileHref\|L235\|slugifyHeading\|usedSlugs\|rehype-slug\|scrollIntoView" \
  docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# P2-R4-1 / P2-R4-2 / P2-R4-3
grep -n "4 KiB\|重叠区\|先脱敏后裁剪\|跨切口" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -n "agent.turn_failed\|clearPendingPersistTimer\|completed_pending_persist') return" \
  docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -n "L593-L599\|L636-L645\|L52\|L24\|L66-L84\|5 趟正则\|10.1.0\|3.3.0\|4.0.1\|L595" \
  docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# §10 与状态行
grep -n "^## 10\.\|Revised after Audit (Round 4)" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md

# 红线复核（应 0 命中，或仅出现在禁令/门禁语句中）
grep -nE "font-size:\s*(1[0-2]|[0-9])px|fontSize:\s*['\"]?(1[0-2]|[0-9])px" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -n "webkit-font-smoothing: antialiased" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -n "沙箱" docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md
grep -rn "\.node\"" packages/*/package.json package.json
```

请开始。
````

---

## 附：终审问题编号索引

| 编号 | 主题 | 级别 | 阻断 |
| :--- | :--- | :--- | :--- |
| **P1-R4-1** | §3.4.1(1) 强制 `lowlight/lib/core` 在 `lowlight@3.3.0` 不存在且被 `exports` 禁止（实测 `ERR_PACKAGE_PATH_NOT_EXPORTED`） | 🔴 | 是 |
| **P1-R4-2** | §4 把完整工具输出端点落在 `m3-routes.ts`，实际 `/api/driver-runs*` 归属 `m5-routes.ts`（`M3RouteDeps` 无所需依赖） | 🔴 | 是 |
| **P1-R4-3** | §3.5.2(1) `a` 组件缺第三分支；`isLocalFileHref`（`path-linkifier.ts` L235）未与 `isSafeMarkdownHref` 同步放宽；文内锚点 + `slugifyHeading` 标题 `id` 契约缺失 | 🔴 | 是 |
| P2-R4-1 | 「先裁剪后脱敏」切口处半截密钥泄露窗口（`LONG_HEX` 需 ≥32、`LONG_BASE64URL` 需 =24、精确 `secrets` 被切断） | 🟡 | 否 |
| P2-R4-2 | `completed_pending_persist` 期间 `agent.turn_failed` 未清定时器，真实失败原因被覆写为 `not_persisted` | 🟡 | 否 |
| P2-R4-3 | 8 处引用精度/版本锁定瑕疵（`DeltaEnvelopeRunnerOptions` L593-L599、`DESIGN.md` L53、`log-redaction` L25/L53/L55、`RunStreamBuffer` L66-L85、「5 趟正则」、`MAX_HIGHLIGHT_LINE_LENGTH` 理由、依赖未锁版本、`collectExternalProvenanceSet` L595） | 🟡 | 否 |
