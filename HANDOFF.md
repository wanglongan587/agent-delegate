# HANDOFF — 换账号/换额度后从断点继续

> 本文件让一个**全新账号 / 全新 VM** 仅凭 GitHub 仓库就能从当前断点继续推进 agent-delegate v0.1。
> 当前开发分支：`wip/wave2`（自 `wip/wave1-checkpoint@6ec59bd` 切出，Wave 2 v0.1 全部完成：**W2-M0 DONE** @ `e99e54a` [收口 `ae3e48d`]、**W2-M3 DONE** @ `07e709d` [收口 `93ec568`]、**W2-M4 DONE** @ `a622a50` [收口 `f0d237e`]、**W2-M5 DONE** @ `a920d18` [收口 `feca143`]、**W2-M6 DONE** @ `33b0fde` [本收口提交]）；历史检查点分支：`wip/wave1-checkpoint`（冻结在 `6ec59bd`，基于 `main@2536c07`）。

## 1. 原始需求（不变）
`/teamwork` 第一波 **M1 + M2（地基与驱动层）**（实际已推进到 M4）：
- 旧版 v1.0.0 Python **不保留**，直接切换为纯 pnpm Monorepo（`packages/{shared,daemon,web}`）。
- 严守 `docs/adr/0001`：**零 node-gyp / 原生依赖**，Node ≥ 22.19，内置 `node:sqlite` WAL。
- 每个里程碑必须补齐并跑通单元/集成测试（M2 起以 Fake CLI 仿真桩验收）。
- **SPEC.md / GLOSSARY.md / docs/adr/* / .gitattributes 必须保持字节不变**（F1 卫生测试会校验；tag `v1.0.0` 必须存在）。

## 2. 当前进度（内部里程碑编号 M1–M6 + E2E-Track，功能 F1–F20）
| 里程碑 | 范围 | 状态 |
|---|---|---|
| M1 | F1–F3 Monorepo/共享类型/基础设施 | ✅ DONE（39 tests） |
| E2E-Track | 276 条黑盒测试 `tests/e2e/**`，`TEST_READY.md` 已发布 | ✅ DONE |
| M2 | F4–F8 | ✅ DONE |
| M3 | F9–F12 daemon HTTP/WS 核心 + 薄 CLI | ✅ DONE（517 probes） |
| **M4** | F13–F15 沙箱 / AgentDriver 核心 / 权限代理 MCP / Fake CLI 桩 | ✅ DONE（R11 `6d70405` 5/5 PASS，154/154） |
| M5 | F16–F20 四个 CLI 驱动(claude-code/codex/opencode/pi)、Doctor+Codex 配额、daemon HTTP/WS//mcp+CLI 集成 | ✅ DONE（R2 `b459625` 5/5 PASS，453/453） |
| M6 | 跑通全部 276 E2E（Tier 1–4）+ Tier 5 对抗加固 + 独立 Victory Audit | ✅ DONE（`6b39822`，Victory Audit **CLEAN**，E2E 276/276，单测 495/495） |

#### Wave 2 进度（分支 `wip/wave2`，目标：v0.1 完整交付）
| 里程碑 | 范围 | 状态 |
|---|---|---|
| **W2-M0** | 清零 Wave 1 已知局限 L1–L3、L5、L6（L4 前提纠偏关闭） | ✅ DONE（`e99e54a`，R4 5/5 PASS，单测 **529/529**，E2E **276/276**，self-check **4/4**） |
| **W2-M3** | Roster CRUD、Skill 扫描/导入与 `SKILL.md` 管理、预置核心团队、两级 Markdown 记忆（`SPEC §5.2 M3`） | ✅ DONE（07e709d，5/5 PASS，unit 562/562，E2E 276/276，self-check 4/4） |
| **W2-M4** | 多 Agent 群聊与主持引擎（三层路由、增量消息信封、需求卡提取，`SPEC §5.2 M4`） | ✅ DONE（a622a50，R3 5/5 PASS，unit 594/594，E2E 276/276，self-check 4/4） |
| **W2-M5** | 响应式规划引擎 + 两级 Git worktree + 6 个 Planner MCP 工具（`SPEC §5.2 M5`） | ✅ DONE（a920d18，Iter 2 5/5 PASS，unit 636/636，E2E 276/276，self-check 4/4） |
| **W2-M6** | 三栏 React SPA（`packages/web`）+ Wave 2 全链路 E2E + 独立 Victory Audit 准备（`SPEC §5.2 M6`） | ✅ DONE（`33b0fde`，Iter 2 5/5 PASS，unit **674/674** [40/602/32 across 125 suites]，Wave 1 E2E **276/276**，Wave 2 E2E **5/5** [4 suites]，self-check **4/4**，0 原生二进制） |

### M4 精确断点（2026-11-28 本地，M4 **DONE** @ `6d70405`）
- 自 `56deee7` 起 14 个提交（+1 检查点提交），只改 5 个文件：`packages/daemon/src/drivers/core/{trust-guard.ts,allow-paths-verifier.ts 在 sandbox/,mcp-permission-server.ts,drivers-core.test.ts}`、`packages/daemon/src/sandbox/{allow-paths-verifier.ts,sandbox.test.ts}`。`permission-broker.ts`、`tool-categorizer.ts`、`test-harness/**`、`tests/e2e/**` 与受保护文件均未变。
- R10（`27d66a2`，四文件范围）与 R11（`6d70405`，用户授权第 5 个文件 `mcp-permission-server.ts` + `trust-guard.ts` 仅加 `export`）均 5/5 PASS：reviewer 1/2 `APPROVE`，challenger 1/2 `PASS`（44/44 Fake CLI 矩阵、11/11 F13/F14 定向、7/7 F15/M2），auditor `CLEAN` + 构建产物 parity。WSL：build 3/3、typecheck 3/3、测试 **154/154**（shared 28 / daemon 122 / web 4），0 fail/skip/cancel，0 stderr。
- R11 修复：无 `trustContext` 的 MCP 会话在进入 broker `allow_session` 缓存前，用 `findAmbiguousRawPathOperand(args.input)` 拒绝带前后空白的原始路径操作数；正常请求仍走人工审批。拒绝文案与配置会话路由逐字一致（R11a 测试钉住）。
- 已记录的既有限制（非门禁失败）：patch 删除行 `--- old` 会被 `tool-categorizer.ts:257–276` 当作额外授权目标（保守多问一次）；认证文件普通符号链接对同 UID 子进程继承源文件写权限；两次快照之间整体存在又消失的兄弟 worktree 无法归因、按保守处理；F15 harness 超时/EOF 时发布 orphan PID、可能重复发信号；R11 拒绝文案为复制的字面量（测试钉住）。按要求本次只做防御性静态挑战，未跑攻击探针。
- 编排器目录：`.agents/teamwork/sub_orch_m4_gen4/`（handoff / GATE_STATUS / DEAD_ENDS）。非 `.md` 的辅助脚本已移出快照。
- **下一步：M5（F16–F20）。**

### M4 Iter 7 历史断点（云端会话，已完成验证，仅存档）
- 实现者 `m4_r7_worker_1` 已交付：`pnpm -r test` 141/141（shared 28 / web 4 / daemon 109），M4 原始测试 3 轮 34/34、0 stderr。仅改动 4 个文件：
  `packages/daemon/src/drivers/core/{trust-guard.ts,drivers-core.test.ts}`、`packages/daemon/src/sandbox/{allow-paths-verifier.ts,sandbox.test.ts}`。
- 验证波：`m4_r7_auditor_1` = **CLEAN**；`m4_r7_challenger_1` 因额度中断；`m4_r7_reviewer_1/2`、`m4_r7_challenger_2` 未写出结论。
- 之前 F15（Fake CLI）与 PermissionBroker 已多轮 clean；剩余边界只在 `trust-guard.ts` 与 `allow-paths-verifier.ts`。
- 子编排器 `sub_orch_m4_2_gen3`（已用 15/20 次 dispatch）；项目编排器目录 `teamwork_preview_orchestrator_m1_m2_4`。
- **建议**：代码未变，沿用 auditor CLEAN；重跑 reviewer×2 + challenger×1~2 即可关闭 M4 → 在 `PROJECT.md` 里程碑表把 M4 标 DONE → 进入 M5。

### M5 收口（2026-11-28，M5 **DONE** @ `b459625`）
- 门禁 5/5 PASS：reviewer_1 `APPROVE`（断言计数逐文件不变、聚焦 118/118）、reviewer_2b `APPROVE`（453/453、四个阻塞全闭、保真双形式验证）、challenger_1b `PASS`（自有探针关闭两个 R1 FAIL 依据，保留负对照）、challenger_2 `PASS`（R1 86/86 + R2 探测语义 8/8 含确定性 TOCTOU）、auditor_1b `CLEAN`/parity PASS（否决解除，六项发现全闭，`cli.test.ts` blob 每个提交都一致）。
- WSL（`adbuilder`，隔离 HOME/TMPDIR、4 个 fake bin、flock）：build 3/3、typecheck 3/3、**453/453**（shared 28 / daemon 421 / web 4），0 fail/cancel/skip/todo。基线 154 → 453（+299）。
- 自 `7a99b74` 共 **50 个提交、74 个文件 +19892/−5**。`packages/shared`、`packages/web`、`tests/e2e`、SPEC/GLOSSARY/docs/adr/.gitattributes、lockfile、根 package.json 及全部冻结 daemon 树（supervisor/db/sandbox/drivers-core/security/bus/config/test-harness）**零行差异**；tag `v1.0.0`=`dbe6bcb`。
- 验证发现并修复的 6 个真实缺陷：systemd 单元名撞名（固定 runId + 未固定后端）、spawn 窗口内 abort 丢失（缓存 no-op `abortPromise` + 泄漏子进程）、启动失败错误保真掩盖、保真门槛过宽破坏精确消息断言、EADDRINUSE 启动预算（导入重叠被证明无效 → 端口探测方案，冲突路径回到 M5 前基线）、以及修复自身引入的 2 个测试前提反转。**全部未弱化任何断言**。
- 已记录限制（非门禁失败）：冻结 wall-clock 预算仅在双并发全套 load ≥15 下失败（隔离全过）；冻结 `cli.test.ts:820` 与 `drivers/core/fake-cli-harness.test.ts:818/861` 仍有固定 runId；`timed_out` 报 exitCode 143（外观问题）；M5 正常启动成本 ~438ms vs M5 前 ~309ms（Wave-2 serve 生命周期项）；opt-in 会话保留语义；`DoctorService.ok` 不要求 `authenticated`；codex/opencode 每轮一个进程。
- 事故披露：worker 的双引号 PS 模板导致 WSL 家目录 `rm` 尝试（无源码丢失，dotfiles 已恢复），及由此确立的测量纪律（单引号/脚本文件、私有 worktree、HEAD 断言 + 产物标记 grep、共享克隆只在 tip 测量）记入 handoff 与 DEAD_ENDS（18 条）。
- 清理已执行：worktree 5→1、`/tmp/ad-*` 292→3、单元 0、进程 0、两侧检出干净。残留 3 个 root 所有的 `/tmp/ad-*-probe` 目录（早期 root 调用产物，惰性文本，未提权删除）。
- 编排器目录：`.agents/teamwork/sub_orch_m5_1/`（handoff / GATE_STATUS / DEAD_ENDS / CLEANUP_PLAN）。
- **下一步：M6（276 条 E2E Tier 1–4 全过 + Tier 5 对抗加固 + 独立 Victory Audit）。**

### M5 历史断点（15:43，已收口，仅存档）
- **事故与恢复（15:25–15:43）**：worker_3c 的 PowerShell→WSL 命令在双引号内展开了 `$HOME`，`rm -rf` 误清空了 WSL `adbuilder` 家目录内容（dotfiles/缓存/克隆）。**无源码丢失**：Windows 仓库与所有提交完好，其他用户家目录未受影响。已恢复：克隆重建并同步到 `c97cab7`（clean，`v1.0.0` 在），dotfiles 从 `/etc/skel` 恢复，pnpm 依赖重装。根因（双引号内 `$var`/`$(...)` 被 PowerShell 先展开）已通报所有 worker：只用单引号或脚本文件，固定 `/tmp/ad-<lane>-*` 临时目录。仓库根目录的零字节 `_tmp_*` 文件已清除。
- 已提交并推送（`origin/wip/wave1-checkpoint` @ `c97cab7`）：F20 Doctor/Quota（`3d6a49e`）、F16+F19（`cfd02f0`→`f74386f`）、server/CLI 接线（`9e25a42`）、F17+F18（`549c01e`→`abbbfc0`→`2e029b5`→`d5322a6`→`b480edd`→`c97cab7`）。
- 未提交（worker_3d 续跑中）：跨轮 `allow_session` 设计 4 个文件（`m5-serve-config.ts`、`driver-run-service.ts` 修改；`m5-routes-codex-opencode.test.ts`、`m5-routes-session-reuse.test.ts` 新增）。
- 测试：尚无合并全绿 WSL 结果。worker_1 部分跑 80 测试后修了 2 个真实 bug（Claude 成功路径缺 `usage_updated`、Pi 会话目录祖先未创建）。worker_2c/3c 全套运行中。
- 403/401 间歇性出现，子编排器已错峰重启 worker；每次中断前提交已保全。
- 蓝图：`.agents/teamwork/m5_r1_explorer_{1,2,3}/handoff.md`。范围裁定：`_shared/` 纯工具 OK；`driver-events.jsonl` rawPointer 需放 `logs/<runId>/` 且偏移可切片验证；**禁止**新增 `AGENT_DELEGATE_{CODEX,OPENCODE}_MODE` 生产 env（用 wrapper bin 注入 fallback）；`probe()` 可 execFile，turn 必须 spawnManaged。
- 续跑：从 `c97cab7` + 4 个未提交文件继续 → 合并 WSL 全绿 → 5 路验证波 → M4 式关门（PROJECT.md + 快照 + push）。
  - 已提交并推送：`3d6a49e`（F20 DoctorService + CodexQuotaClient）、`cfd02f0`（F16 ClaudeCodeDriver + F19 PiDriver + `drivers/_shared/`）、`9e25a42`（driver-run-service + m5-routes + CLI doctor/run/abort/approve + daemon serve 接线 + 测试）。
  - 未提交：`packages/daemon/src/drivers/{codex,opencode}/`（worker_2 `m5_r1_worker_2` 的 F17/F18，目录在工作区）。
  - worker_3 记录：server 8/8 单测 Windows 通过，m5-routes 7 测试 + CLI 5 测试编译通过，WSL 集成验证未跑。
- 蓝图：`.agents/teamwork/m5_r1_explorer_{1,2,3}/handoff.md`。范围裁定：`_shared/` 纯工具 OK；`driver-events.jsonl` rawPointer 需放 `logs/<runId>/` 且偏移可切片验证；**禁止**新增 `AGENT_DELEGATE_{CODEX,OPENCODE}_MODE` 生产 env（用 wrapper bin 注入 fallback）；`probe()` 可 execFile，turn 必须 spawnManaged。
- 续跑：若 403 持续，换新会话/账号后用第 5 节提示词 + 本节断点继续；先让 worker_2 提交 codex/opencode，再补 WSL 全套验证（基线 154/154 @ `7a99b74`，M5 新测试未计入）→ 5 路验证波。

### M6 收口（2026-11-29，M6 **DONE** @ `6b39822`，Wave 1 全部完成）
- **Victory Audit `m6_r3_victory_auditor_3` = CLEAN**（12 项检查全过，全新席位、私有 worktree、排干负载的顺序窗口、二进制否决）。前一个审计员对 `2b90aed` 的 VETO 仅因 F1（3 处 `as unknown as`，子编排器自报），修复 `6b39822` 后由新审计员重 grep + sha 比对确认 —— 否决→修复→CLEAN 闭环按设计工作。
- 最终数字（审计员独立测量）：**E2E 276/276**（T1 120 · T2 120 · T3 24 · T4 12，0 fail/cancel/skip）、self-check **4/4**、**单测 495/495**（shared 28 / daemon 463 / web 4）、build/typecheck 0。自 M5 检查点：E2E 249→276，单测 453→495（+42）。23 个提交 `04c1a59..6b39822`，29 文件 +3109/−55。整个 Wave 1（`2536c07..6b39822`）共 92 个提交。
- **Phase 1** 27 个原始 E2E 失败：22 个为真实产品缺陷（在各自归属模块修复）、2 个为测量环境（systemd 前提）、3 个为测试前提缺陷（经父级批准，零断言改动）。
- **Phase 2（Tier 5）两路挑战者发现并修复 11 个真实缺陷**，每个都带 fail-without-fix 回归：活跃 run 的 `processRunId` 为 null（spawn 缝隙观察者，`drivers/core` 零改动）、`turn_started` 在 spawn 前发出、spawn 失败时的幻影 id、`stopReason` 未归一化、`length` 被判完成、`probe()` 回显不存在的 override 路径、doctor scan 忽略调用方 `timeoutMs`（+ 被取代扫描的探测子进程回收 + 修复过程中的 M5 缓存回归）、`doctor --json` 退出码、skillPaths 500→400、错误映射的来源判定（`~/.codex` 符号链接被归咎客户端）、挂起探测子进程泄漏。
- **获批的 `tests/e2e/**` 编辑共 5 处**（`APPROVED_E2E_EDITS.md`，零 `-assert` 行）：t3-02 缺失导入、F5 group 频道夹具、F15 场景嵌套形状、F14 同路径审批、F11 内联桩 flush。**获批冻结树编辑 1 处**：`fake-claude` malformed-jsonl 分支 +42（条件 `emitToolFrame !== false`，单 hunk）。
- 编排器目录：`.agents/teamwork/sub_orch_m6_1/`（handoff / GATE_STATUS / DEAD_ENDS 23 条 / MEASUREMENT_ENV / APPROVED_E2E_EDITS / BOUNDARY_AUDIT / KNOWN_LIMITATIONS）。
- **Wave 2 候选**：L1/L2 supervisor 自然退出回收与 stdio-EOF `wait()`；L3 500 响应无日志；`t3-02` 的 60s 文件墙钟余量偏薄；codex/opencode malformed-jsonl 场景无 tool 帧（parity）；M4 既有限制（patch 删除行多问一次、同 UID 符号链接写权限、兄弟 worktree 归因）。

### M6 规范测量环境（2026-11-28 确立）
E2E 套件（`tests/e2e/run-e2e.mjs`）必须在**无 systemd --user 总线**的环境下运行，因为部分用例（如 `F6-T1-01` auto→subreaper、`F6-T2-04` 强制 systemd 应拒绝）的前提是"无 systemd --user 的 Linux 主机"（与最初编写时的云端 VM 一致）。harness 的 `buildDaemonEnv` 原样继承 `process.env`（除 `NODE_OPTIONS`/`AGENT_DELEGATE_*`/`FAKE_CLI_*`），因此需在 **runner 层**去掉总线变量：

```bash
env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS \
  node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier all
```

验证该环境成立：`systemctl --user show-environment` 与 `systemd-run --user --quiet --collect /bin/true` 均应 rc=1。`XDG_RUNTIME_DIR` 是有效杠杆（单独伪造 `DBUS_SESSION_BUS_ADDRESS` 仍 rc=0）。这是**测量环境变更，零仓库改动**；已验证四个 Tier 在该环境下无"反而需要 systemd"的用例冲突。同时仍需：非 root 用户、隔离 HOME/TMPDIR（仓库外）、四个 `AGENT_DELEGATE_*_BIN` 指向 fake-*、先 `pnpm -r build`（flock）。

### M6 已披露的既有限制（Wave 2，非 M6 回归）
由 M6 Phase 2 Tier-5 对抗探测发现（`m6_r2_challenger_1`），带对照验证。**裁定：记录、不修** —— 属 M2 既有行为，276 条黑盒 E2E 未覆盖（这正是 Tier 5 存在的意义），且 `supervisor/**` 是 517 个 M3 探针认证过的冻结核心，最终里程碑改回收语义风险过大。

**L1 — Tier 3 `process_group` 在组长「自然退出」时泄漏同 pgid 且忽略 SIGTERM 的后代。**
- 触发：backend=`process_group` 且组长**自然退出**（非 `stop()`），后代共享 pgid 并忽略 SIGTERM。
- 对照：显式 `stop(300)` → 回收；`subreaper` 后端 → 回收。故泄漏专属于「自然退出 + Tier 3」。
- 位置：`packages/daemon/src/supervisor/process-supervisor.ts:718-723`（`performStop` 提前返回）+ `teardownSpawnedTree` 仅从 `:691`/`:741` 可达，**从不**从 `exitPromise`（`:888-956`）触发，而正确判据已存在于 `:653-655`。
- 最小修复形状（未应用）：自然退出时执行与显式 `stop()` 相同的 pgid 清扫/升级。

**L2 — 组长自然退出且后代继承 stdout/stderr 管道时，`wait()` 永不 resolve。**
- 触发：后代**继承管道**且组长自然退出 → 写端未关闭，EOF 不到，`wait()`（等待 `childClosed + stdoutEnded + stderrEnded`）永不结算。
- 对照：后代 `stdio:'ignore'` → resolve；显式 `stop()` → resolve。
- 位置：`process-supervisor.ts:889` 的 `Promise.all([childClosed, stdoutEnded, stderrEnded])`。
- 最小修复形状（未应用）：组长退出后为管道 EOF 加宽限截止，或组长消失且后代已计入后不再要求管道 EOF。

**L3 — 500 响应不记录任何日志。** `daemon-server.ts:571-586` 对未处理路由错误发送通用 `INTERNAL_ERROR` 且**不写 stderr/日志**（实证：捕获 stderr 无路径）。这是 M3 的"不泄漏内部细节"安全姿态，正确，但使 L1/L2/B 类服务端 500 对运维者不可见。最小修复形状（未应用）：在 `:584` `sendApiError` 前加一行脱敏的 stderr 日志。Wave 2。

**Victory Audit 须知：** L1、L2、L3 属**已披露**的既有 Wave 2 限制，不得视为未上报失败；不影响 M6 门禁（E2E 276/276 与单测均未覆盖这些路径）。完整复现与对照见 `.agents/teamwork/sub_orch_m6_1/KNOWN_LIMITATIONS.md` 与 `m6_r2_challenger_1/{handoff,probes}.md`。

### W2-M0 收口（2026-11-29，W2-M0 DONE @ `e99e54a`）
- **分支策略**：Wave 2 在 `wip/wave2` 推进（`wip/wave1-checkpoint` 冻结在 `6ec59bd`，严禁直接推送 `main` 或 `wip/wave1-checkpoint`）。
- **已关闭条目（L1–L6）**：
  - **L1 + L2**（`6021e9f`）：`process-supervisor.ts` 在 leader `'exit'` 时按 `-pgid` 清理同进程组后代，并限定管道 EOF 等待截止，防止继承 stdout/stderr 管道导致 `wait()` 挂起。
  - **L3**（`aa3e216` → B1 `32f1c50` → `collectSecretsSafely` `52a46f6` → `opencode DriverFrameLog.open` `e99e54a`）：`daemon-server.ts` 500 未处理路由异常输出单行脱敏 stderr 日志（`log-redaction.ts`）；接入活跃 MCP 会话 token（`McpPermissionServer.listActiveSessionTokens()`）与 OpenCode 密码（`live-secret-registry.ts`、`m5-serve-config.ts`）；`collectSecretsSafely()` 容错兜底回退 `[this.daemonToken]`；`opencode-driver.ts` 将 `DriverFrameLog.open` 纳入 `try/catch` 确保异常时关闭客户端并注销 live secret。
  - **L4**（已关闭，前提纠偏）：核实 `node --test --test-timeout=60000` 为**单叶测试/单 hook 超时**而非整文件墙钟超时，`t3-02` 无需修改 E2E 或 runner。
  - **L5**（`c5c7c81`）：`cli.test.ts` 与 `fake-cli-harness.test.ts` 中残留固定 `runId` 替换为唯一 UUID，消除并发/遗留 systemd unit 撞名。
  - **L6**（`ef0fb93`）：`codex-app-server-client.ts` 与 `codex-driver.ts` 清理 `Promise.race` 中落败的 ref 定时器，消除关闭/中断后的 event-loop 滞留。
- **R4 门禁 5/5 PASS（`e99e54a`）**：`reviewer_1` APPROVE、`reviewer_2` APPROVE、`challenger_1` PASS、`challenger_2` PASS、`auditor_1` CLEAN（R3 唯一 `REQUEST_CHANGES` 即 `opencode-driver.ts` `DriverFrameLog.open` 泄漏已于 `e99e54a` 闭环）。
- **单窗排干负载 WSL 验收（`e99e54a60defa2da5c8c0e4858af13efe99972a5`，干净 detached worktree，隔离 `HOME`/`TMPDIR` + 4 个 `fake-*` + `env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS`）**：
  - `pnpm -r build` & `pnpm -r typecheck`：exit `0`（`shared` / `daemon` / `web`）。
  - `tests/e2e/self-check.mjs --phase final`：**4/4 PASS**（34 个 `.mjs` 文件，276 条用例，0 skip/todo/only）。
  - `pnpm -r test`：**529/529 PASS**（`shared 28` / `daemon 497` / `web 4`，0 fail/cancelled/skip/todo；基线 495 → 529，+34）。
  - 顺序 E2E（T1 前 `/proc/loadavg` 1 分钟均值排干至 **`2.92`**）：**276/276 PASS**（T1 `120/120` 45.28s、T2 `120/120` 52.35s、T3 `24/24` 24.80s、T4 `12/12` 13.23s；0 fail/cancelled/skip/todo）。
- **编排与收口记录**：`.agents/teamwork/orchestrator_w2_1/W2_M0_CLOSEOUT.md`（及 `.agents/teamwork/sub_orch_w2_m0/`）。
- **下一里程碑**：**SPEC M3**（Roster CRUD、本地 Skill 扫描/导入与 `SKILL.md` 管理、预置核心团队初始化、两级 Markdown 记忆读写与同步）。

### W2-M3 收口（2026-11-29，W2-M3 DONE @ `07e709d`）
- **实现提交（`wip/wave2` `ae3e48d..07e709d`，4 个提交，35 个文件 `+8592/−68`；0 修改 SQLite V1 schema 与受保护文件）**：
  - `85845ee`（`worker_m3_shared_1`）：`packages/shared` M3 REST DTO（`workspaces`/`roster`/`driver-runs`）、13 个 `M3DomainEventSchema`、`SAFE_SKILL_NAME_REGEX`/`MemoryMarkdownSchema`（`1 MiB` 纯 ES2023 UTF-8 字节计数），及 `packages/daemon` 技能路径与 `DaemonServiceError` 工具。
  - `3e28f6d`（`worker_m3_ws_roster_1`）：`memory-files.ts`（`O_NOFOLLOW` `1 MiB` `0600` 原子读写）、`WorkspaceService`（Git 绑定/无仓库 CRUD、分支探测、双向 symlink 安全 repo 文档同步）、`RosterService`（CRUD、`skillIds`/`mcpRefs` 校验、`409 ROSTER_AGENT_IN_USE` 保护且保留 `memories/agents/<id>.md`、`AgentMemo` 读写）及 11 条测试。
  - `6e1028b`（`worker_m3_skills_presets_1`）：`skill-frontmatter.ts`、集中式 `SkillService`（`409` 重名、6 路本地扫描绝不读取 `auth.json`/`.credentials.json`、两阶段 `importLocalSkills` 深度/条目数/UID/符号链接防逃逸预检 + `0700`/`0600` 零软链深拷贝、事务化 `deleteSkill` 同步清理 `roster_agents.skillIds`）、`PresetInitializer`（3 个内置技能 `grilling`/`tdd`/`code-review`、5 个核心 `RosterAgent` 按 `DoctorReport` 动态绑定、`3` 个群聊模板、marker 幂等与用户编辑保留/`whenIdle()`）及 10 条测试。
  - `07e709d`（`worker_m3_routes_runs_1`）：`McpPermissionServer` `mcpSessionRole`（`'planner' | 'executor' | 'group_member'`）透传、`assertSafeCliFlagValue` `allowMultiline` 仅对 `--append-system-prompt` 放行换行、`DriverRunService` 兼容 Wave 1 合成 `workspaceId` 并解析 `rosterAgentId`/`skillIds`/`TrustMode`/`sb.systemPromptContent`、24 个 M3 REST 端点（`m3-routes.ts`）、`EventBus` 事件与非阻塞启动预设钩子（串行挂接 `doctor.startStartupScan()` 并在 `store.close()` 前 `await whenIdle()`）及集成测试。
- **5 席验证波（tip `07e709d`，5/5 PASS）**：
  - `auditor_1`：**CLEAN**（零受保护/冻结文件修改；`v1.0.0`=`dbe6bcb`、`wip/wave1-checkpoint`=`6ec59bd`；0 `any`/`as unknown as`/`.skip`/`.todo`/`.only`/空 `catch`/原生依赖；build/typecheck 0，`shared` 33/33，`daemon` 525/525）。
  - `reviewer_1`：**APPROVE**（35 文件代码/安全/沙箱/契约审查；`shared` 33/33、聚焦 `daemon` 69/69；0 Critical/Major）。
  - `reviewer_2`：**APPROVE**（WSL 全套验证：build 0、typecheck 0、`pnpm -r test` **562/562** [`33/525/4`]、`self-check.mjs` **4/4**）。
  - `challenger_1`：**PASS**（**12/12** 安全对抗探针全过：路径穿越/符号链接/FIFO/深度 16 vs 17/条目 1000 vs 1001/`0000` `auth.json` 不读取/`0700`+`0600`、`O_NOFOLLOW`、`1_048_576` vs `1_048_577` UTF-8 emoji 边界、repo-sync 符号链接逃逸、`409` FK 保留记忆、`allowMultiline`、`'planner'` MCP 角色保留、并发 POST 竞态）。
  - `challenger_2`：**PASS (CONFIRMED CLEAN)**（真实 `agent-delegate.js daemon serve` 跨重启实测：405ms 冷启动、启动 `latestSeqId: 0`、用户编辑保留与删除不复活、`POST /api/presets/init` 恢复、省略 `adapterId` 触发 `claude-code`/`pi`/`codex` + Wave 1 `ws-synthetic`、WS `seq_id 1..49` 连续无缺口、干净关闭）。
- **单窗排干负载 WSL 验收（`07e709ddd2c57d926dd70f27ce80528e27ecbe0e`，`/tmp/ad-w2-m3-accept`，`adbuilder`，隔离 `HOME`/`TMPDIR` + 4 个 `fake-*` + `env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS`）**：
  - `pnpm -r build` & `pnpm -r typecheck`：exit `0`（`shared` / `daemon` / `web`）。
  - `tests/e2e/self-check.mjs`：**4/4 PASS**（276 条注册 E2E，24 个 PID 回收，0 泄漏目录）。
  - `pnpm -r test`：**562/562 PASS**（`shared 33` / `daemon 525` / `web 4`，0 fail/skip/todo；基线 529 → 562，+33）。
  - 顺序 E2E（T1 前 `/proc/loadavg` 排干 `8.78 -> 2.62 < 3`）：**276/276 PASS**（143.54s：T1 `120/120`、T2 `120/120`、T3 `24/24`、T4 `12/12`；0 fail/skip/todo，0 Wave 1 回归）。
- **非阻塞加固备注（0 Critical/Major/Medium 阻塞，供后续可选加固）**：
  1. `SkillService.getSkillDetail` 仅校验 `assertPathContained` 与 `openExistingRegularFileNoFollow(SKILL.md)`，未显式检查 `lstatSync(expectedDir).isSymbolicLink()`（`updateSkill`/`deleteSkill` 已拒绝）。
  2. `deleteSkill`/`deleteWorkspace`/`deleteAgent` 先提交 SQLite `DELETE` 再执行磁盘 `lstatSync` 清理，若 `0700` `stateDir` 内目录已被预篡改为符号链接则会删库行后抛 `SYMLINK_REJECTED`。
  3. `scanLocalSkills` 在 frontmatter `name` 不合法时将 `safeNameCandidate` 回退到 `dirEntryName`，而 `importLocalSkills` 对非法 frontmatter `name` 强制要求显式 `name` 覆盖（安全 fail-closed 默认）。
  4. `ClaudeCodeDriver`/`PiDriver` 通过 `--append-system-prompt` argv 传递 `sb.systemPromptContent`（受 Linux `MAX_ARG_STRLEN` ~128 KiB 约束）。
- **编排与收口记录**：`.agents/teamwork/orchestrator_w2_1/W2_M3_CLOSEOUT.md`（及 `.agents/teamwork/sub_orch_w2_m3/`）。
- **下一里程碑**：**SPEC M4**（多 Agent 群聊与主持引擎：三层路由 `L0/L1/L2`、`DeltaEnvelope` 增量消息信封、`room_agent_sessions` 复用、三种房间模式、导演指令、需求卡提取与移交）。

### W2-M4 收口（2026-11-30，W2-M4 DONE @ `a622a50`）
- **实现提交（`wip/wave2` `93ec568..a622a50`，6 个提交，28 个文件 `+10624/−31`；0 修改 SQLite V1 schema 与受保护文件）**：
  1. `db08b27`（`worker_m4_shared`）：`packages/shared/src/api/{channels,index}.ts`（GroupRoom/PlannerChannel、ChannelMember、ChannelMessages/Director、RequirementCard REST DTO）、`packages/shared/src/events/domain-events.ts`（14 个 M4 typed WS 事件 + `DOMAIN_EVENT_TYPES` / `DomainEventSchema`），及 `api.test.ts` / `events.test.ts`（`37/37` + `F2`/`F3`）。
  2. `4ae90ed`（`worker_m4_prereqs`）：`RoomAgentSessionsRepository.clearCliSession` + `MessagesRepository.listRecent`（零 V1 schema 改动，保留 `db.test.ts` 15 表校验）；`DriverRunService` 新增 `suppressBusEvents`、`waitForRun()`、`disposeAll()` 与 `{ readOnly: req.readOnly === true || req.disableAllTools === true }`；`test-harness` 仅增量新增 `[scenario:stale-session]`、`[scenario:group-route]`、`[scenario:extract-requirement-card]`（11 个 Wave 1 场景与 `fake-cli-harness.test.ts` 未触动）。
  3. `8380899`（`worker_m4_engine`）：`delta-envelope.ts`（`@displayName`/`@agentId` 解析、`grp_${channelId}_${rosterAgentId}` 会话、增量信封、`inspectedFiles` 折叠、`mcpSessionRole: 'group_member'` + `readOnly`/`!workspaceBound`、stale-session 单次重试与 `pi-agent/session.jsonl` 安全清理）、`group-router.ts`（L0 0ms -> L2 HTTP -> L1 互斥串行无工具持久化 Warm Router -> round-robin）、`requirement-extractor.ts`（L2/静默 CLI + 确定性回退、`RepoRelativeAllowPathSchema` 路径净化、事务化 `handoff` 到 `PlannerChannel` 与双向 `system` 链接消息、`409` 防重复移交）及单测。
  4. `1b2ca60`（`worker_m4_service_routes`）：`group/{group-service,index}.ts`（群聊/成员/消息/导演/continue/pause CRUD、按频道串行轮次循环、`abortAll()` + `whenIdle()`、`maxAutoTurns` 限流、`BUILTIN_ROOM_TEMPLATES`、`400`/`409` 护栏）、`server/m4-routes.ts`（20 个 `daemon_bearer` M4 端点）、`EventBus` 发布、启动零 CLI/零 `events_log` 写入与有序 `dispose()` 链。
  5. `4b6cf5f`（`worker_m4_fix_1`，R1/R2 整改）：新增 `DriverRunPolicyFailureKind`（`'allow_paths_violation' | 'permission_denied'`）+ `isPolicyFailureCompletion` 阻断 Turn 2+ `readOnly`/权限违例触发 stale-session 重试（闭环 `challenger_1` Bug 1 High）；移除 `RequirementExtractor` 提示词字面 `"..."` 模板并拒绝占位符回显且合并 `validRawPaths` 与 `fallback.relatedCodePaths`（闭环 `challenger_1` Bug 2 Medium）；并发消息下夹紧 `lastSeenMsgId`（`reviewer_1` Medium）、为 `GroupRouter` L1 Pi 清理注入 `statePaths`、回溯跳过末尾导演/用户消息，以及对齐 `updateGroupRoom` 中止顺序。
  6. `a622a50`（`worker_m4_fix_2`，R3 整改）：在非恢复续跑轮次（`hadPriorSession === true`）过滤自身历史消息 `!(m.senderType === 'agent' && m.senderAgentId === input.agent.id)` 同时保持 `maxInputMsgId` 与 stale-session 全量回放不过滤（闭环 `reviewer_1_r2` 并发游标夹紧后的自身消息重复回注 Major 回归），改用 `concurrentUnseen[0]!.id` 并复用 `isPolicyFailureCompletion` 护卫 `GroupRouter.tryL1`。
- **R3 5 席验证波（tip `a622a50`，5/5 PASS）**：
  - `auditor_1_r3`：**CLEAN**（0 受保护/冻结文件差异；`v1.0.0`=`dbe6bcb`、`wip/wave1-checkpoint`=`6ec59bd`；0 `any`/`as unknown as`/`.skip`/`.todo`/`.only`/空 `catch`/原生依赖；`shared` 37/37、定向 daemon M4 + 锚点 57/57）。
  - `reviewer_1_r3`：**APPROVE**（验证自身消息过滤、新会话/stale-recovery 边界及 `tryL1` 策略守卫；53/53 聚焦测试 + 独立边界探针）。
  - `reviewer_2_r3`：**APPROVE**（WSL2 全套验证：build 0、typecheck 0、`pnpm -r test` **594/594** [`37/553/4`]、`self-check.mjs` **4/4**；9,847 新增包代码行 0 质量违规）。
  - `challenger_1_r3`：**PASS**（**7/7** 对抗探针组 PASS：5 轮并发 cue 自身过滤、过滤后空上下文 + 并发 cue、stale-session 全量回放、Bug 1 Git 与纯目录 5 故障矩阵 `runsCount: 1`、`tryL1` 策略守卫、Bug 2 占位符/路径合并、实时 HTTP 并发风暴 0 个 5xx / `runningProcs: 0`，+ `594/594` 单测）。
  - `challenger_2_r3`：**PASS**（真实 `agent-delegate.js daemon serve` 全矩阵：冷启动 0 事件/0 未授权 CLI、`419/419` 连续 WS `seq_id` + `after_seq=209` 重放、4 适配器在 `GroupRoom` 实测、`logs/<runId>/agent.jsonl` 增量 delta 实证、实时 `director` 提示词无自身回声、`[scenario:hang]` abort、`readOnly` 篡改不重试、提取+修改+移交+`409`、干净 `shutdown` 与 `SIGTERM`）。
- **单窗排干负载 WSL 验收（`a622a50db3b21549ebc47c22f44bd02cb156c148`，`/tmp/ad-w2-m4-accept`，`adbuilder`，隔离 `HOME`/`TMPDIR` + 4 个 `fake-*` + `env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS`）**：
  - `pnpm install --offline --frozen-lockfile`、`flock /tmp/ad-daemon-build.lock pnpm -r build`、`pnpm -r typecheck`：exit `0`（`shared` / `daemon` / `web`）。
  - `tests/e2e/self-check.mjs`：**4/4 PASS**（276 条注册 E2E，24 个 PID 回收，0 泄漏目录）。
  - `pnpm -r test`：**594/594 PASS**（`shared 37` / `daemon 553` / `web 4`，0 fail/skip/todo；基线 562 → 594，+32）。
  - 顺序 E2E（T1 前 `/proc/loadavg` 1 分钟均值排干 `9.68 -> 2.71 < 3.0`）：**276/276 PASS**（`143.02s`：T1 `120/120`、T2 `120/120`、T3 `24/24`、T4 `12/12`；0 fail/skip/todo，0 Wave 1 回归）。
- **非阻塞记录与注意事项（0 阻塞）**：
  - `GroupService.updateGroupRoom` 保持同步中止发起（`driverRunService.abort(activeRunId)` 后 `abortController?.abort()`，而 `POST /api/channels/:id/pause` 异步 `await`）。
  - `m5-serve-config.ts` 默认未接入真实外部 `l2Config`；L2 HTTP LLM 路由/提取由回环 HTTP 桩在单测/集成测试覆盖。
  - 按隔离规范，从未调用真实上游 `claude`/`codex`/`opencode`/`pi` CLI。
- **编排与收口记录**：`.agents/teamwork/orchestrator_w2_1/W2_M4_CLOSEOUT.md`（及 `.agents/teamwork/sub_orch_w2_m4/` 归档状态）。
- **下一里程碑**：**SPEC M5**（响应式规划引擎 + 两级 Git worktree：`WorktreeManager` 两级 `integration`/`subtask` worktree 与无损脏快照、`McpPermissionServer` 6 个严格限定 `mcpSessionRole === 'planner'` 的 Planner MCP 工具、`DagOrchestrator` 确定性调度/限流/唤醒/挂起审批循环、`PlanService` Total Diff/Merge/PR 与 REST 路由）。

### W2-M5 收口（2026-11-30，W2-M5 DONE @ `a920d18`）
- **实现提交（`wip/wave2` `f0d237e..a920d18`，6 个提交，42 个文件 `+17004/−35`；0 修改 SQLite V1 schema 与受保护文件）**：
  1. `5b673ea`（`worker_m5_shared_core`）：`packages/shared/src/api/{plans,index}.ts`（M5 REST DTO，含可选 `baselineMode` 保留 `409 DIRTY_WORKING_TREE`、`dirtySnapshotCommit`）与 `packages/shared/src/events/domain-events.ts`（新增 15 个 `M5_DOMAIN_EVENT_TYPES`）；`McpPermissionServer` 严格仅对 `session.mcpSessionRole === 'planner'` 注册 6 个 `PLANNER_MCP_TOOLS`、校验 `req.auth.scopes` 并在 Node HTTP 与 Hono Web `Request`（单帧 + 批帧）前置返回 JSON-RPC `-32601`；`DriverRunService` + `TrustGuard` + 4 驱动透传 `personaPromptOverride`、`allowedMcpTools` 与显式 opt-in `allowWholeWorkspace`（默认 `false`）。
  2. `8d5c3b4`（`worker_m5_worktree`）：`packages/daemon/src/planner/worktree-manager.ts` 及 18 条真实 Git 测试（清洗 env + `git --no-optional-locks`、`409 DIRTY_WORKING_TREE`、临时 `GIT_INDEX_FILE` 无损 `dirty_snapshot` 不触碰主仓 `.git/index` 与工作区、`integration/<planId>` 与 `subtask/<planId>/<subtaskId>` 两级创建及 `worktreeInitHook` 失败回滚、按 `planId` 串行互斥锁、`verifySubtaskAllowPaths` 双重路径与符号链接/`.git` containment 守卫、`acceptAndMergeSubtask` 违例/冲突保留 worktree 与 `merge --abort`、`getPlanDiff`/`getSubtaskDiff`、`mergeIntegrationToTarget`、`createPullRequest`、全量 GC 保留 DB 元数据）。
  3. `691749a`（`worker_m5_planner_engine`）：`planner-mcp-tools.ts`（6 个 Planner MCP 工具全量校验 `PLANNER_MCP_TOOLS` 与 `dag-validation.ts`）、`dag-orchestrator.ts`（确定性 DAG 调度、全局/适配器/`CodexQuotaClient` 20s TTL 并发与配额门控、`RosterAgent`+`ephemeralSpec` 沙箱与销毁、`verifyCommand` `-pgid` 回收、`PermissionBroker` 挂起追踪不破坏 SQLite CHECK、`processRunsRepo.findById` FK 守卫、`rate_limited` worktree/`cliSessionId` 保留、4 触发器防抖响应式 Planner 唤醒与 `pi` `400 UNSUPPORTED_PLANNER_ADAPTER` 拒绝）、`plan-service.ts`（中途 `pause`/`resume`/`cancel`/`continue`/`reassign`、diff/logs/merge/PR），以及 `group-service.ts`/`requirement-extractor.ts` 可选回调钩子。
  4. `091bc3d`（`worker_m5_routes_harness`）：`server/m5-plan-routes.ts`（14 个 `daemon_bearer` M5 REST 端点）、`cli/m5-serve-config.ts` 装配与冷启动零写入/6 步有序 `dispose()`、`test-harness` 增量新增 `[scenario:planner-mcp]`/`[scenario:worktree-edit]`/`[scenario:allow-paths-violation]`（保持 11 个 Wave 1 场景与 3 个 M4 场景、`100755` 与 LF）。
  5. `e0fd1dc`（`worker_m5_fix_pre_wave`）：修复 `ClaudeCodeDriver`/`PiDriver` `disposeSession(sessionId)` 跨会话误中止（`inFlight` 按 `sessionId` 隔离），并将 `DagOrchestrator.executePlannerRun` `cwd` 统一锚定 `workspace.repoPath`（避免 `--resume` cwd 失配与 `review_subtask` 合并时误报 `readOnly` `verifyAllowPaths` 失败），附 3 条 RED→GREEN 回归测试。
  6. `a920d18`（`worker_m5_fix_iter2`，Iter 1 `challenger_1` `BUG-1` 整改）：修复 `validateFinalDeliveryReadiness`（`packages/shared/src/mcp/dag-validation.ts:278-303`）将 `status === 'cancelled'` 子任务排除出 `unmergedRequired`，同时拒绝零合并/全取消计划，附 `mcp.test.ts` 与 `planner-mcp-tools.test.ts` 回归测试。
- **Iter 2 5 席验证波（tip `a920d18`，5/5 PASS；Iter 1 在 `e0fd1dc` 为 4/5 PASS + `BUG-1`）**：
  - `reviewer_1_r2`：**APPROVE**（验证 `BUG-1` 修复 + worktree/MCP/driver 不变量；`shared` **40/40**，聚焦 M5 daemon 12 套 **88/88**，0 Critical/Major）。
  - `reviewer_2_r2`：**APPROVE**（WSL2 全套验证：build 0、typecheck 0、`pnpm -r test` **636/636** [`shared 40/40`、`web 4/4`、`daemon 592/592`]、`self-check.mjs` **4/4**；0 Critical/Major）。
  - `challenger_1_r2`：**PASS**（7/7 对抗探针全过：`409` vs 无损 `dirty_snapshot` SHA-256 零变、双重 `allow_paths`+符号链接/嵌套 `.git`/`allowPaths: []`、`merge_conflict` 干净 abort、8x 并发 `accept_and_merge` 互斥锁、init-hook 回滚、merge/cancel GC + `cleaned` 审计、非 planner `-32601` 单帧+批帧与 `403` `daemon_token`、`BUG-1` 取消必需子任务+全取消拒绝+5 边界校验）。
  - `challenger_2_r2`：**PASS**（真实 `agent-delegate.js daemon serve --port 0` 实测：冷启动 0 事件/0 PID、完整响应式 DAG、`PermissionBroker` 挂起/审批、`ephemeralSpec` `pi` 严格在合并后执行、`diff`/`logs`、merge+GC、WS `seq_id` `1..183` 与首帧鉴权 `after_seq: 91` 重放 `92`、实时 `BUG-1` 3A/3B/3C、`dirty_snapshot`、`rate_limited` 保留、`pause`/`resume`/`continue`/`cancel` GC、`request_changes` 返工、实时 `merge_conflict`、非 planner `-32601`、干净关停 `stderrBytes: 0` 与 `PRAGMA integrity_check === "ok"`）。
  - `auditor_1_r2`：**CLEAN**（`f0d237e..a920d18` 0 受保护/冻结文件差异；`v1.0.0`=`dbe6bcb`、`wip/wave1-checkpoint`=`6ec59bd`；0 `any`/`as unknown as`/`.skip`/`.todo`/`.only`/空 `catch`/原生依赖/断言弱化；`shared` **40/40**，9 套 daemon M5+DB **49/49**）。
- **单窗排干负载 WSL 验收（`a920d184276501acc16a7b061c7e36929e0d2d8c`，`/tmp/ad-w2-m5-accept`，`adbuilder`，隔离 `HOME`/`TMPDIR` + 4 个 `fake-*` + `env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS`）**：
  - `pnpm install --offline --frozen-lockfile`（97 包，3s）、`flock /tmp/ad-daemon-build.lock pnpm -r build`（15s）、`pnpm -r typecheck`（1s）：exit `0`。
  - `tests/e2e/self-check.mjs`：**4/4 PASS**（14s，276 条注册 E2E，24 个 PID 回收，0 泄漏目录）。
  - `pnpm -r test`：**636/636 PASS**（46s — `shared 40` / `daemon 592` / `web 4`；0 fail/cancelled/skip/todo；基线 594 → 636，+42）。
  - 顺序 E2E（T1 前 `/proc/loadavg` 排干 `5.36 -> 2.75 < 3.0`）：**276/276 PASS**（`146.84s`：T1 `120/120`、T2 `120/120`、T3 `24/24`、T4 `12/12`；0 fail/skip/todo，0 Wave 1 回归）。
- **非阻塞记录与注意事项（0 阻塞）**：
  - `POST /api/plans/:id/create-pr` 以可注入 `PrCommandRunner` 与真实 Git 失败映射验证，未发起真实 GitHub 网络请求；按隔离规范未调用真实上游 CLI。
  - `mergePlan(..., cleanupWorktrees: true)` 清理 `integration/<planId>` 后再调 `getPlanDiff` 会返回 `GIT_COMMAND_FAILED`（符合 `SPEC.md §3.4(4)` 合并前审阅 Total Diff 设计）。
  - 收口时已清理 Windows 根目录下前期残留的 6 个零字节 `_tmp_*` 文件（保留 `.nyc_output/`）并恢复 Windows `node_modules`（`pnpm -r typecheck` PASS），同时清理 WSL 中 M5 遗留的 detached worktree `/home/adbuilder/agent-delegate/8d5c3b4340d5b8e45ea35b67c96fcec46c31568e`。
- **编排与收口记录**：`.agents/teamwork/orchestrator_w2_1/W2_M5_CLOSEOUT.md`（及 `sub_orch_w2_m5` 归档报告）。
- **下一里程碑**：**SPEC M6**（三栏 React SPA `packages/web` + `DaemonServer` 静态 SPA 托管 `static-spa.ts` + Wave 2 全链路 E2E `tests/e2e-wave2/` + Wave 1 `276/276` E2E + 独立 Victory Audit）。

### W2-M6 & Wave 2 收口（2026-11-30，W2-M6 DONE @ `33b0fde`，Wave 2 v0.1 完整交付）
- **M6 实现提交（`wip/wave2` `feca143..33b0fde`，6 个提交；0 修改受保护文件与 `tests/e2e/**`）**：
  1. `8e071d8`（`worker_m6_backend_bridge`）：`packages/shared/src/api/daemon.ts` 新增 `RuntimeUsageSummarySchema` / `RuntimeStatusResponseSchema`；`DaemonRouter` 支持最低优先级尾部 `*` 通配与段边界 `excludePrefixes: ['/api', '/ws', '/mcp']`；`server/static-spa.ts`（`auth: 'custom'`，保留 `Host`/`Origin` `403`、`parseSafeRequestUrl` `400`、未鉴权 `/api/*` `401`、逐段 `lstatSync`/`realpathSync` 防符号链接逃逸 `403 SPA_PATH_ESCAPE`、`/assets/*` `404` vs `no-store` `index.html` SPA 回退、`X-Content-Type-Options: nosniff`、`64 MiB` 流式上限）；`DriverRunService.getRuntimeSummary()` + `GET /api/runtime/status`（`?refreshQuota=1`）；无 sqlite `agent-delegate ui` CLI 输出 `http://<host>:<port>/#token=<token>`（9 套 WSL2 测试 **52/52 PASS**）。
  2. `d741d0a`（`worker_m6_web_tooling_store`）：`packages/web` 纯 JS/WASM 依赖（`react@^19.3.1`、`react-dom@^19.3.1`、`zustand@^5.1.0`、`lucide-react:~1.83.0`、`@xyflow/react@^13.0.3`、`@git-diff-view/react@^0.1.8`、dev `esbuild-wasm@^0.28.2`、`happy-dom@21.0.4`），保持 `pnpm-workspace.yaml`（`onlyBuiltDependencies: []`）字节不变且 **0 原生二进制**；双路构建同时产出 `dist/index.js`（保留 `F1-T1-03`）与 `dist/client/`；`styles/{tokens,workbench}.css`、`lib/{auth,api-client,ws-client}.ts`、`stores/{types,app-store,chat-store,plan-store}.ts` 与 `stores.test.ts`（web **13/13 PASS**）。
  3. `d0f761c`（`worker_m6_web_left_center`）：UI 原语（`MarkdownView` 零 `dangerouslySetInnerHTML` + 严格 URL scheme 白名单）、`TokenGate.tsx`、`LeftSidebar.tsx`、`CenterStream.tsx`（含 `ExecutionPlan` `409 DIRTY_WORKING_TREE` `clean_head`/`dirty_snapshot` 抉择、`PermissionRequest` 三态审批、`autoTurnsRemaining` 安全阀、`@mention`/`/skill`/`🎬` 输入框）、全部 6 个弹窗/抽屉与 `left-center.test.tsx`（web **24/24 PASS**）。
  4. `370120c`（`worker_m6_web_right_workbench`）：`PlanDagTab.tsx`（`@xyflow/react` DAG + 看板切换 + 计划/子任务控制）、`ExecutionStreamTab.tsx`（实时工具时间线 + `GET /api/subtasks/:id/logs`）、`TotalDiffTab.tsx`（`@git-diff-view/react` Unified/Split + ErrorBoundary + post-GC 守卫 + Merge/Create-PR）、`RightWorkbench.tsx`、完整三栏 `App.tsx`/`main.tsx` 与 `workbench.test.tsx`（web **30/30 PASS**）。
  5. `f3af495`（`worker_m6_e2e_wave2`）：独立 `tests/e2e-wave2/` 套件（`run-e2e-wave2.mjs`、`harness/wave2-client.mjs`、`suites/w2-01`..`w2-04`），以隔离 `HOME`/`TMPDIR` + 4 个 Fake CLI 覆盖 M3–M6 全链路（**4 suites / 5/5 PASS**，`self-check.mjs` **4/4 PASS**）。
  6. `33b0fde`（`worker_m6_fix_iter1`，Iter 1 整改）：修复 `w2-02` L1 `group-route` 随机 UUID 平局波动（确定性 `critic.id` 目标，6/6 连过）、`run-e2e-wave2.mjs` 独立 per-run `runTmpDir` 隔离防误报、`MarkdownView.tsx` 拦截 `/\`/`\` 开放重定向、`LeftSidebar.tsx` 切工作区清 `selectPlan(null)`、`ws-client.ts` `catchupPromise` 代际隔离与零游标防死循环、`app-store.ts` 保留 `runUsageWatermarks`（web **32/32 PASS**）。
- **Iter 2 5 席验证波（tip `33b0fde`，5/5 PASS）**：
  - `reviewer_1_r2`：**APPROVE**（Iter-2 diff、0 受保护改动、0 原生二进制；`@agent-delegate/web` **32/32**、聚焦 daemon **34/34**、`F01-F03 + w2-04` **37/37**、`run-e2e-wave2.mjs` **5/5**）。
  - `reviewer_2_r2`：**APPROVE**（WSL2 全套：`build`/`typecheck` exit `0`、`self-check.mjs --phase final` **4/4**、`pnpm -r test` **674/674** [`40/602/32`]、`run-e2e-wave2.mjs` **5/5**、5x 连续 `w2-02` **5/5**）。
  - `challenger_1_r2`：**PASS**（关闭全部 Iter-1 边界项；**26/26** 原始 TCP SPA 安全探针；**15,629** 个 `.pnpm` 文件中 **0** 个 ELF/Mach-O/PE/`.node`/`binding.gyp`；`process.dlopen` 陷阱下 web **32/32**；`F01-F03` **36/36**）。
  - `challenger_2_r2`：**PASS**（带 `/tmp/ad-w2-probe-canary` 跑通 `run-e2e-wave2.mjs` **5/5**；**6/6** 连续 `w2-02`；独立实测 `daemon serve` + `ui` CLI + `dist/client/` + WS 首帧鉴权 + M3–M6 + `/api/runtime/status` `turns=12, totalTokens=1816, latestSeqId=207` + `PRAGMA integrity_check='ok'` + `0` 残留进程）。
  - `auditor_1_r2`：**CLEAN**（全 Wave 2 `6ec59bd..33b0fdec` 审计：0 受保护文件差异、`v1.0.0`=`dbe6bcb`、`wip/wave1-checkpoint`=`6ec59bd`、0 非 `.md`、0 新增 `any`/`as unknown as`/`.skip`/`.todo`/`.only`/空 `catch`、`BINARY_HITS=0`、`shared` **40/40**、`web` **32/32**、daemon 目标 **56/56**、`run-e2e-wave2.mjs` **5/5**）。
- **单窗排干负载 WSL 全量验收（`33b0fdec9804578bcb904347b06f29f19859fcfc`，`/tmp/ad-w2-m6-accept`，`adbuilder`，隔离 `HOME`/`TMPDIR` + 4 个 `fake-*` + `env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS`）**：
  - `pnpm install --offline --frozen-lockfile`（`+145` 包）、`flock /tmp/ad-daemon-build.lock pnpm -r build`、`pnpm -r typecheck`：exit `0`。
  - `tests/e2e/self-check.mjs --phase final`：**4/4 PASS**（276 条注册 Wave 1 E2E，24 个 PID 回收，0 泄漏目录）。
  - `pnpm -r --workspace-concurrency=1 test`：**674/674 PASS**（`125` 套件 — `shared 40` / `daemon 602` / `web 32`；0 fail/cancelled/skip/todo；基线 636 → 674，+38）。
  - Wave 1 顺序 E2E（`tests/e2e/run-e2e.mjs --tier all`，`loadavg=1.74 < 3.0`）：**276/276 PASS**（`166.42s`：T1 `120/120`、T2 `120/120`、T3 `24/24`、T4 `12/12`；0 回归）。
  - Wave 2 全链路 E2E（`tests/e2e-wave2/run-e2e-wave2.mjs`，`loadavg=1.85 < 3.0`）：**5/5 PASS**（`4` 套件，`28.33s`）。
- **Wave 2 v0.1 完整交付总表（分支 `wip/wave2`，均 0 原生依赖、受保护文件字节不变）**：
  - **W2-M0**（Wave 1 局限清零）：代码 `e99e54a`，收口 `ae3e48d`，5/5 PASS，`529/529` 单测。
  - **W2-M3**（Roster/Skill/Presets/Markdown 记忆）：代码 `07e709d`，收口 `93ec568`，5/5 PASS，`562/562` 单测。
  - **W2-M4**（多 Agent 群聊与主持引擎）：代码 `a622a50`，收口 `f0d237e`，5/5 PASS，`594/594` 单测。
  - **W2-M5**（响应式规划引擎 + 两级 Git worktree）：代码 `a920d18`，收口 `feca143`，5/5 PASS，`636/636` 单测。
  - **W2-M6**（三栏 React SPA + Wave 2 全链路 E2E）：代码 `33b0fde`，收口为本 `wip/wave2` 收口提交，Iter 2 5/5 PASS，`674/674` 单测 + `276/276` Wave 1 E2E + `5/5` Wave 2 E2E + `4/4` self-check + `0` 原生二进制。
- **非阻塞备注（0 阻塞）**：
  - `MarkdownView.tsx:isSafeMarkdownHref` 对 `startsWith('/')` 分支中 `/\t/evil.com` 的控制字符加固为低优先级建议（已强制 `target="_blank" rel="noopener noreferrer"` 并拦截 `javascript:`/`data:`/HTML 注入）。
  - 按隔离规范从未调用真实 `claude`/`codex`/`opencode`/`pi` CLI；前端渲染以 `happy-dom` + React 19 SSR 验收，未启动真实 Chromium。
  - Windows 工作区保留原有未跟踪 `.nyc_output/` 目录；Windows `pnpm -r build` & `pnpm -r typecheck` 于收口时验证 exit `0`。
- **编排与收口记录**：`.agents/teamwork/orchestrator_w2_1/W2_M6_CLOSEOUT.md`（及 `sub_orch_w2_m6` 归档状态）。

## 3. 状态文件在哪（为什么要还原）
- `.agents/teamwork/`（编排器/子编排器 BRIEFING、DISPATCH、DEAD_ENDS、GATE_STATUS、各 agent 的 handoff.md/progress.md、`ORIGINAL_REQUEST.md`）被 `.gitignore` 忽略（F1 测试要求它保持忽略），所以**不直接入库**。
- 已打包为受 git 跟踪的快照：[`docs/handoff/teamwork-state.tar.gz`](docs/handoff/teamwork-state.tar.gz)（约 1.9 MB，已扫描无凭据）。
- 还原：`bash scripts/restore-teamwork-state.sh`（目标目录非空会拒绝覆盖）。
- 权威进度表：[`PROJECT.md`](PROJECT.md)（**Wave 1 & Wave 2 全部 DONE**：**W2-M0** @ `e99e54a` [收口 `ae3e48d`]、**W2-M3** @ `07e709d` [收口 `93ec568`]、**W2-M4** @ `a622a50` [收口 `f0d237e`]、**W2-M5** @ `a920d18` [收口 `feca143`]、**W2-M6** @ `33b0fde` [Wave 2 v0.1 完整交付]）、[`TEST_INFRA.md`](TEST_INFRA.md)、[`TEST_READY.md`](TEST_READY.md)。
- 注意：旧的 Teamwork 会话 ID（95bf6ab7…、75745cab…、3a740d54…、c460262d…）**无法恢复**，新账号必须新开 `/teamwork`，靠磁盘状态续跑。

## 4. 新账号恢复步骤
```bash
git clone https://github.com/wanglongan587/agent-delegate && cd agent-delegate
git fetch --tags && git checkout wip/wave2
pnpm install --frozen-lockfile        # Node >= 22.19；无 node-gyp
bash scripts/restore-teamwork-state.sh
pnpm -r build && pnpm -r typecheck && pnpm -r --workspace-concurrency=1 test   # 期望 674/674 通过（40/602/32，125 suites；需 Linux：WSL/容器；非 root 用户）
env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier all   # 期望 276/276；等单测负载排干（load<3）后再跑
env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS node --disable-warning=ExperimentalWarning tests/e2e-wave2/run-e2e-wave2.mjs   # 期望 5/5（4 suites）
```
环境说明：Windows 原生只能跑 shared/web；daemon 套件依赖 Linux（symlink/setsid/mkfifo/权限位），在 WSL2 Ubuntu 内以**非 root** 用户运行。本机不调用真实 claude/codex/opencode/pi → 以 `packages/daemon/test-harness/fake-*` 仿真桩验收，测试进程必须使用隔离 HOME + 四个 `AGENT_DELEGATE_*_BIN` 绝对路径覆盖。
常用命令：`node tests/e2e/run-e2e.mjs [--tier 1|2|3|4|all]`；`node tests/e2e/self-check.mjs --phase final`。

### 2026-11-28 本地复核

截至本地时间 12:39（历史记录，M4 已于 14:31 关门），M4 为 `IN_PROGRESS`。最新已验证的本地候选是 `f580b33`：三包 build 和 typecheck 通过，WSL 全套测试 150/150（shared 28/28、web 4/4、daemon 118/118）。该候选修正了一处测试符号链接夹具，尚未关闭验收门。两位 reviewer 仍要求处理普通 MCP 调用的原始路径拼写歧义，以及相对根目录的路径分量顺序；修复须通过公开调用链回归。此前的并行 worktree 场景与正向对照已获复核认可，最终提交还需重新运行受实现影响的 Fake CLI 验证并完成审计。复核记录见 `.agents/teamwork/sub_orch_m4_gen4/`。

- 检查点 `56deee7` 在 WSL2 Ubuntu、Node 22.22.1 下完成 build 和 typecheck。普通用户 `adbuilder` 的单元与集成测试通过 141/141（shared 28、web 4、daemon 109）。同一提交以 root 运行时，两项依赖 `0o000` 权限拒绝的断言失败。
- Windows 的 `pnpm -r test` 会因 cmd.exe 对单引号的处理而发现 0 项测试。显式传入 glob 后 shared 28/28、web 4/4、daemon 52/109。观察到的失败包括 win32 缺少 supervisor 后端、符号链接权限不足和缺少 `mkfifo`。验收在 WSL 中进行。
- Windows 诊断时有测试使用了默认 HOME，尝试在临时沙箱建立指向真实 Codex 认证路径的符号链接，创建操作返回 `EPERM`。后续测试进程须使用隔离 HOME、适配器私有目录以及四个指向仓库 Fake CLI 的 `AGENT_DELEGATE_*_BIN`。
- F13 认证文件挂载的实际边界：挂载器以只读方式校验源文件，关闭描述符后创建普通符号链接。子进程通过链接打开文件时遵循源文件权限。与源文件所有者同 UID 的子进程对可写源文件仍有写权限。SPEC、ADR 0003 和最初的挂载设计要求复用软链，测试验证挂载操作保留源文件状态。它们没有验证内核级的子进程写保护。

## 5. 可直接粘贴的续跑提示词（新开会话执行 `/teamwork`）
```
/teamwork [skip-interview] 继续 agent-delegate v0.1（当前分支 wip/wave2：Wave 2 已全部 DONE — W2-M0 @ e99e54a [ae3e48d]、W2-M3 @ 07e709d [93ec568]、W2-M4 @ a622a50 [f0d237e]、W2-M5 @ a920d18 [feca143]、W2-M6 @ 33b0fde；单测 674/674、Wave 1 E2E 276/276、Wave 2 E2E 5/5、self-check 4/4、0 原生二进制）。
先读仓库根目录 HANDOFF.md（重点：第 2 节 W2-M6 & Wave 2 收口与 M6 规范测量环境）、PROJECT.md（Wave 2 Roadmap），
并执行 `bash scripts/restore-teamwork-state.sh` 还原 .agents/teamwork 状态，
再读 .agents/teamwork/ORIGINAL_REQUEST.md 与 .agents/teamwork/orchestrator_w2_1/W2_M6_CLOSEOUT.md。
硬约束不变：纯 pnpm Monorepo；ADR 0001 零 node-gyp；SPEC/GLOSSARY/docs/adr/.gitattributes 不得修改；严禁推 main 或 wip/wave1-checkpoint。
只在 WSL/Linux 以非 root 用户跑 daemon 测试与 E2E；隔离 HOME + 四个 AGENT_DELEGATE_*_BIN 指向 fake-*；不调用真实 CLI。
E2E 必须在无 systemd --user 总线环境下跑（env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS），且等单测负载排干（load<3）后再顺序跑 T1→T4 与 tests/e2e-wave2/run-e2e-wave2.mjs。
PowerShell→WSL 只用单引号或脚本文件。测量在干净私有 worktree（git worktree add --detach），不信任共享克隆的 HEAD。
当前全部 Wave 1 与 Wave 2 里程碑已 DONE，仅余最终独立 Victory Audit / 发布收尾或按用户新指令推进。
```

## 6. 下次换号前（保持可续跑）
```bash
tar -czf docs/handoff/teamwork-state.tar.gz -C .agents teamwork
git add -A && git commit -m "chore: refresh checkpoint" && git push
```
并同步更新本文件第 2 节的进度表。
