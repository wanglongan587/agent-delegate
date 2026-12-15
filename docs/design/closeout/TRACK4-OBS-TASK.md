# UI 重构后续 · 轨道 4 观察修复微批任务卡（O1–O3）

- **立项依据**：轨道 3 独立审核记录的 4 项非阻塞观察（[REVIEW.md](../../execution/REVIEW.md)「轨道 3 实机补验批」非阻塞观察 1–3）与用户收尾建议中的第 ① 项；用户于 `2026-12-15` 明确指示「开① 微批处理 O1–O3」。
- **范围**：仅处理 O1、O2、O3。O4（F11 首跑 step4 痕迹说明）不在本批，保持开放。
- **流程纪律**：沿用轨道 1/2/3 队列外小批惯例（任务卡 + 先红后绿/变异验证 + 证据目录 + 独立复核），不修改已 `complete` 的 `docs/design/execution/STATE.json`，不重 init，不自动提交；所有新增产物与本批复跑证据写入 `docs/design/evidence/ui-obs-t4/`，**不改动、不覆盖** `ui-realenv-t3` / `review-realenv-t3` 已登记的历史证据（旧探针与旧 JSON 原样保留，修正版探针副本与新输出放在本批证据目录）。
- **证据目录**：`docs/design/evidence/ui-obs-t4/`

## 范围与验收标准（O1–O3）

| # | 现状与根因 | 修改边界 | 验收标准 |
| --- | --- | --- | --- |
| **O1** | T3-1 隔离守卫测试恒真：`claude-code-auth-probe.track3.test.ts` 测试 3 用 `process.execPath` 做 binary，对 `auth status` 必然失败；移除 `probeClaudeAuth` 的 `isHostHome` 隔离门后测试仍绿，无法捕获宿主机登录泄漏回归。 | 仅改测试 `packages/daemon/src/drivers/claude-code/claude-code-auth-probe.track3.test.ts`（产品逻辑零改动）。 | 测试 3 的 binary 换为对 `auth status` 返回 `{loggedIn:true,authMethod:'oauth_token'}` 的跨平台 stub；交付版下合成隔离 home 断言 `unauthenticated`（绿）；在副本/临改中移除 `isHostHome &&` 隔离门后该测试恰红（证明守卫非恒真），恢复后绿。 |
| **O2** | F9 探针幻影选择器：`probe-f8-f9.mjs` 执行屏审批卡断言用 `.inline-approval-card`（源码不存在，实际类名 `.perm-surface`），`f8-f9-result.json` 恒报 `exists:false`，与截图实证矛盾。 | 本批证据目录内修正版探针副本 `probe-f8-f9.mjs`：`.inline-approval-card` → `.perm-surface`，主按钮选择器同步。历史 `ui-realenv-t3` 证据不动。 | 重跑 F8/F9 探针（有头 Chromium + 真实微软拼音 + 真实 `Ctrl+=` 200% 缩放 + 隔离 Wave2 daemon）exit 0 / `errors: []`；新 `f8-f9-result.json` 中 `executionDark` 的 `.perm-surface` 与 `.perm-surface .ui-btn--primary` 均 `exists:true, visible:true, inViewportX:true` 且四屏 `rootOverflowX/bodyOverflowX/appShellOverflowX=0`；新截图目视核验审批卡完整。 |
| **O3** | F13 探针编码脆弱 + 截屏伪影：本机 PowerShell 5.1 默认输出 gb2312，探针按 UTF-8 解码致中文窗口标题往返损坏（依赖外部环境）；`f13-02` 模态对话框截图主窗口空白（DWM 模态时刻 WebView2 表面伪影）。 | 本批证据目录内修正版探针副本与两个 PS 脚本副本：`win32-input.ps1` / `tauri-uia.ps1` 在 param 块之后显式设置 `[Console]::OutputEncoding` 为 UTF-8；`probe-f13-tauri-desktop.mjs` 在 Esc 关闭原生对话框后重新聚焦主窗口补拍 `f13-02b-tauri-after-dialog-close.png` 并在结果 JSON 记录。 | 在不额外设置启动环境的前提下重跑 F13 探针 exit 0 / `errors: []`：中文标题往返正常、原生 `#32770` 对话框唤起并 Esc 干净关闭、关闭后主窗口重拍帧渲染完整（非空白）、`dialogMainWindowRecapture` 记录成立；原 `f13-02` 伪影在报告中如实披露。 |

## 约束与边界

- 不修改 `packages/daemon/src/drivers/claude-code/claude-code-driver.ts`（O1 仅改测试）。
- 不修改 `docs/design/evidence/ui-realenv-t3/` 与 `docs/design/evidence/review-realenv-t3/` 中任何已登记文件。
- 不处理 O4（F11 首跑 step4 痕迹）；顺带记录：`probe-f11-ui-real-engines.mjs` 也存在 `.inline-approval-card` 幽灵选择器，属 O4 邻近观察，本批不改不重跑。
- 所有实机复跑只使用隔离 Wave2 daemon / 临时沙盒仓库 / 隔离 `AGENT_DELEGATE_STATE_DIR`，不触碰用户真实仓库与默认状态目录。
- 提交由用户在放行后决定；本批不自动提交。
