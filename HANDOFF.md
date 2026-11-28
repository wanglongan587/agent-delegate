# HANDOFF — 换账号/换额度后从断点继续

> 本文件让一个**全新账号 / 全新 VM** 仅凭 GitHub 仓库就能从当前断点继续推进 agent-delegate v0.1。
> 检查点分支：`wip/wave1-checkpoint`（基于 `main@2536c07`）。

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
| **M4** | F13–F15 沙箱 / AgentDriver 核心 / 权限代理 MCP / Fake CLI 桩 | 🟡 **授权四文件范围 5/5 PASS（`27d66a2`，152/152）；1 项范围外缺口 OPEN，待用户决定是否允许第 5 个文件** |
| M5 | F16–F20 四个 CLI 驱动(claude-code/codex/opencode/pi)、Doctor+Codex 配额、daemon HTTP/WS//mcp+CLI 集成 | ⏳ 未开始 |
| M6 | 跑通全部 276 E2E（Tier 1–4）+ Tier 5 对抗加固 + 独立 Victory Audit | ⏳ 未开始 |

### M4 精确断点（2026-11-28 本地，`27d66a2`）
- 自 `56deee7` 起 12 个提交，只改 4 个文件：`packages/daemon/src/drivers/core/{trust-guard.ts,drivers-core.test.ts}`、`packages/daemon/src/sandbox/{allow-paths-verifier.ts,sandbox.test.ts}`。Fake CLI 桩、MCP server、broker、supervisor 与受保护文件均未变。
- 验证波（`sub_orch_m4_gen4`，全部针对 `27d66a2`）：reviewer 1/2 `APPROVE`，challenger 1/2 `PASS`（44/44 Fake CLI 矩阵、7/7 WSL 选定测试），auditor `CLEAN` + 构建产物 parity PASS。WSL：build 3/3、typecheck 3/3、测试 **152/152**（shared 28 / daemon 120 / web 4），0 skip/fail/cancel。
- **OPEN（阻塞 M4 关门）**：未配置 `trustContext` 的 MCP 会话在 `mcp-permission-server.ts:492` 跳过 `evaluateTrustPolicy`，直接进入 broker 的 `allow_session` 缓存，而缓存键会对路径做 trim。`56deee7` 已有此问题，非回归。修复需要改第 5 个生产文件 + 在 `drivers-core.test.ts` 补无 `trustContext` 的 `tools/call` 回归。**用户尚未授权**。
- 已记录的既有限制（非门禁失败）：patch 删除行 `--- old` 会被 `tool-categorizer.ts:257–276` 当作额外授权目标（保守多问一次）；认证文件普通符号链接对同 UID 子进程继承源文件写权限；两次快照之间整体存在又消失的兄弟 worktree 无法归因、按保守处理；F15 harness 超时/EOF 时发布 orphan PID、可能重复发信号。按要求本次只做防御性静态挑战，未跑攻击探针。
- 编排器目录：`.agents/teamwork/sub_orch_m4_gen4/`（handoff / GATE_STATUS / DEAD_ENDS）。非 `.md` 的辅助脚本已移出快照。

### M4 Iter 7 历史断点（云端会话，已完成验证，仅存档）
- 实现者 `m4_r7_worker_1` 已交付：`pnpm -r test` 141/141（shared 28 / web 4 / daemon 109），M4 原始测试 3 轮 34/34、0 stderr。仅改动 4 个文件：
  `packages/daemon/src/drivers/core/{trust-guard.ts,drivers-core.test.ts}`、`packages/daemon/src/sandbox/{allow-paths-verifier.ts,sandbox.test.ts}`。
- 验证波：`m4_r7_auditor_1` = **CLEAN**；`m4_r7_challenger_1` 因额度中断；`m4_r7_reviewer_1/2`、`m4_r7_challenger_2` 未写出结论。
- 之前 F15（Fake CLI）与 PermissionBroker 已多轮 clean；剩余边界只在 `trust-guard.ts` 与 `allow-paths-verifier.ts`。
- 子编排器 `sub_orch_m4_2_gen3`（已用 15/20 次 dispatch）；项目编排器目录 `teamwork_preview_orchestrator_m1_m2_4`。
- **建议**：代码未变，沿用 auditor CLEAN；重跑 reviewer×2 + challenger×1~2 即可关闭 M4 → 在 `PROJECT.md` 里程碑表把 M4 标 DONE → 进入 M5。

## 3. 状态文件在哪（为什么要还原）
- `.agents/teamwork/`（编排器/子编排器 BRIEFING、DISPATCH、DEAD_ENDS、GATE_STATUS、各 agent 的 handoff.md/progress.md、`ORIGINAL_REQUEST.md`）被 `.gitignore` 忽略（F1 测试要求它保持忽略），所以**不直接入库**。
- 已打包为受 git 跟踪的快照：[`docs/handoff/teamwork-state.tar.gz`](docs/handoff/teamwork-state.tar.gz)（约 1.4 MB，已扫描无凭据）。
- 还原：`bash scripts/restore-teamwork-state.sh`（目标目录非空会拒绝覆盖）。
- 权威进度表：[`PROJECT.md`](PROJECT.md)（M4 一行仍显示 IN_PROGRESS，属实）、[`TEST_INFRA.md`](TEST_INFRA.md)、[`TEST_READY.md`](TEST_READY.md)。
- 注意：旧的 Teamwork 会话 ID（95bf6ab7…、75745cab…、3a740d54…、c460262d…）**无法恢复**，新账号必须新开 `/teamwork`，靠磁盘状态续跑。

## 4. 新账号恢复步骤
```bash
git clone https://github.com/wanglongan587/agent-delegate && cd agent-delegate
git fetch --tags && git checkout wip/wave1-checkpoint
pnpm install --frozen-lockfile        # Node >= 22.19；无 node-gyp
bash scripts/restore-teamwork-state.sh
pnpm -r build && pnpm -r typecheck && pnpm -r test   # 期望 141/141 通过
```
环境说明：沙箱无 systemd --user，也没有安装 claude/codex/opencode/pi 真实 CLI → 以 `packages/daemon/test-harness/fake-*` 仿真桩验收。
常用命令：`node tests/e2e/run-e2e.mjs [--tier 1|2|3|4|all]`；`node tests/e2e/self-check.mjs --phase final`。

### 2026-11-28 本地复核

截至本地时间 12:39，M4 为 `IN_PROGRESS`。最新已验证的本地候选是 `f580b33`：三包 build 和 typecheck 通过，WSL 全套测试 150/150（shared 28/28、web 4/4、daemon 118/118）。该候选修正了一处测试符号链接夹具，尚未关闭验收门。两位 reviewer 仍要求处理普通 MCP 调用的原始路径拼写歧义，以及相对根目录的路径分量顺序；修复须通过公开调用链回归。此前的并行 worktree 场景与正向对照已获复核认可，最终提交还需重新运行受实现影响的 Fake CLI 验证并完成审计。复核记录见 `.agents/teamwork/sub_orch_m4_gen4/`。

- 检查点 `56deee7` 在 WSL2 Ubuntu、Node 22.22.1 下完成 build 和 typecheck。普通用户 `adbuilder` 的单元与集成测试通过 141/141（shared 28、web 4、daemon 109）。同一提交以 root 运行时，两项依赖 `0o000` 权限拒绝的断言失败。
- Windows 的 `pnpm -r test` 会因 cmd.exe 对单引号的处理而发现 0 项测试。显式传入 glob 后 shared 28/28、web 4/4、daemon 52/109。观察到的失败包括 win32 缺少 supervisor 后端、符号链接权限不足和缺少 `mkfifo`。验收在 WSL 中进行。
- Windows 诊断时有测试使用了默认 HOME，尝试在临时沙箱建立指向真实 Codex 认证路径的符号链接，创建操作返回 `EPERM`。后续测试进程须使用隔离 HOME、适配器私有目录以及四个指向仓库 Fake CLI 的 `AGENT_DELEGATE_*_BIN`。
- F13 认证文件挂载的实际边界：挂载器以只读方式校验源文件，关闭描述符后创建普通符号链接。子进程通过链接打开文件时遵循源文件权限。与源文件所有者同 UID 的子进程对可写源文件仍有写权限。SPEC、ADR 0003 和最初的挂载设计要求复用软链，测试验证挂载操作保留源文件状态。它们没有验证内核级的子进程写保护。

## 5. 可直接粘贴的续跑提示词（新开会话执行 `/teamwork`）
```
/teamwork [skip-interview] 继续执行 agent-delegate 第一波（M1+M2 起，已推进到 M4）。
先读仓库根目录 HANDOFF.md、PROJECT.md、TEST_INFRA.md、TEST_READY.md，
并执行 `bash scripts/restore-teamwork-state.sh` 还原 .agents/teamwork 状态，
再读 .agents/teamwork/ORIGINAL_REQUEST.md 以及最新 orchestrator 目录
(teamwork_preview_orchestrator_m1_m2_4) 与 sub_orch_m4_2_gen3 的 BRIEFING/GATE_STATUS/DEAD_ENDS。
硬约束：旧版 v1.0.0 Python 不保留（纯 Monorepo）；严守 ADR 0001 零 node-gyp 原生依赖；
SPEC.md/GLOSSARY.md/docs/adr/*/.gitattributes 不得修改；每个里程碑必须单测/集成测试全绿（M2 起 Fake CLI 验收）。
不要重做已完成的 M1、E2E-Track、M2、M3。
断点：M4 Iter 7 已交付 141/141 且 auditor CLEAN，需补跑 reviewer×2 + challenger×1~2，通过后把 PROJECT.md 中 M4 标 DONE；
然后依次推进 M5（F16–F20）→ M6（276 条 E2E Tier1–4 全过 + Tier5 对抗加固 + 独立 Victory Audit）。
每完成一个里程碑请 commit 到分支并 push，并更新 HANDOFF.md 与 docs/handoff/teamwork-state.tar.gz
（打包命令：tar -czf docs/handoff/teamwork-state.tar.gz -C .agents teamwork）。
```

## 6. 下次换号前（保持可续跑）
```bash
tar -czf docs/handoff/teamwork-state.tar.gz -C .agents teamwork
git add -A && git commit -m "chore: refresh checkpoint" && git push
```
并同步更新本文件第 2 节的进度表。
