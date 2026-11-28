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
| **M4** | F13–F15 沙箱 / AgentDriver 核心 / 权限代理 MCP / Fake CLI 桩 | 🟡 **Iter 7 验证波未完成** |
| M5 | F16–F20 四个 CLI 驱动(claude-code/codex/opencode/pi)、Doctor+Codex 配额、daemon HTTP/WS//mcp+CLI 集成 | ⏳ 未开始 |
| M6 | 跑通全部 276 E2E（Tier 1–4）+ Tier 5 对抗加固 + 独立 Victory Audit | ⏳ 未开始 |

### M4 Iter 7 精确断点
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
