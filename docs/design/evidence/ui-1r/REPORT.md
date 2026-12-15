# UI-1R Verification Report — Shared Layer Cleanup & Production Entry Guard

GATE: PASS

PROOF: probe-1r.json
PROOF: 01-prod-ui-preview-param-auth-gate-dark.png
PROOF: 02-prod-ui-preview-param-normal-app-and-auth-img-dark.png

## 1. Dependency Audit & Cleanup Summary
- **`main.tsx` Production Entry**:
  - Removed the temporary `?ui-preview=1` branch and `KitchenSinkPreview` import from `packages/web/src/client/main.tsx`.
  - Production entry now unconditionally mounts `<App />`; verified `packages/web/dist/client/assets/*.js` contains zero occurrences of `ui-preview` or `KitchenSinkPreview`.
  - Retained `packages/web/src/client/components/ui/KitchenSinkPreview.tsx` intact for standalone preview and unit tests (`step1-primitives.test.tsx`, `step1-overlay-focus.test.tsx`, `step1r-shared-cleanup.test.tsx`). Zero preview tests were deleted.
- **`legacy-workspace-image.tsx` Retired**:
  - Confirmed all 5 business `<MarkdownView />` call sites (4 in `CenterEditorialStream.tsx`, migrated in 2B-2; 1 in `FileWorkbenchViewer.tsx`, migrated in 2C-1a) already pass `renderImage={renderWorkspaceMarkdownImage}`.
  - Removed `AuthenticatedWorkspaceImage` import/re-export/fallback from `components/ui/MarkdownView.tsx` and `components/ui/index.ts`, and deleted zero-consumer `packages/web/src/client/components/ui/legacy-workspace-image.tsx`.
- **`components/ui/CommandPalette.tsx` Retired**:
  - Confirmed zero business consumers (`App.tsx` imports `WorkspaceCommandPalette` directly from `components/command/WorkspaceCommandPalette.tsx`).
  - Deleted zero-consumer compatibility shim `packages/web/src/client/components/ui/CommandPalette.tsx` and updated `m4-polish-ui.test.tsx` and `step2a1-navigation.test.tsx` to reference `WorkspaceCommandPalette` / `CommandDialog` directly.
- **Pure UI Boundary Verified**:
  - Added `packages/web/src/step1r-shared-cleanup.test.tsx` verifying every remaining file under `packages/web/src/client/components/ui/` has zero `stores/` imports.

## 2. Verification Record

### Automated Tests (Clean Build)
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run clean` -> exit 0
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` -> exit 0
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` -> **74 suites / 312 tests passed, 0 failed** (including all Step 1 `KitchenSinkPreview` tests intact + new `step1r-shared-cleanup.test.tsx`).

### Production Build Browser Verification (`dist/client/assets` + isolated Wave2 daemon + Chromium 1440×900)
- Static check on `packages/web/dist/client/assets/*.js`: `bundleFilesCount: 1`, `bundleContainsPreview: false`.
- Visited `/` (unauthenticated) -> `TokenGate` mounted (`rootAuthVisible: true`).
- Visited `/?ui-preview=1` (unauthenticated) -> `TokenGate` STILL mounted, `#kitchen-sink-preview` absent (`previewParamAuthVisible: true`, `previewSurfaceAbsent: true`).
- Visited `/?ui-preview=1#token=<token>` -> normal Studio App mounted cleanly (`#left-sidebar`, `#center-header`).
- Command Palette (`Ctrl+K`) opened `WorkspaceCommandPalette` with 22 items and closed cleanly on `Esc`.
- Authenticated workspace image (`docs/PREVIEW.md` -> `![Demo Shot](shot.png)`) loaded via `WorkspaceMarkdownImage` + `MarkdownView renderImage` (`complete: true`, `naturalWidth: 4`, `srcPrefix: "blob:"`).
- Runtime hygiene: `errors: []`, Wave2 daemon cleanly disposed.
