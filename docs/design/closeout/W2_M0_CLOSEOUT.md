# W2-M0 Milestone Closeout Record (`wip/wave2` @ `e99e54a`)

- **Branch**: `wip/wave2` (branched from `wip/wave1-checkpoint` @ `6ec59bd68f73627526f49f97dcfe9fff958301c8`; `wip/wave1-checkpoint` remains frozen at `6ec59bd`)
- **Verified Tip SHA**: `e99e54a60defa2da5c8c0e4858af13efe99972a5`
- **Status**: **DONE** (2026-11-29)
- **Next Milestone**: **SPEC M3** (Roster CRUD, skill scan/import & `SKILL.md` management, preset team init, two-level Markdown memory)

---

## 1. Closed Limitations Scope (L1–L6)

| Item | Resolution | Commit(s) |
|---|---|---|
| **L1** | `process-supervisor.ts`: natural leader `'exit'` sweeps same-pgid descendants (`-pgid`) | `6021e9f` |
| **L2** | `process-supervisor.ts`: bounded pipe-EOF wait after leader exit prevents `wait()` hang on inherited stdio pipes | `6021e9f` |
| **L3** | `daemon-server.ts` + `log-redaction.ts`: single-line secret-redacted stderr logging on 500 errors; live MCP session tokens (`McpPermissionServer.listActiveSessionTokens()`) & OpenCode password (`live-secret-registry.ts`, `m5-serve-config.ts`) wired into 500 redaction; `collectSecretsSafely()` falls back to `[this.daemonToken]`; `opencode-driver.ts` `DriverFrameLog.open` wrapped inside `try/catch` to dispose client & retire live secret on failure | `aa3e216`, `32f1c50`, `52a46f6`, `e99e54a` |
| **L4** | Closed via premise correction (`node --test --test-timeout=60000` is per-leaf/per-hook timeout, not whole-file wall-clock timeout; zero E2E/runner changes) | — |
| **L5** | `cli.test.ts` & `fake-cli-harness.test.ts`: fixed `runId` values replaced with unique `crypto.randomUUID()` IDs | `c5c7c81` |
| **L6** | `codex-app-server-client.ts` & `codex-driver.ts`: clear losing `Promise.race` ref'd timers on `close()` / `abort()` | `ef0fb93` |

---

## 2. Commit List (`6ec59bd..e99e54a`, i.e., `aa3e216..e99e54a` inclusive)

1. `aa3e216f6a13d873f7341aeebdbe67532a8f05de` — `fix(w2): daemon-server — one secret-redacted stderr line on unhandled route errors (L3)`
2. `c5c7c81bce8723dc49c8edaf15c8f1904553929f` — `test(w2): replace fixed runIds in cli/fake-cli-harness tests with unique ids (L5)`
3. `6021e9f3734e8c613e676724f665bacf59c7e1d4` — `fix(w2): supervisor — reap same-pgid descendants on natural leader exit; bound pipe-EOF wait (L1, L2)`
4. `ef0fb935b086c968910f056529d782b19a09356f` — `fix(w2): clear the losing race timer in codex close()/abort (L6)`
5. `32f1c50056885a1cd6ff0685380f4741c81b6d32` — `fix(w2): L3 — wire live session tokens + opencode password into the 500-log secrets; harden flatten (B1)`
6. `52a46f6c9c467c02af5fbed18ced42e21f0205de` — `fix(w2): L3 — contain secretSource failures (fall back to daemonToken; never break the 500 path)`
7. `e99e54a60defa2da5c8c0e4858af13efe99972a5` — `fix(w2): ensure opencode DriverFrameLog.open failure disposes client and retires live secret`

---

## 3. Verification Gate Verdicts (R3 & R4)

### R3 Gate @ `52a46f6c9c467c02af5fbed18ced42e21f0205de` — **FAIL (4/5 PASS, 1 `REQUEST_CHANGES`)**
- `w2m0_r3_reviewer_1`: **REQUEST_CHANGES** — `opencode-driver.ts:549-555` `DriverFrameLog.open` was outside `try/catch`, leaking `liveSecrets` and child process on throw (resolved by `w2m0_worker_7` in `e99e54a`).
- `w2m0_r3_reviewer_2`: **APPROVE** (`528/528` unit, build/typecheck rc `0`).
- `w2m0_r3_challenger_1`: **PASS** (L1/L2, L6, opencode 24 turns, `collectSecretsSafely` 9 cases + live closure).
- `w2m0_r3_challenger_2`: **PASS** (B1 6/6, session token, no over-redaction, `secretSource` containment, L5 concurrency).
- `w2m0_r3_auditor_1`: **CLEAN** (`6ec59bd..52a46f6`, 275/275 target tests, 0 violations).

### R4 Gate @ `e99e54a60defa2da5c8c0e4858af13efe99972a5` — **PASS (5/5)**
- `w2m0_r4_reviewer_1`: **APPROVE** (`opencode-driver.ts` fix verified, Probe A/B 0 fd/pid/secret leak, 198/198 focused).
- `w2m0_r4_reviewer_2`: **APPROVE** (`529/529` full unit, build/typecheck rc `0`).
- `w2m0_r4_challenger_1`: **PASS** (`529/529` unit, L1/L2, L6, OpenCode 27+ turns + 0 fd leaks, `collectSecretsSafely` 11 cases).
- `w2m0_r4_challenger_2`: **PASS** (B1 6/6, session token, no over-redaction, `secretSource` 9/9, L5 concurrency, EEXIST retire).
- `w2m0_r4_auditor_1`: **CLEAN** (`6ec59bd..e99e54a`, 276/276 target tests, 0 violations).

---

## 4. Drained Single-Window WSL Acceptance (`e99e54a60defa2da5c8c0e4858af13efe99972a5`)

Executed in clean detached worktree `/tmp/ad-w2-accept-wt` as non-root `adbuilder` with isolated `HOME`/`TMPDIR`, 4 `fake-*` CLI binaries, `flock /tmp/ad-daemon-build.lock`, and `env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS`:

- **Build & Typecheck**: `pnpm -r build` & `pnpm -r typecheck` — exit `0` (`@agent-delegate/shared`, `@agent-delegate/daemon`, `@agent-delegate/web`).
- **E2E Self-Check (`tests/e2e/self-check.mjs --phase final`)**: **4/4 PASS** (34 `.mjs` files, 276 registered tests, 0 skip/todo/only, 24 PIDs reaped, 0 leaked `/tmp` dirs).
- **Unit & Integration (`pnpm -r test`)**: **529/529 PASS** (`shared 28` / `daemon 497` / `web 4`; 0 fail/cancelled/skip/todo).
- **Loadavg Drain**: `/proc/loadavg` 1-min drained from `8.24` to **`2.92`** (`< 3.0`) before Tier 1.
- **Sequential E2E (`tests/e2e/run-e2e.mjs --tier 1..4`)**: **276/276 PASS** (0 fail/cancelled/skip/todo):
  - Tier 1: **120/120** (`45.28s`)
  - Tier 2: **120/120** (`52.35s`)
  - Tier 3: **24/24** (`24.80s`)
  - Tier 4: **12/12** (`13.23s`)

---

## 5. Protected File & Blob Verification

- `SPEC.md`, `GLOSSARY.md`, `docs/adr/*`, `.gitattributes`, `tests/e2e/**`: **0 bytes modified** (`git diff --stat 6ec59bd..e99e54a` empty on all protected paths).
- Git tag `v1.0.0`: intact at `dbe6bcb9d4a532de7483b80d841174e9136f5bda`.
- Frozen branch `wip/wave1-checkpoint`: intact at `6ec59bd68f73627526f49f97dcfe9fff958301c8`.
- `.agents/teamwork/` hygiene: recursive check confirmed **0 non-`.md` files**.
