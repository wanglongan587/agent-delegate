# W2-M4 Milestone Closeout Record (`wip/wave2` @ `a622a50`)

- **Branch**: `wip/wave2` (over W2-M3 closeout `93ec568`; `wip/wave1-checkpoint` remains frozen at `6ec59bd68f73627526f49f97dcfe9fff958301c8`)
- **Verified Tip SHA**: `a622a50db3b21549ebc47c22f44bd02cb156c148`
- **Status**: **DONE** (2026-11-30)
- **Next Milestone**: **SPEC M5** (Reactive Planning Engine & Two-Level Git Worktrees: `WorktreeManager`, 6 Planner MCP tools on `McpPermissionServer` gated to `mcpSessionRole === 'planner'`, `DagOrchestrator`, `PlanService` & REST routes)

---

## 1. Commit List (`93ec568..a622a50`, 28 files: `+10,624 / -31`)

1. `db08b27fb42da7dd2fca1a11c33a13bef422df82` (`worker_m4_shared`) — `feat(w2-m4): add shared M4 channel/group/requirement-card DTOs and M4 domain events`
   - `packages/shared/src/api/{channels,index}.ts`: Pure TS + Zod M4 REST DTOs (GroupRoom/PlannerChannel CRUD, ChannelMember CRUD, ChannelMessages & DirectorInstruction posting, `continue`/`pause` controls, `RequirementCard` extract/update/handoff).
   - `packages/shared/src/events/domain-events.ts`: 14 typed M4 WS domain events (`channel.created|updated|deleted`, `channel.member_added|updated|removed`, `message.created`, `group.routing_decision`, `group.turn_state`, `group.paused_for_user`, `group.resumed`, `requirement_card.created|updated|handed_off`) + combined `DOMAIN_EVENT_TYPES` / `DomainEventSchema`.
   - `packages/shared/src/api/api.test.ts` & `packages/shared/src/events/events.test.ts`: `37/37` shared tests + `F2`/`F3` compliance PASS.
2. `4ae90ede961263cd90e090a24e90b8962c827e76` (`worker_m4_prereqs`) — `feat(w2-m4): add M4 DB helpers, DriverRunService extensions, and Fake CLI scenarios`
   - `packages/daemon/src/db/repositories/channels.ts` & `channels-m4.test.ts`: Added `RoomAgentSessionsRepository.clearCliSession` and `MessagesRepository.listRecent` (zero V1 schema changes; `migrations.ts` & `db.test.ts` 15-table assertion untouched).
   - `packages/daemon/src/server/driver-run-service.ts` & `driver-run-service-m4.test.ts`: Added `suppressBusEvents`, `waitForRun()` + `DriverRunCompletion` (`text`, `failureReason`), `disposeAll()` clean settlement, and `{ readOnly: req.readOnly === true || req.disableAllTools === true }` forwarding to `verifyAllowPaths`.
   - `packages/daemon/test-harness/{scenario-controller.mjs,fake-claude,fake-codex,fake-opencode,fake-pi}` & `packages/daemon/src/drivers/core/fake-cli-harness-m4.test.ts`: Strictly additive `[scenario:stale-session]`, `[scenario:group-route]`, and `[scenario:extract-requirement-card]` handlers (11 Wave 1 scenarios and `fake-cli-harness.test.ts` untouched; `0755` & LF preserved).
3. `8380899f5f6130eb50c352aff2d03ad0ef1ce12f` (`worker_m4_engine`) — `feat(w2-m4): implement delta-envelope, group-router, requirement-extractor, and tests`
   - `packages/daemon/src/group/delta-envelope.ts`: `@displayName`/`@agentId` mention parser, deterministic `grp_${channelId}_${rosterAgentId}` session IDs, room-mode & `[🎬 Director]` & anti-impersonation instructions, incremental `[User]`/`[AgentName]`/`[🎬 Director]`/`[System]` transcript via `listAfterId`, `tool_call_*` -> `metadata.inspectedFiles` collapse, `mcpSessionRole: 'group_member'` + `readOnly: true` / `workspaceBound: false` enforcement, single-retry stale-session recovery with safe `pi-agent/session.jsonl` unlink.
   - `packages/daemon/src/group/group-router.ts`: 3-tier moderator router (`L0` 0ms deterministic -> `L2` optional HTTP LLM API -> `L1` lazy mutex-serialized toolless warm CLI session with `suppressBusEvents: true` -> deterministic round-robin fallback).
   - `packages/daemon/src/group/requirement-extractor.ts`: Optional L2/silent-CLI structured extraction + deterministic fallback, `RepoRelativeAllowPathSchema` sanitization, `PATCH` validation, transactional `store.withTransaction` `handoff` to `PlannerChannel` with bidirectional `system` link messages (`409` if already handed off / archived).
   - `packages/daemon/src/group/{envelope-router,requirement-extractor}.test.ts`.
4. `1b2ca60041412f2169ca40a47a687b4f47376a5d` (`worker_m4_service_routes`) — `feat(w2-m4): implement GroupService, M4 REST routes, wiring, and tests`
   - `packages/daemon/src/group/{group-service,index}.ts` & `group-service.test.ts`: Channel/Member/Message/Director/Continue/Pause CRUD & serialized per-channel turn loops (`abortAll()` + `whenIdle()`, `maxAutoTurns` CHECK clamping, `BUILTIN_ROOM_TEMPLATES` support, `400` planner member/director/continue/pause rejection, `409` duplicate member).
   - `packages/daemon/src/server/{m4-routes,index}.ts`, `m4-routes.test.ts`, `cli/m5-serve-config.ts`, `src/index.ts`: All 20 `daemon_bearer` M4 endpoints, `EventBus` domain event publishing, zero boot CLI spawns / `events_log` writes, and ordered `dispose()` (`groups.abortAll()` -> `runs.disposeAll()` -> `groups.whenIdle()` -> `presets.whenIdle()` -> `mcpServer.close()` -> `permissionBroker.disposeAll()`).
5. `4b6cf5f34ba02a321fe35c13d3ac5d907580005c` (`worker_m4_fix_1`, R1/R2 Remediation) — `fix(w2-m4): harden readOnly retry, prompt-echo extraction, mid-turn cursor, and router/pause edge cases`
   - Added `DriverRunPolicyFailureKind` (`'allow_paths_violation' | 'permission_denied'`) + `isPolicyFailureCompletion` blocking stale-session retry on Turn 2+ `readOnly`/permission violations (`challenger_1` Bug 1 High).
   - Removed literal `"..."` JSON template from `RequirementExtractor.buildExtractionPrompt`, added `isPlaceholderText` rejection, and merged `validRawPaths` with `fallback.relatedCodePaths` (`challenger_1` Bug 2 Medium).
   - Clamped `lastSeenMsgId` below concurrent mid-turn messages (`reviewer_1` Medium), wired `statePaths` into `GroupRouter` for L1 Pi `session.jsonl` cleanup, updated `deterministicFallback` backward scan past trailing director/user messages, and aligned `updateGroupRoom` abort ordering.
6. `a622a50db3b21549ebc47c22f44bd02cb156c148` (`worker_m4_fix_2`, R3 Remediation) — `fix(w2-m4): filter own messages on non-recovery resumed turns and harden tryL1`
   - Filtered own prior agent messages (`!(m.senderType === 'agent' && m.senderAgentId === input.agent.id)`) on non-recovery resumed turns (`hadPriorSession === true`) while keeping `maxInputMsgId` unfiltered and `fullMessages` unfiltered on stale-session recovery (`reviewer_1_r2` Major duplicate-own-message regression), replaced `Math.min(...)` with `concurrentUnseen[0]!.id`, and shared `isPolicyFailureCompletion` into `GroupRouter.tryL1`.

---

## 2. R3 5-Seat Verification Wave Verdicts (`a622a50db3b21549ebc47c22f44bd02cb156c148` — 5/5 PASS)

- **`auditor_1_r3`** (`b37f8c04...`): **CLEAN** — 0 diffs in frozen/protected files (`SPEC.md`, `GLOSSARY.md`, `docs/adr/*`, `.gitattributes`, `tests/e2e/**`, `migrations.ts`, `db.test.ts`, `fake-cli-harness.test.ts`, `PROJECT.md`, `HANDOFF.md`, `.agents/teamwork/`); `v1.0.0`=`dbe6bcb`, `wip/wave1-checkpoint`=`6ec59bd`; 0 `any`/`as unknown as`/`.skip`/`.todo`/`.only`/empty `catch`/native deps; `shared` **37/37**, targeted daemon M4 + anchor **57/57**.
- **`reviewer_1_r3`** (`072b9bc8...`): **APPROVE** — Verified own-message filter + fresh/stale-recovery edge cases + `tryL1` `isPolicyFailureCompletion`; **53/53** focused M4 + shared + compliance + independent adversarial edge probes.
- **`reviewer_2_r3`** (`d3c580d9...`): **APPROVE** — Full-suite WSL2 verification: `build` exit `0`, `typecheck` exit `0`, `pnpm -r test` **594/594** (`shared 37/37`, `web 4/4`, `daemon 553/553`), `self-check.mjs` **4/4** gates; 0 quality violations across 9,847 added package lines.
- **`challenger_1_r3`** (`88632976...`): **PASS** — **7/7** adversarial probe groups PASS: 5-turn mid-turn cue own-filter, empty-after-filter + concurrent cue, stale-session full replay (`claude`/`pi`), Bug 1 Git & plain-dir 5-fault matrix (`runsCount: 1`), `tryL1` policy guard, Bug 2 `RequirementExtractor` placeholders & path merge, live HTTP concurrent storm (`0` 5xx, `runningProcs: 0`), + **594/594** tests.
- **`challenger_2_r3`** (`dd77478d...`): **PASS** — Live `agent-delegate.js daemon serve` full matrix: 0 cold-boot events/unsolicited CLI calls, **`419/419`** contiguous WS `seq_id` + `after_seq=209` replay, all 4 adapters (`claude-code`, `pi`, `codex`, `opencode`) in `GroupRoom`, `logs/<runId>/agent.jsonl` incremental delta proof, live mid-turn `director` cue delivered w/o own-reply echo, `[scenario:hang]` abort, `readOnly` tamper no-retry, extraction + confirm + handoff + `409`, clean `shutdown` & `SIGTERM`.

---

## 3. Drained Single-Window WSL Full Acceptance (`a622a50db3b21549ebc47c22f44bd02cb156c148`)

Executed by `worker_m4_acceptance_1` (`ec0ebffc...`) in clean detached worktree `/tmp/ad-w2-m4-accept` as non-root `adbuilder` with isolated `HOME`/`TMPDIR`, 4 `fake-*` CLI binaries, `flock /tmp/ad-daemon-build.lock`, and `env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS`:

- **Offline Install / Build / Typecheck**: `pnpm install --offline --frozen-lockfile` (`97/97` reused, `1.8s`), `pnpm -r build` (`13s`), `pnpm -r typecheck` (`1s`) — exit `0` (`@agent-delegate/shared`, `@agent-delegate/daemon`, `@agent-delegate/web`).
- **E2E Self-Check (`tests/e2e/self-check.mjs`)**: **4/4 PASS** (`14s`: 276 registered E2E tests, 24 PIDs reaped, 0 leaked `/tmp` dirs).
- **Unit & Integration (`pnpm -r test`)**: **594/594 PASS** (`43s` — `shared 37` / `daemon 553` / `web 4`; 0 fail/skip/todo).
- **Loadavg Drain**: `/proc/loadavg` 1-min drained from `9.68` to **`2.71`** (`< 3.0`) before E2E.
- **Sequential E2E (`tests/e2e/run-e2e.mjs --tier all`)**: **276/276 PASS** (`143.02s`: T1 `120/120`, T2 `120/120`, T3 `24/24`, T4 `12/12`; 0 fail/skip/todo; **0 Wave 1 regressions**).
- **Cleanup**: `/tmp/ad-w2-m4-accept` and all `/tmp/ad-w2-*` worktrees removed (`git -C /home/adbuilder/agent-delegate worktree list` clean).

---

## 4. Non-Blocking Caveats & Observations (0 Blockers)

1. `GroupService.updateGroupRoom` remains synchronous (matching `m4-routes.ts` and `group-service.test.ts`), initiating `driverRunService.abort(activeRunId)` before `abortController?.abort()` (whereas `POST /api/channels/:id/pause` awaits `driverRunService.abort`).
2. `m5-serve-config.ts` does not wire `l2Config` by default; L2 HTTP LLM routing/extraction is covered via loopback HTTP stubs in unit/integration tests.
3. Real upstream `claude`/`codex`/`opencode`/`pi` CLIs were never invoked per project isolation rules.
4. Windows `d:\project\agent-delegate\node_modules` had its `.pnpm` link metadata overwritten during `worker_m4_acceptance_1`'s initial quoting failure; cleanly restored offline (`pnpm --dir d:\project\agent-delegate install --offline --frozen-lockfile`, `0` lockfile diff, Windows `pnpm -r typecheck` `3/3` PASS) during closeout.

---

## 5. Protected File & Blob Verification

- `SPEC.md`, `GLOSSARY.md`, `docs/adr/*`, `.gitattributes`, `tests/e2e/**`: **0 bytes modified**.
- Git tag `v1.0.0`: intact at `dbe6bcb9d4a532de7483b80d841174e9136f5bda`.
- Frozen branch `wip/wave1-checkpoint`: intact at `6ec59bd68f73627526f49f97dcfe9fff958301c8`.
- `.agents/teamwork/` hygiene: recursive check confirmed **0 non-`.md` files**.
