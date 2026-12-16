# UI 重构后续 · 轨道 6 O4 观察修复微批任务卡

- **立项依据**：轨道 4 观察修复微批与轨道 3 独立审核留下的开放观察 O4（[UI-REFACTOR-FOLLOWUPS.md](UI-REFACTOR-FOLLOWUPS.md) 轨道 4 表 O4 行、[REVIEW.md](../execution/REVIEW.md)「轨道 3 实机补验批」非阻塞观察 4）；用户于 `2026-12-16` 明确指示「开一个 O4 小批」。
- **基线**：`feat/ui-refactor` 分支 `HEAD a051677`。
- **范围**：仅处理 O4（F11 首跑 step4 痕迹说明与同源探针幽灵选择器）。F10（macOS 实键）保持开放，不在本批；不改动任何产品源码。
- **流程纪律**：沿用轨道 1–5 队列外小批惯例（任务卡 + 证据目录 + 独立复核），不修改已 `complete` 的 `docs/design/execution/STATE.json`，不重 init，不调用 `ui-flow` 的 `accept/return/approve`，不自动提交、不推送；所有新增产物与本批复跑证据写入 `docs/design/evidence/ui-obs-t6/`，**不得改动或覆盖** `ui-realenv-t3` / `ui-obs-t4` / `ui-obs-t5` / `review-realenv-t3` / `review-obs-t4` / `review-obs-t5` 任何已登记文件。

## 现状与待核实事项

1. **首跑 step4 失败痕迹**：轨道 3 主探针 `docs/design/evidence/ui-realenv-t3/probe-f11-ui-real-engines.mjs` 首跑产物 `f11-ui-real-engines-result.json` 中，`claude-code` 与 `codex` 的 Step 1–3 通过、Step 4 `step4_strictPermissionApproval` 均为 `{ permCardAppeared: false, permCardSnippet: "", resolveHttpStatus: null, resolveBody: null }`，`errors` 保留 2 条 Step 4 失败记录。开发端另用直连执行频道探针 `probe-f11-step4-real-approval.mjs`（`plannerAgentId: null, defaultRoleId: ag.id`）通过（`f11-step4-real-approval-result.json`，`.perm-surface` 权限卡 + 仅允许本次 200 + `987654`），轨道 3 报告按「Step 1–3 规划频道 + Step 4 直连执行频道」披露。轨道 3 独立审核观察 4 建议报告明示首跑规划频道 step4 失败原因，避免「4/4 全通」被误读为单探针一次通过。
2. **同源幽灵选择器**：主探针 L398 / L420 使用 `.inline-approval-card` 定位权限卡；该选择器在 `packages/web/src` 中 0 命中，真实类名为 `.perm-surface`（`CenterEditorialStream.tsx` / `workbench.css`），与轨道 4 O2 已修的 F9 探针问题同源。这很可能是首跑 `permCardAppeared: false` 的直接原因，但需实跑核实。
3. **待核实的口径**：主探针 Step 4 运行在规划频道（`type: 'planner'` + `plannerAgentId: ag.id`，`defaultRoleId` 未设），直连探针运行在直连执行频道（`plannerAgentId: null` + `defaultRoleId: ag.id`）；两者路由到同一编排器、同一 `defaultTrustMode: 'strict'` 的名单 agent，信任档位并无差异（`driver-run-service.ts` `effectiveTrustMode = req.trustMode ?? agent?.defaultTrustMode ?? workspace?.defaultTrustMode`）。需要以修正探针的实跑结果确认：规划频道在 strict 模式下同样会弹出真实 `.perm-surface` 权限卡并完成审批（则首跑失败纯属探针假阴性），或如实记录规划频道与直连频道的真实差异。

## 修改边界

- **产品源码**：零改动（`packages/web`、`packages/daemon`、`packages/shared`、`packages/desktop` 均不改）。
- **修正版探针副本**：`docs/design/evidence/ui-obs-t6/probe-f11-ui-real-engines.mjs`（复制自 `ui-realenv-t3` 同名探针），仅做以下变更：
  - 输出目录（`out`）与文件写入目标指向 `docs/design/evidence/ui-obs-t6/`；
  - L398 / L420 权限卡选择器 `.inline-approval-card` → `.perm-surface`（实际源码类名），主按钮定位保持 `.ui-btn--primary` + 文本「仅允许本次」；
  - 为使 Step 4 证据闭环，结果 JSON 的 `step4_strictPermissionApproval` 增记最终 agent 回复摘要与是否包含命令期望输出（如 `finalReplySnippet` / `containsExpectedOutput`），不改变探针步骤与判定门槛。
- **历史证据**：`docs/design/evidence/ui-realenv-t3/` 下旧探针、旧结果 JSON、旧截图、旧报告原样保留；本批不修改、不覆盖、不重写历史报告。首跑痕迹的说明写入本批 `REPORT.md` 与 `UI-REFACTOR-FOLLOWUPS.md` 新增「轨道 6」节。
- **不动范围**：不改 `docs/design/execution/STATE.json`；不改既有测试；不改 `scripts/real-cli-smoke.mjs` 与 `probe-f11-step4-real-approval.mjs`。

## 验收标准

### 1. 根因与轨迹说明（静态证据）

- 记录旧探针 L398 / L420 的 `.inline-approval-card` 原文；记录 `packages/web/src` 中 `.inline-approval-card` 0 命中、`.perm-surface` 为真实类名（源码与样式位置）；记录 `ui-realenv-t3/f11-ui-real-engines-result.json` 中首跑 step4 `permCardAppeared:false` 与 2 条 error 原文。
- 记录频道与信任档位口径：主探针规划频道 vs 直连探针频道的创建参数、`handlePlannerMessage` 路由、`driver-run-service.ts` 信任档位解析，说明「频道信任档位差异」是否成立，并以实跑结果为准给出结论。

### 2. 修正版探针实跑（隔离真实环境，零产品改动）

- 在不改动代码的前提下运行 `docs/design/evidence/ui-obs-t6/probe-f11-ui-real-engines.mjs`：隔离 `AGENT_DELEGATE_STATE_DIR` / 临时一次性演示仓库 / 真实 Chromium UI / 真实本机 CLI（`claude-code`、`codex`；`opencode` 如仍 0 凭据则如实 `SKIP_NO_CREDENTIALS`）。
- 期望：exit 0、`errors: []`；两个已鉴权引擎均 Step 1 发送流式、Step 2 排队+停止确认+真实 `/abort`、Step 3 `Ctrl+Enter` 真实插话、Step 4 规划频道内真实弹出 `.perm-surface` 权限审批卡（`permCardAppeared:true`、`permCardSnippet` 含「需要权限审批」）、点击「仅允许本次」后 `resolveHttpStatus:200` 且最终回复包含 `123456`（`containsExpectedOutput:true`）。
- 留存运行日志、结果 JSON、Step 2/3/4 截图，并核验截图内容与 JSON 一致。
- 若因外因（引擎未鉴权、额度、网络等）无法完成实跑，必须在报告中如实标注未测项与原因，不得伪造或沿用旧证据冒充新跑。

### 3. 交付与边界

- `docs/design/evidence/ui-obs-t6/REPORT.md` 交付报告，含 `GATE: PASS` 与 `PROOF:` 清单（指向本批实际存在的文件）；写明首跑 step4 痕迹的最终结论与证据。
- `docs/design/closeout/UI-REFACTOR-FOLLOWUPS.md` 新增「轨道 6 · O4 观察修复微批」节（记录状态与结论，待独立复核）。
- `git diff --check` exit 0；`git diff --name-only HEAD` 对受保护目录（`ui-realenv-t3`、`ui-obs-t4`、`ui-obs-t5`、`review-realenv-t3`、`review-obs-t4`、`review-obs-t5`、`STATE.json`、产品源码）为空；对旧证据目录给出 SHA-256 复跑前后一致性记录。
- 完成后停下等待独立复核，不自动提交、不推送。
