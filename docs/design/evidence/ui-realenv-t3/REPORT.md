# UI 重构后续 · 轨道 3 实机与真实环境补验交付报告（F8–F13）

**结论**：轨道 3 全部 6 项实机/真实环境补验（`F8`、`F9`、`F10`、`F11`、`F12`、`F13`）已按用户 `2026-12-15` 授权范围完成执行；实机验证过程中暴露并按「先红后绿」修复了 **2 项真实环境缺陷（T3-1、T3-2）** 并完成实机复验，本机可测项全部通过（0 errors），`F10`（无 Mac 设备）已交付可执行走查清单与证据模板，`opencode`（本机 0 凭据）已如实标注 `SKIP_NO_CREDENTIALS`。本次工作建立在 `feat/ui-refactor` 分支轨道 2 收尾提交（`acc476c` / `a6b7954`）之上，未修改已 `complete` 的 `docs/design/execution/STATE.json`，未重 init，未触碰用户业务仓库或默认 `~/.agent-delegate` 状态，未自动提交，具备提交 Codex 独立复核的条件。

- 任务卡：[TRACK3-REALENV-TASK.md](../../closeout/TRACK3-REALENV-TASK.md)
- 遗留清单来源：[UI-REFACTOR-FOLLOWUPS.md](../../closeout/UI-REFACTOR-FOLLOWUPS.md)

---

## 一、逐项实机验证结论与发现缺陷

### F8 · Windows 原生微软拼音输入法候选窗（实机 PASS，0 缺陷）
- **环境与方法**：有头 Chromium（`headless: false`）+ Win32 `SendInput` 硬件扫描码 + Windows 11 原生微软拼音（`zh-Hans-CN`，HKL `0x08040804`，`openStatus: 1, conversionMode: 1025`）+ 隔离 Wave2 daemon（真实直连，零消息发送 mock）+ DWM 精准窗口截屏（`probe-f8-f9.mjs` + `win32-input.ps1`）。
- **实测结果**（`f8-f9-result.json`、`f8-01-ime-candidate-window.png`、`f8-02-after-ime-enter-no-send.png`、`f8-03-cmd-palette-ime-candidate.png`）：
  - **8A 组字候选选词**：真实输入 `nihao` 触发微软拼音系统候选窗（`compositionStartCount: 1, compositionUpdateCount: 6, has229Keydown: true, hasIsComposingKeydown: true`），按 `Space` 选词上屏为 `你好`，**消息发送 POST = 0**。
  - **8B 组字中按 `Enter` 上屏**：续输 `ceshi` 弹出系统候选窗，直接按 `Enter`（`keydown` 为 `key: "Process", code: "Enter", keyCode: 229, isComposing: true`），`ceshi` 上屏为 `你好ceshi`，**消息发送 POST = 0**（绝不误发送）。
  - **8C 命令面板组字中按 `Esc`**：`Ctrl+K` 打开命令面板后输入 `zhong` 弹出系统候选窗，第 1 次 `Esc` 仅取消微软拼音组字（`cmdOpenAfterFirstEsc: true`），第 2 次 `Esc` 才关闭命令面板（`cmdOpenAfterSecondEsc: false`）。
  - **8D 非组字态按 `Enter`**：回到输入框按 `Enter` 正常发出 1 次真实消息 POST（`messagePostCount: 1, lastPostedContent: "你好ceshi"`）。

### F9 · 浏览器原生 200% 缩放（实机 PASS，0 缺陷）
- **环境与方法**：有头 Chromium（1440×900 窗口，初始 `dpr: 1, innerWidth: 1424, innerHeight: 805`）通过 Win32 真实连续按下 `Ctrl+=` 至浏览器原生 200% 缩放（实测 `dpr: 2, zoomPct: 200, innerWidth: 712, innerHeight: 402`，浏览器地址栏清晰出现原生 `200%` 放大镜与缩放气泡），DWM 窗口整屏截图避开 Playwright CDP 缩放 1/4 裁切。
- **实测结果**（`f8-f9-result.json`、`f9-01`–`f9-05`）：
  - **空态（暗色）**：`rootOverflowX = 0, bodyOverflowX = 0, appShellOverflowX = 0`，示例卡片、输入框、发送按钮、窄屏 `对话 | 变更` 切换全部屏内可达。
  - **执行 + 权限审批（暗色）**：内联权限卡（请求方、命令、授权后果、拒绝/仅允许本次/本会话允许）与输入框一屏完整可见，0 横向溢出。
  - **审阅 Diff（暗色 + 亮色）**：真实 2-hunk Diff 面板在 200% 缩放下工具栏、亮色三级分层、文件头、hunk 还原按钮与关闭按钮全部可达，点击 `#btn-wb-close` 顺利返回对话流（`reviewCloseReturnedToStream: true`）。
  - **设置页（暗色）**：经窄屏 `Ctrl+B` 抽屉进入设置页，顶栏「返回工作区」与四标签页无重叠无溢出，按 `Esc` 顺利返回对话流（`settingsEscReturnedToStream: true`）。
  - **复位**：按 `Ctrl+0` 精确恢复至 `resetZoomPct: 100`。

### F10 · macOS `⌘` 实键（已交付走查清单与模板，`PENDING_MAC_DEVICE`）
- **现状说明**：本机为 Windows 11，无 macOS 实机。
- **交付物**：[f10-macos-checklist.md](f10-macos-checklist.md)，基于 [platform.ts](../../../../packages/web/src/client/lib/platform.ts)、[useStudioNavigation.ts](../../../../packages/web/src/client/hooks/useStudioNavigation.ts) 与 [UnifiedComposer.tsx](../../../../packages/web/src/client/components/stream/UnifiedComposer.tsx) 整理 12 项实键走查表（重点标注 `⌘N`/`⌘1..4` 浏览器原生拦截风险与 macOS 拼音 `compositionend` 时序风险）及结构化回填模板，待在 Mac 设备上补跑并回填。

### F11 · 真实外部引擎端到端（修复真实缺陷 **T3-1** 后双引擎实机 PASS；`opencode` 诚实标注无凭据）
- **发现并修复真实生产缺陷 T3-1**：
  - **现象**：首跑 `real-cli-smoke.mjs --adapter claude-code --adapter codex --adapter opencode` 时，`codex` 5/5 通过，但本机已通过 OAuth 登录的真实 Claude Code（`v2.1.337`，`claude auth status` 返回 `{"loggedIn": true, "authMethod": "oauth_token"}`）被 `packages/daemon/src/drivers/claude-code/claude-code-driver.ts` 的 `probeClaudeAuth` 误判为 `unauthenticated`。
  - **根因**：`probeClaudeAuth` 仅检查环境变量、`~/.claude/(.credentials.json|credentials.json)` 与 macOS Keychain，遗漏了 Windows 凭据管理器及现代 Claude Code 统一的 `<binary> auth status` JSON 探测。
  - **修复与先红后绿**：新增 [claude-code-auth-probe.track3.test.ts](../../../../packages/daemon/src/drivers/claude-code/claude-code-auth-probe.track3.test.ts)（改前编译/断言红灯 → 修复后 3/3 全绿 + 原 `claude-code-driver.test.ts` 34/34 全绿，共 **37/37**）。在 `probeClaudeAuth` 中仅当 `home === os.homedir()` 或显式注入 `checkCliAuthStatus` 时调用 `runProbeCommand(binary, ['auth', 'status'])` 解析 `loggedIn`（保持测试隔离 fake-home 零宿主机登录泄漏）。
- **三引擎真实闭环结果**：
  1. **`claude-code`（v2.1.337，`cli:oauth_token`）**：
     - 底层 5 项冒烟（`f11-claude-real-smoke.json`）：**5/5 PASS**（`1.doctor`、`2.stream_thinking` 4.6s 含 3 条 thinking、`3.persistent_pool` PID 43036 双回合复用+记忆召回、`4.sandbox_permission` 2 次真实 Bash 审批、`5.planner_worktree` 真实 MCP `propose_plan` → 写入 `src/smoke-output.ts` → 真实合入 `bab07d8` + worktree GC）。
     - 真实 Chromium UI 4 步闭环（`f11-ui-real-engines-result.json` + `f11-step4-real-approval-result.json`）：
       - Step 1 发送与流式完成：`F11_STEP1_OK`（5.8s）；
       - Step 2 运行中排队 + B-05 停止清队列确认弹窗（`f11-claude-code-01-stop-queue-confirm.png`）+ 取消零 abort + 确认真实 `/abort`（HTTP 200，`clearedQueueCount: 1`）；
       - Step 3 运行中 `Ctrl+Enter` 真实插话（HTTP 200，`mode: "native"`，`f11-claude-code-02-after-steer.png`）；
       - Step 4 直连执行频道（`strict`）真实弹出 `.perm-surface` 内联权限审批卡（`f11-claude-code-03-real-permission-card.png`），点击「仅允许本次」（HTTP 200）后真实执行命令并输出 `987654`。
  2. **`codex`（v0.174.0，`~/.codex/auth.json`）**：
     - 底层 5 项冒烟（`f11-real-cli-smoke.json`）：**5/5 PASS**（`1.doctor`、`2.stream_thinking`、`3.persistent_pool` PID 21792 复用、`4.sandbox_permission` 真实 `commandExecution` 审批、`5.planner_worktree` 真实合入 `a653f8a`）。
     - 真实 Chromium UI 4 步闭环（`f11-ui-real-engines-result.json` + `f11-step4-real-approval-result.json`）：Step 1 (`F11_STEP1_OK`)、Step 2（B-05 弹窗 + 取消零 abort + 真实 `/abort` `clearedQueueCount: 1`，`f11-codex-01-stop-queue-confirm.png`）、Step 3（真实 `Ctrl+Enter` 插话 `mode: "native"` HTTP 200，`f11-codex-02-after-steer.png`）、Step 4（真实 `commandExecution` 内联审批卡，点「仅允许本次」后输出 `987654`，`f11-codex-03-real-permission-card.png`）全部通过。
  3. **`opencode`（v1.19.6）**：本机 `opencode auth list` 为 `0 credentials`，`doctor` 如实识别 `authStatus: "unknown"` 并记录 `SKIP_NO_CREDENTIALS`。

### F12 · 独立沙盒 Git 仓库真实写入闭环（实机 PASS，0 errors，零 route mock）
- **环境与方法**：独立临时沙盒 Git 仓库 + 隔离 Wave2 daemon + 真实 Chromium UI（**零写入路由 mock**，`probe-f12-real-git-writes.mjs`）。
- **四条真实磁盘与 Git 写回链路**（`f12-real-git-writes-result.json`、`f12-01`–`f12-06`）：
  1. **S1 块级还原 + 撤销**：真实双 hunk 修改 `src/hunk-sandbox.ts`，点击第 1 块 `button[data-act="revert-hunk"]` 后磁盘 hunk1 还原且 hunk2 保持；点击 `button[data-act="undo-hunk"]` 后磁盘字节级完全恢复（`byteExactUndo: true`）。
  2. **S2 真实 15-Slot LRU 快照归档 + 五字段确认恢复**：创建 16 个工作树槽位自然触发 15-Slot LRU GC，槽位 1 归档为真实 Git 引用 `refs/delegate/snapshots/wts_...`（`state: "pruned"`，目录已删）。UI 选择快照并打开 `#snapshot-restore-dialog`（`f12-01-snapshot-restore-dialog.png`，默认焦点在安全按钮 `btn-snapshot-restore-cancel`）→ 点取消目录仍不存在 → 再次点击 `#btn-snapshot-restore-confirm` 确认恢复 → 磁盘 `restored/.../src/victim-snapshot.ts` 真实重建且内容逐字节吻合（`restoredState: "active", restoredFileExists: true, restoredContentMatches: true`）。
  3. **S3 真实计划审阅 + 合入主分支**：UI 逐块接受并打开 `#merge-receipt-dialog`（`f12-03-merge-receipt-dialog.png`）→ 点击 `#btn-merge-confirm` → 核验沙盒仓库 `main` HEAD 前进至 2-parent merge commit（`e5a2946`）、`src/feature-a.ts` 真实落盘、计划状态 `merged`、UI 与右下角 Toast 显示「已合入 main」（`f12-04-after-real-merge.png`）。
  4. **S4 真实计划放弃交付**：UI 打开 `#drop-delivery-dialog`（`f12-05-drop-delivery-dialog.png`）→ 先点取消保持 `ready_to_merge` → 再点 `#btn-drop-confirm` → 核验 `main` HEAD 未变、`src/feature-b-discarded.ts` 不存在于主仓库、集成工作树回收、计划状态 `cancelled`（`f12-06-after-real-drop.png`）。

### F13 · Tauri 桌面壳 Windows WebView2（修复真实缺陷 **T3-2** 后实机 PASS，0 errors）
- **发现并修复真实桌面壳缺陷 T3-2**：
  - **现象**：首次在真实 Tauri WebView2 窗口点击「选择项目文件夹」时，Windows 原生 `#32770` 文件夹选择框作为无主窗口落到 `Agent Delegate v4` 主窗口后方且 `Esc` 未能直接关闭。
  - **根因**：`packages/desktop/src-tauri/src/commands.rs` 的 `pick_local_folder` 调用 `app.dialog().file().pick_folder(...)` 未绑定父窗口句柄。
  - **修复与回归**：为 `pick_local_folder` 注入 `window: tauri::WebviewWindow` 并链式调用 `.set_parent(&window)`；新增回归守卫 [track3-desktop-dialog.test.mjs](../../../../packages/desktop/scripts/track3-desktop-dialog.test.mjs)。
- **隔离实机复验**（使用独立 `CARGO_TARGET_DIR=.scratch/tauri-t3-target` 与独立 `AGENT_DELEGATE_STATE_DIR`，零干扰宿主机既有实例 PID 34012；`probe-f13-tauri-desktop.mjs`、`f13-tauri-desktop-result.json`、`f13-01`–`f13-05`）：
  - Tauri 自动拉起隔离 daemon（`/api/health` HTTP 200），WebView2 通过 `get_daemon_connection` 免密直通 `FirstRunView`（`f13-01-tauri-firstrun.png`）。
  - UIA 点击「选择项目文件夹」后，Windows 原生 `#32770`「选择文件夹」对话框模态置顶居中浮于主窗口上方（`f13-02-tauri-native-folder-dialog.png`），按 `Esc` 干净关闭（`dialogClosedCleanly: true`）。
  - 导入演示工作区后刷新加载完整工作台（`f13-03-tauri-workbench-main.png`），WebView2 内 `Ctrl+K` 命令面板（`f13-04-tauri-ctrl-k-palette.png`）、`Esc` 关闭、`Ctrl+B` 折叠/恢复侧栏（`f13-05-tauri-ctrl-b-collapsed.png`）全部正常。
  - 关闭清理后隔离 daemon 与 Tauri 进程全部干净退出（`daemonExitedAfterApi: true, desktopAliveAfterCleanup: false, daemonAliveAfterCleanup: false`）。

---

## 二、代码改动清单

| 文件 | 变更性质 | 说明 |
| --- | --- | --- |
| `packages/daemon/src/drivers/claude-code/claude-code-driver.ts` | 产品修复（T3-1） | `probeClaudeAuth` 新增 `<binary> auth status` JSON 探测兜底（限宿主机默认 home 或显式注入 `checkCliAuthStatus`，保持测试隔离） |
| `packages/daemon/src/drivers/claude-code/claude-code-auth-probe.track3.test.ts` | 新增回归（T3-1） | 3 项先红后绿回归（注入回调、真实子进程 stub 正/反例、隔离合成 home 防宿主机登录泄漏） |
| `packages/desktop/src-tauri/src/commands.rs` | 产品修复（T3-2） | `pick_local_folder` 接收 `window: tauri::WebviewWindow` 并调用 `.set_parent(&window)` |
| `packages/desktop/scripts/track3-desktop-dialog.test.mjs` | 新增回归（T3-2） | 校验 `pick_local_folder` 绑定 `tauri::WebviewWindow` 与 `.set_parent(&window)` |
| `docs/design/closeout/TRACK3-REALENV-TASK.md` | 任务卡 | 记录轨道 3 用户授权边界、验收标准与约束 |
| `docs/design/closeout/UI-REFACTOR-FOLLOWUPS.md` | 清单状态 | 更新轨道 3 执行状态（待 Codex 独立复核与用户放行） |
| `docs/design/evidence/ui-realenv-t3/*` | 实机证据 | 全部 5 套实机探针脚本、结构化 JSON 结果、24 张实拍截图、F10 macOS 走查清单与本报告 |

---

## 三、全量回归验证记录（自动化 vs 实机分开说明）

### 3.1 自动化回归
- **先红（T3-1 改前）**：`pnpm --filter @agent-delegate/daemon run build` 编译 `claude-code-auth-probe.track3.test.ts` 报错 TS2353（缺失 `checkCliAuthStatus` / `binary` 探测能力）。
- **改后全量验证**：
  - `node --test packages/daemon/dist/drivers/claude-code/claude-code-auth-probe.track3.test.js packages/daemon/dist/drivers/claude-code/claude-code-driver.test.js` → **2 suites / 37 tests，37 pass / 0 fail**
  - `cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml` → **13 passed / 0 failed**
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/desktop test` → **2 suites / 5 tests，5 pass / 0 fail**（含 T3-2 回归）
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **77 suites / 322 tests，322 pass / 0 fail / 0 skipped**
  - `git diff --check` → **exit 0**

### 3.2 实机 / 真实环境探针汇总
- `node docs/design/evidence/ui-realenv-t3/probe-f8-f9.mjs` → **exit 0**（F8 原生微软拼音 + F9 原生 200% 缩放，`errors: []`）
- `node scripts/real-cli-smoke.mjs --adapter claude-code --timeout-ms 90000 --json` → **exit 0**（5/5 PASS）
- `node scripts/real-cli-smoke.mjs --adapter claude-code --adapter codex --adapter opencode --timeout-ms 90000 --json` → **exit 0**（`codex` 5/5 PASS；`opencode` 0 凭据 SKIP）
- `node docs/design/evidence/ui-realenv-t3/probe-f11-ui-real-engines.mjs` + `probe-f11-step4-real-approval.mjs` → **双真实引擎 4/4 UI 闭环全通**（Step 1–3 在规划频道验证，Step 4 在直连执行频道验证真实 `.perm-surface` 内联权限审批）
- `node docs/design/evidence/ui-realenv-t3/probe-f12-real-git-writes.mjs` → **exit 0**（4/4 真实磁盘与 Git 写入闭环全通，`errors: []`）
- `node docs/design/evidence/ui-realenv-t3/probe-f13-tauri-desktop.mjs` → **exit 0**（隔离 Tauri WebView2 全闭环通过，`errors: []`）

### 3.3 剩余项与诚实披露
1. **F10（macOS `⌘` 实键）**：受限 Windows 主机无 Mac 实机，已交付可执行清单 [f10-macos-checklist.md](f10-macos-checklist.md)，待 Mac 实机走查补录。
2. **F11 `opencode` 引擎**：本机已安装 `v1.19.6` 但无登录凭据（`opencode auth list` = `0 credentials`），未执行远端推理，已如实标为 `SKIP_NO_CREDENTIALS`。
3. **F11 `abort_resume` 插话路径**：本机已鉴权的 `claude-code` 与 `codex` 均支持原生插话（实测 `mode: "native"`）；`abort_resume` 仍由既有的 `m1-challenger-regressions.test.ts` 与 B 批回归覆盖，未额外驱动非原生插话真实远端模型。
4. 未触碰 `docs/design/execution/STATE.json`，未修改既有测试断言，未触碰用户真实仓库或既有桌面实例（PID 34012）。

---

GATE: PASS
PROOF: f8-f9-result.json
PROOF: f8-01-ime-candidate-window.png
PROOF: f8-02-after-ime-enter-no-send.png
PROOF: f8-03-cmd-palette-ime-candidate.png
PROOF: f9-01-empty-dark-zoom200.png
PROOF: f9-02-execution-approval-dark-zoom200.png
PROOF: f9-03-review-diff-dark-zoom200.png
PROOF: f9-04-review-diff-light-zoom200.png
PROOF: f9-05-settings-dark-zoom200.png
PROOF: f10-macos-checklist.md
PROOF: f11-real-cli-smoke.json
PROOF: f11-claude-real-smoke.json
PROOF: f11-ui-real-engines-result.json
PROOF: f11-step4-real-approval-result.json
PROOF: f11-claude-code-01-stop-queue-confirm.png
PROOF: f11-claude-code-02-after-steer.png
PROOF: f11-claude-code-03-real-permission-card.png
PROOF: f11-codex-01-stop-queue-confirm.png
PROOF: f11-codex-02-after-steer.png
PROOF: f11-codex-03-real-permission-card.png
PROOF: f12-real-git-writes-result.json
PROOF: f12-01-snapshot-restore-dialog.png
PROOF: f12-02-after-snapshot-restore.png
PROOF: f12-03-merge-receipt-dialog.png
PROOF: f12-04-after-real-merge.png
PROOF: f12-05-drop-delivery-dialog.png
PROOF: f12-06-after-real-drop.png
PROOF: f13-tauri-desktop-result.json
PROOF: f13-01-tauri-firstrun.png
PROOF: f13-02-tauri-native-folder-dialog.png
PROOF: f13-03-tauri-workbench-main.png
PROOF: f13-04-tauri-ctrl-k-palette.png
PROOF: f13-05-tauri-ctrl-b-collapsed.png
