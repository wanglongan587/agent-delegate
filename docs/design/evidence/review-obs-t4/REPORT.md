# 轨道 4 观察修复微批（O1–O3）· 独立复核证据报告

日期：2026-12-15 · 基线 HEAD `cf85791`（feat/ui-refactor）· 审核角色：Codex 独立复核端（队列外小批，沿轨道 1/2/3 惯例，不操作 ui-flow 状态机）

## 1. 结论

O1、O2、O3 全部关闭，无阻塞项，**通过**（`PASS OBS-T4`）。产品源码零改动，唯一代码变更为 O1 测试文件；O4 未做、F11 同源幽灵选择器仅记录未改；旧 `ui-realenv-t3` / `review-realenv-t3` 证据与 `STATE.json` 零改动。

**复核方式声明**：本端只读核验（源码、diff、dist 产物、日志、JSON、截图直读）。本复核环境无命令执行工具，**未由本端重新执行 build / 测试 / 探针**；下文区分「本端直接核验」与「审阅开发端已有证据」，§8 列出建议父会话执行的复跑命令。

## 2. 范围与版本归属

- HEAD `cf85791de823`。已跟踪改动恰 2 个文件：`packages/daemon/src/drivers/claude-code/claude-code-auth-probe.track3.test.ts`（唯一代码改动）与 `docs/design/closeout/UI-REFACTOR-FOLLOWUPS.md`（新增轨道 4 节，+14 行）。
- 未跟踪新增：`docs/design/closeout/TRACK4-OBS-TASK.md`、`docs/design/evidence/ui-obs-t4/` 下 31 个文件（REPORT.md、2 个探针副本、2 个 PS 副本、4 个 diff、4 个日志/文本、2 个结果 JSON、14 张 PNG）。证据全部落在本批目录，无其他证据目录新增（`.scratch` 为既有过程草稿，协议排除）。
- 零改动核验（watchdog_diff 按路径核查，含未跟踪新增）：`packages/web/src`、`packages/daemon/src`（除测试文件）、`scripts`、`docs/design/execution/STATE.json`（revision 65 / complete 原样）、`docs/design/evidence/ui-realenv-t3`、`docs/design/evidence/review-realenv-t3` 均为空。
- `claude-code-driver.ts` 的 `isHostHome &&` 隔离门在源码（`claude-code-driver.ts:183-184`）与编译产物（`dist/drivers/claude-code/claude-code-driver.js:68-69`）均仍在位；测试文件无 `.only`/`.skip`/todo。

## 3. 逐项核验

### O1 · 隔离守卫测试恒真 → stub + 对照断言 + 变异（关闭）

本端直接核验：
- `claude-code-auth-probe.track3.test.ts:8-22` 新增 `writeAuthStatusStub`：Windows 写 `.cmd`（`"<node>" "<script>" %*`），POSIX 写可执行 shell 包装，跨平台。
- 测试 3（`:103-132`）：host-login stub（`{loggedIn:true, authMethod:'oauth_token'}`）；`hostControl` 以 `{CLAUDE_CONFIG_DIR: emptyConfigDir}` + `os.homedir()` 调用断言 `authenticated` / `cli:oauth_token`（`:116-122`）；随后同一 stub + `syntheticHome` 断言 `unauthenticated`（`:125-130`）。
- 对照 driver：`probeClaudeAuth` 中 `isHostHome` 门（`:183-184`）是唯一能压住已定义 `deps.binary` 的分支；`runProbeCommand` 在 win32 以 `cmd.exe /d /c` 执行 `.cmd`（`driver-utils.ts:314-319`），POSIX 直接执行可执行包装，stub 有效。
- 产物与日志：`dist/.../claude-code-auth-probe.track3.test.js` 已含新 stub 与对照断言，其 `assert.equal(res.authStatus,'unauthenticated')` 位于 **第 99 行**，与 `o1-mutation-red.log` 失败栈 `...test.js:99:20`（actual `authenticated` vs expected `unauthenticated`，测试 1/2 绿、仅测试 3 红）逐字吻合。`o1-delivered-green.log` 3/3、`o1-claude-code-suite.log` 5 套 77/77（0 fail/cancelled/skipped）。
- 变异恢复：工作树 driver 零 diff，`dist` 隔离门在位，`.scratch/claude-code-driver.ts.bak` 含隔离门，恢复成立。任务卡允许「副本/临改中移除」。

审阅已有证据：`o1-test-after.txt` 为交付版测试源副本，与工作树测试文件一致。**未执行** build/定向测试/套件（见 §8 建议命令）。

### O2 · F9 探针幻影选择器 → `.perm-surface` + 重跑（关闭）

本端直接核验：
- `packages/web/src` 中 `.inline-approval-card` 0 命中；`.perm-surface` 真实类名：`CenterEditorialStream.tsx:2682`、`workbench.css:1645/1655/1659/4761`。
- 全文件比对旧（`ui-realenv-t3/probe-f8-f9.mjs`）与新（`ui-obs-t4/probe-f8-f9.mjs`）副本，差异恰为 4 处：用法注释（`:4`）、`out` 路径（`:11`）、两条选择器（`:545-546` 改为 `.perm-surface` 与 `.perm-surface .ui-btn--primary`）；旧探针仍含 `.inline-approval-card`。`psHelper` 随 `out` 指向本批 `win32-input.ps1`（自带 O3 编码修正，无副作用）。
- 新 `f8-f9-result.json`：`meta.timestamp 2026-12-15T14:01:19.831Z`；`errors: []`、`findings: []`；F8 `candidateTriggered:true`、HKL `0x08040804`、`openStatus:1`、`conversionMode:1025`；Case A `你好`/POST 0、Case B `你好ceshi`/POST 0/`compositionEnds:["ceshi"]`、Case C `cmdOpenBefore:true → afterFirstEsc:true → afterSecondEsc:false`、Case D `messagePostCount:1`/`你好ceshi`。
- F9：base dpr 1 / 1424×805 → 5 档 110→125→150→175→200，终态 dpr 2 / zoomPct 200 / 712×402；`executionDark` 的 `.perm-surface`（rect 21,-60,686,246,664×307）与 `.perm-surface .ui-btn--primary`（rect 490,206,577,234,87×28）均 `exists:true, visible:true, inViewportX:true`，`clipped*` 全 false；`emptyDark / executionDark / reviewDark / reviewLight / settingsDark` 的 `rootOverflowX / bodyOverflowX / appShellOverflowX` 全 0；`reviewCloseReturnedToStream:true`、`settingsEscReturnedToStream:true`、`resetZoomPct:100`。`o2-f8f9-run.log` 打印 `F8/F9 REAL-ENV PROBE PASSED (0 errors).`。
- 截图直读 `f9-02-execution-approval-dark-zoom200.png`：暗色 200% 权限卡三按钮「拒绝 / 仅允许本次 / 本会话允许」完整在画面内、主按钮唯一实心、无横向溢出/重叠；卡片顶部滚出视口上方，可见部分自「请求方」起（rect `top:-60` 纵向滚动）。对照旧 `ui-realenv-t3/f9-02` 同帧位，非本批引入。报告 §一 O2 已如实披露该纵向滚动细节，与证据一致。
- 新证据新鲜度：新截图端口 `127.0.0.1:56053` vs 旧 `54235`；IME 事件 `t` 值与旧 JSON 不同；旧 `f8-f9-result.json` 未被覆盖（仍 `exists:false`）。

### O3 · 探针编码脆弱 + 截屏伪影 → UTF-8 自足 + 关框补拍（关闭）

本端直接核验：
- `ui-obs-t4/win32-input.ps1:16`、`tauri-uia.ps1:14` 在 `param(...)` 之后、任何其他语句之前设置 `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`；旧 `ui-realenv-t3` 两份脚本 0 命中 `OutputEncoding` 且未改动。
- `probe-f13` 副本（`:251-281`）在 `dialogClosedCleanly` 后 `focus` 主窗口、等待 450ms、补拍 `f13-02b-tauri-after-dialog-close.png`；结果字段新增 `dialogMainWindowRecapture` 与 `dialogCaptureArtifactNote`；旧探针无这些字段（仅注释与 `out` 差异另有 diff 佐证）。
- `f13-tauri-desktop-result.json`：`meta.timestamp 2026-12-15T14:02:03.368Z`；`errors: []`；`uiaInvokeOk:true / dialogOpened:true / dialogClassName:"#32770" / dialogTitle:"选择文件夹" / dialogClosedCleanly:true / dialogMainWindowRecapture:"f13-02b-tauri-after-dialog-close.png"`；`managedDaemon.healthStatus:200`；`ctrlKCaptured/ctrlBCaptured:true`；`daemonShutdownHttpStatus:200, daemonExitedAfterApi:true, desktopAliveAfterCleanup:false, daemonAliveAfterCleanup:false`。`o3-f13-run.log` 打印 `Tauri main window ... "Agent Delegate v4"`、`UIA invoke 选择项目文件夹: {"ok":true,"invoked":"选择项目文件夹"}`、`F13 TAURI DESKTOP REAL-ENV PROBE PASSED (0 errors).`，中文往返正常。
- 新运行身份独立：PID 10956 / daemon 24124 / hwnd 1576044 / 临时 stateDir `...ad-t3-f13-tauri-YA8Cud` 与轨道 3（52568 / 54748 / 25626842 / `...4tZhgN`）全不同。
- 截图直读：`f13-02` 原生「选择文件夹」#32770 模态置顶、主窗口空白（DWM 伪影，与旧帧同质）；`f13-02b` 主窗口完整渲染首次引导页（「把一个项目交给你的 AI 团队」+ 三项特性 + 主按钮「选择项目文件夹」+ 三个链接 + 路径输入框 + 导入按钮），**非空白**，并呈现「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」（见 §6）。

## 4. 报告与任务卡、证据完整性

- `ui-obs-t4/REPORT.md` 的 26 条 PROOF 文件全部存在（14 张 PNG：F8×3、F9×5、F13×6；4 份日志/文本；4 份 diff；2 份结果 JSON）。
- 数字逐项核对一致：O1 3/3 + 77/77；O2 的 zoom/rect/overflow 数值与 JSON 完全一致；O3 字段与 JSON/log 完全一致。
- 边界遵守：O4 未做（`ui-realenv-t3/probe-f11-ui-real-engines.mjs:398,420` 仍为 `.inline-approval-card`，未重跑，无 F11 新产物）；任务卡「不修改产品源码、旧证据、STATE.json、不自动提交」全部成立。
- 非阻塞文档缺口：REPORT「改动文件清单」与结论句未列已跟踪文档 `UI-REFACTOR-FOLLOWUPS.md`（+14 行，实际存在且内容准确）。

## 5. 时间戳与隔离边界

- 新证据时间 `2026-12-15T14:01:19Z`（F8/F9）与 `14:02:03Z`（F13）即 +0800 22:01/22:02，晚于探针副本 mtime `22:00:57`（diff 头）；两探针按序衔接（F8/F9 实际耗时约 40s 量级，与时间差一致，且各自独立临时目录/PID/端口）。
- 旧证据目录（`ui-realenv-t3`、`review-realenv-t3`）零修改、零新增；`STATE.json` 未动；`.scratch` 既有草稿忽略。
- 隔离：F8/F9 经 `startWave2Daemon`（`tests/e2e-wave2/harness/wave2-client.mjs:250` `mkdtemp` + `AGENT_DELEGATE_STATE_DIR`）与一次性临时 Git 仓库；F13 以隔离 `AGENT_DELEGATE_STATE_DIR` 启动隔离 Tauri exe，仅 Esc 取消文件夹对话框零选择零写入；未触碰用户业务仓库与默认 `~/.agent-delegate`。
- 局限：O1 的变异/交付/套件日志无内嵌时间戳，先后顺序由报告、`.bak` 备份与 `dist` 产物（line 99 命中新断言、隔离门在位）交叉佐证。

## 6. 新观察（原生文件夹选择器取消提示）评估

- 现象：`f13-02b` 显示按 Esc 取消原生对话框后，首次引导页出现「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」并展开粘贴输入。
- 根因与源码一致（均为 HEAD 既有、本批零改动）：`packages/desktop/src-tauri/src/commands.rs:27-43` 取消时回调 `folder=None` → 发送 `None` → `Ok(rx.recv().await.flatten())` 即 `Ok(None)`；`packages/web/src/client/lib/desktop-bridge.ts:102-112` 把「非 Tauri」与「返回空」都归一 `null`；`packages/web/src/client/components/firstrun/FirstRunView.tsx:76-85` 对 `null` 一律显示该提示并打开粘贴输入。
- 披露评估：REPORT §三「新观察（不阻塞 O1–O3）」与 FOLLOWUPS 轨道 4 节均已披露，给出准确根因与 O5 建议，截图直接呈现，未隐藏。属既有产品交互缺陷（用户主动取消被误报为环境不支持），不污染 O1–O3 验收（O3 仅要求关框干净、补拍非空白）。判定：**披露诚实充分，不阻塞本批**；建议单列 O5，并建议按真实产品优先级尽早处理（文案误导用户在 Tauri 环境仍无法使用选择器）。

## 7. 非阻塞观察（P2，不阻止通过）

1. REPORT 文件清单遗漏已跟踪文档 `UI-REFACTOR-FOLLOWUPS.md`（+14 行），建议补列。
2. O1 日志无内嵌命令与时间戳，建议后续证据日志自带命令行与时间。
3. F13 复用 `.scratch/tauri-t3-target/debug/agent-delegate-desktop.exe`（本批未重建）；本批 desktop/Rust/daemon 源码零改动可接受，但证据自足性依赖该 scratch 二进制存在。
4. F9 200% 执行屏卡片 `top:-60`（纵向滚动位置，卡片顶部在视口外，三按钮完整可见）与轨道 3 一致、非本批引入；报告已如实披露。
5. F13 原生对话框默认落在用户上次路径（`D:\project\circus`，与轨道 3 相同），截屏含本地目录名；探针仅 Esc 取消、零选择零写入。

## 8. 未测项、剩余风险与建议复跑命令

- 本端未执行任何构建/测试/探针（环境无命令执行工具）；O1 以静态源码 + dist 产物 + 日志三者互证，O2/O3 以探针源码对照、JSON/日志与截图直读核验。
- 建议父会话（或后续独立复跑）执行：
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/daemon run build`
  - `node --disable-warning=ExperimentalWarning --test packages/daemon/dist/drivers/claude-code/claude-code-auth-probe.track3.test.js`
  - `node --disable-warning=ExperimentalWarning --test packages/daemon/dist/drivers/claude-code/*.test.js`（预期 77/77）
  - 若需复跑探针：先将新副本 `out` 重定向至新目录再运行，避免覆盖 `ui-obs-t4` 已登记证据。
- 剩余风险：系统级 IME/200% 缩放/Tauri 对话框依赖真实 Windows 桌面会话，仅在开发端机器复跑一次通过；本批未重跑 daemon 全量 880 项（唯一代码改动为测试且已跑 claude-code 全 77 项，产品源码零改动）。
