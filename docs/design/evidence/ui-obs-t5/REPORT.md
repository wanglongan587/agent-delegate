# UI 重构后续 · 轨道 5 O5 修复微批交付报告

**结论**：轨道 4 新观察 O5（「Tauri 桌面壳中按 Esc 或取消原生文件夹选择器后，首次引导页误显『当前环境无法打开系统文件夹选择器，请粘贴项目路径。』并自动展开粘贴路径输入」）已完成最小产品修复、先红后绿自动化回归、前端与隔离 Tauri 桌面壳重建，以及隔离 WebView2 实机复跑与目视核验。

- 任务卡：[TRACK5-O5-TASK.md](../../closeout/TRACK5-O5-TASK.md)
- 来源：[UI-REFACTOR-FOLLOWUPS.md 轨道 4 · 新观察](../../closeout/UI-REFACTOR-FOLLOWUPS.md)、[REVIEW.md 轨道 4 观察修复微批 · 非阻塞观察 1 与放行记录](../../execution/REVIEW.md)
- 基线：`feat/ui-refactor` 分支 `HEAD a81b476`
- 流程纪律：未修改 `docs/design/execution/STATE.json`（保持修订 65 `complete` 冻结）；未重 init；未运行 `accept/return/approve`；未自动提交、未推送；未改动或覆盖 `ui-realenv-t3` / `ui-obs-t4` / `review-realenv-t3` / `review-obs-t4` 任何已登记文件。

---

## 一、旧入口 / 新入口、调用参数、成功与失败、返回位置

### 1. 旧入口 vs 新入口

- **旧入口（改前）**：`packages/web/src/client/components/firstrun/FirstRunView.tsx` 中的 `handlePickFolder()`（原 L76–L85）仅调用 `pickLocalFolder()`；由于 `packages/web/src/client/lib/desktop-bridge.ts`（L102–L112）把「非 Tauri 浏览器无选择器」与「Tauri 桌面壳中用户取消原生文件夹对话框（Rust `commands.rs` `pick_local_folder` 返回 `Ok(None)`）」均归一为 `null`，旧实现在 `picked === null` 时无条件执行 `setPickNote('当前环境无法打开系统文件夹选择器，请粘贴项目路径。')` 与 `setPasteOpen(true)`，且未捕获 `pickLocalFolder()` 异常。
- **新入口（改后）**：仍从 `FirstRunView.tsx` 的「选择项目文件夹」按钮（`#btn-firstrun-pick`，`data-act="firstrun-pick"`）触发 `handlePickFolder()`，但保持 `desktop-bridge.ts` 的 `pickLocalFolder(): Promise<string | null>` 既有契约不变，在 `FirstRunView.tsx` 引入并调用 `isTauriDesktop()` 区分运行环境：
  - 若 `busy === true`：提前返回，防重入。
  - 若 `!isTauriDesktop()`（非 Tauri 浏览器环境，无 `window.__TAURI_INTERNALS__.invoke`）：保留诚实降级——写入 `pickNote = '当前环境无法打开系统文件夹选择器，请粘贴项目路径。'` 并 `setPasteOpen(true)`。
  - 若 `isTauriDesktop()`（Tauri 桌面壳）：先 `setPickNote(null)` 清理旧提示，再用 `try / catch` 调用 `await pickLocalFolder()`。

### 2. 调用参数

- **桌面桥接调用**：
  - `isTauriDesktop()`：无参数，检查 `window.__TAURI_INTERNALS__.invoke` 是否为函数。
  - `pickLocalFolder()`：无参数，内部调用 `window.__TAURI_INTERNALS__.invoke('pick_local_folder')`（无额外 payload）。
- **导入调用（选中有效路径时）**：
  - `handleImport(picked)` → `importWorkspace({ path: trimmed })` → `POST /api/workspaces`（JSON body `{ "path": "<选中路径>" }`）。

### 3. 成功与失败行为

| 场景 | 触发条件 | 预期与实测行为 |
| --- | --- | --- |
| **Tauri 用户取消** | `isTauriDesktop() === true` 且 `invoke('pick_local_folder')` 返回 `null`（按 Esc / 点击取消） | 静默 no-op：清空旧 `pickNote`（`[data-act="firstrun-pick-note"]` 不渲染）、不调用 `setPasteOpen(true)`（`#firstrun-paste-form` 与 `#firstrun-path` 不展开）、不发起 `POST /api/workspaces`；用户仍可手动点击「或粘贴路径」（`#btn-firstrun-paste`）。 |
| **Tauri 选中有效目录** | `isTauriDesktop() === true` 且 `invoke('pick_local_folder')` 返回非空路径字符串 | 照常调用 `handleImport(picked)` → 发起 1 次 `POST /api/workspaces` `{ path }` → 进入 `stage === 'found'`（渲染 `#firstrun-found`），无错误提示与粘贴表单。 |
| **Tauri 桥接抛错** | `isTauriDesktop() === true` 且 `invoke('pick_local_folder')` reject（覆盖 `Error` 实例与 Tauri Rust `Result<_, String>` 字符串拒绝） | `try / catch` 安全捕获，零 `unhandledRejection`；显示准确且不误导的提示「`打开系统文件夹选择器失败：<reason>。你也可以改用「或粘贴路径」。`」（不含「当前环境无法打开系统文件夹选择器」）；不自动展开粘贴表单、不触发导入；再次点击并取消时自动清空该旧错误提示。 |
| **非 Tauri 浏览器降级** | `isTauriDesktop() === false`（无 `window.__TAURI_INTERNALS__`） | 保留原诚实降级：显示 `pickNote`「`当前环境无法打开系统文件夹选择器，请粘贴项目路径。`」并自动展开 `#firstrun-paste-form` / `#firstrun-path`，不触发自动导入。 |

### 4. 返回位置

- **Tauri 按 Esc / 取消原生对话框后**：保持停留在首次引导页 `stage === 'pick'`（`#first-run`），焦点由系统/WebView2 返回到触发按钮「选择项目文件夹」（实机截图 `f13-02b-tauri-after-dialog-close.png` 可见焦点框停留在 `#btn-firstrun-pick`），界面零提示条、零自动展开的粘贴输入框。
- **Tauri 选中路径并导入成功后**：按既有流程进入首次引导页 `stage === 'found'`（`#firstrun-found`），展示发现的仓库/CLI/角色信息与意图入口。
- **非 Tauri 浏览器点击后**：停留在 `stage === 'pick'`，展开粘贴路径表单并将焦点自动移至 `#firstrun-path`（`autoFocus`）。

---

## 二、改动文件清单

| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `packages/web/src/client/components/firstrun/FirstRunView.tsx` | 产品源码（唯一产品改动） | 引入 `isTauriDesktop`；在 `handlePickFolder()` 区分非 Tauri 降级与 Tauri 静默取消，并增加 `try / catch`（兼容 `Error` 与 Tauri IPC `string` 拒绝）及 `busy` 保护 |
| `packages/web/src/track5-o5.test.tsx` | 新增回归测试 | 覆盖 Tauri 取消、Tauri 选中导入、非 Tauri 降级、Tauri 抛错（`Error` + `string` + 后续取消清空提示）共 4 项用例 |
| `docs/design/closeout/TRACK5-O5-TASK.md` | 文档 | 轨道 5 O5 修复微批任务卡 |
| `docs/design/evidence/ui-obs-t5/probe-f13-tauri-desktop.mjs` | 探针副本 | 基于 `ui-obs-t4` UTF-8 修正版 F13 探针，输出目录改为 `ui-obs-t5`，新增 Esc 后 `uia-inspect-firstrun` 断言与结果记录（差分见 `o5-probe.diff`） |
| `docs/design/evidence/ui-obs-t5/tauri-uia.ps1` | 脚本副本 | 基于 `ui-obs-t4` UTF-8 修正版，新增 `uia-inspect-firstrun` 动作检查 WebView2 UIA 树（差分见 `o5-tauri-uia.diff`） |
| `docs/design/evidence/ui-obs-t5/win32-input.ps1` | 脚本副本 | 逐字节复制自 `ui-obs-t4/win32-input.ps1`（SHA-256 一致，自带 param 后 UTF-8 输出设置） |
| `docs/design/evidence/ui-obs-t5/o5-red.log` / `o5-green.log` / `o5-web-suite.log` | 自动化证据 | 新测试先红后绿日志与 `@agent-delegate/web` 全量测试日志 |
| `docs/design/evidence/ui-obs-t5/o5-f13-run.log` / `f13-tauri-desktop-result.json` / `f13-*.png` | 实机证据 | 重建前端 + 隔离 Tauri exe 后复跑 F13 的 stdout 日志、JSON 结果与 6 帧实机截图 |
| `docs/design/evidence/ui-obs-t5/o5-probe.diff` / `o5-tauri-uia.diff` | 差分证据 | 相对 `ui-obs-t4` 副本的精确差分 |
| `docs/design/evidence/ui-obs-t5/REPORT.md` | 交付报告 | 本报告 |

> **不动范围确认**：`packages/web/src/client/lib/desktop-bridge.ts`（既有契约与 `stores.test.ts` 保持零改动）、`packages/desktop/src-tauri/src/commands.rs`、`packages/daemon`、`packages/shared`、`docs/design/execution/STATE.json`、`docs/design/closeout/UI-REFACTOR-FOLLOWUPS.md`（留待复核放行后收尾更新）、既有测试文件以及 `ui-realenv-t3` / `ui-obs-t4` / `review-realenv-t3` / `review-obs-t4` 均零改动。

---

## 三、命令与验证证据

### 1. 先红后绿（自动化回归）

1. **改前先红**（未修改 `FirstRunView.tsx` 时运行新测试）：
   - 命令：
     ```powershell
     node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck
     node --disable-warning=ExperimentalWarning --test packages/web/dist/track5-o5.test.js
     ```
   - 结果：**exit 1**（4 项中 2 pass / **2 fail**），日志见 `o5-red.log`：
     - 用例 1（Tauri 取消）恰红：`AssertionError: cancelling native folder dialog in Tauri must not show a fallback note`（`actual: '当前环境无法打开系统文件夹选择器，请粘贴项目路径。'` vs `expected: null`）。
     - 用例 4（Tauri 抛错）恰红：未捕获 `Error: dialog backend busy`（堆栈直指旧 `FirstRunView.js:70` `handlePickFolder`）。
     - 用例 2（Tauri 选中导入）与用例 3（非 Tauri 降级）为绿（基线防回归）。

2. **改后转绿**（修改 `FirstRunView.tsx` 后清理 `packages/web/dist` 重建并运行）：
   - 说明：排障中观察到 `tsconfig.test.json`（`composite: false`，`include` 仅列 `*.test.ts(x)`）在仅修改被测试文件 `FirstRunView.tsx` 时，`tsc -b tsconfig.test.json` 的增量缓存 `tsconfig.test.tsbuildinfo` 不会自动重编 `dist/client/components/firstrun/FirstRunView.js`，故先执行 `clean` 再 `build` 确保 `dist/` 与 `dist/client/` 全部为最新产物。
   - 命令：
     ```powershell
     node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run clean
     node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run build
     node --disable-warning=ExperimentalWarning --test packages/web/dist/track5-o5.test.js
     ```
   - 结果：**exit 0**，**1 suite / 4 tests：4 pass / 0 fail / 0 cancelled / 0 skipped / 0 todo**（日志见 `o5-green.log`）。

3. **Web 类型检查与全量测试**：
   - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**。
   - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **exit 0**，**78 suites / 326 tests：326 pass / 0 fail / 0 cancelled / 0 skipped / 0 todo**（相较轨道 3/4 基线 77 suites / 322 tests 净增 1 套 4 项；日志见 `o5-web-suite.log`）。

### 2. 前端与隔离 Tauri 桌面壳重建 + F13 实机复跑

1. **前端产物重建**：
   - 上述 `pnpm --filter @agent-delegate/web run build` / `test` 已同步重建 `packages/web/dist/client`（新 JS bundle `packages/web/dist/client/assets/app-NZSF2Y7Q.js`，mtime `2026-12-15T16:25:45Z`）。

2. **隔离 Tauri 桌面壳重建**：
   - 命令：
     ```powershell
     $env:CARGO_TARGET_DIR = (Join-Path (Get-Location) '.scratch/tauri-t3-target')
     cargo clean --manifest-path packages/desktop/src-tauri/Cargo.toml -p agent-delegate-desktop
     cargo build --manifest-path packages/desktop/src-tauri/Cargo.toml
     ```
   - 结果：**exit 0**（仅清理顶层 `agent-delegate-desktop` crate 以确保 `tauri::generate_context!()` 重新嵌入最新 `packages/web/dist/client`；产出 `.scratch/tauri-t3-target/debug/agent-delegate-desktop.exe`，size `18106368` bytes，mtime `2026-12-15T16:27:50Z`）。

3. **隔离 Tauri F13 实机复跑（含 O5 UIA 断言）**：
   - 命令（未额外设置任何编码环境变量，验证 UTF-8 自足）：
     ```powershell
     node docs/design/evidence/ui-obs-t5/probe-f13-tauri-desktop.mjs
     ```
   - 结果：**exit 0，`errors: []`**（日志见 `o5-f13-run.log`，结构化结果见 `f13-tauri-desktop-result.json`）：
     - 隔离实例：desktop PID `6328`、隔离 daemon PID `28392`（port `63734`，`/api/health` HTTP `200`）、隔离临时 stateDir `C:\Users\WANGLO~1\AppData\Local\Temp\ad-t5-o5-tauri-6xThiA\state`、binary mtime `2026-12-15T16:27:50.246Z`（早于探针运行时间 `16:28:09Z` 且晚于新前端 bundle `16:25:45Z`，时间线自洽）。
     - 原生对话框：`uiaInvokeOk: true`（`选择项目文件夹` 中文往返正常）、`dialogOpened: true`、`dialogClassName: "#32770"`、`dialogTitle: "选择文件夹"`、`dialogClosedCleanly: true`。
     - **O5 Esc 取消后 UIA 树定量校验**（`postCancelFirstRunCheck`）：
       - `ok: true`、`descendantCount: 31`
       - `pickButtonPresent: true`、`pasteButtonPresent: true`（证明 FirstRunView UIA 树完整可读，负向断言非假阴性）
       - `fallbackNotePresent: false`、`matchedFallbackTexts: []`（无任何「当前环境无法打开系统文件夹选择器」或「无法打开/选择器」提示）
       - `pasteInputPresent: false`、`importButtonPresent: false`（粘贴路径输入框与导入按钮均未自动展开）
     - **截图逐帧目视核验**：
       - `f13-01-tauri-firstrun.png`：首次引导页完整渲染，零 TokenGate。
       - `f13-02-tauri-native-folder-dialog.png`：Windows 原生 `#32770`「选择文件夹」对话框模态置顶（主窗口模态时刻 DWM 截屏呈空白属已知 WebView2 GPU 表面伪影，同轨道 3/4）。
       - `f13-02b-tauri-after-dialog-close.png`：**核心 O5 实机证据**——Esc 关闭对话框后主窗口完整渲染首次引导页，焦点框清晰回到「选择项目文件夹」按钮，**下方完全没有「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」提示，也未展开粘贴路径输入表单**（与轨道 4 缺陷帧 `ui-obs-t4/f13-02b-tauri-after-dialog-close.png` 形成直接对照）。
       - `f13-03-tauri-workbench-main.png` / `f13-04-tauri-ctrl-k-palette.png` / `f13-05-tauri-ctrl-b-collapsed.png`：工作台主屏、`Ctrl+K` 命令面板、`Ctrl+B` 折叠侧栏全部正常无回归。
     - 进程回收：`daemonShutdownHttpStatus: 200`、`daemonExitedAfterApi: true`、`desktopAliveAfterCleanup: false`、`daemonAliveAfterCleanup: false`（零孤儿进程）。

### 3. Diff 洁净度检查

- 命令：`git diff --check` → **exit 0**（无尾随空白、换行或冲突标记问题）。

---

## 四、未测项与边界说明

- **未测项**：
  1. 未在真实 Tauri 桌面壳中对原生文件夹对话框执行「真实选中目录并确认导入」的 UIA 点击（F13 探针仅按 `Esc` 取消以保证对宿主机磁盘零选择、零写入；「Tauri 选中有效路径触发导入」由 `track5-o5.test.tsx` 用例 2 自动化覆盖）。
  2. 未在真实 Tauri 桌面壳中注入 Rust `pick_local_folder` 异常错误（该异常路径由 `track5-o5.test.tsx` 用例 4 覆盖 `Error` 与 `string` 两种 reject 形态）。
  3. 未重跑 `@agent-delegate/daemon`、`packages/desktop` Rust `cargo test`、F8/F9/F11/F12（本批未修改 `daemon`、`commands.rs`、`desktop-bridge.ts` 或任何样式/工作台组件；`WorkspaceImportDialog.tsx` 在既有代码中已通过 `isTauriDesktop()` 仅桌面显示浏览按钮且对 `selected === null` 静默忽略，不受 O5 影响）。
  4. macOS 实机（F10）与 O4（F11 首跑 step4 痕迹说明）不在本批范围，保持开放。
- **隔离边界**：
  - 全程未触碰用户业务仓库、默认 `~/.agent-delegate` 状态目录及宿主机运行实例；隔离构建产物仅位于 `.scratch/tauri-t3-target`（git 忽略）；临时 stateDir 与演示仓均建于系统 Temp 并在探针 `finally` 块自动清理。
  - `docs/design/evidence/ui-realenv-t3`、`ui-obs-t4`、`review-realenv-t3`、`review-obs-t4` 及 `docs/design/execution/STATE.json` 零修改。

---

GATE: PASS
PROOF: o5-red.log
PROOF: o5-green.log
PROOF: o5-web-suite.log
PROOF: o5-probe.diff
PROOF: o5-tauri-uia.diff
PROOF: o5-f13-run.log
PROOF: f13-tauri-desktop-result.json
PROOF: f13-01-tauri-firstrun.png
PROOF: f13-02-tauri-native-folder-dialog.png
PROOF: f13-02b-tauri-after-dialog-close.png
PROOF: f13-03-tauri-workbench-main.png
PROOF: f13-04-tauri-ctrl-k-palette.png
PROOF: f13-05-tauri-ctrl-b-collapsed.png
