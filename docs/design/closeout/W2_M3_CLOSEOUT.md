# W2-M3 Milestone Closeout Record (`wip/wave2` @ `07e709d`)

- **Branch**: `wip/wave2` (over W2-M0 closeout `ae3e48d`; `wip/wave1-checkpoint` remains frozen at `6ec59bd68f73627526f49f97dcfe9fff958301c8`)
- **Verified Tip SHA**: `07e709ddd2c57d926dd70f27ce80528e27ecbe0e`
- **Status**: **DONE** (2026-11-29)
- **Next Milestone**: **SPEC M4** (Multi-Agent Group Chat & Moderator Engine: `L0/L1/L2` 3-layer routing, `DeltaEnvelope` incremental transcript, `room_agent_sessions` reuse, 3 room modes, director cues, `RequirementCard` extraction)

---

## 1. Commit List (`ae3e48d..07e709d`, 35 files: `+8592 / -68`)

1. `85845eef2be46e12fdd9e8d4a5076169eaed164a` (`worker_m3_shared_1`) — `feat(w2-m3): add shared M3 DTOs, domain events, skill path helpers, and service errors`
   - `packages/shared/src/domain/primitives.ts`: `SAFE_SKILL_NAME_REGEX`, `SafeSkillNameSchema`, `MAX_MEMORY_MARKDOWN_BYTES` (`1 MiB`), pure-ES2023 `getUtf8ByteLength`, `MemoryMarkdownSchema` (zero `Buffer`/`TextEncoder`/`node:*`/`enum`).
   - `packages/shared/src/api/{workspaces,roster,driver-runs,index}.ts` & `packages/shared/src/events/{domain-events,index}.ts`: complete M3 REST DTOs, repo-less `.superRefine` guards, `CreateDriverRunRequestSchema` backwards-compatible optional `adapterId` + `rosterAgentId?` + `skillIds?`, 13 typed `M3DomainEventSchema` WS events, plus `api.test.ts` & `events.test.ts`.
   - `packages/daemon/src/config/{state-paths,config.test}.ts` & `packages/daemon/src/services/service-errors.ts`: `validateSkillName`, `resolveSkillDir`, `resolveSkillMdPath`, `DaemonServiceError`, `isSqliteForeignKeyError`, `isSqliteUniqueError`.
2. `3e28f6d54bf978f40e3d6fdddbd5e675a3da3a1d` (`worker_m3_ws_roster_1`) — `feat(w2-m3): add memory-files, WorkspaceService, RosterService, and tests`
   - `packages/daemon/src/services/memory-files.ts`: `O_NOFOLLOW` `1 MiB` safe Markdown memory read/write (`0600` atomic write, `noOverwrite` init, safe delete).
   - `packages/daemon/src/services/workspace-service.ts`: Git-bound vs repo-less CRUD, `git rev-parse --is-inside-work-tree` & `symbolic-ref` branch detection, `WorkspaceMemory` CRUD + symlink-safe bidirectional repo-doc sync (`from_repo` / `to_repo`).
   - `packages/daemon/src/services/roster-service.ts`: `RosterAgent` CRUD, `skillIds` & `mcpRefs` validation, `409 ROSTER_AGENT_IN_USE` FK protection (preserving `memories/agents/<id>.md`), `AgentMemo` read/write.
   - `packages/daemon/src/services/workspace-roster.test.ts`: 11 unit/integration tests.
3. `6e1028b311464b64d4eab96fcd81323bd5663b7d` (`worker_m3_skills_presets_1`) — `feat(w2-m3): add skill-frontmatter, SkillService, builtin presets, PresetInitializer, services barrel, and tests`
   - `packages/daemon/src/services/skill-frontmatter.ts`: pure-TS YAML frontmatter parser/formatter.
   - `packages/daemon/src/services/skill-service.ts`: Central `<stateDir>/skills/<name>/SKILL.md` + `skills_index` CRUD (`409` duplicate name), `scanLocalSkills` across 6 local skill roots (never opening `auth.json`/`.credentials.json`), `importLocalSkills` with Phase 1 tree/depth/entry/UID/symlink-escape pre-validation + Phase 2 atomic deep-copy (`0700`/`0600`, zero symlinks), and transactional `deleteSkill` pruning `roster_agents.skillIds`.
   - `packages/daemon/src/services/{builtin-presets,preset-initializer,index}.ts`: 3 builtin skills (`grilling`, `tdd`, `code-review`), 5 core `RosterAgent` presets (`Main Planner`, `Backend Executor`, `Frontend Executor`, `Code Reviewer`, `Test Expert`) dynamically bound to `DoctorReport` (safe `0`-CLI fallback), 3 `GroupRoom` templates (`Tech Proposal Review` `'consensus'`, `Red-Blue Debate` `'debate'`, `Free Roundtable / Roleplay` `'roleplay'`), marker-gated startup idempotency (`presets_v1_initialized.json`, `emitEvents: false`), user-edit preservation, and `whenIdle()` shutdown hook.
   - `packages/daemon/src/services/skill-preset.test.ts`: 10 unit/integration tests.
4. `07e709ddd2c57d926dd70f27ce80528e27ecbe0e` (`worker_m3_routes_runs_1`) — `feat(w2-m3): add M3 REST routes, DriverRunService enrichment, MCP session roles, and serve wiring`
   - `packages/daemon/src/drivers/core/mcp-permission-server.ts` & `claude-code-driver.ts`: `mcpSessionRole` (`'planner' | 'executor' | 'group_member'`, default `'executor'`) preserved across `registerSession`, `updateSessionRun`, and `ClaudeCodeDriver.startTurn()`.
   - `packages/daemon/src/drivers/core/tool-categorizer.ts`, `claude-code-driver.ts`, `pi-driver.ts`: `allowMultiline?: boolean` (default `false`) on `assertSafeCliFlagValue` permitting `\t`/`\n`/`\r` ONLY for `--append-system-prompt` while rejecting `\x00`/`\x1b`/other C0/DEL/C1 controls and keeping single-line flags strict.
   - `packages/daemon/src/server/driver-run-service.ts` & `m5-routes.ts`: permissive `workspaceId` fallback (preserving Wave 1 synthetic IDs like `'ws-test'`), strict `rosterAgentId` (`404`/`400`) & `skillIds` (`400`) resolution, `TrustMode` precedence, `sb.systemPromptContent` delivery to drivers, and `mcpSessionRole`/`agentId`/`subtaskId` forwarding.
   - `packages/daemon/src/server/{m3-routes,m3-test-fixture,index}.ts`, `packages/daemon/src/cli/m5-serve-config.ts`, `packages/daemon/src/index.ts`: all 24 `daemon_bearer` M3 REST endpoints, `EventBus` domain event publishing, and non-blocking startup preset hook chained onto `doctor.startStartupScan()` with `whenIdle()` awaited before `store.close()`.
   - `packages/daemon/src/server/{m3-routes.test,driver-run-service-m3.test}.ts`: full HTTP/WS/sandbox/fake-CLI integration tests.

---

## 2. 5-Seat Verification Wave Verdicts (`07e709ddd2c57d926dd70f27ce80528e27ecbe0e` — 5/5 PASS)

- **`auditor_1`** (`91130a5a...`): **CLEAN** — 0 edits to frozen files (`SPEC.md`, `GLOSSARY.md`, `docs/adr/*`, `.gitattributes`, `tests/e2e/**`, `migrations.ts`, `db.test.ts`, `PROJECT.md`, `HANDOFF.md`); `v1.0.0`=`dbe6bcb`, `wip/wave1-checkpoint`=`6ec59bd`; 0 `any`/`as unknown as`/`.skip`/`.todo`/`.only`/empty `catch`/native deps; `build` & `typecheck` exit `0`, `shared` `33/33`, `daemon` `525/525`.
- **`reviewer_1`** (`fa408903...`): **APPROVE** — Code/security/sandbox/contract review across all 35 files; `shared` `33/33`, focused `daemon` `69/69` (16 suites); 0 Critical/Major findings.
- **`reviewer_2`** (`d4bcf04e...`): **APPROVE** — Full-suite WSL verification: `build` exit `0`, `typecheck` exit `0`, `pnpm -r test` **562/562** (`shared 33/33`, `web 4/4`, `daemon 525/525` incl. `m6-scan-budget.test.js`), `self-check.mjs` **4/4**.
- **`challenger_1`** (`dc46d9a5...`): **PASS** — **12/12** adversarial probes passed: traversal/symlinks/FIFO/depth 16 vs 17/entries 1000 vs 1001/`0000` `auth.json` non-read/`0700`+`0600` modes, `O_NOFOLLOW`, `1_048_576` vs `1_048_577` UTF-8 emoji boundary, repo-less & repo-sync symlink escape, `409` FK w/ memo intact, `allowMultiline`, `'planner'` MCP role preservation, concurrent POST races.
- **`challenger_2`** (`6623c4a6...`): **PASS (CONFIRMED CLEAN)** — Real `agent-delegate.js daemon serve` across restarts with isolated `HOME` & fake CLIs: `405ms` cold boot, `latestSeqId: 0` on boot, user-edit preservation & delete non-resurrection, `POST /api/presets/init` restore, full M3 chain + `DriverRun` omitting `adapterId` (`claude-code`, `pi`, `codex`) + Wave 1 `ws-synthetic`, contiguous WS `seq_id 1..49`, clean shutdown.

---

## 3. Drained Single-Window WSL Full Acceptance (`07e709ddd2c57d926dd70f27ce80528e27ecbe0e`)

Executed by `worker_m3_acceptance_1` (`b515d40c...`) in clean detached worktree `/tmp/ad-w2-m3-accept` as non-root `adbuilder` with isolated `HOME`/`TMPDIR`, 4 `fake-*` CLI binaries, `flock /tmp/ad-daemon-build.lock`, and `env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS`:

- **Offline Install / Build / Typecheck**: `pnpm install --offline --frozen-lockfile`, `pnpm -r build`, `pnpm -r typecheck` — exit `0` (`@agent-delegate/shared`, `@agent-delegate/daemon`, `@agent-delegate/web`).
- **E2E Self-Check (`tests/e2e/self-check.mjs`)**: **4/4 PASS** (276 registered E2E tests, 24 PIDs reaped, 0 leaked `/tmp` dirs).
- **Unit & Integration (`pnpm -r test`)**: **562/562 PASS** (`shared 33` / `daemon 525` / `web 4`; 0 fail/skip/todo).
- **Loadavg Drain**: `/proc/loadavg` 1-min drained from `8.78` to **`2.62`** (`< 3.0`) before E2E.
- **Sequential E2E (`tests/e2e/run-e2e.mjs --tier all`)**: **276/276 PASS** (`143.54s`: T1 `120/120`, T2 `120/120`, T3 `24/24`, T4 `12/12`; 0 fail/skip/todo; **0 Wave 1 regressions**).
- **Cleanup**: `/tmp/ad-w2-*` removed and `git -C /home/adbuilder/agent-delegate worktree list` clean.

---

## 4. Non-Blocking Hardening Notes (0 Critical/Major/Medium Blockers)

1. `SkillService.getSkillDetail` (`skill-service.ts:550-589`) checks `assertPathContained` and `openExistingRegularFileNoFollow(SKILL.md)` rather than `lstatSync(expectedDir).isSymbolicLink()`, so an intra-`skillsDir` directory symlink is followed on read (`updateSkill`/`deleteSkill` reject it).
2. `deleteSkill` / `deleteWorkspace` / `deleteAgent` commit the SQLite `DELETE` before running `lstatSync` symlink validation on disk removal, so a pre-tampered symlink inside `0700` `stateDir` deletes the DB row before throwing `SYMLINK_REJECTED`.
3. `scanLocalSkills` falls back `safeNameCandidate` to `dirEntryName` if frontmatter `name` fails `SafeSkillNameSchema`, whereas `importLocalSkills` requires an explicit `name` override when frontmatter `name` is invalid (safe fail-closed default).
4. `ClaudeCodeDriver`/`PiDriver` pass `sb.systemPromptContent` via `--append-system-prompt` argv (subject to Linux `MAX_ARG_STRLEN` ~128 KiB per Wave 1 CLI protocol).

---

## 5. Protected File & Blob Verification

- `SPEC.md`, `GLOSSARY.md`, `docs/adr/*`, `.gitattributes`, `tests/e2e/**`: **0 bytes modified**.
- Git tag `v1.0.0`: intact at `dbe6bcb9d4a532de7483b80d841174e9136f5bda`.
- Frozen branch `wip/wave1-checkpoint`: intact at `6ec59bd68f73627526f49f97dcfe9fff958301c8`.
- `.agents/teamwork/` hygiene: recursive check confirmed **0 non-`.md` files**.
