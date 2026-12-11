# M4 打磨 · PR 说明（feat/m4-polish）

> 基线：`feat/m3-roundtable-assets`（`69f4b45`，M0–M3 已完成并复核）。本 PR **只做 M4 打磨**，不做 M5、不新增功能面。
> 权威：`07-FINAL-DESIGN.md` · 活规格：`prototype/` · 台账：`IMPLEMENTATION-LEDGER.md §十一` · 笔记：`M4-WORKNOTES.md`。
> 裁决：owner「全部按照推荐」= C1–C7 全部按推荐 + 冲突 **1A**（`--sig-verify-solid: #2B63F2`）+ **2A**（新增文字用 `--sig-attend-ink`，light `#9A4A06`）。

## 一、改动清单

### 1. 命令面板（新增）
- `client/lib/palette-model.ts`：纯模型（构建 / 过滤 / 最近置顶 / 分组 / 键盘走位 / 可激活判定）。文件组**只在有计划的线程出现**（07 §11.1 #16）。
- `client/stores/palette-store.ts`：开关 / 查询 / 高亮 / 最近使用（localStorage 持久化，上限 5）。
- `client/components/ui/CommandPalette.tsx` + `styles/palette.css`：dialog + combobox/listbox 语义；↑↓/Home/End/Enter/Esc 全键盘；
  disabled 用 `aria-disabled`（可走位、理由可读、Enter 不激活）并有独立视觉样式；入场 `@starting-style`。
- 动作：新对话 / 新圆桌 / 证据台 / 全宽审阅（无计划 disabled + 理由）/ 系统日志 / 切换主题；线程 / 圆桌 / 文件 / 角色分组。

### 2. 键盘（07 §5.1 / §5.7）
- `client/stores/ui-actions.ts`：⌘⇧\ 全宽审阅、⌘\ 证据台、⌘1–4 surface、⌘N 新对话、⌘3 圆桌（无圆桌如实提示）——与命令面板**同源**，不各写一份。
- `App.tsx`：⌘K 开关面板；Esc 逐层关闭新增「命令面板」「系统日志停靠面板」两层。
- `UnifiedComposer` / `CenterEditorialStream`：**运行中 ⌘Enter 插话**（真走 `POST /api/channels/:id/steer`），空闲时 ⌘Enter 退化为发送；占位符如实说明。

### 3. 系统日志（07 §4 S2）
- 计数如实（`共 N 条` / `显示 N / 共 M 条`）；过滤时按钮文案改「复制当前 N 条」；**复制真写剪贴板**（E2E 读剪贴板断言）；
  空态补「这里会出现什么 + 清除筛选」。

### 4. 动效（07 §3.2）
- 删除 `shimmer-slide` **循环动画 + 渐变**（骨架改静态）；入场一律 `@starting-style`（`review-file` 由 keyframes 改写）；
  `rotate` → `transform`；删除死 CSS `.meter-*`（含 `transition: width`）；tokens 增加**全局 reduced-motion 兜底**。
- **交付仪式**（新增）：子任务 chip 依次落位 + 计数滚动 + 勾选依次点亮，**只播一次**（sessionStorage 记忆），reduced-motion 下静态。

### 5. 台账移除项收口（07 §8.2）
- **#10** 删顶栏/设置侧栏 `v4` 徽标；主题三态移到 **设置·通用**（新增 `GeneralView`：主题 / 快捷键只读清单 / 真实版本）。
- **#11** 圆角 14 种写法 → **4 个 token**（`--r-xs 6 / --r-sm 10 / --r-md 14 / --r-lg 20`，仅保留 `50%` 表示圆）；语法高亮 token 化由 lint 守卫。
- **#17** 删设置页「运行态总览」裸指标行；**并发保留在引擎卡**（`当前并发 N 个回合`），额度条原样保留。
- **#18** 删悬浮「回到底部」；改为**输入框上沿细条提示**（布局流内、非悬浮、不遮挡）。
- **#19** 删侧栏常驻「新建对话」；侧栏顶部改为 **「搜索 ⌘K」**；入口保留在收件箱头部 / ⌘N / 命令面板。
- **#20** 删主区空态第二处引擎状态行。
- 死代码 `DiffReviewPane`：**本轮不删**（它是 `expectedSha` + 409 覆盖的唯一来源），改为加 lint 守卫「不得有生产 import」。

### 6. 对比度与画布（owner 裁决 1A / 2A）
- `--sig-verify-solid: #2B63F2`（白字 4.499 → **5.04:1**）；新增 `--sig-attend-ink`（light `#9A4A06` / dark `#F0A34B`）**只用于文字**，
  `.chip--attend` / `.attend-count` / `.gate-why` / 仪式未完成勾选改用它；标记与描边仍用 `--sig-attend`。
- `.turn-hover-action` muted → secondary（4.40 → 6.88:1）。
- 新增 `--bg-sunken`（#F2F4F7 / #090A0C）：对话流 / 收件箱 / 全宽审阅的**卡片落在画布上**（层级 + 不留 >200px 纯白）。

### 7. 空态
系统日志 / 全宽审阅筛选 / 子任务抽屉日志 / 群成员 / 文件树 / 快速打开 全部补「这里会出现什么 + 你可以做什么」。

## 二、对应 07 条目

§3.1 色彩白名单与对比度 · §3.2 字体/圆角/动效 · §4 S2 系统日志 · S7 设置·通用 · §5.1 输入框三态 · §5.7 键盘 ·
§8.2 #10 #11 #17 #18 #19 #20 · §8.4 A3/A14/A17（保留，仅视觉/文案层）· §11.1 #16 #19 #21 · §11.2 #16 · §9 决策记录（不动）。

## 三、断言结果

- **M4 E2E 195/195**（`evidence/m4-green14/`，最终冻结；pageerror=0、console.error=0）：
  命令面板（打开/分组/键盘走位/disabled 语义与视觉/最近置顶/文件组守卫/入场后完全可见）· 键盘（⌘K/⌘1–4/⌘N/⌘B/Esc 逐层）·
  输入框（Enter 排队写队列契约、⌘Enter 真走 steer 200）· 系统日志（搜索/过滤/计数/真剪贴板/空态）·
  动效（递归进 @media 的纪律 lint、交付仪式只播一次、reduced-motion 退化）· 四档视口（无竖排/无 >200px 纯白/页头无裁切/正文列 ≥560px/
  打开待验收线程不滚动即见交付卡主按钮）· 明暗对比度（button/a/chip ≥4.5:1，含暗色实心蓝）· 空态文案 · 移除项 #10 #17 #18 #19 #20 ·
  冲突 gate（四档）· 圆桌理由四档可完整阅读 · 代码行不折行且可横向滚动（四档）。
- **单元测试 228/228**（基线 197 + 静态纪律 lint 14 + palette model 11 + 组件 6）；shared 83 · desktop 4 · daemon 895/898（1 fail 属第三方未提交改动，见 §六）。
- **回归**：M1 E2E 145/145 · M2 E2E 99/99 · M3 E2E 128/128 · browser-smoke PASS · tests/e2e 275/276 · e2e-wave2 16/18（均见 §六）。
- **变异验证**：加回 `overflow:hidden` / 删冲突 gate / 理由 nowrap —— **四档全部变红**（首轮 `m4-mutation-a/b/c/`，复核后对最终 E2E 重跑 `m4-mutation-a2/b2/c2/`）。
  首轮两处变异是 no-op（同规则后声明覆盖 / `.scroller-xy` 后定义覆盖），运行器如实报 MISSING 后改为有效变异重跑。

## 四、旧断言调整（逐条引用 07）

| 文件 | 变更 | 依据 |
| :-- | :-- | :-- |
| `packages/web/src/left-center.test.tsx` | 设置导航 2→3 项（含「通用」）；主题入口从顶栏移到设置·通用 | 07 §4 S7 / §8.2 #10 |
| `packages/web/src/m2-stream-settings.test.tsx` | `EmptyThreadStarter` 去掉 `doctorReport`；额度断言改到引擎卡 | 07 §8.2 #17 #20 |
| `packages/web/src/phase3-ux.test.tsx` | 空态断言改为「不再出现引擎状态行」 | 07 §8.2 #20 |
| `tests/e2e-wave2/browser-smoke.mjs` | 设置导航 3 项；`WebSocket: LIVE` → `当前并发`；主题切换改走设置·通用 | 07 §8.2 #10 #17 |
| `tests/e2e-wave2/executor-recovery.mjs` | 新建对话改 ⌘N；冷启动门禁改由命令面板「新对话」项验证 | 07 §8.2 #19 / §5.7 |

## 五、四档 × 明暗视觉走查记录

> `analyze_image` 本轮不可用；以下为**逐张读图**（`read` 工具直接看 PNG）后的记录，可判定部分另有断言兜底。

| 截图 | 层级 | 对齐 | 间距 | 字阶 | 色彩语义 | 动效动机 |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| `light-thread-1440` | 交付卡（白卡）在画布（浅灰）上，主按钮钴蓝、合入 disabled，层级清楚 | 卡片内容左对齐，右侧 `+2 −2` 与刷新按钮右对齐 | 8px 栅格，卡内元素不挤 | 标题 17 / 正文 14–15 / 辅助 13，无 <13px | 琥珀只出现在「待你验收」与 gate 原因；绿点=子任务完成 | 仪式 chip 已落位（终态） |
| `thread-1440-dark` | 卡片 surface 比画布略亮，层级同样成立 | 同上 | 同上 | 同上 | 琥珀/钴蓝语义一致；实心蓝白字 5.04:1 | 同上 |
| `light-thread-900` | 舞台占满宽，交付卡主按钮在视口内（不滚动即见） | 顶栏无裁切 | 窄屏下卡片内元素自动换行 | 无 <13px | 同上 | 同上 |
| `light-inbox-1440` | 「需要你」区在「正在跑」之上；卡片白、画布灰 | 头部动作右对齐 | 区块间距 16px | 无 <13px | 琥珀只用于需要你；「合入必须进全宽审阅」用琥珀 | 无循环动画 |
| `light-review-1440` | head / scope / 筛选 / 大纲+文件 / foot 五层清楚 | hunk 头右侧贴「接受/拒绝」 | 16px 栅格 | 代码 13px | 绿/红只用于 diff 行；琥珀只用于状态 chip 与 gate 原因 | 文件块入场 `@starting-style` |
| `light-room-1440` | 队列条（下一位+理由）→ 发言 → 未决，顺序清楚 | 理由与「预测」说明分列左右 | 正常 | 无 <13px | 未决用琥珀 ⚠；未回应 chip 中性 | 无 |
| `light-palette-1440` | 面板居中、背景压暗；分组（最近/动作/线程/圆桌）清楚 | 快捷键徽标右对齐 | 列表项 32px 行高 | 无 <13px | disabled「全宽审阅」灰且理由可读 | 面板入场淡入（已等结束再截图） |
| `settings-general-1440-{light,dark}` | 主题三卡 + 快捷键清单 + 版本三段清楚 | 快捷键徽标列对齐 | 8px 栅格 | 无 <13px | 选中态 = 描边 + 底色 + 字重三重区分 | 无 |

**走查发现并已修复**：① 命令面板截图抓到入场中间帧（1440 半透明 / 900 不可见）→ 加「入场后完全可见」断言 + 等入场结束再截图；
② `--bg-sunken` 一度是**未定义 token**（无效声明 = 假改动）→ 补 token + 新增「不许引用未定义 token」lint；
③ 亮色四档此前只截图未断言 → 补亮色四档的纯白/竖排/字阶/对比度断言（并因此抓到圆桌 900 档 240px 纯白 → 对话流改画布）。

**仍登记（不阻塞）**：交付卡撤销语义长句在 900/1440 换行后出现孤字（07 §5.4 要求文案完整，不截断）。

## 六、已知波动与遗留

- `tests/e2e` 275/276：唯一失败 T4-12 —— **基线同样失败**（独立 worktree 检出 M3 提交跑同一条用例，`m4-regression/e2e-tier4-t412-baseline-m3.log`）。
- e2e-wave2 16/18：w2-05 #4 / w2-09 #2 create-pr 502 = 基线 P1（`git push` 0xC0000005）同两条用例。
- `executor-recovery`：「使用 Pi/OpenCode 重试」后等回合体超时 —— **基线同样失败**（`m4-regression/executor-recovery-baseline-m3.log`）；M4 对该脚本的两处改动已使其越过冷启动与新建对话阶段。
- M3 E2E 128/128 通过，但 teardown 挂起（脚本被 timeout 终止）；M4 前后一致。
- 死代码 `DiffReviewPane` 未删（保留 `expectedSha` + 409 覆盖），加 lint 守卫，删除登记 M5。
- 会话期间工作区出现**第三方未提交 daemon 改动**（pi RPC / `permission-broker.ts` / `fake-pi`）——非 M4 产出，**未触碰、未提交**；本 PR 只提交 M4 路径。

## 七、独立复核（reviewer 只读 → 修复 → 结论）

首轮 reviewer（subagent 只读，未运行构建/测试）：**无 P1**；A–H 全部「已核实」，无「台账写了但代码找不到」或「旧断言被改成恒真」；**2 条 P2 + 13 条 P3**。

- **P2-1 设置·通用整页无 CSS**（三个主题项是裸文字、选中态无法分辨；设置页也没进四档×明暗走查）→ ✅ 补 token 化样式（选中态三重区分）+ E2E 新增「选中态可辨（计算样式）」「快捷键清单有样式」断言 + 设置页四档×明暗截图。
- **P2-2 台账 227/227 与其引用的回归日志 226/226 不符**（最终代码没被完整回归覆盖）→ ✅ 重跑 `pnpm -r test` → `unit-all-final.log`（web **228/228**），台账改指新日志。
- P3 已修：仪式状态机卡在 `playing`（拆两个 effect）· 仪式触发条件收窄到 `ready_to_merge` · 非「需要你」状态不再用琥珀 · ⌘Enter 插话如实说明 `abort_resume` · 文件树空态 + **空态 lint 改为全量禁令**（不再白名单式）· 全宽审阅空态区分「0 文件」与「筛选无匹配」· E2E transition 白名单只查属性列表且 `transition: all` 视为违规 · 正文列改量 `.stream-inner` · 变异对最终 E2E 重跑（`a2/b2/c2`）· 死代码清理 · 收件箱行为变更登记 · 语义色 lint 收紧为 07 显式白名单 + 4 个显式登记选择器。
- P3 登记 M5：系统日志「共 M 条」口径（初次 limit 200）· `lintBlank` 单线采样。

复核后重跑：**M4 E2E 195/195** · web **228/228** · 三处变异四档全红 · M1 145/145 · M2 99/99 · M3 128/128 · browser-smoke PASS。
