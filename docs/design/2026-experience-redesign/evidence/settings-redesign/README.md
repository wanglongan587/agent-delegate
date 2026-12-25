# 设置页重设计 · 真机 E2E 证据（2026-12-25）

全部证据由真实 Tauri 桌面进程（`agent-delegate-desktop.exe`，debug 构建，WebView2 159 / Chromium 159，
1440×900，dpr 1）经 CDP 采集：真实鼠标点击、真实键盘事件、`Page.captureScreenshot` 截图与实时 DOM
`getComputedStyle` 断言。计划与断言表见 [`../../SETTINGS-REDESIGN-PLAN.md`](../../SETTINGS-REDESIGN-PLAN.md)。

| 目录 | 内容 |
| --- | --- |
| `baseline/` | 改动前的真实界面截图（引擎 / 角色工坊 / 通用）与 CDP 度量报告 `report-current.json`，对应计划 §1 的 P-01..P-18 |
| `latest/light/` `latest/dark/` | 最终轮：两套主题的整页 + 首屏截图、`report-*.json`（度量）、`plan-results-*.json`（逐条断言结果） |
| `quota-blocked-run/light/` | 引擎处于「额度耗尽」数据态时的同版本运行（覆盖红色状态胶囊、额度进度条 + 说谎读数说明、告警框按钮、角色页引擎不可用横幅、粘性动作条不重叠） |

断言汇总：

- `latest/light`：31 / 31 通过；`latest/dark`：29 / 29 通过（暗色多 D6，少 D5/D7/D7b）。
- `quota-blocked-run/light`：31 / 31 通过。
- 所有运行：`consoleErrors = 0`、`exceptions = 0`、`Esc` 返回 `workspaces`。

复跑：

```bash
node scripts/desktop-e2e/run-desktop-e2e.mjs --theme both --out <证据目录>
```

（脚本会重建 web + Tauri debug 二进制，使用隔离 `AGENT_DELEGATE_STATE_DIR` / `WEBVIEW2_USER_DATA_FOLDER`
启动真实桌面进程，默认按 `scripts/desktop-e2e/settings-plan.json` 断言。）
