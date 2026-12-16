# 轨道 5 · O5 观察修复微批 · 独立复核证据报告

日期：2026-12-16 · 基线 HEAD `a81b4762724e3d4845f608506c1dfc617a9473ed`（feat/ui-refactor）· 审核角色：独立复核端（队列外小批，沿轨道 1–4 惯例，不操作 ui-flow 状态机）

## 1. 结论

**O5 关闭，独立复核通过（`PASS OBS-T5`）**。Tauri 桌面壳取消原生文件夹选择器不再误显「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」、不再自动展开粘贴路径表单；选中路径导入、非 Tauri 诚实降级、抛错安全捕获三条防回归路径均成立。

**复核方式声明**：本端具备命令执行与 Windows 桌面会话，已独立复跑 typecheck / Web 全量测试，并用输出重定向至本目录的探针副本独立复跑隔离 Tauri WebView2 实机探针（未覆盖 `ui-obs-t5`）。本端未修改产品代码与开发测试，未修改 `STATE.json`，未运行 `ui-flow` 的 `accept/return/approve`，未覆盖任何历史证据目录，未自动提交、未推送。审核产出仅为本目录证据/本报告与 `docs/design/execution/REVIEW.md` 末尾追加小节。

## 2. 范围、边界与指纹

- HEAD `a81b4762724e3d4845f608506c1dfc617a9473ed`，分支 `feat/ui-refactor`。`git diff --check HEAD` exit 0。
- 交付增量中已跟踪代码改动仅 `packages/web/src/client/components/firstrun/FirstRunView.tsx`（+27 −3）；新增测试仅 `packages/web/src/track5-o5.test.tsx`；新增文档/证据仅 `docs/design/closeout/TRACK5-O5-TASK.md` 与 `docs/design/evidence/ui-obs-t5/`（17 个文件）。本次审核另新增 `review-obs-t5/` 证据与 `REVIEW.md` 追加节，属审核产出而非交付代码。
- `git status --short --untracked-files=all` 排除 `.scratch/` 后，除上述交付/审核产物外无其他源码、测试、文档或证据变更。`.scratch/` 下大量未跟踪项为既有过程草稿与隔离构建产物（协议排除），未发现越界新增。
- 零改动核验（`git diff --quiet HEAD -- <path>` 全部 exit 0，且受保护路径无未跟踪新增）：
  - `packages/web/src/client/lib/desktop-bridge.ts`（`pickLocalFolder(): Promise<string | null>` 签名与实现不变，:102–112；`isTauriDesktop()` :36–38）
  - `packages/desktop/src-tauri/src/commands.rs`（`pick_local_folder` 取消返回 `Ok(None)`，:27–43，未改）
  - `packages/daemon`、`packages/shared`
  - `docs/design/execution/STATE.json`（revision 65，未触碰）
  - 既有测试文件（无 tracked test diff；新增测试仅 track5-o5）
  - `docs/design/evidence/ui-realenv-t3`、`ui-obs-t4`、`review-realenv-t3`、`review-obs-t4`
- `ui-obs-t5/REPORT.md` 末尾 13 条 `PROOF:` 文件全部真实存在且非空（3 日志 + 2 diff + 1 F13 日志 + 1 JSON + 6 PNG）。新测试无 `.only` / `.skip` / `todo`。
- 本端独立复跑前后对 `ui-obs-t5/` 全量文件做 SHA-256 与 mtime/size 快照比对：全部一致，开发端证据零覆盖。

## 3. 代码与交互语义审查（四路径）

`FirstRunView.tsx` `handlePickFolder()`（:76–109）通过 `isTauriDesktop()` 准确分流：

1. **Tauri 取消（`pickLocalFolder()` 返回 `null`）**：先 `setPickNote(null)`（:86）清空旧提示；`picked === null` 直接 return（:104–107），不写降级文案、不调用 `setPasteOpen(true)`、不触发 `handleImport`。手动「或粘贴路径」按钮（`#btn-firstrun-paste`）仍可点击展开表单（测试 :273–281 实证）。
2. **Tauri 选中有效路径**：`pickLocalFolder()` 仅返回非空字符串或 `null`（desktop-bridge :107–111）；非 null 时 `await handleImport(picked)`（:108）→ `POST /api/workspaces { path }` → `stage='found'`（测试 :284–320 实证 1 次导入且 `#firstrun-found` 出现）。
3. **非 Tauri 浏览器**：`!isTauriDesktop()`（:80）保留原文案「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」并 `setPasteOpen(true)`（:82–84），不自动导入（测试 :322–356）。
4. **Tauri 抛错（`Error` 与 Rust `Result<_, String>` 字符串拒绝）**：`try/catch` 包裹 `await pickLocalFolder()`（:88–103），`Error.message.trim()` / 字符串 `.trim()` 归一 reason，空 reason 走通用失败文案；提示为「打开系统文件夹选择器失败：…。你也可以改用「或粘贴路径」。」，不含误导性环境不支持文案，不自动展开表单、不触发导入。再次进入 Tauri 路径先 `setPickNote(null)`，取消后旧错误提示被清空（测试 :358–434 覆盖 Error、string、后续 cancel，并监听 `unhandledRejection` 为 0）。

桥接契约与 Rust 取消语义均未改动，修复仅在组件层区分环境，符合任务卡最小边界。

## 4. 自动化复跑与先红后绿 / 变异核验

- **独立复跑**：
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**（[o5-typecheck-rerun.log](o5-typecheck-rerun.log)）。
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **exit 0**，**78 suites / 326 tests：326 pass / 0 fail / 0 cancelled / 0 skipped / 0 todo**；Track 5 O5 套件 4/4（[o5-web-suite-rerun.log](o5-web-suite-rerun.log)）。与交付报告数字一致。
- **先红后绿（交付证据）**：`o5-red.log` timestamp `2026-12-15T16:23:56Z` exit 1（4 项 2 pass / 2 fail，恰红于 Tauri 取消与抛错）；`FirstRunView.tsx` 源文件 mtime `2026-12-16T00:24:12+0800`（=16:24:12Z）晚于红日志；`o5-green.log` timestamp `16:25:20Z` exit 0（4/4）。时间线自洽。
- **独立变异核验（排除恒真）**：在隔离副本 `packages/web/.review-obs-t5-mutation-<pid>/`（用后已删除，未触产品/测试源文件）中：
  - 交付版 dist 副本运行新测试 → **exit 0，4/4 绿**（[o5-fixed-isolated-green.log](o5-fixed-isolated-green.log)）。
  - 仅将副本内 `FirstRunView.js` 替换为 `git show HEAD:...FirstRunView.tsx` 的转译产物（HEAD 改前逻辑）→ **exit 1，2 pass / 2 fail**，失败恰为「Tauri 取消」（actual 降级文案 vs expected null）与「Tauri 抛错」（`Error: dialog backend busy`，栈指 `FirstRunView.js:70`），与交付 `o5-red.log` 失败签名逐字吻合（[o5-head-mutant-red.log](o5-head-mutant-red.log)）。
  - 证明断言对真实缺陷敏感、非恒真；先红后绿成立。

## 5. 实机 Tauri WebView2 证据与截图核验

### 5.1 交付证据审阅

- `o5-probe.diff` / `o5-tauri-uia.diff` 与 `ui-obs-t4` → `ui-obs-t5` 实际文件差分一致：探针输出目录改 `ui-obs-t5`、临时目录前缀改 `ad-t5-o5-tauri-`、新增 Esc 后 `uia-inspect-firstrun` UIA 断言与结果字段；`win32-input.ps1` 与 `ui-obs-t4` 逐字节一致（SHA-256 相同）。两份 PS 脚本均在 `param` 后自置 `[Console]::OutputEncoding = UTF8`。
- `f13-tauri-desktop-result.json` UTF-8 解码自足（含中文「选择文件夹」），`errors: []`；`dialogOpened/dialogClosedCleanly: true`、`dialogClassName:"#32770"`、`dialogTitle:"选择文件夹"`；`postCancelFirstRunCheck`：`ok:true`、`descendantCount:31`、`pickButtonPresent:true`、`pasteButtonPresent:true`（证明 UIA 树可读、负向断言非假阴性）、`fallbackNotePresent:false`、`matchedFallbackTexts:[]`、`pasteInputPresent:false`、`importButtonPresent:false`；`shutdown`：`daemonShutdownHttpStatus:200`、`daemonExitedAfterApi:true`、`desktopAliveAfterCleanup:false`、`daemonAliveAfterCleanup:false`（零孤儿）。
- 交付运行身份：desktop PID 6328 / daemon PID 28392 / port 63734 / hwnd 2428012 / 临时 stateDir `ad-t5-o5-tauri-6xThiA`，meta.timestamp `2026-12-15T16:28:09.418Z`。

### 5.2 本端独立实机复跑（输出重定向，未覆盖开发端证据）

- 探针副本 [probe-f13-tauri-desktop.mjs](probe-f13-tauri-desktop.mjs) 仅将 `out` 改为 `docs/design/evidence/review-obs-t5`、临时前缀改为 `ad-review-obs-t5-tauri-`；`tauri-uia.ps1` / `win32-input.ps1` 与交付版逐字节一致。
- `node docs/design/evidence/review-obs-t5/probe-f13-tauri-desktop.mjs` → **exit 0，`errors: []`**（[o5-f13-rerun.log](o5-f13-rerun.log)、[f13-tauri-desktop-result.json](f13-tauri-desktop-result.json)）。
- 独立运行身份：desktop PID 27128 / daemon PID 12772 / port 56843 / hwnd 3410038 / 临时 stateDir `ad-review-obs-t5-tauri-D0aF7V`，meta.timestamp `2026-12-16T02:01:49.111Z`，与交付运行全不同，证明真复跑。
- 关键结果与交付逐项一致：`dialogOpened/dialogClosedCleanly:true`、`#32770`「选择文件夹」；`postCancelFirstRunCheck` `pickButtonPresent:true`、`fallbackNotePresent:false`、`matchedFallbackTexts:[]`、`pasteInputPresent:false`、`importButtonPresent:false`、`descendantCount:31`；`ctrlKCaptured/ctrlBCaptured:true`；shutdown 200 / exited true / desktop+daemon alive false。复跑后 `Get-Process` 无 `agent-delegate*` 进程，零孤儿。

### 5.3 截图逐帧目视核验（analyze_image）

- 交付 `f13-01`：首次引导页完整渲染，四入口齐全，无降级提示、无粘贴表单。
- 交付/复跑 `f13-02`：Windows 原生 `#32770`「选择文件夹」模态置顶；主窗口客户区空白为模态时刻 DWM/WebView2 截屏伪影（与轨道 3/4 同质，UIA 证明内容已加载）。
- **核心帧 `f13-02b`（交付与复跑一致）**：主窗口完整渲染首次引导页，焦点框清晰回到「选择项目文件夹」按钮；**完全不存在**「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」或任何降级提示，**未展开**项目路径输入框与「导入」按钮。
- **对照轨道 4 缺陷帧 `ui-obs-t4/f13-02b-tauri-after-dialog-close.png`**：该帧明确显示降级提示条 + 自动展开的路径输入框（焦点在输入框）+「导入」按钮；轨道 5 同帧位上述元素全部消失、焦点回到主按钮，缺陷关闭。
- 交付/复跑 `f13-03`：工作台主界面（侧栏/项目树/「开始新协作」）完整，无引导残留；`f13-04`：Ctrl+K 命令面板完整在屏（灰色遮罩与轨道 4 同帧一致，非本批引入）；`f13-05`：Ctrl+B 折叠侧栏正常。所见帧无白屏、无裁切、无报错。

### 5.4 前端产物与隔离 exe 指纹

- 当前 `packages/web/dist/client/assets/app-NZSF2Y7Q.js`：size **1523792**，SHA-256 `f73fa3bf26a89f4138ad90aebbd5e4fa6af3cc051b9803ea2e98bc7bcd4762d5`；本端复跑 test 重写其 mtime（`2026-12-16T01:56:07Z`），但内容哈希文件名 `NZSF2Y7Q` 与字节数不变。
- 隔离 exe `.scratch/tauri-t3-target/debug/agent-delegate-desktop.exe`：size **18106368**，mtime `2026-12-15T16:27:50.246Z`（早于交付探针 16:28:09Z，晚于前端 bundle 构建）；二进制内嵌资产路径含 `/assets/app-NZSF2Y7Q.js` 与 `/assets/app-YXCELYTU.css`，与当前 dist 文件名哈希一致。本端未重新编译 exe，直接以该内嵌版本一致的隔离 exe 复跑并通过，时间线与指纹自洽。

## 6. 非阻塞观察（不阻止通过）

1. F13 原生对话框默认落在用户上次路径（`D:\project\circus`，与轨道 3/4 相同），`f13-02` 截屏含本地目录名；探针仅 Esc 取消，零选择零写入，未触碰用户业务仓库。
2. `f13-02` 模态时刻主窗口 DWM 截屏空白为已知 WebView2 表面伪影（轨道 3/4 同质）；`f13-02b` 与 UIA 树证明非白屏，交付报告已如实披露。
3. 交付报告称新增「busy 保护」；实现仅在入口检查既有 `busy`，未在原生对话框 await 期间置 `busy`。因 T3-2 已 `set_parent` 使对话框对父窗口模态、且选中路径后 `handleImport` 仍二次检查 `busy`，不影响本批四路径验收；措辞可后续更精确。

## 7. 未测项与边界

- 未在真实 Tauri 壳中执行「真实选中目录并确认导入」的 UIA 点击，也未注入 Rust `pick_local_folder` 异常；两条路径由 `track5-o5.test.tsx` 用例 2/4 自动化覆盖（交付报告已如实标注）。
- 未重跑 `@agent-delegate/daemon`、Rust `cargo test`、F8/F9/F11/F12；本批未改 daemon/commands.rs/desktop-bridge/样式/工作台组件。macOS F10 与 O4 不在本批，保持开放。
- 实机验证全程使用隔离 `AGENT_DELEGATE_STATE_DIR`、临时沙盒仓库与隔离 Cargo target；临时目录由探针 finally 清理，复跑后无孤儿进程；未触碰默认 `~/.agent-delegate` 与用户真实仓库。
- 本端未修改产品代码/开发测试/STATE.json/历史证据，未运行 ui-flow 状态机命令，未提交/推送。

## 8. 结论

O5 修复范围最小、四路径语义正确、先红后绿与变异敏感性成立、Web 全量与实机 WebView2 独立复跑通过、证据自足且历史证据零覆盖。**`PASS OBS-T5`**。放行与提交由用户决定；本端停下等待。

GATE: PASS
PROOF: o5-typecheck-rerun.log
PROOF: o5-web-suite-rerun.log
PROOF: o5-head-mutant-red.log
PROOF: o5-fixed-isolated-green.log
PROOF: o5-f13-rerun.log
PROOF: f13-tauri-desktop-result.json
PROOF: f13-01-tauri-firstrun.png
PROOF: f13-02-tauri-native-folder-dialog.png
PROOF: f13-02b-tauri-after-dialog-close.png
PROOF: f13-03-tauri-workbench-main.png
PROOF: f13-04-tauri-ctrl-k-palette.png
PROOF: f13-05-tauri-ctrl-b-collapsed.png
PROOF: probe-f13-tauri-desktop.mjs
PROOF: tauri-uia.ps1
PROOF: win32-input.ps1