# UI 重构三批验收 · 剩余事项清单（C 批 complete 后）

来源：C 批第二轮独立审核（2026-12-15，修订 63，ACCEPT C）。三批协议已 complete，本清单不属于原批次队列；后续处理另行立项，沿用证据/门禁惯例。逐项含证据、归属与建议处理方式。**记录不修**，除用户明确启动。

## 轨道 1 · 小型打磨（建议合并为一个 polish 小批，4 项小改 + 1 项补测）

> **状态：已完成并通过独立审核（2026-12-15）**。实施见 [TRACK1-POLISH-TASK.md](TRACK1-POLISH-TASK.md) 与 [ui-polish-t1 报告](../evidence/ui-polish-t1/REPORT.md)；Codex 复核见 [REVIEW.md 轨道 1 节](../execution/REVIEW.md) 与 [review-polish-t1 证据](../evidence/review-polish-t1/)。F1–F5 全部关闭，用户已于 2026-12-15 放行（见 REVIEW.md 放行记录），待用户提交。

| # | 事项 | 证据 | 归属区域 | 建议处理 |
| --- | --- | --- | --- | --- |
| F1 | Diff 统计三处出现，页签原始总量与工具栏「排除被拒」口径并排易误读 | [ui-3 REPORT §5.1](../evidence/ui-3/REPORT.md) | 2C-1a RightWorkbench 页签 | 页签随决定口径或加 tooltip；补口径断言 |
| F2 | 子任务作用域下右栏页签标题仍为「全部更改 (+N -M)」总量口径 | [review-b-r46 观察4](../evidence/review-b-r46/) | RightWorkbench 页签 | 标题随作用域命名（与 F1 同批处理） |
| F3 | 409 时 toast 暂时遮挡面板内持久告警 | [ui-3 REPORT §5.3](../evidence/ui-3/REPORT.md)、截图 12 | toast 堆叠 | 堆叠避让告警区；补 409 场景截图 |
| F4 | 1024 暗色面包屑末尾图标与统计徽标相邻较紧 | [r2-dark-1024.png](../evidence/ui-3/r2-dark-1024.png) | StageHeader/中央顶栏 | 间距或截断策略；有 title 全称，非可达性问题 |
| F5 | 1024px 手动拖拽分隔线至极限（max-width 680px）后内联 style.width 覆盖场景未测 | [1B-2 R4 未测项3](../evidence/ui-1b-2/REPORT.md) | RightWorkbench 拖拽 | 补一条浏览器探针：拖拽极限后控件仍可达、无溢出 |

## 轨道 2 · 设计取舍（需用户拍板后再动，勿自行决定）

> **状态：已完成并通过独立审核，用户已放行（2026-12-15）**。用户已拍板 F6（次级描边停止按钮）与 F7（仅加强亮色 Diff 局部三级分层 `#ECEEF2` / `#F3F4F6` / `#FAFAFB`）。实施见 [TRACK2-DESIGN-TASK.md](TRACK2-DESIGN-TASK.md) 与 [ui-design-t2 报告](../evidence/ui-design-t2/REPORT.md)；Codex 复核见 [REVIEW.md 轨道 2 节](../execution/REVIEW.md) 与 [review-design-t2 证据](../evidence/review-design-t2/)。F6–F7 全部关闭，用户放行并授权 Codex 代为提交（产品 `acc476c`，见 REVIEW.md 放行记录）。

| # | 事项 | 证据 | 取舍点 |
| --- | --- | --- | --- |
| F6 | 执行屏权限主按钮与停止按钮双实心焦点，分居两决策区 | [ui-3 REPORT §5.2](../evidence/ui-3/REPORT.md) | 契约「每决策区最多一个强调按钮」已满足；是否弱化停止按钮为次级样式属视觉方向决策 |
| F7 | 亮色文件/hunk 头条与代码区亮度差约 2–3%，靠细线分层 | [ui-3 REPORT §5.4](../evidence/ui-3/REPORT.md) | 契约允许同色表面；加强分层会改变 A 批已确认的 R3 方向，需用户确认 |

## 轨道 3 · 实机/真实环境补验（审核协议禁止或本机不可覆盖）

> **状态：已完成并通过独立审核，用户已放行（2026-12-15）**。本机全部实机补验完成并修复 2 项真实环境缺陷（T3-1 Claude Code Windows OAuth 探测、T3-2 Tauri 原生文件夹对话框父窗口归属）；Codex 独立复核见 [REVIEW.md 轨道 3 节](../execution/REVIEW.md) 与 [review-realenv-t3 证据](../evidence/review-realenv-t3/)，用户已放行，待用户提交。实施与证据见 [TRACK3-REALENV-TASK.md](TRACK3-REALENV-TASK.md) 与 [ui-realenv-t3 报告](../evidence/ui-realenv-t3/REPORT.md)。F8、F9、F11（`claude-code` + `codex` 全闭环，`opencode` 本机 0 凭据标 `SKIP_NO_CREDENTIALS`）、F12（独立沙盒仓库全流程真实写入）、F13（隔离 Tauri WebView2 桌面壳）全部实机通过；F10 已交付 [f10-macos-checklist.md](../evidence/ui-realenv-t3/f10-macos-checklist.md)（待 Mac 设备实机补录）。

| # | 事项 | 现状 | 建议处理 |
| --- | --- | --- | --- |
| F8 | 系统输入法候选窗（Windows 原生微软拼音） | CDP 组字已验证逻辑，系统候选窗未实测 | **本机可做**：真实浏览器 + 系统 IME 走「组字不发送/候选选择」路径，留截图与轨迹 |
| F9 | 浏览器原生 200% 缩放 | CSS 视口等效已测（720×450） | **本机可做**：真实 Ctrl+Plus 至 200% 复测四屏溢出/焦点/可达 |
| F10 | macOS ⌘ 实键 | platform.ts 已按平台映射，未实机 | 需 Mac 设备；给出按键清单（⌘K/B/\/N/1..4/Enter/Esc）由用户实机走查或远程协助 |
| F11 | 真实外部引擎端到端 | fake CLI + 路由模拟已覆盖协议面 | 真实 CLI（claude-code/codex）+ 隔离演示仓库冒烟：发送→排队→插话/abort_resume→停止→审批；需引擎凭据，用户授权后执行 |
| F12 | 用户仓库真实合入/放弃/快照恢复 | 审核禁止；一次性仓库真实块回滚已验证 | 属产品真实使用路径：用户指定演示仓库明确授权后做首用冒烟，或留作用户验收清单 |
| F13 | Tauri 桌面壳 | 未测 | 视产品计划；若启用需单独批次覆盖壳内 WebView 快捷键/文件对话框 |

## 处理约定

- 轨道 1 若启动：按原惯例开小型 polish 批（任务卡 + 证据目录 + 先红后绿回归 + Codex 复核），不复用已 complete 的三批队列，不重 init。
- 轨道 2 未获用户决定前不动代码。
- 轨道 3 的 F11/F12 涉及真实引擎与真实仓库写入，必须先获用户明确授权与目标仓库指定；其余不触碰用户仓库。
- 本清单与三批证据（docs/design/evidence/）共同构成交接输入；历史轮次不删除。