# UI 重构后续 · 轨道 3 实机与真实环境补验任务卡（F8–F13）

- **立项依据**：[UI-REFACTOR-FOLLOWUPS.md](UI-REFACTOR-FOLLOWUPS.md) 轨道 3（用户于 `2026-12-15` 在完成轨道 1 `c3605ae`/`c756840` 与轨道 2 `acc476c`/`a6b7954` 后明确授权启动）。
- **用户授权与拍板结论**：
  - **F8（系统输入法候选窗） & F9（浏览器原生 200% 缩放）**：授权自动拉起有头浏览器窗口并尝试 Win32 系统键注入触发 Windows 原生微软拼音候选窗与真实浏览器 `Ctrl++` 200% 缩放（如受系统安全策略限制再由用户协同）。
  - **F10（macOS `⌘` 实键）**：当前为 Windows 环境无 Mac 实机，本轮交付可执行的 macOS 实机走查清单与证据模板（暂标记为待 Mac 实机补测）。
  - **F11（真实外部引擎端到端）**：用户明确授权在**隔离临时 daemon + 隔离临时演示仓库**中调用本机全部已装引擎（`claude-code`、`codex`、`opencode`），覆盖发送 → 排队 → 插话/`abort_resume` → 停止 → 审批闭环。
  - **F12（真实仓库合入 / 放弃 / 快照恢复）**：用户明确授权在**新建独立沙盒 Git 仓库**中全流程实测真实合入、放弃、块回滚、快照恢复（绝不触碰任何业务仓库，全程留证）。
  - **F13（Tauri 桌面壳）**：本轮纳入实机验证，使用隔离 `AGENT_DELEGATE_STATE_DIR` 启动 `packages/desktop` Tauri 壳，实测 WebView2 渲染、自动连接 daemon、快捷键（`Ctrl+K`/`Ctrl+B`/`Ctrl+1..4`/`Esc`）、文件对话框（`pick_local_folder`）与缩放/窗口行为。
  - **发现缺陷策略**：发现即修复，沿用轨道 1/2 惯例（先红后绿回归测试 + 实机复验 + 证据目录 + Codex 独立复核，用户放行后再提交）。
- **流程纪律**：独立于已 `complete` 的三批队列，**不修改** `docs/design/execution/STATE.json`，**不重 init**，不自动提交；所有产物与证据写入 `docs/design/evidence/ui-realenv-t3/`。
- **证据目录**：`docs/design/evidence/ui-realenv-t3/`

## 范围与验收标准（F8–F13）

| # | 事项 | 验证环境与方法 | 验收标准 |
| --- | --- | --- | --- |
| **F8** | Windows 原生微软拼音输入法候选窗 | 有头 Chromium + Windows 系统微软拼音（Win32 SendInput 真实切换中文并输入拼音组字/候选上屏/Esc 取消组字） | 组字中按 `Enter` 仅上屏候选、**绝不误发送**消息；组字中按 `Esc` 仅取消候选窗、不关闭底栏/外层弹层；确认上屏后再按 `Enter` 才发送；记录真实 `compositionstart` / `compositionupdate` / `compositionend` / `keydown` 轨迹 JSON 与含候选窗桌面截图。 |
| **F9** | 浏览器原生 200% 缩放 | 有头 Chromium + 真实 `Ctrl++`（或原生页面缩放 200%）+ 隔离 daemon | 真实 200% 页面缩放（`devicePixelRatio` / `outerWidth/innerWidth` / Chrome zoom level = 2.0）下复测空态、执行、审阅、角色设置四屏：零非预期横向溢出、焦点环可见、主决策按钮与返回/关闭路径全部可达；截屏与定量 JSON 留证。 |
| **F10** | macOS `⌘` 实键 | Windows 无 Mac 实机；结合 `platform.ts` 与 `useStudioNavigation.ts` 全量快捷键清单 | 交付结构化的 `f10-macos-checklist.md`（覆盖 `⌘K` / `⌘B` / `⌘\` / `⌘⇧\` / `⌘N` / `⌘1..4` / `⌘Enter` / `Esc` 及菜单与输入法交互）与证据填报模板，并在总报告中如实标明「待 Mac 实机走查」。 |
| **F11** | 真实外部引擎端到端（`claude-code`、`codex`、`opencode`） | 隔离临时 daemon + 隔离临时 Git 仓库 + 真实 CLI 驱动 + 真实 Web UI / API 联调 | 三引擎分别运行 `doctor` 探测；对就绪引擎实测真实端到端：发送流式回复 → 运行中排队 → 插话（原生或 `abort_resume`）→ 停止（含 B-05 队列提示）→ 权限挂起与审批（按引擎能力记录真实结果或显式 `SKIP_BY_CAPABILITY`）；留存结构化 JSON、日志与 UI 截图。 |
| **F12** | 独立沙盒 Git 仓库真实写入闭环 | 新建隔离沙盒 Git 仓库 + 隔离 daemon + 真实 Chromium UI 操作（零 route mock） | 通过真实前端 UI 完成完整写回链路并逐字节核验磁盘与 `git log`：(1) 块级还原 + 撤销；(2) 计划/变更**真实合入**到主分支并校验 commit 与文件内容；(3) **真实放弃**未合入更改并校验工作树清空；(4) 工作树**快照创建与真实快照恢复**（含五字段确认）并校验磁盘内容精确回滚。 |
| **F13** | Tauri 桌面壳（Windows WebView2） | 隔离 `AGENT_DELEGATE_STATE_DIR` + 最新构建的 `packages/web/dist/client` + `packages/desktop` Tauri 应用 | `cargo check` / `cargo test` / desktop manifest 校验通过；启动真实 Tauri 窗口（WebView2），验证自动拉起隔离 daemon 并通过 `get_daemon_connection` 免密/自动连通新 UI、窗口截图核验新 UI 渲染无回归、验证窗口内快捷键（`Ctrl+K`/`Ctrl+B`/`Ctrl+1..4`/`Esc`）与原生目录选择框 `pick_local_folder` 正常唤起与取消、退出时隔离 daemon 干净回收。 |

## 约束与边界

- 绝不触碰任何用户真实业务仓库或用户默认 `~/.agent-delegate` 状态目录（全部使用独立临时沙盒仓库与独立 `AGENT_DELEGATE_STATE_DIR`）。
- 不修改 `docs/design/execution/STATE.json`，不修改既有测试断言，不删除历史轮次证据。
- 若实测发现真实产品缺陷：在修复前补充能稳定复现的先红后绿自动化测试（或隔离探针断言），修复后重跑全量受影响套件与实机复验，并如实记录在交付报告中。
