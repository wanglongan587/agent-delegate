# W2-M6 & Wave 2 Milestone Closeout Record (`wip/wave2` @ `33b0fde`)

- **Branch**: `wip/wave2` (over W2-M5 closeout `feca143`; `wip/wave1-checkpoint` remains frozen at `6ec59bd68f73627526f49f97dcfe9fff958301c8`)
- **Verified Tip SHA**: `33b0fdec9804578bcb904347b06f29f19859fcfc`
- **Status**: **DONE** (2026-11-30 — **Wave 2 v0.1 Full Delivery Complete**)
- **Next Step**: Independent Sentinel Victory Audit & v0.1 release wrap-up

---

## 1. M6 Commit List (`feca143..33b0fde`, 6 commits)

1. `8e071d86c81944b32a791b59a6cbf7e915dbab53` (`worker_m6_backend_bridge`, `c22adee9...`) — `feat(w2-m6): add static SPA hosting, runtime status endpoint, and ui CLI command`
   - `packages/shared/src/api/daemon.ts`: Added `RuntimeUsageSummarySchema` and `RuntimeStatusResponseSchema` (`activeRuns`, `globalMaxParallel`, `perAdapterActive`, `codexQuota`, `usage`, `latestSeqId`, `activePlanRuns`).
   - `packages/daemon/src/server/{types,router,daemon-server,static-spa,driver-run-service,m5-routes,index}.ts` & `cli/{m5-serve-config,commands/ui,commands/m5}.ts`:
     - Extended `DaemonRouter` with trailing `*` wildcard (lowest precedence) + segment-boundary `excludePrefixes: ['/api', '/ws', '/mcp']`.
     - Added `static-spa.ts` (`auth: 'custom'`, preserving `Host`/`Origin` `403`, `parseSafeRequestUrl` `400`, unauthenticated `/api/*` `401`, segment-wise `lstatSync`/`realpathSync` symlink escape `403 SPA_PATH_ESCAPE`, `/assets/*` `404` vs `no-store` `index.html` fallback, immutable `/assets/*`, `X-Content-Type-Options: nosniff`, streaming up to `64 MiB`).
     - Added `DriverRunService.getRuntimeSummary()` (monotonic per-run usage & single-count turns) + `GET /api/runtime/status` (`?refreshQuota=1`).
     - Added sqlite-free `agent-delegate ui [--port <n>] [--host <addr>] [--json]` outputting `http://<host>:<port>/#token=<token>` (zero `?token=`).
     - Tests: `m6-spa-hosting.test.ts` (5), `m6-runtime-status.test.ts` (2), `cli-ui.test.ts` (3) — 9 WSL2 suites **52/52 PASS**.
2. `d741d0a73013dfc1b9f5d1ddb1bc73bff02d3f1a` (`worker_m6_web_tooling_store`, `daefbef7...`) — `feat(w2-m6): add pure-JS/WASM web tooling, CSS tokens, API/WS/auth clients, and Zustand stores`
   - Pure-JS/WASM frontend dependencies in `packages/web/package.json` + `pnpm-lock.yaml` (`react@^19.3.1`, `react-dom@^19.3.1`, `zustand@^5.1.0`, `lucide-react:~1.83.0`, `@xyflow/react@^13.0.3`, `@git-diff-view/react@^0.1.8`, dev `esbuild-wasm@^0.28.2`, `happy-dom@21.0.4`, `@types/react*`), preserving `pnpm-workspace.yaml` (`onlyBuiltDependencies: []`) byte-for-byte with **0 native binaries** (`.node` / `binding.gyp` / ELF / Mach-O / PE = `0`).
   - Dual build (`tsconfig.json` -> `dist/index.js` preserving `F1-T1-03`; `tsconfig.client.json` typecheck; `tsconfig.test.json` -> `node --test`; `scripts/build-client.mjs` via `esbuild-wasm` -> `dist/client/index.html` + `assets/main-<hash>.{js,css}`).
   - `src/client/styles/{tokens,workbench}.css`, `lib/{auth,api-client,ws-client}.ts`, `stores/{types,app-store,chat-store,plan-store}.ts`, starter `App.tsx`/`main.tsx`, and `stores.test.ts` (**13/13 web PASS**, **7/7 daemon/index PASS**, **36/36 F01-F03 E2E PASS**).
3. `d0f761c3cf31882335b5f05685aa81af543edb6e` (`worker_m6_web_left_center`, `2e666f02...`) — `feat(web): add W2-M6 left sidebar, center stream, modals, UI primitives and tests`
   - UI primitives (`Badge`, `Button`, `Modal`, `Drawer`, `EmptyState`, `MarkdownView` with zero `dangerouslySetInnerHTML` and strict URL scheme allowlist), `TokenGate.tsx`, `LeftSidebar.tsx`, `CenterStream.tsx` (`ExecutionPlan` approval card with `409 DIRTY_WORKING_TREE` `clean_head`/`dirty_snapshot`, `PermissionRequest` 3-choice card, `autoTurnsRemaining` safety valve, `@mention`/`/skill`/`🎬` composer), all 6 modals/drawers (`WorkspaceModal`, `ChannelModal`, `MemoryDrawer`, `RosterModal`, `SkillsDoctorModal`, `HandoffModal`), `left-center.css`, and `left-center.test.tsx` (**24/24 web PASS**).
4. `370120ceef08cd284616515f9a83ca530c349749` (`worker_m6_web_right_workbench`, `6dc22321...`) — `feat(web): add M6 right workbench, 3-column App shell, and workbench tests`
   - `PlanDagTab.tsx` (`@xyflow/react` DAG graph + Kanban toggle + plan/subtask controls), `ExecutionStreamTab.tsx` (live tool timeline + `GET /api/subtasks/:id/logs`), `TotalDiffTab.tsx` (`@git-diff-view/react` Unified/Split diff + error boundary + subtask filter + post-GC guard + Merge/Create-PR), `RightWorkbench.tsx`, full 3-column `App.tsx` & `main.tsx`, and `workbench.test.tsx` (**30/30 web PASS**, **18/18 T2 F01-F03 PASS**).
5. `f3af4952a884fae3cf9c8bcf697e6b0eae7bece2` (`worker_m6_e2e_wave2`, `b7d89c45...`) — `test(e2e-wave2): add W2-M6 full-chain Wave 2 E2E runner, isolated harness, and M3-M6 suites`
   - Exclusive `tests/e2e-wave2/` suite (`run-e2e-wave2.mjs`, `harness/wave2-client.mjs`, `suites/w2-01`..`w2-04`) exercising real `bin/agent-delegate.js daemon serve` with isolated `HOME`/`TMPDIR` and 4 fake CLIs across M3–M6 (**4 suites / 5/5 PASS**, `self-check.mjs` **4/4 PASS**).
6. `33b0fdec9804578bcb904347b06f29f19859fcfc` (`worker_m6_fix_iter1`, `116c3556...`) — `fix(w2-m6): remediate E2E flakiness, runner tmpdir isolation, and web edge cases`
   - Fixed Iteration 1 verifier findings (`reviewer_2`, `challenger_2`, `reviewer_1`, `challenger_1`): deterministic `critic.id` L1 `group-route` target in `w2-02` (eliminating random-UUID tiebreaker flake; 6/6 consecutive passes), isolated per-run `runTmpDir` in `run-e2e-wave2.mjs`, `MarkdownView.tsx` `/\` and `\` open-redirect blocking, `LeftSidebar.tsx` `usePlanStore.getState().selectPlan(null)` on workspace switch, `ws-client.ts` `catchupPromise` generation isolation + zero-cursor-progress loop exit, and `app-store.ts` `runUsageWatermarks` preservation (**32/32 web PASS**).

---

## 2. Iteration 2 5-Seat Verification Wave Verdicts (`33b0fdec9804578bcb904347b06f29f19859fcfc` — 5/5 PASS)

*(Iteration 1 on `f3af495` achieved `auditor_1` CLEAN, `reviewer_1` APPROVE, `challenger_1` PASS, `reviewer_2` REQUEST_CHANGES, `challenger_2` FAIL; `33b0fde` remediated all findings and passed 5/5 in Iteration 2.)*

- **`reviewer_1_r2`** (`1b3037e7...`): **APPROVE** — Verified Iter-2 diff (`f3af4952..33b0fdec`), 0 protected diffs, 0 native binaries; `@agent-delegate/web` **32/32**, focused daemon **34/34**, `F01-F03 + w2-04` **37/37**, `run-e2e-wave2.mjs` w/ canary **5/5**.
- **`reviewer_2_r2`** (`385afbc3...`): **APPROVE** — Full-suite WSL2 verification: `build` & `typecheck` exit `0`, `self-check.mjs --phase final` **4/4**, `pnpm -r test` **674/674** (`shared 40/40`, `daemon 602/602`, `web 32/32`), `run-e2e-wave2.mjs` **5/5**, 5x consecutive `w2-02` **5/5**.
- **`challenger_1_r2`** (`75b7d9fc...`): **PASS** — Closed all Iter-1 caveats (`MarkdownView`, `DaemonWsClient` 3x reconnect & stale loop, `appStore` watermarks, `LeftSidebar`); **26/26** raw-TCP SPA security probes; **15,629** `.pnpm` files (`0` ELF/Mach-O/PE/`.node`/`binding.gyp`); **32/32** web tests under `process.dlopen` trap; **36/36** `F01-F03`.
- **`challenger_2_r2`** (`e128e46e...`): **PASS** — `run-e2e-wave2.mjs` w/ `/tmp/ad-w2-probe-canary` **5/5** (`32.51s`, canary preserved); **6/6** consecutive `w2-02`; independent live `daemon serve` + `ui` CLI + `dist/client/` + WS First-Frame + M3–M6 + `runtime/status` (`turns=12, totalTokens=1816, latestSeqId=207`) + `PRAGMA integrity_check='ok'` + `0` stray processes.
- **`auditor_1_r2`** (`f2149c7d...`): **CLEAN** — Whole-project `6ec59bd..33b0fdec` audit: 0 protected diffs, `v1.0.0`=`dbe6bcb`, `wip/wave1-checkpoint`=`6ec59bd`, 0 non-`.md` in `teamwork-state.tar.gz`, 0 Wave 2 `any`/`as unknown as`/`.skip`/`.todo`/`.only`/empty `catch`, `BINARY_HITS=0`, `shared` **40/40**, `web` **32/32**, daemon target **56/56**, `run-e2e-wave2.mjs` **5/5**.

---

## 3. Drained Single-Window WSL Full Acceptance (`33b0fdec9804578bcb904347b06f29f19859fcfc`)

Executed by `worker_m6_acceptance_1` (`49c8f1fd...`) in clean detached worktree `/tmp/ad-w2-m6-accept` as non-root `adbuilder` with isolated `HOME`/`TMPDIR`, 4 `fake-*` CLI binaries, `flock /tmp/ad-daemon-build.lock`, and `env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS`:

- **Offline Install / Build / Typecheck**: `pnpm install --offline --frozen-lockfile` (`+145` packages, `2.9s`), `flock /tmp/ad-daemon-build.lock pnpm -r build`, `pnpm -r typecheck` — exit `0` (`@agent-delegate/shared`, `@agent-delegate/daemon`, `@agent-delegate/web`).
- **E2E Self-Check (`tests/e2e/self-check.mjs --phase final`)**: **4/4 PASS** (276 registered Wave 1 E2E tests, 24 PIDs reaped, 0 leaked `/tmp` dirs).
- **Unit & Integration (`pnpm -r --workspace-concurrency=1 test`)**: **674/674 PASS** across **125** suites (`shared 40` / `daemon 602` / `web 32`; 0 fail/cancelled/skipped/todo; baseline 636 -> 674, +38).
- **Wave 1 Sequential E2E (`tests/e2e/run-e2e.mjs --tier all`, drained `loadavg=1.74 < 3.0`)**: **276/276 PASS** (`166.42s`: T1 `120/120`, T2 `120/120`, T3 `24/24`, T4 `12/12`; 0 fail/skip/todo; **0 regressions**).
- **Wave 2 Full-Chain E2E (`tests/e2e-wave2/run-e2e-wave2.mjs`, drained `loadavg=1.85 < 3.0`)**: **5/5 PASS** across **4** suites (`28.33s`; 0 fail/cancelled/skipped/todo).
- **Native Binaries**: **0** (`onlyBuiltDependencies: []`).
- **WSL Cleanup**: `/tmp/ad-w2-m6-accept`, `/tmp/ad-w2-m6-accept-iso`, and all `/tmp/ad-w2-*` entries removed; `git worktree prune` clean; `0` stray daemon/test processes.

---

## 4. Full Wave 2 v0.1 Delivery Summary (`wip/wave2`)

| Milestone | Scope | Verified Code SHA | Closeout SHA | Gate & Acceptance |
|---|---|---|---|---|
| **W2-M0** | Wave 1 Known Limitations Closure (L1–L3, L5, L6; L4 closed) | `e99e54a` | `ae3e48d` | R4 5/5 PASS; `529/529` unit (`28/497/4`), `276/276` E2E, `4/4` self-check |
| **W2-M3** | Roster CRUD, `SKILL.md` Library, Preset Team, 2-Level Memory | `07e709d` | `93ec568` | 5/5 PASS; `562/562` unit (`33/525/4`), `276/276` E2E, `4/4` self-check |
| **W2-M4** | Multi-Agent Group Chat, 3-Tier Router, Delta Envelope, Req Cards | `a622a50` | `f0d237e` | R3 5/5 PASS; `594/594` unit (`37/553/4`), `276/276` E2E, `4/4` self-check |
| **W2-M5** | Reactive Planning Engine, 2-Tier Git Worktrees, 6 Planner MCP Tools | `a920d18` | `feca143` | Iter 2 5/5 PASS; `636/636` unit (`40/592/4`), `276/276` E2E, `4/4` self-check |
| **W2-M6** | Three-Column React SPA, Static SPA Hosting, `ui` CLI, Wave 2 E2E | `33b0fde` | *this closeout commit* | Iter 2 5/5 PASS; `674/674` unit (`40/602/32`, 125 suites), `276/276` Wave 1 E2E, `5/5` Wave 2 E2E (4 suites), `4/4` self-check, `0` native binaries |

---

## 5. Non-Blocking Caveats & Observations (0 Blockers)

1. `MarkdownView.tsx:isSafeMarkdownHref` checks `[\x00-\x20]` only when `colonIdx === -1`, not on `/\t/evil.com` in the `startsWith('/')` branch (low-severity defense-in-depth note; links already enforce `target="_blank" rel="noopener noreferrer"` and block `javascript:`/`data:`/HTML injection).
2. Real upstream `claude`/`codex`/`opencode`/`pi` CLI binaries and real `~/.codex`/`~/.pi` auth files were never invoked or accessed per isolation constraints; headless browser visuals were verified via `happy-dom` (with 2D canvas mock for `@git-diff-view/react`) and React 19 SSR rather than live Chromium.
3. Windows `d:\project\agent-delegate` retains the pre-existing untracked `.nyc_output/` directory (predating W2-M6; never touched or staged). Windows `pnpm -r build` and `pnpm -r typecheck` both exited `0` at closeout.

---

## 6. Protected File & Hygiene Verification

- `SPEC.md`, `GLOSSARY.md`, `docs/adr/*`, `.gitattributes`, `tests/e2e/**`, `pnpm-workspace.yaml`: **0 lines / 0 bytes modified** (`git diff 6ec59bd..HEAD -- SPEC.md GLOSSARY.md docs/adr .gitattributes tests/e2e pnpm-workspace.yaml` empty, exit `0`).
- Git tag `v1.0.0`: intact at `dbe6bcb9d4a532de7483b80d841174e9136f5bda`.
- Frozen branch `wip/wave1-checkpoint`: intact at `6ec59bd68f73627526f49f97dcfe9fff958301c8`.
- `.agents/teamwork/` hygiene: recursive check confirmed **0 non-`.md` files**.
