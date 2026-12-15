# 轨道 3 实机补验批(F8–F13)· Codex 独立审核证据报告

日期:2026-12-15 · 基线 HEAD `a6b7954`(feat/ui-refactor,轨道 2 收尾提交之上)· 审核角色:MASTER-PLAN Codex 端,队列外小批惯例(沿轨道 1/2,不操作 ui-flow 状态机)。

## 1. 范围与指纹

- `git status --porcelain -uall` 排除 .scratch/证据后恰为:2 处产品修复(claude-code-driver.ts +78/-15 行内、commands.rs +20/-14 行内)、FOLLOWUPS 状态行、任务卡、2 个新增测试。STATE.json、检查脚本、既有测试零改动;`git diff --check` 通过;新测试无 `.only`/`.skip`/todo。
- 证据时间线自洽:commands.rs 16:32:18 修改 → 隔离 target 增量构建 exe 16:33:31 → F13 探针 16:33:32 启动;f11 claude 冒烟(16:06)晚于驱动修复(15:47);预修复三引擎冒烟 JSON(15:41,UTF-16)诚实记录 claude-code 误判 unauthenticated。开发端证据在本审核期间零触碰(mtime 复核)。
- REPORT.md 33 条 PROOF 文件全部存在(实拍 PNG 25 张,报告文字「24 张」为笔误,不影响实质)。

## 2. 独立复跑(全部本端执行)

| 项 | 结果 |
| --- | --- |
| daemon build | exit 0 |
| claude-code-driver + track3 定向测试 | 2 套 37/37,0 失败 |
| daemon 全量 | 154 套 880 项:877 过、0 失败、2 跳过(POSIX-only:mkfifo/symlink、gh PATH)、1 取消(m2-scan-bypass 180s 套件超时,并行负载所致) |
| m2-scan-bypass 单独复跑 | exit 0,1/1,127.6s —— 排除回归 |
| desktop node 测试 | 2 套 5/5(含 T3-2 守卫) |
| cargo test(复用 .scratch/tauri-t3-target) | 13 passed / 0 failed |
| web typecheck | exit 0 |
| web 全量 | 77 套 322/322,0 失败 0 跳过 0 todo |

汇总:[rerun-summary.json](rerun-summary.json)。原始日志存 `.scratch/review-realenv-t3/`(daemon-build/daemon-claude-tests/daemon-full-tests/m2-scan-bypass-isolated/desktop-node-tests/web-typecheck/web-tests/f8f9-rerun/f12-rerun/f13-rerun3)。

## 3. 先红后绿与变异验证(.scratch 副本,零工作树改动)

- **T3-1 红**:副本中把驱动回退至 HEAD 后编译新测试,恰报 TS2353 ×4(`checkCliAuthStatus`/`binary` 不在 HEAD deps 类型),与开发报告一致。[t31-red-build.log](t31-red-build.log)
- **T3-1 绿**:恢复交付版驱动,3/3 通过。
- **T3-1 变异**:移除 `isHostHome` 隔离门后 3/3 仍全绿 —— 测试 3 用 `process.execPath`(对 `auth status` 必失败)做 binary,恒真。泄漏场景实证:[t31-isolation-mutation-demo.mjs](t31-isolation-mutation-demo.mjs) 以 loggedIn:true stub + 合成 home 运行,无门变异 → `authenticated`(泄漏),交付版 → `unauthenticated`(正确)。[结果](t31-isolation-mutation-result.txt)。产品行为正确,守卫测试待加强(见 REVIEW.md 观察 1)。
- **T3-2 红**:守卫测试对 HEAD commands.rs 运行,恰失败于「must receive calling tauri::WebviewWindow」。[t32-red-result.txt](t32-red-result.txt)。交付版绿(5/5 套件内)。静态守卫 + F13 实机行为双重覆盖。

## 4. 实机独立复跑(探针副本,输出重定向至本目录,不覆盖开发端证据)

- **F8/F9**([probe-f8-f9.mjs](probe-f8-f9.mjs),exit 0,errors 0):真实微软拼音候选窗(HKL 0x08040804,conversionMode 1025);8A `nihao`→`你好` POST=0;8B 组字中 Enter 上屏 `ceshi` POST=0(keyCode 229/isComposing 轨迹真实);8C 首 Esc 仅取消组字、次 Esc 才关命令面板;8D 非组字 Enter 恰 1 次 POST。F9 真实 Ctrl+= 五档 110→200(dpr 2,712×402),四屏 root/body/appShell 溢出均 0,审阅关闭返回对话流、设置 Esc 返回,Ctrl+0 复位 100。与开发端逐值一致。[结果](f8-f9-result.json)
- **F12**([probe-f12-real-git-writes.mjs](probe-f12-real-git-writes.mjs),exit 0,errors 0,零路由 mock):S1 块还原+字节级撤销;S2 16 槽位触发 15-Slot LRU 归档→五字段确认对话框初始焦点 `btn-snapshot-restore-cancel`、取消零写入、确认恢复逐字节吻合;S3 真实合入 main HEAD 前进、2-parent merge commit、计划 merged;S4 取消保持 ready_to_merge、确认放弃 HEAD 不变、文件不存在、cancelled。与开发端逐项一致。[结果](f12-real-git-writes-result.json)
- **F13**([probe-f13-tauri-desktop.mjs](probe-f13-tauri-desktop.mjs),exit 0,errors 0):隔离 Tauri 自动拉起隔离 daemon(health 200),UIA 点击「选择项目文件夹」→ 原生 #32770「选择文件夹」模态置顶、Esc 干净关闭,Ctrl+K/Ctrl+B 捕获,退出后 daemon/桌面进程全回收。[结果](f13-tauri-desktop-result.json)
- **F11(T3-1 实机)**:`node scripts/real-cli-smoke.mjs --adapter claude-code --timeout-ms 90000 --json` 复跑 exit 0,**5/5 PASS,authStatus authenticated**(v2.1.337 真实 OAuth)。[结果](f11-claude-smoke-rerun.json)。双引擎完整 UI 闭环未重驱(真实模型额度),以开发端 JSON+截图核验:step1 F11_STEP1_OK、step2 B-05 弹窗逐字明示清空 1 条+取消零 abort+clearedQueueCount 1、step3 双引擎 native steer 200、step4 直连 strict 频道 perm-surface 卡+resolve 200+987654 双引擎。

## 5. 截图视觉核验(analyze_image)

- 开发端 [f8-01](../ui-realenv-t3/f8-01-ime-candidate-window.png):Win11 原生候选窗(1 你好/2 你号/…)悬浮于组字串下,会话流零消息气泡。
- 开发端与本端 f9-02:200% 下权限卡五要素完整、三按钮齐全、零溢出(本端 [f9-02](f9-02-execution-approval-dark-zoom200.png))。
- 开发端 [f11-claude-code-01](../ui-realenv-t3/f11-claude-code-01-stop-queue-confirm.png):B-05 弹窗逐字「当前会话还有 1 条待发消息正在排队。停止运行会立即中止当前任务,并清空这 1 条待发消息。」取消可见,背景真实运行态+排队行。
- 开发端 [f11-claude-code-03](../ui-realenv-t3/f11-claude-code-03-real-permission-card.png):真实 Bash 工具调用(7s·执行中)+完整审批卡,命令 987654 四处一致。
- 本端 [f13-01](f13-01-tauri-firstrun.png) 首屏完整渲染(含「选择项目文件夹」)、[f13-03](f13-03-tauri-workbench-main.png) 工作台完整;[f13-02](f13-02-tauri-native-folder-dialog.png) 对话框模态置顶完整,主窗口空白为 DWM 对 WebView2 模态时刻截屏伪影(开发端同帧同样空白,UIA 能枚举并点击 WebView 内按钮证明内容已加载)。
- 本端 [f12-03](f12-03-merge-receipt-dialog.png):合入确认五字段齐全、布局无破损;初始焦点归属以 C 批 focus-dialogs 探针与 F12 JSON 为准(静态截图不可证焦点)。

## 6. 审核过程事故与披露

1. 本端一次探查命令误将 `scripts/run-tests.mjs` 当模块 require,致在仓库根执行了根 `dist/`(git 忽略)内过期 manual-test-v2 快照测试,产生大量 ENOENT 失败输出;与工作树源码无关,未污染任何登记文件(git status 复核),该输出不作为审核证据。
2. F13 副本复跑前两次失败均为审核副本环境问题:本机 PowerShell 5.1 默认输出编码 gb2312,探针按 UTF-8 解码致中文窗口标题往返损坏(SAFETY_ABORT);首次修复又把 UTF-8 设置行置于 param 块之前破坏解析。最终仅在审核副本的两个 PS 脚本 param 块后插入 `[Console]::OutputEncoding = UTF8` 一行,第三次复跑通过。开发端脚本与证据未动。建议探针自带编码设置(见 REVIEW.md 观察 4)。
3. daemon 全量首跑 m2-scan-bypass 在并行负载下超 180s 套件时限被取消;单独复跑 127.6s 通过,判定负载所致,非回归。

## 7. 边界核验

- F12 沙盒仓库、F13 隔离 stateDir 均在系统 Temp;F13 文件夹对话框默认路径虽指向用户目录,但探针仅 Esc 取消、零选择零写入;F11 演示仓库为一次性临时仓库。用户业务仓库与默认 `~/.agent-delegate` 零触碰。
- STATE.json 冻结未动,未重 init,未自动提交。审核仅写 REVIEW.md 与本证据目录。