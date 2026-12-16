# UI 重构后续 · 轨道 5 O5 修复微批任务卡

- **立项依据**：轨道 4 观察修复微批独立复核与交付中记录的新观察 O5（[UI-REFACTOR-FOLLOWUPS.md](UI-REFACTOR-FOLLOWUPS.md)「轨道 4 · 观察修复微批」新观察、[REVIEW.md](../execution/REVIEW.md)「轨道 4 观察修复微批」非阻塞观察 1 与放行记录）；用户已于 `2026-12-15` 明确指示先处理 O5。
- **基线**：`feat/ui-refactor` 分支 `HEAD a81b476`。
- **范围**：仅处理 O5（Tauri 桌面壳首次引导页取消原生文件夹选择器后误显降级提示并展开粘贴路径输入）。O4（F11 首跑 step4 痕迹说明）不在本批，保持开放。
- **流程纪律**：沿用轨道 1–4 队列外小批惯例（任务卡 + 先红后绿回归 + 实机复跑 + 证据目录 + 独立复核），不修改已 `complete` 的 `docs/design/execution/STATE.json`，不重 init，不自动提交，不推送；所有新增产物与实机复跑证据写入 `docs/design/evidence/ui-obs-t5/`，**不得改动或覆盖** `ui-realenv-t3` / `ui-obs-t4` / `review-realenv-t3` / `review-obs-t4` 任何已登记文件。
- **证据目录**：`docs/design/evidence/ui-obs-t5/`

## 现状与根因

1. **现象**（见 `docs/design/evidence/ui-obs-t4/f13-02b-tauri-after-dialog-close.png`）：在 Tauri WebView2 桌面壳首次引导页点击「选择项目文件夹」，弹出 Windows 原生 `#32770`「选择文件夹」对话框后，用户按 `Esc` 或点击取消关闭对话框，首次引导页误显示提示「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」并自动展开粘贴路径表单（`#firstrun-paste-form`）。
2. **根因**：
   - Rust 端 `packages/desktop/src-tauri/src/commands.rs`（`pick_local_folder`）在用户取消原生文件夹对话框时返回 `Ok(None)`（前端收到 `null`）。
   - 前端桥接 `packages/web/src/client/lib/desktop-bridge.ts`（`pickLocalFolder(): Promise<string | null>`）将「非 Tauri 浏览器无选择器」与「Tauri 桌面壳用户取消（返回 `null`）」均归一为 `null`（既有 `stores.test.ts` 已锁定该契约）。
   - `packages/web/src/client/components/firstrun/FirstRunView.tsx`（`handlePickFolder()`）未区分运行环境，对 `picked === null` 一律写入 `pickNote` 并调用 `setPasteOpen(true)`，且未捕获 `pickLocalFolder()` 可能抛出的异常。

## 修改边界

- **产品源码**：仅修改 `packages/web/src/client/components/firstrun/FirstRunView.tsx`。
  - 保持 `packages/web/src/client/lib/desktop-bridge.ts` 的 `pickLocalFolder(): Promise<string | null>` 既有契约与导出签名不变（不破坏既有 `stores.test.ts` 断言）。
  - 在 `FirstRunView.tsx` 中通过 `isTauriDesktop()` 区分运行环境：
    - **非 Tauri 浏览器环境**（无 `__TAURI_INTERNALS__`）：保留诚实降级——显示「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」并自动展开粘贴路径输入（`setPasteOpen(true)`）。
    - **Tauri 桌面环境**（`isTauriDesktop() === true`）：
      - 调用 `pickLocalFolder()` 返回 `null`（用户按 Esc / 取消）：静默 no-op，不设置 `pickNote`，不自动展开粘贴路径输入（不调用 `setPasteOpen(true)`），不触发工作空间导入。
      - 调用 `pickLocalFolder()` 返回有效路径字符串：照常调用 `handleImport(picked)` 导入工作空间（防回归）。
      - 调用 `pickLocalFolder()` 抛错（`Error` 或 Tauri IPC `string` 拒绝）：`try/catch` 捕获，不产生未处理 rejection，设置清晰且不误导的失败提示（不宣称「当前环境无法打开系统文件夹选择器」），不自动触发导入。
- **回归测试**：新增 `packages/web/src/track5-o5.test.tsx`（沿用仓库既有 `happy-dom` + React `act` / DOM 测试夹具），先红后绿验证全部场景。
- **不动范围**：不修改 `packages/desktop/src-tauri/src/commands.rs`、`packages/daemon`、`packages/shared`、`desktop-bridge.ts` 及任何既有测试文件。

## 验收标准

### 1. 自动化回归（先红后绿）

- `packages/web/src/track5-o5.test.tsx` 至少覆盖 4 个场景：
  1. Tauri 取消：设置 `window.__TAURI_INTERNALS__`，`invoke('pick_local_folder')` 返回 `null`；点击「选择项目文件夹」后，不显示「当前环境无法打开系统文件夹选择器」提示（`[data-act="firstrun-pick-note"]` 不存在），不自动展开粘贴路径输入（`#firstrun-paste-form` 不存在），不触发 `POST /api/workspaces` 导入请求。
  2. Tauri 选中路径：同一 `invoke('pick_local_folder')` 返回有效目录路径时，照常发起工作空间导入并进入 `found` 阶段（防回归）。
  3. 非 Tauri 浏览器降级：无 `__TAURI_INTERNALS__` 时，点击仍显示「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」并展开 `#firstrun-paste-form`（保留诚实降级）。
  4. Tauri `pickLocalFolder` 抛错：`invoke('pick_local_folder')` reject（覆盖 `Error` 与字符串拒绝）时，被组件安全 `catch`、零 `unhandledRejection`、显示准确错误提示（不出现「当前环境无法打开系统文件夹选择器」）、不触发导入。
- **先红后绿**：在修复 `FirstRunView.tsx` 之前运行新测试，确认「Tauri 取消」与「抛错」场景恰红并留存日志；修复后全部转绿。
- 全量校验：
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → exit 0。
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → exit 0，0 fail / 0 skipped / 0 todo。
  - `git diff --check` → exit 0，无空白/换行问题。

### 2. 实机桌面壳验证（隔离 Tauri WebView2）

- 重建前端产物 `packages/web/dist/client`（`pnpm --filter @agent-delegate/web run build`），并以 `CARGO_TARGET_DIR=.scratch/tauri-t3-target` 重建隔离 Tauri 桌面壳 exe（将新前端嵌入 WebView2）。
- 在 `docs/design/evidence/ui-obs-t5/` 复制 `ui-obs-t4` 的修正版 F13 探针与两个已带 UTF-8 输出修复的 PowerShell 脚本，输出目录指向 `ui-obs-t5`，并在 Esc 关闭原生文件夹对话框后补充检查：
  - UIA 树核验：主窗口首屏按钮「选择项目文件夹」可见（证明 UIA 树可读、非假阴性），同时**不存在**「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」提示，也**未展开**粘贴路径输入（「项目路径」编辑框 /「导入」按钮不存在）。
  - 重新聚焦主窗口补拍 `f13-02b-tauri-after-dialog-close.png`，目视核验主窗口完整渲染且不再出现降级提示与粘贴表单。
- 若环境限制导致无法重建或实机复跑，必须在报告中如实标注未测与原因，不得伪造证据。

## 约束与边界

- 不修改 `docs/design/execution/STATE.json`，不调用 `ui-flow` init/accept/return/approve。
- 不修改、不覆盖 `docs/design/evidence/ui-realenv-t3/`、`ui-obs-t4/`、`review-realenv-t3/`、`review-obs-t4/` 中任何文件。
- 实机验证仅使用隔离 `AGENT_DELEGATE_STATE_DIR`、临时沙盒仓库与隔离 Cargo target（`.scratch/tauri-t3-target`），不触碰用户真实仓库与默认 `~/.agent-delegate`。
- 完成后交付报告（`docs/design/evidence/ui-obs-t5/REPORT.md`，含 `GATE: PASS` 与 `PROOF:` 清单）并停下等待独立复核，不自动提交、不推送。
