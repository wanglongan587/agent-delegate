# UI-2C-1b Verification Report — Review Decisions, Hunk Revert/Undo, Snapshot Restore & Legacy Cleanup

GATE: PASS

PROOF: probe-2c1b.json
PROOF: 01-two-hunk-before-revert-dark.png
PROOF: 02-hunk1-reverted-hunk2-intact-dark.png
PROOF: 03-plan-review-decisions-and-gate-dark.png
PROOF: 04-merge-receipt-dialog-dark.png
PROOF: 05-snapshot-restore-confirm-dark.png

## 1. Summary of Changes
- **Unified Plan Review inside `RightWorkbench`**:
  - Migrated `openReview` (`review-store.ts`) and `openFullReview` (`ui-actions.ts`) to open `RightWorkbench` in maximized `all_plan` scope; removed `<FullReviewSurface />` early-return branch from `App.tsx`.
  - Integrated per-hunk `接受`/`拒绝`/clear (`setHunkDecision`, zero disk reverts), file status chip, excluded-rejected-hunk totals, file comments, bulk accept + `bulkAck` gate, conflict preflight alert, verify-override gate, merge receipt dialog, drop delivery dialog, and post-merge/drop receipts directly in `FileWorkbenchViewer.tsx` + `DiffFileBlock.tsx`.
  - Added duplicate-click guards (`pendingHunkKeys`, `bulkAccepting`, `applying`) in `review-store.ts` and fixed LIFO Escape stacking in `useStudioNavigation.ts` so a single `Esc` exits maximized review cleanly.
- **Real Hunk-Level Revert / Undo + 409 Conflict Protection**:
  - Cleanly separated whole-file `还原`/`撤销` (`__file__`) from per-hunk `还原此块`/`撤销此块` (real `hunkKey` + `expectedSha`) in `DiffFileBlock.tsx` and `RightWorkbench.tsx`.
  - Disabled hunk write buttons with zero write emissions when `hunkKey` is missing/blank, or when file is binary/tooLarge/truncated/unwritable.
  - On `409 REVERT_CONFLICT`, displays conflict explanation and refreshes original diff scope without auto-retry.
- **Explicit Worktree Snapshot Restore Dialog**:
  - Created `SnapshotRestoreDialog.tsx` displaying workspace name/path, snapshot branch/ID, creation timestamp, target worktree path, and overwrite consequences; cancel emits zero writes; failure keeps dialog open with inline alert; success refreshes worktrees + diff + file tabs and clears active snapshot view.
  - Upgraded `.receipt-dialog` to `--bg-overlay`, `--r-lg`, `--shadow-overlay`, and 72px label grid in `review.css`.
- **Legacy Parallel Surface Deletion**:
  - Deleted zero-consumer parallel review components: `FullReviewSurface.tsx`, `ReviewFileBlock.tsx`, `ReviewDiffLines.tsx`, `PlanChangesSummary.tsx`.
  - Migrated all behavioral invariants in `review-bench.test.tsx` to unified `RightWorkbench` and added `step2c1b-review-write.test.tsx`.

## 2. Verification Record

### Automated Tests (Clean Build)
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run clean` -> exit 0
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` -> exit 0
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` -> **74 suites / 312 tests passed, 0 failed** (including `step2c1b-review-write.test.tsx`, `review-bench.test.tsx`, `step2a1-navigation.test.tsx`, `m4-polish-lint.test.ts`; includes post-review fixes for ghost `review.open` sync on mouse collapse/un-maximize, cross-channel plan/subtask/snapshot isolation, and in-dialog error alerts + mid-flight close guards in `MergeReceiptDialog` / `DropDeliveryDialog`).

### Browser Verification (`isolated-wave2-daemon + disposable-git-repo + Chromium 1440×900`)
- **Real Disk + Real Daemon (unmocked)**:
  - Created disposable Git repo `two-hunk-2c1b` with 2 independent modified hunks in `src/two-hunk.ts` (`hunk1Key: de13756a8627813c`, `hunk2Key: 1ab7176770ecc468`).
  - Clicked `还原此块` on Hunk 1 -> verified real HTTP `POST /diff/revert` payload (`diffScope: "working_tree"`, `filePath: "src/two-hunk.ts"`, `hunkKey: "de13756a8627813c"`, non-empty `expectedSha`) AND read `src/two-hunk.ts` directly from disk confirming Hunk 1 reverted (`original-alpha`) while Hunk 2 stayed modified (`edited-omega-2c1b`).
  - Clicked `撤销此块` on Hunk 1 -> verified real HTTP `POST /diff/undo` payload AND read `src/two-hunk.ts` from disk confirming exact byte-for-byte restoration of the original 2-hunk modified file.
- **Route-Simulated in Browser (explicitly scoped, zero real-disk writes)**:
  - Plan review maximized via `Ctrl+Shift+\`, hunk reject/clear via `setHunkDecision` (0 `/diff/revert` calls), bulk accept + `bulkAck` merge gate, Merge Receipt dialog cancel (0 `/merge` calls), Drop dialog cancel (0 `/cancel` calls), single `Esc` exit.
  - Snapshot restore confirmation dialog showing workspace, snapshot ID/branch, timestamp, target path, overwrite warning; cancel emitted 0 `/restore` calls.
- **Runtime Hygiene**: `errors: []` (0 console errors, 0 page errors), `pageHorizontalOverflow: false`, Wave2 daemon cleanly disposed.
