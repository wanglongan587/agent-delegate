# W2-M5 Milestone Closeout Record (`wip/wave2` @ `a920d18`)

- **Branch**: `wip/wave2` (over W2-M4 closeout `f0d237e`; `wip/wave1-checkpoint` remains frozen at `6ec59bd68f73627526f49f97dcfe9fff958301c8`)
- **Verified Tip SHA**: `a920d184276501acc16a7b061c7e36929e0d2d8c`
- **Status**: **DONE** (2026-11-30)
- **Next Milestone**: **SPEC M6** (Three-Column React SPA `packages/web` + `DaemonServer` static SPA hosting `static-spa.ts` + Wave 2 full-chain E2E `tests/e2e-wave2/` + Wave 1 `276/276` E2E + independent Victory Audit)

---

## 1. Commit List (`f0d237e..a920d18`, 42 files: `+17,004 / -35`)

1. `5b673eaa28affc2e601f070483ebc861044d5bdb` (`worker_m5_shared_core`, `c0ea6335...`) — `feat(w2-m5): add shared M5 contracts, planner MCP role isolation, and driver/trust plumbing`
   - `packages/shared/src/api/{plans,index}.ts`: Pure TS + Zod M5 REST DTOs (`ListPlans*`, `PlanDetailResponseSchema`, `ApprovePlan*` with optional `baselineMode` preserving `409 DIRTY_WORKING_TREE`, `PausePlan*`, `ResumePlan*`, `CancelPlan*`, `PlanDiff*` including `dirtySnapshotCommit`, `MergePlan*`, `CreatePlanPr*`, `PauseSubtask*`, `ContinueSubtask*`, `ReassignSubtask*`, `SubtaskLogs*`) with zero `node:*`/DOM imports and full `GLOSSARY.md` compliance.
   - `packages/shared/src/events/domain-events.ts`: Added `M5_DOMAIN_EVENT_TYPES` (15 events: `plan.*`, `subtask.*`, `subtask_run.*`, `worktree.*`) into `DOMAIN_EVENT_TYPES` & `DomainEventSchema`.
   - `packages/daemon/src/drivers/core/mcp-permission-server.ts` & `mcp-permission-server-m5.test.ts`: Added `PlannerMcpToolHandlers`, `setPlannerToolHandlers`, strict `session.mcpSessionRole === 'planner'` registration of the 6 `PLANNER_MCP_TOOLS`, `req.auth.scopes` enforcement, and pre-dispatch JSON-RPC `-32601` guard (`evaluateRestrictedPlannerToolGuard`) across both Node HTTP and Hono Web `Request` (single + batch frames).
   - `packages/daemon/src/server/driver-run-service.ts`, `drivers/core/{trust-guard,types}.ts`, `drivers/{claude-code,codex,opencode,pi}/*`, `driver-run-service-m5.test.ts`: Added `personaPromptOverride`, `allowedMcpTools` (populated strictly for `mcpSessionRole === 'planner'`, forwarded through `TrustGuard` `claudeAllowedTools` & `ClaudeCodeDriver.trustContextFor`), and explicit opt-in `allowWholeWorkspace` (default `false` preserving `pi-driver.test.ts`).
2. `8d5c3b4340d5b8e45ea35b67c96fcec46c31568e` (`worker_m5_worktree`, `2436b071...`) — `feat(w2-m5): implement WorktreeManager two-level git worktree lifecycle`
   - `packages/daemon/src/planner/worktree-manager.ts` & `worktree-manager.test.ts` (18 real-git tests): `WorktreeManager` with scrubbed env, `git --no-optional-locks`, `inspectRepoState`, `409 DIRTY_WORKING_TREE` when `baselineMode` omitted, lossless `dirty_snapshot` (tracked + untracked) using isolated temporary `GIT_INDEX_FILE` (`read-tree` + `add -A` + `write-tree` + `commit-tree`) leaving main `.git/index` & working tree byte-for-byte untouched, `integration/<planId>` + `subtask/<planId>/<subtaskId>` creation + `worktreeInitHook` rollback on failure, per-`planId` `withPlanLock` serialization mutex, `verifySubtaskAllowPaths` (`allowWholeWorkspace` when `[]`, `.git` & symlink containment), `acceptAndMergeSubtask` (`allow_paths_violation` abort retaining worktree, `merge_conflict` `conflictFiles`/`conflictDetails` + `merge --abort` retaining worktree), `getPlanDiff` / `getSubtaskDiff` (live & post-GC), `mergeIntegrationToTarget` (`merge_commit`/`squash`/`ff_only` + dirty-main guard), `createPullRequest`, and full worktree/branch GC retaining DB metadata.
3. `691749ad53cc524e890e24ea16e57c716a74fb13` (`worker_m5_planner_engine`, `106de3c8...`) — `feat(w2-m5): implement Planner MCP tools, DagOrchestrator, PlanService, and M4 hooks`
   - `packages/daemon/src/planner/planner-mcp-tools.ts` & `planner-mcp-tools.test.ts`: All 6 Planner MCP tool handlers (`list_roster_agents`, `propose_plan`, `update_plan_dag`, `inspect_subtask`, `review_subtask`, `submit_final_delivery`) strictly validated against `PLANNER_MCP_TOOLS` & `dag-validation.ts`.
   - `packages/daemon/src/planner/dag-orchestrator.ts` & `dag-orchestrator.test.ts`: Deterministic DAG scheduler (`isSubtaskReadyByDeps`), global + per-adapter + `CodexQuotaClient` (`20s` TTL cache invalidated on `rate_limited`) concurrency gate, `RosterAgent` + `ephemeralSpec` sandbox lifecycle & disposal, `verifyCommand` (`-pgid` kill) + `verifySubtaskAllowPaths`, `PermissionBroker` suspension tracking without violating SQLite `subtasks.status` CHECK, `processRunsRepo.findById` FK guard, `rate_limited` worktree/`cliSessionId` preservation, and 4-trigger debounced reactive Planner wakeup (`RoomAgentSessionsRepository` `(plannerChannelId, plannerAgentId)` reuse, `pi` `400 UNSUPPORTED_PLANNER_ADAPTER` rejection, stale-session recovery, `abortAll()` / `whenIdle()`).
   - `packages/daemon/src/planner/{plan-service,index}.ts` & `plan-service.test.ts`: Full M5 service APIs, mid-flight steering (`pause`/`resume`/`cancel` plan, `pause`/`continue`/`reassign` subtask), log/diff/merge/PR orchestration, and `IntegrationWorktree`/`SubtaskWorktree` status derivation.
   - `packages/daemon/src/group/{group-service,requirement-extractor}.ts`: Minimal optional `onPlannerMessage`, `onBeforeDeletePlannerChannel`, and `onPlannerHandoff` hooks (standalone M4 tests untouched).
4. `091bc3d9f233b7a72205404efa6a25124ad07ec6` (`worker_m5_routes_harness`, `8f2447f6...`) — `feat(w2-m5): add M5 plan REST routes, m5-serve-config composition, and fake CLI M5 harness`
   - `packages/daemon/src/server/{m5-plan-routes,index}.ts`, `packages/daemon/src/index.ts`, `m5-plan-routes.test.ts`: All 14 `daemon_bearer` M5 REST endpoints (`GET /api/workspaces/:workspaceId/plans`, `GET /api/plans/:id`, `POST /api/plans/:id/{approve,pause,resume,cancel,merge,create-pr}`, `GET /api/plans/:id/diff`, `POST /api/subtasks/:id/{pause,continue,reassign}`, `GET /api/subtasks/:id/{diff,logs}`).
   - `packages/daemon/src/cli/m5-serve-config.ts`: Composition wiring (`WorktreeManager`, `DagOrchestrator`, `PlanService`, `PlannerMcpTools`, M4 hooks, `createM5PlanRoutes`), zero cold-boot spawns/writes, and 6-step ordered `dispose()`.
   - `packages/daemon/test-harness/{scenario-controller.mjs,mcp-http-client.mjs,fake-claude,fake-codex,fake-opencode,fake-pi}` & `fake-cli-harness-m5.test.ts`: Strictly additive `M5_SCENARIO_NAMES` (`['planner-mcp', 'worktree-edit', 'allow-paths-violation']`) preserving `SCENARIO_NAMES` (11), `M4_SCENARIO_NAMES` (3), `100755` permissions, and LF (`CR=0`).
5. `e0fd1dce8775c954e5251a862186921cb9ba3d4b` (`worker_m5_fix_pre_wave`, `df1da95b...`) — `fix(w2-m5): scope driver disposeSession by sessionId and keep planner cwd on repoPath`
   - Fixed cross-session `disposeSession(sessionId)` abort in `ClaudeCodeDriver` and `PiDriver` (`inFlight` scoped by `sessionId`), and anchored `DagOrchestrator.executePlannerRun` `cwd` consistently on `workspace.repoPath` (avoiding `--resume` cwd mismatch & false-positive `readOnly` `verifyAllowPaths` failures during `review_subtask` merges), with 3 RED->GREEN regression tests.
6. `a920d184276501acc16a7b061c7e36929e0d2d8c` (`worker_m5_fix_iter2`, `1fcfbc1b...`) — `fix(w2-m5): exclude cancelled required subtasks in validateFinalDeliveryReadiness`
   - Fixed Iteration 1 `challenger_1` `BUG-1`: updated `validateFinalDeliveryReadiness` (`packages/shared/src/mcp/dag-validation.ts:278-303`) to exclude `s.status === 'cancelled'` from `unmergedRequired` while rejecting zero-merged / all-cancelled plans, with unit (`mcp.test.ts`) + live MCP SDK (`planner-mcp-tools.test.ts`) regression tests.

---

## 2. Iteration 2 5-Seat Verification Wave Verdicts (`a920d184276501acc16a7b061c7e36929e0d2d8c` — 5/5 PASS)

*(Iteration 1 on `e0fd1dc` achieved 4/5 PASS with `challenger_1` FAIL on `BUG-1`; `a920d18` fixed `BUG-1`, and all 5 seats re-verified cleanly on `a920d18`.)*

- **`reviewer_1_r2`** (`217728f2...`): **APPROVE** — Verified `BUG-1` fix (`a920d18`) + worktree/MCP/driver invariants; `@agent-delegate/shared` **40/40**, focused M5 daemon **88/88** (12 suites), 0 Critical/Major.
- **`reviewer_2_r2`** (`1b9477b0...`): **APPROVE** — Full-suite WSL2 verification: `build` exit `0`, `typecheck` exit `0`, `pnpm -r test` **636/636** (`shared 40/40`, `web 4/4`, `daemon 592/592`), `self-check.mjs` **4/4** gates; 0 Critical/Major.
- **`challenger_1_r2`** (`181f94c9...`): **PASS** — All 7 adversarial probes PASS: `409` vs lossless `dirty_snapshot` SHA-256 unchanged, dual `allow_paths` + symlinks/nested `.git` + `allowPaths: []`, `merge_conflict` clean abort, 8x concurrent `accept_and_merge` mutex, init-hook rollback, merge/cancel GC + `cleaned` audit, non-planner `-32601` single+batch + `403` `daemon_token`, `BUG-1` cancelled required subtask + all-cancelled rejection + 5 edge checks.
- **`challenger_2_r2`** (`9f607bc5...`): **PASS** — Live `packages/daemon/bin/agent-delegate.js daemon serve --port 0` probes: cold boot (`0` events/PIDs), full reactive DAG (`fake-claude` planner, `PermissionBroker` suspend/approve, downstream `ephemeralSpec` `pi` strictly after merges, `diff`/`logs`, merge+GC, WS `seq_id` `1..183` & first-frame auth `after_seq: 91` replay `92`), live `BUG-1` steering 3A/3B/3C, `dirty_snapshot`, `rate_limited` preservation, `pause`/`resume`/`continue`/`cancel` GC, `request_changes` rework, live `merge_conflict`, non-planner `-32601`, clean shutdown (`stderrBytes: 0`, `PRAGMA integrity_check === "ok"`).
- **`auditor_1_r2`** (`7ef74472...`): **CLEAN** — 0 frozen/protected diffs across `f0d237e..a920d18`; `v1.0.0`=`dbe6bcb`, `wip/wave1-checkpoint`=`6ec59bd`; 0 `any`/`as unknown as`/`.skip`/`.todo`/`.only`/TS empty `catch`/native deps/weakened assertions; `shared` **40/40**, 9 daemon M5+DB suites **49/49**.

---

## 3. Drained Single-Window WSL Full Acceptance (`a920d184276501acc16a7b061c7e36929e0d2d8c`)

Executed by `worker_m5_acceptance_1` (`0b4ba647...`) in clean detached worktree `/tmp/ad-w2-m5-accept` as non-root `adbuilder` with isolated `HOME`/`TMPDIR`, 4 `fake-*` CLI binaries, `flock /tmp/ad-daemon-build.lock`, and `env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS`:

- **Offline Install / Build / Typecheck**: `pnpm install --offline --frozen-lockfile` (`97` packages, `3s`), `flock /tmp/ad-daemon-build.lock pnpm -r build` (`15s`), `pnpm -r typecheck` (`1s`) — exit `0` (`@agent-delegate/shared`, `@agent-delegate/daemon`, `@agent-delegate/web`).
- **E2E Self-Check (`tests/e2e/self-check.mjs`)**: **4/4 PASS** (`14s`: 276 registered E2E tests, 24 PIDs reaped, 0 leaked `/tmp` dirs).
- **Unit & Integration (`pnpm -r test`)**: **636/636 PASS** (`46s` — `shared 40` / `daemon 592` / `web 4`; 0 fail/cancelled/skipped/todo; baseline 594 -> 636, +42).
- **Loadavg Drain**: `/proc/loadavg` 1-min drained from `5.36` to **`2.75`** (`< 3.0`) over `40s` before E2E.
- **Sequential E2E (`tests/e2e/run-e2e.mjs --tier all`)**: **276/276 PASS** (`146.84s`: T1 `120/120`, T2 `120/120`, T3 `24/24`, T4 `12/12`; 0 fail/skip/todo; **0 Wave 1 regressions**).
- **Cleanup**: `/tmp/ad-w2-m5-accept`, `/tmp/ad-w2-m5-accept-iso`, and all `/tmp/ad-w2-*` entries removed; closeout also removed pre-existing WSL detached worktree `/home/adbuilder/agent-delegate/8d5c3b4340d5b8e45ea35b67c96fcec46c31568e` (`6a2c90f`) and pruned worktrees.

---

## 4. Non-Blocking Caveats & Observations (0 Blockers)

1. `POST /api/plans/:id/create-pr` was verified with injectable `PrCommandRunner` and real-git failure mapping rather than live GitHub network calls.
2. Real upstream `claude`/`codex`/`opencode`/`pi` CLI binaries were never invoked per project isolation rules.
3. Calling `getPlanDiff` after `mergePlan(..., cleanupWorktrees: true)` deletes `integration/<planId>` returns `GIT_COMMAND_FAILED` post-GC (`SPEC.md §3.4(4)` reviews Total Diff pre-merge).
4. Closeout removed 6 zero-byte untracked `_tmp_*` files at Windows repo root (preserving `.nyc_output/`), restored Windows `node_modules` offline (`pnpm --dir d:\project\agent-delegate install --offline --frozen-lockfile`, `0` lockfile diff, `pnpm -r typecheck` PASS), and removed/pruned the unrelated detached WSL worktree `8d5c3b4340d5b8e45ea35b67c96fcec46c31568e`.

---

## 5. Protected File & Blob Verification

- `SPEC.md`, `GLOSSARY.md`, `docs/adr/*`, `.gitattributes`, `tests/e2e/**`: **0 bytes modified**.
- Git tag `v1.0.0`: intact at `dbe6bcb9d4a532de7483b80d841174e9136f5bda`.
- Frozen branch `wip/wave1-checkpoint`: intact at `6ec59bd68f73627526f49f97dcfe9fff958301c8`.
- `.agents/teamwork/` hygiene: recursive check confirmed **0 non-`.md` files**.
