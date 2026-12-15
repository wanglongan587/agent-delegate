# Step 2A-0 交付报告（R2 返工完成）· 四屏设计预演（A 批收官 · 交 Codex 复审）

> **设计预演声明**：本目录内全部 HTML/CSS 预演与截图均明确标注 **「设计预演」**，仅用于 2A 改动业务代码前的阅读顺序、信息层级、空间分配与窄窗取舍评审，**不得当作主应用验收结果**。本步严格遵守白名单，**0 修改**产品源码、依赖、路由或测试。

- **首轮归档（未覆盖旧图与旧数据）**：[r1/REPORT.md](r1/REPORT.md) / [r1/index.html](r1/index.html) / [preview-metrics.json](preview-metrics.json) 及 9 张首轮截图均原样保留。
- **本轮预演入口与几何校验**：[index.html](index.html) / [preview-metrics-r2.json](preview-metrics-r2.json)（Chromium `159.0.8154.6`，12 张 R2 截图全部 `noHorizOverflow: true`、`anyOverlap: false`、`anyOutOfBounds: false`、`hasPreviewTag: true`、`errors: []`）。

---

## 一、对 REVIEW.md A-03 / A-04 与非阻塞建议的逐项修复

| 审核编号 | 原问题 | R2 修订与核验结果 | 对应新图 |
| --- | --- | --- | --- |
| **A-03（P1）** | 执行页写“申请写入测试目录外文件”，与 `packages/core/tests/parser-boundary.test.ts` 矛盾，且“仅限修改该单个测试文件”易被误解为也约束 `允许本会话`。 | 标题改为 **「需要你处理 · 申请写入允许范围外的测试文件」**；明确列出越界原因（允许范围仅限 `packages/core/src/**`）；在动作按钮前分条明示 **「仅允许本次」**（仅放行这一次写入该单个测试文件，后续越界仍阻塞）与 **「允许本会话」**（本会话内自动放行该执行者的同类写文件请求，不再仅限此单个文件）各自涵盖范围，并标明仅写入 `worktree/parser-normalize` 不改 `main`。双宽度（`1440` / `1023`）标题、路径、范围与动作完全一致。 | [r2-02-execution-dark-1440.png](r2-02-execution-dark-1440.png)、[r2-02b-execution-narrow-1023.png](r2-02b-execution-narrow-1023.png) |
| **A-04（P2）审阅对象** | 顶栏报 `3 文件 / +32 -8`，内容区仅 2 个文件（`+24 -7`）；窄窗看不到来源工作树却允许合入；`expectedSha`/`hunk_01` 裸露；需区分工作区代码还原与计划块决策。 | 补齐第 3 个文件块 `packages/core/tests/parser-boundary.test.ts`（`+8 -1`），与前两文件（`+18 -5`、`+6 -2`）严格相加等于 **3 文件、`+32 -8`**（`preview-metrics-r2.json` 逐文件自动加总核实）；在 `.review-scope-bar` 常驻紧凑展示 **`worktree/parser-normalize → main`**（含窄窗与 1024px 无截断）；将 `hunk_01 · expectedSha` 移入按需 `<details>详情</details>`；明确定位为 **工作区代码审阅**（`仅还原此块` / `还原整文件` / `快照 #04` / `放弃工作树变更…` / `合入 main…`），不混入计划块决策。 | [r2-03-review-dark-1440.png](r2-03-review-dark-1440.png)、[r2-03c-review-light-1440.png](r2-03c-review-light-1440.png)、[r2-03b-review-narrow-1023.png](r2-03b-review-narrow-1023.png) |
| **A-04（P2）中间宽度与角色窄窗** | 1024px 下 `260 + 618 + 2` 仅剩 `144px` 给正文；角色页窄窗单列只在文字说明中。 | 新增 `1024px–1359px` 中间断点：打开审阅时**先自动收起左栏**（保留 `☰` 恢复），并以 `clamp(460px, 50vw, 580px)` 分配对话与审阅，实测 `1280×720` 为 `正文 699px / 审阅 580px`，`1024×900` 为 `正文 511px / 审阅 512px`，`1023×900` 切单主面板 `审阅 1023px`（顶栏 `[对话 \| 审阅 +32 -8]` 切换）。逐区域边界框检测所有标题、输入区、分段器与返回按钮零重叠、零越界。角色页实作 `<= 1023px` 主从单列切换（默认展示已选第 3 角色编辑区 + `← 角色列表` 返回按钮，交互实测通过）并实拍。 | [r2-03d-review-dark-1280x720.png](r2-03d-review-dark-1280x720.png)、[r2-03e-review-dark-1024.png](r2-03e-review-dark-1024.png)、[r2-03b-review-narrow-1023.png](r2-03b-review-narrow-1023.png)、[r2-04c-settings-narrow-1023.png](r2-04c-settings-narrow-1023.png) |
| **非阻塞建议** | 空会话工程说明、设置页验收术语、`⌘K` 快捷键提示。 | 空会话移除“不移动/不覆盖”工程说明，改轻标题与轻量双示例；设置页移除 `role.id`、`skillIds`、`allowPaths`、“重载持久化”“可完整滚动聚焦”等验收文案，保留用户可懂的角色、技能与保存状态；Windows 下统一为 `Ctrl+K` / `Ctrl+Enter`。 | [r2-01-empty-dark-1440.png](r2-01-empty-dark-1440.png)、[r2-01b-empty-light-1440.png](r2-01b-empty-light-1440.png)、[r2-04-settings-dark-1440.png](r2-04-settings-dark-1440.png)、[r2-04b-settings-light-1440.png](r2-04b-settings-light-1440.png) |

---

## 二、四屏取舍说明（第一眼 / 首要动作 / 空间不足降级 / 返回路径）

| 画面与 R2 预演截图 | 第一眼读到什么 | 首要动作 | 空间不足先收什么 | 如何返回 / 找回 |
| --- | --- | --- | --- | --- |
| **① 空会话**<br>[r2-01-empty-dark-1440.png](r2-01-empty-dark-1440.png)<br>亮色：[r2-01b-empty-light-1440.png](r2-01b-empty-light-1440.png) | 单行 `44px` 顶栏中的当前工作树与会话标题，底部紧邻轻量双示例的输入区；左栏呈现「搜索 Ctrl+K」「待处理 1」与项目会话树。 | 直接输入指令，或点击轻量示例（`概览这个仓库` / `定位一个缺陷`）仅填入草稿（实测 `filledOnEmpty: true`, `didNotOverwriteNonEmpty: true`）。 | 先收左栏为顶栏 `☰`，再将双示例切单列；超额动作进「更多」，固定 `发送`。 | 侧栏可由 `☰` 鼠标恢复或 `Ctrl+B`；待处理由 `待处理 1` 点开置顶。 |
| **② 执行与阻塞**<br>[r2-02-execution-dark-1440.png](r2-02-execution-dark-1440.png)<br>窄窗：[r2-02b-execution-narrow-1023.png](r2-02b-execution-narrow-1023.png) | 同轴正文流中的单条 `ExecutionSpine` 摘要（具体任务、进度与失败原因）及紧随其后的权限阻塞卡（申请者、路径、越界原因、两种选项范围、执行后果先于按钮）。 | 核对「仅允许本次」与「允许本会话」各自范围后选择单主强调 `仅允许本次` 或 `拒绝`；运行态底栏固定 `停止`，相邻 `运行操作（排队/插话）` 鼠标可达。 | `<= 1023px` 收左栏并在顶栏 `☰` 旁承接 `待处理 1`，正文与权限卡占满宽。 | `Esc` 逐层退日志抽屉或浮层，不误停任务。 |
| **③ 审阅**<br>`1440`: [r2-03-review-dark-1440.png](r2-03-review-dark-1440.png) / [r2-03c-review-light-1440.png](r2-03c-review-light-1440.png)<br>`1280×720`: [r2-03d-review-dark-1280x720.png](r2-03d-review-dark-1280x720.png)<br>`1024`: [r2-03e-review-dark-1024.png](r2-03e-review-dark-1024.png)<br>`1023`: [r2-03b-review-narrow-1023.png](r2-03b-review-narrow-1023.png) | 1440px 下三栏均衡（`260 + 578 + 600`），文件树默认收起；首屏直接见 `worktree/parser-normalize → main` 与完整 3 个改动文件（`+32 -8`）及真实 Diff。 | 审阅代码并按块/整文件还原或 `快照 #04` 恢复，技术字段（`hunk_01` / `expectedSha`）按需点开 `详情`；确认后由底部唯一入口触发 `合入 main…` / `放弃工作树变更…`。 | ① 文件树默认收起 → ② `1024–1359px` 自动先收左栏保留双栏（`1280×720`: `699/580`，`1024`: `511/512`）→ ③ `<= 1023px` 切单主面板 `[对话 \| 审阅 +32 -8]`。 | 顶栏显式 `返回 ×` 与 `Esc` 回原对话；窄窗点分段 `对话` 切回。 |
| **④ 角色与引擎**<br>[r2-04-settings-dark-1440.png](r2-04-settings-dark-1440.png)<br>亮色：[r2-04b-settings-light-1440.png](r2-04b-settings-light-1440.png)<br>窄窗：[r2-04c-settings-narrow-1023.png](r2-04c-settings-narrow-1023.png) | 顶行分类切换 + 单列 `280px` 角色列表 + 右侧可滚动编辑区，明确选中非首个角色 `后端执行者 · Backend Executor`，顶部配额异常恢复条与底部信任档位、保存状态清晰可见。 | 直接点击恢复条 `切至 Claude Code` / `重新探测`，或编辑模型、推理、技能与信任档位并 `保存配置`。 | 消除 Phase 0 双左栏；`<= 1023px` 实作单列主从切换（默认详情 + 顶栏 `← 角色列表` 切回列表）。 | 顶栏左上 `← 返回工作区 Esc`（未保存需提示确认）；窄窗点 `← 角色列表` 返回列表并保留选中行。 |

---

## 三、与 Phase 0 基线对照与后续 Step 2 落盘注意项

- **① vs [Phase 0 `01`](../phase0-ui-audit/01-empty-thread-dark.png)**：单顶栏消除了 4 次重复上下文与静态泄漏行操作；注意 **2A-1 / 2B-1** 仍需处理“零工作区首启”与“无悬停/键盘行菜单”两处场景。
- **② vs [Phase 0 `02a`](../phase0-ui-audit/02a-plan-approval-and-tools-dark.png) & [`02b`](../phase0-ui-audit/02b-multi-tool-delegation-stream-dark.png)**：去除气泡框与 4 色按钮打架，权限卡先列事实与两种选项各自范围再给单主强调钮；注意 **2B-2 / 2B-3** 需处理并发失败与审批同屏及跨会话/已过期待办独立详情。
- **③ vs [Phase 0 `03d`](../phase0-ui-audit/03d-right-diff-all-changes-dark.png)**：默认收起文件树、中间宽度（`1280×720` / `1024px`）先收左栏，彻底解决正文被挤扁问题；注意 **2C-1a / 2C-1b** 在合入/放弃/快照确认回执中须再次完整呈现来源工作树与目标分支。
- **④ vs [Phase 0 `04b`](../phase0-ui-audit/04b-settings-roster-dark.png)**：单列角色导航 + 独立可滚动编辑区 + 窄窗实作主从单列切换，亮色海拔清晰；注意 **2C-2** 需实现未保存修改离开拦截与返回后滚动位置恢复。

---

## 四、A 批第二轮交接索引（待 Codex 独立复审）

1. **1B-1（已保留成果）**：[docs/design/evidence/ui-1b-1/REPORT.md](../ui-1b-1/REPORT.md)
2. **1F（共享焦点独立修复）**：[docs/design/evidence/ui-1f/REPORT.md](../ui-1f/REPORT.md) — 四共享文件打开顺序叠层栈、动态 `z-index`、指针与面板外键盘隔离、260/260 全量测试 + Chromium 7/7 场景通过。
3. **1B-2（父任务交付 R3）**：[docs/design/evidence/ui-1b-2/REPORT.md](../ui-1b-2/REPORT.md) — 保留 R1 对比度全绿 + 补齐 R3 叠层焦点与主操作无遮挡实拍。
4. **1C（Step 1 实机复验 R2）**：[docs/design/evidence/ui-1c/REPORT.md](../ui-1c/REPORT.md) — 隔离 Wave2 Daemon 重新验证 `/?ui-preview=1` 与 `/`，关闭 A-01 / A-02 阻塞并如实标注 CDP IME 与等效 CSS 视口缩放边界。
5. **2A-0（四屏设计预演 R2）**：[docs/design/evidence/ui-2a-0/index.html](index.html) 及本报告 12 张 R2 明暗/中间宽/窄窗截图（关闭 A-03 / A-04 与非阻塞建议）。

---

GATE: PASS
PROOF: index.html
PROOF: preview-metrics-r2.json
PROOF: r2-01-empty-dark-1440.png
PROOF: r2-01b-empty-light-1440.png
PROOF: r2-02-execution-dark-1440.png
PROOF: r2-02b-execution-narrow-1023.png
PROOF: r2-03-review-dark-1440.png
PROOF: r2-03c-review-light-1440.png
PROOF: r2-03d-review-dark-1280x720.png
PROOF: r2-03e-review-dark-1024.png
PROOF: r2-03b-review-narrow-1023.png
PROOF: r2-04-settings-dark-1440.png
PROOF: r2-04b-settings-light-1440.png
PROOF: r2-04c-settings-narrow-1023.png
