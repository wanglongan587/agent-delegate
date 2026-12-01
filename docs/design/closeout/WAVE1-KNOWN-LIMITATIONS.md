# DISCLOSED PRE-EXISTING LIMITATIONS — M6 (for HANDOFF.md)

Found by **M6 Phase 2 Tier-5** adversarial probing (`m6_r2_challenger_1`), verified with controls.
**Parent ruling: record, do NOT fix.** These are **pre-existing M2 behaviour**, NOT M6 regressions, and are **not exercised by the 276 opaque-box E2E tests** — which is precisely why Tier 5 exists.

Rationale for not fixing at the final milestone: `packages/daemon/src/supervisor/**` is a frozen M2 tree whose process-supervision core was certified by 517 M3 probes; changing natural-exit reaping or stdio-EOF semantics risks that whole subsystem. Deferred to Wave 2 with repros attached.

## L1 — Tier 3 `process_group` leaks a same-pgid SIGTERM-ignoring descendant on NATURAL leader exit
- **Trigger conditions:** backend `process_group` (Tier 3) **AND** the group leader exits **naturally** (not via `stop()`), with a descendant that shares the pgid and ignores `SIGTERM`.
- **Observed:** the descendant survives — not reaped.
- **Controls (all verified by the challenger):**
  - explicit `stop(300)` → **reaps it**;
  - `subreaper` backend (Tier 2) → **reaps it**;
  - so the leak is specific to *natural exit* on *Tier 3*, not to the reaper generally.
- **Origin (exact, from challenger_1):** `packages/daemon/src/supervisor/process-supervisor.ts:718-723` — `performStop` early-returns, and `teardownSpawnedTree` is only ever called from `:691` / `:741`, **never from the `exitPromise` at `:888-956`**. The correct predicate already exists at `:653-655`; it simply is not consulted on the natural-exit path. `wait()` resolves `completed` while the descendant lives.
- **Repro + controls:** re-runnable command, trigger conditions and controls in `m6_r2_challenger_1/handoff.md` + `probes.md`. Controls: explicit `stop(300)` reaps; `subreaper` backend reaps **with the same script, only the env var changed**.
- **Minimal fix shape (NOT applied):** on natural leader exit, perform the same pgid sweep/escalation the explicit `stop()` path already performs, instead of relying on the leader's exit to imply group teardown.
- **Status:** DISCLOSED PRE-EXISTING LIMITATION — Wave 2.

## L2 — natural exit with a stdio-INHERITING descendant never resolves `wait()`
- **Trigger conditions:** a descendant **inherits the stdout/stderr pipes** **AND** the leader exits naturally. The pipe never reaches EOF because the descendant still holds the write end, so `wait()` (which awaits `childClosed + stdoutEnded + stderrEnded`) never settles.
- **Observed:** `wait()` hangs indefinitely.
- **Controls (all verified):**
  - descendant spawned with `stdio: 'ignore'` → **resolves**;
  - explicit `stop()` → **resolves**;
  - so it is the *pipe-inheritance + natural-exit* combination, not a general `wait()` defect.
- **Origin (exact, from challenger_1):** `packages/daemon/src/supervisor/process-supervisor.ts:889` — `Promise.all([childClosed, stdoutEnded, stderrEnded])`. A pipe-holding descendant prevents `stdoutEnded`/`stderrEnded` from ever firing, so the conjunction never settles. Observed additionally: `activeCount` stuck at **1**.
- **Repro + controls:** in `m6_r2_challenger_1/handoff.md` + `probes.md`. Controls: `stdio:'ignore'` resolves; explicit `stop()` resolves.
- **Minimal fix shape (NOT applied):** bound the stdout/stderr-EOF wait after the leader has exited (e.g. a grace deadline after `childClosed`, or detach the pipe-EOF condition once the leader is gone and descendants are accounted for), so a pipe-holding descendant cannot block `wait()` forever.
- **Status:** DISCLOSED PRE-EXISTING LIMITATION — Wave 2.

## Contrast: the Tier-5 defect that IS being fixed in M6
**Phantom `processRunId` on spawn failure** (challenger P4d/P4f) — `claude-code-driver.ts:418` `handleRef?.runId ?? runId` and `pi-driver.ts:415` unconditional `processRunId: runId` fabricated an id when no process existed. In M6 scope (M5-owned driver files), parent-approved, fixed in `6a2c90f` with regressions asserted through the **service record** as well. **Closed.**
**Sandbox error-mapping provenance** (challenger_2 A/B) — `mapSandboxMountError` mapped `StateRootSecurityError` codes to 400 unconditionally, so a server-side `~/.codex` symlink produced a client-blaming 400, and a raw `ENOTDIR` from a bad skill path produced a 500. Fixed in `2b90aed` by call-site provenance (targetPath canonically ∈ request skillPaths). **Closed.**

## L3 — Unhandled route errors (HTTP 500) are not logged (Wave-2 observability limitation)
- **Found by:** worker_4 while building the (B) regression for `2b90aed`.
- **Observed:** `packages/daemon/src/server/daemon-server.ts:571-586` sends the generic 500 body and **writes nothing to stderr/log** for the unhandled route error. Verified empirically: `process.stderr.write` captured around a request that raised `StateRootSecurityError('SYMLINK_REJECTED', targetPath: <home>/.codex)` → no path on stderr.
- **Consequence:** the operator cannot see *why* a run failed with 500 from the daemon's output alone; the client correctly sees only `INTERNAL_ERROR` (deliberate `daemon-server.ts:585` posture — **must not change**).
- **Parent ruling:** do NOT add logging in this fix; record as a Wave-2 limitation. A secret-redacted log line belongs at `daemon-server.ts:584`, immediately before `sendApiError(res, 500, …)`.
- **Status:** DISCLOSED WAVE-2 OBSERVABILITY LIMITATION.

## Verification note for the Victory Audit
L1 and L2 must be treated as **disclosed pre-existing limitations**, not as unreported failures. Neither affects the M6 gate: E2E 276/276 and the unit suite do not exercise these paths.