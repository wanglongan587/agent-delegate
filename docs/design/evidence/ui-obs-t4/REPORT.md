# UI 重构后续 · 轨道 4 观察修复微批交付报告（O1–O3）

**结论**：轨道 3 审核的 3 项非阻塞观察 O1（T3-1 隔离守卫测试恒真）、O2（F9 探针幻影选择器）、O3（F13 探针编码脆弱 + 截屏伪影）已全部完成。**产品代码零改动**：仅改 1 个测试文件，其余全部为探针/脚本副本与实机复跑证据。O4 未在本批范围。

- 任务卡：[TRACK4-OBS-TASK.md](../../closeout/TRACK4-OBS-TASK.md)
- 来源：[REVIEW.md 轨道 3 审核 · 非阻塞观察 1–3](../../execution/REVIEW.md)
- 独立复核：[review-obs-t4/REPORT.md](../review-obs-t4/REPORT.md)（`PASS OBS-T4`，只读核验）、[REVIEW.md 轨道 4 审核节](../../execution/REVIEW.md)
- 基线：HEAD `cf85791`（`feat/ui-refactor`）
- 流程纪律：未修改 `docs/design/execution/STATE.json`（保持修订 65 `complete` 冻结）；未修改、未覆盖 `ui-realenv-t3` / `review-realenv-t3` 任何已登记证据；未自动提交。

---

## 一、逐项改动与验证

### O1 · T3-1 隔离守卫测试恒真 → 换可证伪 stub + 对照断言 + 变异实证

- **改前**：`packages/daemon/src/drivers/claude-code/claude-code-auth-probe.track3.test.ts` 测试 3 用 `process.execPath` 做 `binary`，`node auth status` 必然失败；即使移除 `probeClaudeAuth` 的 `isHostHome &&` 隔离门，测试仍绿（恒真）。见轨道 3 审核证据 `review-realenv-t3/t31-isolation-mutation-demo.mjs`。
- **改后**（仅测试文件）：
  - 新增 `writeAuthStatusStub(tmpDir, name, payload)` 辅助函数（Windows 生成 `.cmd`，POSIX 生成可执行 shell 包装），生成对 `auth status` 返回调用方指定 JSON 的 stub。
  - 测试 3 的 `binary` 换成返回 `{"loggedIn":true,"authMethod":"oauth_token"}` 的 stub；并新增**对照断言**：同一 stub + 同一空 `CLAUDE_CONFIG_DIR` 在真实 `os.homedir()` 下必须返回 `authenticated / cli:oauth_token`，证明 stub 本身有效（避免 stub 坏掉时断言退化为恒真）。
  - 随后在合成隔离 `syntheticHome` 下断言 `unauthenticated`——唯一能压住 host-login stub 的就是 `isHostHome` 隔离门。
- **文件**：`packages/daemon/src/drivers/claude-code/claude-code-auth-probe.track3.test.ts`（产品 `claude-code-driver.ts` 零改动，`git diff` 为空）。
- **验证记录**：
  - 交付版构建：`node scripts/run-pnpm-command.mjs --filter @agent-delegate/daemon run build` → **exit 0**。
  - 交付版定向测试：`node --disable-warning=ExperimentalWarning --test packages/daemon/dist/drivers/claude-code/claude-code-auth-probe.track3.test.js` → **3/3 pass，0 fail**（`o1-delivered-green.log`）。
  - claude-code 驱动全部测试：`packages/daemon/dist/drivers/claude-code/*.test.js` → **77/77 pass，0 fail，0 cancelled，0 skipped**（`o1-claude-code-suite.log`）。
  - **变异实证（先红后绿）**：临时在 `claude-code-driver.ts` 移除 `isHostHome &&`（备份于 `.scratch`，测试后按备份恢复并以 `grep` 确认恢复），重新构建后同一测试 **失败于测试 3**：`actual 'authenticated'` vs `expected 'unauthenticated'`，exit 1（`o1-mutation-red.log`）；恢复隔离门重建后复跑 3/3 绿。

### O2 · F9 探针幻影选择器 → `.perm-surface` + 重跑 F8/F9

- **改前**：`probe-f8-f9.mjs` 执行屏断言用源码不存在的 `.inline-approval-card`（`packages/web/src` 0 命中，实际类名 `.perm-surface`，见 `CenterEditorialStream.tsx:2682`），旧 `f8-f9-result.json` 恒报 `exists:false`，与截图实证矛盾。
- **改后**：本批证据目录内修正版探针副本 `probe-f8-f9.mjs`（仅有 4 处差：注释路径、输出目录、两条选择器，见 `o2-probe.diff`）：
  - `.inline-approval-card` → `.perm-surface`
  - `.inline-approval-card .ui-btn--primary` → `.perm-surface .ui-btn--primary`
  - 输出目录指向 `docs/design/evidence/ui-obs-t4/`；旧 `ui-realenv-t3` 探针与 JSON 原样未动。
- **实机复跑**：`node docs/design/evidence/ui-obs-t4/probe-f8-f9.mjs`（有头 Chromium + Win32 `SendInput` 原生微软拼音 + 真实 `Ctrl+=` 200% 缩放 + 隔离 Wave2 daemon；无 mock 消息发送）→ **exit 0，`errors: []`，`findings: []`**（`o2-f8f9-run.log`、`f8-f9-result.json`）。
  - **F9 缩放指标**：base `dpr 1 / 1424×805` → 5 档 `110→125→150→175→200`，终态 `dpr 2 / zoomPct 200 / 712×402`，`Ctrl+0` 复位 `100`。
  - **执行屏定量与视觉一致**：`.perm-surface` → `exists:true, visible:true, inViewportX:true`，rect `{left:21, top:-60, right:686, bottom:246, width:664, height:307}`；`.perm-surface .ui-btn--primary` → `exists:true, visible:true, inViewportX:true`，rect `{left:490, top:206, right:577, bottom:234, width:87, height:28}`；`clippedRight/clippedLeft/clippedBottom` 全 false。
  - **四屏横向溢出**：`emptyDark / executionDark / reviewDark / reviewLight / settingsDark` 的 `rootOverflowX / bodyOverflowX / appShellOverflowX` 全为 **0**；审阅关闭与设置 `Esc` 均返回会话流（`reviewCloseReturnedToStream:true`、`settingsEscReturnedToStream:true`）。
  - **截图目视核验**（`f9-02-execution-approval-dark-zoom200.png`）：暗色 200% 权限卡三按钮「拒绝 / 仅允许本次 / 本会话允许」完整在画面内、主按钮高亮唯一、无横向溢出/重叠。**如实补充**：画面处于纵向滚动位置，卡片 rect `top:-60`，卡片最顶部（标题行/上内边距）滚出视口上方、可见部分自「请求方」起；主决策按钮完全在视口内。此现象与轨道 3 旧截图一致，非本批引入。
  - **F8 同时复跑保持**：原生微软拼音候选窗 `candidateTriggered:true`（HKL `0x08040804`，`openStatus:1, conversionMode:1025`）；Case A `nihao`→`你好` POST=0；Case B 组字中 Enter 仅上屏 `ceshi` POST=0（`keyCode 229 / isComposing` 轨迹真实）；Case C 首 Esc 仅取消组字、命令面板保持打开，次 Esc 才关闭；Case D 非组字 Enter 恰 1 次 POST，内容 `你好ceshi`。

### O3 · F13 探针编码脆弱 + 截屏伪影 → PS 脚本自带 UTF-8 + 关框后重拍

- **改前**：本机 PowerShell 5.1 默认输出 gb2312，探针按 UTF-8 解码导致中文窗口标题往返损坏（轨道 3 审核副本需手动在 PS 脚本插入 UTF-8 行才跑通）；`f13-02` 模态对话框截图中主窗口 WebView2 表面呈空白（DWM 模态时刻伪影，UIA 能操作 WebView 内按钮证明内容已加载）。
- **改后**（本批证据目录内副本，旧 `ui-realenv-t3` 脚本与证据未动）：
  - `win32-input.ps1` 与 `tauri-uia.ps1`：在 `param(...)` 块之后、任何其他语句之前显式设置 `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`（`o3-win32-input.diff`、`o3-tauri-uia.diff`）。
  - `probe-f13-tauri-desktop.mjs`：`Esc` 关闭原生对话框并确认 `dialogClosedCleanly` 后，重新聚焦主窗口等待 450ms 补拍 `f13-02b-tauri-after-dialog-close.png`；结果 JSON 的 `nativeFolderDialog` 新增 `dialogMainWindowRecapture` 与 `dialogCaptureArtifactNote`（`o3-probe.diff`）。
- **实机复跑**：`node docs/design/evidence/ui-obs-t4/probe-f13-tauri-desktop.mjs`（隔离 `AGENT_DELEGATE_STATE_DIR` + 隔离 Cargo target 最新 exe；未附加任何编码环境变量）→ **exit 0，`errors: []`**（`o3-f13-run.log`、`f13-tauri-desktop-result.json`）。
  - 编码自足：`UIA invoke 选择项目文件夹: {"ok":true,"invoked":"选择项目文件夹"}`、`dialogTitle:"选择文件夹"` 中文往返正确。
  - 原生对话框：`uiaInvokeOk:true, dialogOpened:true, dialogClassName:#32770, dialogTitle:选择文件夹, dialogClosedCleanly:true`。
  - 补拍：`dialogMainWindowRecapture:"f13-02b-tauri-after-dialog-close.png"`；目视核验 `f13-02b` 主窗口完整渲染引导页（「把一个项目交给你的 AI 团队」、三项特性、主按钮「选择项目文件夹」、三个链接、路径输入框、导入按钮），**非空白**；`f13-02` 仍如记录所示为主窗口空白 + 原生对话框模态置顶（DWM 伪影如实保留并在 JSON/报告披露）。
  - 其余 F13 行为保持：隔离 daemon health 200；`Ctrl+K`/`Ctrl+B` 截图生成；shutdown HTTP 200、daemon/desktop 清理后均无存活进程。

---

## 二、改动文件清单

| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `packages/daemon/src/drivers/claude-code/claude-code-auth-probe.track3.test.ts` | 测试（唯一代码改动） | O1：stub helper + 测试 3 换 host-login stub + host 对照断言 |
| `docs/design/closeout/TRACK4-OBS-TASK.md` | 文档 | 本批任务卡 |
| `docs/design/closeout/UI-REFACTOR-FOLLOWUPS.md` | 文档（+14 行） | 新增「轨道 4 · 观察修复微批（O1–O3）」状态、逐项结果与新观察记录 |
| `docs/design/evidence/ui-obs-t4/probe-f8-f9.mjs` | 探针副本 | O2：选择器改 `.perm-surface`，输出指向本批目录 |
| `docs/design/evidence/ui-obs-t4/probe-f13-tauri-desktop.mjs` | 探针副本 | O3：关框后补拍 + 结果字段 |
| `docs/design/evidence/ui-obs-t4/win32-input.ps1` / `tauri-uia.ps1` | 脚本副本 | O3：param 后设置 `[Console]::OutputEncoding = UTF8` |
| `docs/design/evidence/ui-obs-t4/f8-f9-result.json` + `f8-*.png` / `f9-*.png` | 新证据 | O2 重跑输出（F8 3 帧 + F9 5 帧） |
| `docs/design/evidence/ui-obs-t4/f13-tauri-desktop-result.json` + `f13-*.png` | 新证据 | O3 重跑输出（含新增 `f13-02b`） |
| `docs/design/evidence/ui-obs-t4/o1-*.log` / `o1-test-after.txt` | 新证据 | O1 变异红/交付绿/套件日志 |
| `docs/design/evidence/ui-obs-t4/o2-probe.diff` / `o3-*.diff` | 新证据 | 相对旧探针的精确差分 |
| `docs/design/evidence/ui-obs-t4/o2-f8f9-run.log` / `o3-f13-run.log` | 新证据 | 复跑 stdout 日志 |

> 说明：`docs/design/evidence/ui-realenv-t3/` 与 `docs/design/evidence/review-realenv-t3/` 下所有文件均未改动；`docs/design/execution/STATE.json` 未改动；`packages/web`、`packages/desktop`、`packages/shared` 及产品 `claude-code-driver.ts` 零改动。

---

## 三、未测项、边界与新观察

- **O4 未做**：F11 首跑 step4 痕迹说明不在本批范围。顺带记录：`ui-realenv-t3/probe-f11-ui-real-engines.mjs`（第 398、420 行）也存在 `.inline-approval-card` 幻影选择器（与 O2 同源），本批未改未重跑；这很可能是首跑 step4 `permCardAppeared:false` 的原因之一，与「规划频道 vs strict 直连频道」差异一起留待 O4 核实。
- **新观察（不阻塞 O1–O3）**：`f13-02b` 显示按 Esc 取消原生文件夹对话框后，首次引导页出现提示「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」并展开粘贴路径输入。根因：Rust `pick_local_folder` 对「用户取消」返回 `Ok(None)`，`desktop-bridge.ts` 的 `pickLocalFolder()` 把它与「非 Tauri 环境无选择器」都归一为 `null`，`FirstRunView.handlePickFolder()` 对 `null` 一律显示上述降级提示。属既有产品交互缺陷（本批不改产品逻辑），建议作为后续观察项（O5）另行立项。
- **未测项**：未重跑 daemon 全量 880 项（唯一代码改动是测试文件且已跑 claude-code 全 77 项 0 失败；产品源码零改动）；未重跑 F11 真实引擎（O4 范围）、未重跑 macOS F10（无 Mac 设备）、未动 opencode 凭据。
- **隔离边界**：F8/F9 使用隔离 Wave2 daemon + 一次性临时 Git 仓库；F13 使用隔离 `AGENT_DELEGATE_STATE_DIR` + 隔离 exe 且仅 Esc 取消文件夹对话框零选择零写入；未触碰用户真实仓库、默认 `~/.agent-delegate` 状态与 `.scratch` 之外的既有产物。

---

GATE: PASS
PROOF: o1-delivered-green.log
PROOF: o1-mutation-red.log
PROOF: o1-claude-code-suite.log
PROOF: o1-test-after.txt
PROOF: o2-probe.diff
PROOF: o2-f8f9-run.log
PROOF: f8-f9-result.json
PROOF: f8-01-ime-candidate-window.png
PROOF: f8-02-after-ime-enter-no-send.png
PROOF: f8-03-cmd-palette-ime-candidate.png
PROOF: f9-01-empty-dark-zoom200.png
PROOF: f9-02-execution-approval-dark-zoom200.png
PROOF: f9-03-review-diff-dark-zoom200.png
PROOF: f9-04-review-diff-light-zoom200.png
PROOF: f9-05-settings-dark-zoom200.png
PROOF: o3-probe.diff
PROOF: o3-win32-input.diff
PROOF: o3-tauri-uia.diff
PROOF: o3-f13-run.log
PROOF: f13-tauri-desktop-result.json
PROOF: f13-01-tauri-firstrun.png
PROOF: f13-02-tauri-native-folder-dialog.png
PROOF: f13-02b-tauri-after-dialog-close.png
PROOF: f13-03-tauri-workbench-main.png
PROOF: f13-04-tauri-ctrl-k-palette.png
PROOF: f13-05-tauri-ctrl-b-collapsed.png
