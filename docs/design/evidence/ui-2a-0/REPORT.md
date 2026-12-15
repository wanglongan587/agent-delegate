# Step 2A-0 交付报告（R3 返工完成）· 四屏设计预演（闭合 A-03 · 交 Codex 复审）

> **设计预演声明**：本目录内全部 HTML/CSS 预演与截图均明确标注 **「设计预演」**，仅用于 2A 改动业务代码前的阅读顺序、信息层级、空间分配与窄窗取舍评审，**不得当作主应用验收结果**。本步严格遵守 2A-0 白名单，**0 修改**产品源码、后端策略、依赖、路由、测试或检查脚本。

- **历史轮次归档（未覆盖旧图与旧数据）**：
  - 首轮归档：[r1/REPORT.md](r1/REPORT.md) / [r1/index.html](r1/index.html) / [preview-metrics.json](preview-metrics.json) 及 9 张首轮截图原样保留。
  - 二轮归档：[r2/REPORT.md](r2/REPORT.md) / [r2/index.html](r2/index.html) / [preview-metrics-r2.json](preview-metrics-r2.json) 及 12 张 R2 截图原样保留。
- **本轮（R3）预演入口与几何校验**：[index.html](index.html) / [preview-metrics-r3.json](preview-metrics-r3.json)（真实无头 Chromium `159.0.8154.6` 打开本地静态 HTML 实拍；5 张 R3 新图全部 `noHorizOverflow: true`、`anyOverlap: false`、`anyOutOfBounds: false`、`fitsViewportVertically: true`、`hasPreviewTag: true`、`lowContrastCount: 0`（实测最小合成对比度：暗色 `5.141`、亮色 `4.545`）、`errors: []`；全部 7 张复用 R2 图均经当前 `index.html` 重渲染并逐字节比对 `byteEqualToSavedPng: true` 且 `hasPreviewTag: true`、`lowContrastCount: 0`；另核验执行页与设置页在 `1024×900` 与 `1280×720` 下零溢出、零重叠、零低对比度）。
- **验证方式标注**：
  - **静态预演实机渲染**：在真实 Chromium 中渲染 `docs/design/evidence/ui-2a-0/index.html` 并逐张人工目视核查 5 张 R3 新图与 DOM 边界框数据；
  - **后端权限模型只读核验**：直接运行仓库内权限策略复现脚本与单元测试，未执行真实授权、文件写入、外部引擎调用或主应用运行；
  - **未测项**：本卡为设计预演（不改主应用代码），主应用实际审批写回、跨引擎原生授权回执及真实角色保存持久化留待 B/C 批业务实施验收。

---

## 一、对 REVIEW.md 第三轮 A-03 的逐项闭合与权限模型核验

### 1.1 样例审批触发条件、授权匹配范围与复核路径

- **复核命令与只读结果**：
  1. `node docs/design/evidence/review-a-r16/permission-case.mjs`（只读本地策略求值，无写入与外发）：针对目标 `packages/core/tests/parser-boundary.test.ts` 与 `allowPaths: ["packages/core/src/**"]`，实测 `strict: "ask"`、`sandbox_smart: "allow"`、`full_trust: "allow"`，替换为同目录另一文件 `packages/core/tests/other.test.ts` 后 `sameSessionGrantKeyForOtherFile: false`。
  2. `node --test packages/daemon/dist/drivers/core/permission-policy.test.js`：7/7 通过（0 失败、0 跳过），核实 `sandbox_smart` 不做写入前 `allowPaths` 拦截、`strict` 将原生工具请求一律交由审批。
  3. 源码核对：[permission-policy.ts](../../../../packages/daemon/src/drivers/core/permission-policy.ts#L312-L544)、[permission-broker.ts](../../../../packages/daemon/src/drivers/core/permission-broker.ts#L377-L400)、[codex-driver.ts](../../../../packages/daemon/src/drivers/codex/codex-driver.ts#L1125-L1154) 与 [codex-driver.ts](../../../../packages/daemon/src/drivers/codex/codex-driver.ts#L1538-L1554)、[RosterView.tsx](../../../../packages/web/src/client/components/settings/RosterView.tsx#L19-L40) 与 [RosterView.tsx](../../../../packages/web/src/client/components/settings/RosterView.tsx#L597-L600)。
  4. 预演实拍与几何脚本：`node .scratch/capture-2a0-r3.mjs`，产物写入 [preview-metrics-r3.json](preview-metrics-r3.json)。
- **本轮自洽样例的审批触发条件**：
  - 角色 `后端执行者 · Backend Executor` 在执行页与设置页统一设为 **「严格（`strict`）」** 档位，因此对目标文件 `packages/core/tests/parser-boundary.test.ts` 的本次修改请求触发事前审批（`evaluatePermissionPolicy -> ask`）。
  - 测试文件 `packages/core/tests/parser-boundary.test.ts` 已纳入本次任务允许范围（与 `packages/core/src/**` 一并列出），不再把子任务 `allowPaths` 误描述为写入前的强制拦截原因；明确写明 **“任务结束后会检查改动是否超出指定路径，批准操作不扩大该范围”**。
  - 后续测试复跑（`pnpm --filter @aurora/core test`）明确标注为计划中的单独命令，严格模式下仍需另行确认，避免承诺批准文件写入即同时授权命令执行。
- **授权匹配范围语义**：
  - **仅允许本次**：批准当前文件修改请求。
  - **允许本会话**：本会话内可复用与本次授权范围匹配的请求。其他文件或操作仍可能需要确认。（与 `computeSessionGrantKey` 绑定工具与目标路径、以及驱动按请求类型映射原生授权的真实实现一致；既不承诺其他文件必自动放行，也不对所有引擎承诺绝对单文件限制。）
  - **拒绝** 保持可见（左置危险样式），不预选任何扩大权限项（单主按钮仍为 `仅允许本次`）。

### 1.2 R3 修订对照表（对比 R2 旧图与 R3 新图）

| 审核要点 | R2 原问题（旧图保留未覆盖） | R3 修订与目视/几何核验 | R3 新图 |
| --- | --- | --- | --- |
| **A-03 · 执行页审批原因与后续范围** | [r2-02-execution-dark-1440.png](r2-02-execution-dark-1440.png) / [r2-02b-execution-narrow-1023.png](r2-02b-execution-narrow-1023.png) 把 `allowPaths` 写为事前拦截原因，承诺本会话放行同类其他文件，并把写入与测试复跑合并描述。 | 标题改为 **「需要你处理 · 请求修改边界测试」**；申请者标明 **严格模式**；保留目标路径 `packages/core/tests/parser-boundary.test.ts` 与工作树 `worktree/parser-normalize`（不改 `main`）；审批原因改为 **「当前为严格模式，本次文件修改需要你批准」**；选项范围改为真实匹配语义；后续说明拆分写入与计划中的测试复跑命令。1440 与 1023 双宽度卡片底边 `653px / 647px` 均完整落在视口内，零重叠、零溢出。 | [r3-02-execution-dark-1440.png](r3-02-execution-dark-1440.png)<br>[r3-02b-execution-narrow-1023.png](r3-02b-execution-narrow-1023.png) |
| **A-03 · 设置页三档一致与职责说明** | [r2-04-settings-dark-1440.png](r2-04-settings-dark-1440.png) / [r2-04b-settings-light-1440.png](r2-04b-settings-light-1440.png) / [r2-04c-settings-narrow-1023.png](r2-04c-settings-narrow-1023.png) 仅列两档且选中“工作区内放行”并写“越界目录自动阻塞确认”，职责提示词还用自然语言承诺暂停确认。 | 角色页选中 **「严格（当前）」** 与执行页完全一致；补全后端真实 **完整三档**（`严格` / `工作区内放行` / `完全信任`）及与 `permission-policy.ts` / `RosterView.tsx` 一致的说明；在档位下方明确区分 **工具执行前询问（如工作区外路径/敏感文件）** 与 **子任务允许路径的回合结束检查（任务结束后会检查改动是否超出指定路径）**，并注明只读不是角色档位；职责说明移除“超出允许目录暂停确认”的提示词保证。1440 明暗与 1023 窄窗中三档、说明与保存栏均完整可见（底边 `806px < 900px`），零重叠、零裁切；`1280×720` 下验证编辑区仍可正常滚动（`maxScrollTop: 110`），`1023px` 主从列表切换验证通过。 | [r3-04-settings-dark-1440.png](r3-04-settings-dark-1440.png)<br>[r3-04b-settings-light-1440.png](r3-04b-settings-light-1440.png)<br>[r3-04c-settings-narrow-1023.png](r3-04c-settings-narrow-1023.png) |
| **未变画面复用（空态 & 审阅）** | A-04 与空态已在第三轮复审通过，本轮未改动 `#screen-empty` 与 `#screen-review` 结构与文案。 | 在 `capture-2a0-r3.mjs` 中对全部 7 张复用 R2 图以当前 `index.html` 重渲染并逐字节比对，全部 `byteEqualToSavedPng: true`、`hasPreviewTag: true`、`noHorizOverflow: true`、`anyOverlap: false`、`anyOutOfBounds: false`、`lowContrastCount: 0`，继续复用第三轮已核验的 7 张 R2 截图。 | 复用下方 7 张 R2 已核验图 |

---

## 二、四屏取舍说明（第一眼 / 首要动作 / 空间不足降级 / 返回路径）

| 画面与本轮有效预演截图 | 第一眼读到什么 | 首要动作 | 空间不足先收什么 | 如何返回 / 找回 |
| --- | --- | --- | --- | --- |
| **① 空会话（复用 R2 已核验图）**<br>[r2-01-empty-dark-1440.png](r2-01-empty-dark-1440.png)<br>亮色：[r2-01b-empty-light-1440.png](r2-01b-empty-light-1440.png) | 单行 `44px` 顶栏中的当前工作树与会话标题，底部紧邻轻量双示例的输入区；左栏呈现「搜索 Ctrl+K」「待处理 1」与项目会话树。 | 直接输入指令，或点击轻量示例（`概览这个仓库` / `定位一个缺陷`）仅填入草稿（R2 实测不覆盖非空草稿）。 | 先收左栏为顶栏 `☰`，再将双示例切单列；超额动作进「更多」，固定 `发送`。 | 侧栏可由 `☰` 鼠标恢复或 `Ctrl+B`；待处理由 `待处理 1` 点开置顶。 |
| **② 执行与阻塞（R3 更新）**<br>[r3-02-execution-dark-1440.png](r3-02-execution-dark-1440.png)<br>窄窗：[r3-02b-execution-narrow-1023.png](r3-02b-execution-narrow-1023.png) | 同轴正文流中的单条 `ExecutionSpine` 摘要（具体任务、进度与失败原因）及紧随其后的严格模式权限请求卡（申请者、路径与工作树、任务允许范围、严格模式审批原因、两项授权范围、后续命令说明先于按钮）。 | 核对目标路径、严格模式审批原因与两项授权范围后，选择单主强调 `仅允许本次`、`允许本会话` 或左置 `拒绝`；运行态底栏固定 `停止`，相邻 `运行操作（排队/插话）` 鼠标可达。 | `<= 1023px` 收左栏并在顶栏 `☰` 旁承接 `待处理 1`，正文与权限卡占满宽。 | `Esc` 逐层退日志抽屉或浮层，不误停任务。 |
| **③ 审阅（复用 R2 已核验图）**<br>`1440`: [r2-03-review-dark-1440.png](r2-03-review-dark-1440.png) / [r2-03c-review-light-1440.png](r2-03c-review-light-1440.png)<br>`1280×720`: [r2-03d-review-dark-1280x720.png](r2-03d-review-dark-1280x720.png)<br>`1024`: [r2-03e-review-dark-1024.png](r2-03e-review-dark-1024.png)<br>`1023`: [r2-03b-review-narrow-1023.png](r2-03b-review-narrow-1023.png) | 1440px 下三栏均衡（`260 + 578 + 600`），文件树默认收起；首屏直接见 `worktree/parser-normalize → main` 与完整 3 个改动文件（`+32 -8`）及真实 Diff。 | 审阅代码并按块/整文件还原或 `快照 #04` 恢复，技术字段（`hunk_01` / `expectedSha`）按需点开 `详情`；确认后由底部唯一入口触发 `合入 main…` / `放弃工作树变更…`。 | ① 文件树默认收起 → ② `1024–1359px` 自动先收左栏保留双栏（`1280×720`: `699/580`，`1024`: `511/512`）→ ③ `<= 1023px` 切单主面板 `[对话 \| 审阅 +32 -8]`。 | 顶栏显式 `返回 ×` 与 `Esc` 回原对话；窄窗点分段 `对话` 切回。 |
| **④ 角色与引擎（R3 更新）**<br>[r3-04-settings-dark-1440.png](r3-04-settings-dark-1440.png)<br>亮色：[r3-04b-settings-light-1440.png](r3-04b-settings-light-1440.png)<br>窄窗：[r3-04c-settings-narrow-1023.png](r3-04c-settings-narrow-1023.png) | 顶行分类切换 + 单列 `280px` 角色列表 + 右侧可滚动编辑区，明确选中非首个角色 `后端执行者 · Backend Executor`（信任档位 `严格`），顶部配额异常恢复条、完整三档信任选择、回合结束路径校验说明与保存反馈均清晰可见。 | 直接点击恢复条 `切至 Claude Code` / `重新探测`，或编辑模型、推理、技能与完整三档信任档位并 `保存配置`。 | 消除 Phase 0 双左栏；`<= 1023px` 实作单列主从切换（默认详情 + 顶栏 `← 角色列表` 切回列表）；矮屏（如 `1280×720`）编辑区独立纵向滚动。 | 顶栏左上 `← 返回工作区 Esc`（未保存需提示确认）；窄窗点 `← 角色列表` 返回列表并保留选中行。 |

---

## 三、旧入口 → 新入口映射与 Phase 0 基线对照

- **① vs [Phase 0 `01`](../phase0-ui-audit/01-empty-thread-dark.png)**：旧双顶栏（`Topbar` + `#center-header`）与左栏常驻 `收件箱`/`记忆与规则` → 合并为单 `44px` 顶栏 + 左栏「搜索 `Ctrl+K` / 待处理 1 / 项目会话树」+ 底部贴近输入区的轻量双示例；调用参数保持工作区/会话上下文与只填草稿不覆盖约定。注意 **2A-1 / 2B-1** 仍需处理“零工作区首启”与“无悬停/键盘行菜单”。
- **② vs [Phase 0 `02a`](../phase0-ui-audit/02a-plan-approval-and-tools-dark.png) & [`02b`](../phase0-ui-audit/02b-multi-tool-delegation-stream-dark.png)**：旧 4~5 块碎片过程态与四色按钮打架的审批卡 → 合并为同轴单条 `ExecutionSpine` + 先列真实审批触发条件与授权范围再给单主按钮的权限卡；失败/权限阻塞语义与 `permission-policy.ts` / `permission-broker.ts` 对齐。注意 **2B-2 / 2B-3** 需处理并发失败与审批同屏、跨会话/已过期待办独立详情。
- **③ vs [Phase 0 `03d`](../phase0-ui-audit/03d-right-diff-all-changes-dark.png)**：旧四栏常驻挤压与 6 层水平工具栏 → 默认收起文件树、中间宽度（`1280×720` / `1024px`）先收左栏、`<= 1023px` 切单审阅面板，并常驻展示 `worktree/parser-normalize → main` 与完整 3 文件 `+32 -8`。注意 **2C-1a / 2C-1b** 须保留 `hunkKey` / `expectedSha` 真实调用与合入/放弃/快照回执。
- **④ vs [Phase 0 `04b`](../phase0-ui-audit/04b-settings-roster-dark.png)**：旧 `580px` 双左栏、亮色纯白坍缩与底边裁切 → 顶行分类切换 + 单列 `280px` 角色列表 + 可滚动编辑区（含真实三档信任选择与回合结束路径检查说明）+ `<= 1023px` 主从单列切换。注意 **2C-2** 需实现未保存修改离开拦截与返回后滚动位置恢复。

---

## 四、A 批第三轮返工交接索引（待 Codex 独立复审）

1. **1B-1（已保留成果）**：[docs/design/evidence/ui-1b-1/REPORT.md](../ui-1b-1/REPORT.md)
2. **1F（已复验通过）**：[docs/design/evidence/ui-1f/REPORT.md](../ui-1f/REPORT.md)
3. **1B-2（已复验通过）**：[docs/design/evidence/ui-1b-2/REPORT.md](../ui-1b-2/REPORT.md)
4. **1C（已复验通过）**：[docs/design/evidence/ui-1c/REPORT.md](../ui-1c/REPORT.md)
5. **2A-0（本轮 R3 返工交付，闭合 A-03）**：[docs/design/evidence/ui-2a-0/index.html](index.html) / [preview-metrics-r3.json](preview-metrics-r3.json) 及下方 5 张 R3 新图 + 7 张复用已核验 R2 图。

---

GATE: PASS
PROOF: index.html
PROOF: preview-metrics-r3.json
PROOF: r2-01-empty-dark-1440.png
PROOF: r2-01b-empty-light-1440.png
PROOF: r3-02-execution-dark-1440.png
PROOF: r3-02b-execution-narrow-1023.png
PROOF: r2-03-review-dark-1440.png
PROOF: r2-03c-review-light-1440.png
PROOF: r2-03d-review-dark-1280x720.png
PROOF: r2-03e-review-dark-1024.png
PROOF: r2-03b-review-narrow-1023.png
PROOF: r3-04-settings-dark-1440.png
PROOF: r3-04b-settings-light-1440.png
PROOF: r3-04c-settings-narrow-1023.png
