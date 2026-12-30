# LESSONS.md — Cross-Module Pitfalls & One-Way Hardening Protocol

> **Line Budget**: Hard limit **`<= 100` lines** (enforced by `check-docs.mjs` rule `lessons-md-line-budget`).

## One-Way Hardening Protocol (`Seen 3x` -> Static Check -> Prune)

`LESSONS.md` is a **transient staging buffer**, not a permanent wiki:

1. **Record**: Add an entry only for cross-module pitfalls with Rule, Root Cause, Commit SHA, and observed Calendar-Day count.
2. **Seen 3x Graduation**: Once a pitfall pattern is observed **3+ times across distinct calendar days**, graduate it into a deterministic AST or static check in `tooling/checks/` that flags the historical bad samples.
3. **Prune**: Immediately remove the graduated entry from `LESSONS.md` after the deterministic check lands so this file stays concise and high-signal.

---

## Active Seeded Pitfalls

### 1. Keep async wait timers ref'd until child exit completes

- **Rule**: Never call `.unref()` on a short timeout or reap timer whose callback is required to resolve an active `Promise` or reap a spawned child process during an async wait.
- **Root Cause**: Unref'd probe/reap timers allow Node's event loop to exit early when no other handles remain, leaving promises unresolved or child processes orphaned.
- **Evidence**: Commit `379d2f23` (`2026-12-27`), observed across `2` post-Dec-26 calendar days (`8656485b` on `2026-12-26`, `379d2f23` on `2026-12-27`; earlier `m5` fixes `9bcad146`/`55d8b6ef` on `2026-11-28`).

### 2. Scrub Git repo-binding env vars before invoking `git` in worktrees

- **Rule**: Always delete `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_PREFIX`, and `GIT_SUPER_PREFIX` from `env` before spawning `git` inside another repo or temp worktree.
- **Root Cause**: Pre-commit / hook invocations export repo-binding `GIT_*` env vars that silently redirect nested `git` commands back to the parent repository or corrupt temp index reads.
- **Evidence**: Commit `bbaf05f9` (`2026-12-28`), observed across `2` calendar days (`f98f9640` on `2026-12-26`, `bbaf05f9` on `2026-12-28`).

### 3. Preserve POSIX `+x` mode bits under `inPlace` source/test runners

- **Rule**: Keep `disableTypeChecks: false` in `stryker.config.mjs` (or avoid `inPlace` AST rewriting of JS files when executable scripts live in the workspace) and verify executable bits are not stripped during backup/restore.
- **Root Cause**: Stryker `disableTypeChecks: true` rewrites and restores files in-place without preserving POSIX `0755` permissions on CLI bin scripts.
- **Evidence**: Commit `fbfad3ed` (`2026-12-27`), observed across `1` calendar day.

### 4. Never confuse `allowPaths: []` ("whole workspace") with empty/restricted scope

- **Rule**: Treat `allowPaths: []` explicitly as whole-workspace scope in overlap/merge checks unless `readOnly` / `disableAllTools` / `readonlyPaths` is active; never infer "zero files allowed" from an empty `allowPaths` array.
- **Root Cause**: Treating `allowPaths: []` as an empty allowlist caused parallel subtasks to miss file-overlap locks and allowed post-turn/Tier-1 verify bypasses.
- **Evidence**: Commits `d6e418e3` (`2026-12-27`) and `51bfa327` (`2026-12-29`), observed across `2` calendar days.
