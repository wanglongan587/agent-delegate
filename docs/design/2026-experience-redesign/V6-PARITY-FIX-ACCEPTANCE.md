# V6 原型一致性修复与桌面端端到端验收报告

- **工作树路径**：`D:\project\ad-worktrees\docs-prototype-parity`（分支 `docs/prototype-parity`，基线 `02c7fb6`）
- **主目录状态**：`D:\project\agent-delegate` 未改动
- **验收日期**：2026-12-24
- **验收范围**：11 项优先级缺陷修复 + 第 3 节全部验收盲区 + 基于桌面端源码（`lib.rs`、`daemon_manager.rs`、`commands.rs`、`tray.rs`、`desktop-bridge.ts`）的真实安装版端到端验证

---

## 一、本地安装包与安装版二进制信息

| 项目 | 值 |
|---|---|
| NSIS 安装包 | `D:\project\ad-worktrees\docs-prototype-parity\packages\desktop\src-tauri\target\release\bundle\nsis\Agent Delegate_0.1.0_x64-setup.exe` |
| 安装包大小 | `29,851,716` 字节（28.47 MiB） |
| 构建完成时间 | `2026-12-24T16:17:28.4513618+08:00` |
| 安装包 SHA256 | `472D5BC8287B1175F392C5177B1EF2CADA844DE73ADC850EBEAECB2C0ADBD6BA` |
| MSI 产物 | `packages\desktop\src-tauri\target\release\bundle\msi\Agent Delegate_0.1.0_x64_en-US.msi`（44.71 MiB） |
| 静默安装目录 | `C:\Users\wanglongan\AppData\Local\Agent Delegate`（`/S` 安装） |
| 安装版主程序 | `C:\Users\wanglongan\AppData\Local\Agent Delegate\agent-delegate-desktop.exe`（`10,884,096` 字节，`2026-12-24T16:15:50+08:00`） |
| 安装版主程序 SHA256 | `3D02AF2C75FBBE7F1562CCE306A57D9DD10709385DB109B3CFB475E08D8FBFF6` |
| `target\release` 主程序 SHA256 | `380B7A22A1E372EB6FE8B04BAB493ABADA78196AF33DD0754F03E22384EC2E58` |
| 主程序差异核验 | 仅 3 字节差异（偏移 `8227608..8227610`：`rel=UNK` vs `inst=NSS`），系 Tauri CLI 打包 NSIS 时注入 bundle-type 标记并在结束后还原 `target\release` 产物所致 |
| 前端 `index.html` SHA256 | 构建产物与安装目录 `runtime\packages\web\dist\client\index.html` 完全一致：`A5C78AB52D5D2FA5080A7E8758CDCF650B7EE00228AA4F53651440FDA2405214` |
| 前端 `assets/` 核验 | 构建产物 2 个资源（JS/CSS）在安装目录 `runtime\packages\web\dist\client\assets\` 中全部存在且 SHA256 完全一致；另有 14 个历史 hash 资源为 NSIS 覆盖安装未清理的旧文件，新 `index.html` 仅引用本次 2 个新资源 |
| 实际启动子进程验证 | `pageUrl: "http://tauri.localhost/"`，`daemonBaseUrl: "http://127.0.0.1:54866"`，子进程 `node.exe` 来自 `C:\Users\wanglongan\AppData\Local\Agent Delegate\runtime\node.exe`，脚本为 `runtime\packages\daemon\bin\agent-delegate.js`，启动前显式清除 `AGENT_DELEGATE_WEB_DIST_DIR`、`AGENT_DELEGATE_NODE_BIN`、`AGENT_DELEGATE_DAEMON_BIN` |
| 隔离方式 | 仅隔离 `AGENT_DELEGATE_STATE_DIR`、`WEBVIEW2_USER_DATA_FOLDER`、`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`、`HOME`、`XDG_*`、fake CLI shims（`claude/codex/opencode/pi`）与 fake `code.cmd`（过滤宿主含 `code.exe` 的 PATH 项）；保留真实 `USERPROFILE`（覆盖 `USERPROFILE` 会导致 Edge WebView2 Runtime 无法打开 CDP 端口） |

---

## 二、自动化测试与类型检查结果

| 包 / 套件 | 结果 |
|---|---|
| `pnpm -r typecheck`（`shared` / `daemon` / `web` / `desktop`） | 全部通过（exit 0） |
| `pnpm -r build`（`shared` / `daemon` / `web` / `desktop`） | 全部通过（exit 0） |
| `packages/desktop` JS 清单与打包脚本测试 | `5 / 5` 通过，0 失败 |
| `packages/desktop/src-tauri` Rust 单测（`cargo test`） | `14 / 14` 通过，0 失败（`0.02s`） |
| `packages/shared` | `102 / 102` 通过，0 失败 |
| `packages/daemon`（串行） | `1089 / 1092` 通过，0 失败，3 skipped |
| `packages/web`（含 `v6-parity-fixes.test.tsx` 与 `engine-availability.ts` 修复后） | `521 / 521` 通过，0 失败 |
| 浏览器回归 `tests/e2e-wave2/v6-parity-blindspots.mjs` | `10 / 10` 通过，`pageErrors=0`，`consoleErrors=0` |
| 安装版桌面端 E2E `tests/e2e-wave2/desktop-installed-acceptance.mjs` | `13 / 13` 通过，`pageErrors=0`，`consoleErrors=0`，`exitCodeAfterQuit=0` |

> 注：本轮新增修复 `packages/web/src/client/lib/engine-availability.ts:295` 缺失 `!Array.isArray(driversModels.engines)` 防御检查的问题（此前 `wave-c-integration.test.js:601` 曾因异步 `loadDriversModels()` 返回稀疏 `{}` 触发 `TypeError`）。修复后 `packages/web` 521/521 全绿。

---

## 三、逐项修复与验收清单

### 1. 优先级 P1 与核心交互（Items 1–11）

| # | 条目 | 修复前现象 | 主要修改文件 | 浏览器回归 | 安装版桌面验收 | 关键测量值与截图 | 状态 |
|---|---|---|---|---|---|---|---|
| 1 | 圆桌转交通知位置与样式 | `fix-overlays.css` 覆盖为右下角，圆角/边框/背景偏离原型，`components.css` 残留旧定位 | `components.css`、`presence-shell.css`、`fix-overlays.css`、`App.tsx` | PASS | PASS（1440/1100/900 为 Win32 实窗缩放；390 为 CDP 模拟） | 全部视口 `centerOffset=0`、`radius="14px"`、`zIndex="90"`；桌面 `headerGap=8px`、`composerGap=622.72/530.72/530.72px`；移动端 `composerGap=18px`，零重叠零溢出。`desktop-installed/toast-handoff-1440x900.png`、`toast-handoff-390x844.png` | 已修复且安装版验收通过 |
| 2 | 收件箱首次加载假空态 | `/api/permissions` 延迟期间误显“需要你的事都处理完了”；重载遇 `/api/permissions` 500 会导致 `loadInitialData()` 整批失败并误跳 `<FirstRunView />` | `InboxQueueList.tsx`、`InboxView.tsx`、`TodoDrawer.tsx`、`app-store.ts:1233` | PASS | PASS | 延迟期间 `data-empty-state="loading"`；500 时留在工作台并显示 `controlled permissions 500` + 重试且不出现完成空态；部分扫描 `data-empty-state="incomplete"` 且角标 `0?`；重试恢复真实空态 `complete`。`desktop-installed/inbox-initial-loading.png`、`inbox-error.png`、`inbox-partial-scan.png` | 已修复且安装版验收通过 |
| 3 | TodoDrawer“本会话允许”二次确认与焦点 | 直接调用 `resolvePermission` 绕过确认 | `InboxConfirmDialog.tsx`、`TodoDrawer.tsx`、`dialog-a11y.ts` | PASS | PASS | 点击 `本会话允许…` 弹出 `dialog.desk-confirm-dialog[open]` 且无副作用；取消后焦点返回 `perm-allow-session`；`Esc` 仅关确认框且保留抽屉；确认后发送 `allow_session`。`desktop-installed/tododrawer-session-confirm.png` | 已修复且安装版验收通过 |
| 4 | 审阅数据加载失败阻断放弃交付 | 审阅 503 时仍可打开放弃确认框，且 `#btn-review-accept-all` 未受 `!reviewDataReady` 保护 | `review-store.ts`、`inbox-store.ts`、`PlanDeliveryCard.tsx`、`FileWorkbenchViewer.tsx:1610`、`ReviewDialogs.tsx` | PASS | PASS | 503 时 `#btn-review-drop` 与 `#btn-review-accept-all` 均为 `disabled=true`，无 `#drop-delivery-dialog`；重试恢复后弹出确认框显示 `1 个子任务`。`desktop-installed/review-drop-blocked.png`、`drop-dialog-after-retry.png` | 已修复且安装版验收通过 |
| 5 | 设置分类键盘切换脏稿焦点 | 被未保存保护拦截并取消后焦点与 `aria-selected` 丢失 | `SettingsView.tsx` | PASS | PASS | 取消后 `aria-selected="true"` 与焦点均留在 `#settings-tab-roster`；确认放弃后移至 `#settings-tab-general`。`desktop-installed/settings-dirty-guard.png` | 已修复且安装版验收通过 |
| 6 | 工作区导入幂等与失败恢复 | 创建工作区后加载频道/计划失败导致无单独重试入口 | `WorkspaceImportDialog.tsx` | PASS | PASS | `channels 500` 时显示 `工作区「幂等空间」已创建，内容加载失败：channels 500`，仅提供 `重试加载`，`wsCreateCount` 始终为 `1`。`desktop-installed/workspace-import-partial-fail.png` | 已修复且安装版验收通过 |
| 7 | 圆桌/交付卡“换人”与“看终端”定位 | 两者意图未区分，“看终端”未自动展开验证输出并聚焦 | `types.ts`、`chat-store.ts`、`PlanDeliveryCard.tsx`、`CenterEditorialStream.tsx`、`SubtaskDetailDrawer.tsx` | PASS | PASS | “看终端”展开 `.subtask-tech-details[open]` 并滚动聚焦 `data-testid="subtask-verify-output"`；“换人”保持详情折叠并聚焦 `select[aria-label="改派执行角色"]`。`desktop-installed/subtask-terminal-focused.png`、`subtask-reassign-focused.png` | 已修复且安装版验收通过 |
| 8 | 新建角色草稿点击“取消”丢失 | 非空表单直接关闭丢草稿 | `RosterView.tsx` | PASS | PASS | 非空草稿点击 `#btn-roster-cancel-create` 触发 `#unsaved-changes-dialog`，“留在这里”保留草稿内容 | 已修复且安装版验收通过 |
| 9 | 收件箱切卡迟到请求污染 | 全局 `inFlightRef` 阻塞新卡且 A 卡迟到错误污染 B 卡 | `InboxView.tsx` | PASS | PASS | A 卡延迟 1000ms 返回 500 期间，切到 B 卡可立即提交（延迟 1800ms）；A 卡报错不污染 B 卡；B 卡完成后回落 A 卡时 `LATE_ERROR_CARD_A` 仍保留在 A 卡。`desktop-installed/inbox-card-switch-isolated.png` | 已修复且安装版验收通过 |
| 10 | `prefers-reduced-motion: reduce` 降级 | 多处硬编码 `behavior: 'smooth'` | `motion.ts`、`FileWorkbenchViewer.tsx`、`MarkdownView.tsx`、`SubtaskDetailDrawer.tsx` | PASS | PASS（CDP 模拟 `prefers-reduced-motion: reduce`） | `#sec-detail` 锚点点击实际调用 `scrollIntoView({ behavior: 'auto' })` | 已修复且安装版验收通过 |
| 11 | 设置分类文案与跳转统一 | 多处残留旧分类文案或错误跳转 | `FirstRunView.tsx`、`RoomMembersModal.tsx`、`EmptyThreadStarter.tsx`、`palette-model.ts`、`app-store.ts`、`RosterView.tsx`、`LeftSidebar.tsx`、`UnifiedComposer.tsx` | PASS | PASS | 命令面板与 `RoomMembersModal` 空角色引导均显示“引擎 / 角色工坊 / 通用”并正确跳转 `#settings-tab-roster[aria-selected="true"]` | 已修复且安装版验收通过 |

### 2. 第 3 节补充盲区验收

| 盲区项 | 浏览器回归 | 安装版桌面验收 | 关键测量值与截图 | 状态 |
|---|---|---|---|---|
| 暗色模式 6 页面 × 4 视口 | PASS (`count=28, maxOverflow=0`) | PASS (`count=28, maxOverflow=0`) | `1440×900`、`1100×800`、`900×800`（Win32 实窗）、`390×844`（CDP）全量零横向溢出。`desktop-installed/dark-inbox-1440x900.png`、`dark-thread-390x844.png` | 已验收通过 |
| 精确断点 `861/860` 与 `761/760` | PASS | PASS（全部 Win32 实窗） | `settings_861: column` / `settings_860: row`；`desk_761 (760.97px): mobileSelect=none, tickets=grid` / `desk_760 (759.13px): mobileSelect=block, tickets=none`；`reading_761 (993px): pad=39.72px` / `reading_760 (992px): pad=39.68px` | 已验收通过 |
| `TokenGate` 桌面端与移动端错误提交与焦点 | PASS | PASS（WebView2 新标签 `runner="webview2-tab"`） | 空提交与错误 token 提交后焦点均保留在 `#daemon-token-input`，`aria-invalid="true"`。`desktop-installed/tokengate-error-1440x900.png`、`tokengate-error-390x844.png` | 已验收通过 |
| `FirstRun` found / error / no-engine 与粘贴 Esc 焦点 | PASS | PASS | 粘贴框 `Esc` 焦点回到 `#btn-firstrun-paste`；doctor 500 显 `[data-act="firstrun-retry-doctor"]`；no-engine 显 `设置 → 引擎`；真实导入仓库进入工作台 | 已验收通过 |
| 命令面板键盘操作与焦点返回 | PASS | PASS | `Home` / `End` / `ArrowUp` / `Escape` 焦点返回 `#btn-sidebar-search`；`Enter` 跳转 `#settings-tab-roster` | 已验收通过 |
| `TodoDrawer` / `UnsavedChangesDialog` / `RoomMembersModal` / `SystemLogDock` | PASS | PASS | 全部弹窗与面板真实操作通过 | 已验收通过 |
| 角色工坊窄屏、保存失败重试与返回焦点 | PASS | PASS | `900×800` 与 `390×844` 保存 500 保留草稿并显重试，返回列表焦点回到 `preset_main_planner`。`desktop-installed/roster-narrow-save-fail-390.png` | 已验收通过 |
| 合入与放弃回执、文件浏览、快照还原 | PASS | PASS | 放弃回执 `receipt-dropped.png`、合入回执 `receipt-merged.png`、文件浏览 `evidence-files-browse.png`、快照还原弹窗取消 `restorePostCount=0` | 已验收通过 |

### 3. 桌面端源码驱动的端到端验收（`packages/desktop/src-tauri` + `desktop-bridge.ts`）

| 桌面端能力（源码锚点） | 验证方式 | 结果 | 关键证据 |
|---|---|---|---|
| 启动免 `TokenGate` & `get_daemon_connection`（`lib.rs`、`app-store.ts:514`） | 安装版实窗 | PASS | 直接进入工作台，`#daemon-token-input` 数量 0，成功取得 loopback URL 与 token |
| 打包运行时解析（`daemon_manager.rs:resolve_daemon_spawn_paths_with_roots`） | 安装版实窗进程检查 | PASS | 子进程 `C:\Users\wanglongan\AppData\Local\Agent Delegate\runtime\node.exe` 启动 `runtime\packages\daemon\bin\agent-delegate.js` |
| 单实例锁（`lib.rs:25-33`、`DesktopInstanceLock`） | 安装版双开实测 | PASS | 相同 `AGENT_DELEGATE_STATE_DIR` 启动第二个进程立即退出码 `0`，主进程 `desktop.pid` 与 `daemon.json` 未被覆盖 |
| 关窗隐入托盘保活（`lib.rs:68-75`） | Win32 `WM_CLOSE` + 恢复 | PASS | `visAfterClose="False"`、`visAfterRestore="True"`、主进程存活且 `/api/health`（带 Bearer）返回 `200` |
| `open_external_editor` 错误码与含括号路径引号转义（`commands.rs:46-66,197-270`） | 安装版 IPC + fake `code.cmd` | PASS | 不支持编辑器报 `Unsupported external editor`；不存在路径报 `TARGET_NOT_FOUND:`；`docs/note (draft).md:12:1` 实测调用 `code.cmd` 传参 `"--goto" "...\docs\note (draft).md:12:1"` |
| `reveal_in_file_explorer` 与 `FileWorkbenchViewer` 桌面端外部打开菜单（`commands.rs:88-100`、`FileWorkbenchViewer.tsx:660-715`） | 安装版 IPC + UI 点击 | PASS | 缺失路径报错 `Failed to resolve target path` 不崩溃；菜单展示 Antigravity / Cursor IDE / Visual Studio Code / 在文件资源管理器中定位，点击 VS Code 实测启动 `code.cmd "...\README.md"` |
| `WorkspaceImportDialog` 原生目录选择按钮（`WorkspaceImportDialog.tsx:244`） | 安装版 UI 检查 | PASS | `isTauriDesktop() === true` 下显示 `选择目录` 按钮 |
| `tray_quit_app` 退出与子进程清理（`commands.rs:103-112`） | 安装版 IPC 退出检查 | PASS | `quitInvoked=true`、`exitedCleanly=true`、`exitCodeAfterQuit=0`、`daemonAliveAfterQuit=[]`、`daemonJsonExistsAfterQuit=false` |

---

## 四、已知环境边界与诚实记录

1. **`390×844` 移动端视口**：`packages/desktop/src-tauri/tauri.conf.json` 强制 `minWidth: 768, minHeight: 640`，因此桌面端 `1440×900`、`1100×800`、`900×800`、`861/860`、`761/760` 均为 Win32 `SetWindowPos` 实窗缩放，而 `390×844` 移动端布局在真实 WebView2 页面内通过 CDP `Emulation.setDeviceMetricsOverride` 验证。
2. **`desktop.pid` 退出残留（非阻塞小瑕疵）**：调用 `tray_quit_app` 时 Tauri `app.exit(0)` 直接终止进程，未执行 `DesktopInstanceLock` 的 Rust `Drop`，导致 `desktop.pid` 文件残留（`daemon.json` 已清理、`node.exe` 已终止、OS 文件锁已释放，不影响下次启动）。如需彻底清理，可在后续独立任务中于 `tray_quit_app` / `RunEvent::Exit` 内显式删除 `desktop.pid`。
3. **系统原生弹窗与托盘菜单点击**：`tray.rs` 中的托盘菜单 `restart_daemon`（未暴露 IPC 命令）和 `pick_local_folder` 的 Windows 原生文件夹选择模态框，当前通过 Rust 单测（`14/14`）及桌面模式 UI 入口可见性校验覆盖，未做无人值守的 OS 级菜单/弹窗自动点击。
4. **工作区清理**：遵循要求，未清理 `D:\project\ad-worktrees\docs-prototype-parity`，未回退任何未提交修改。
