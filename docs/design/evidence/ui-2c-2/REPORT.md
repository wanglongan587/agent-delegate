# UI-2C-2 Verification Report — Settings, Roster, Skills Binding, Engines, Group Members & Unsaved Guard

GATE: PASS

PROOF: probe-2c2.json
PROOF: 01-settings-roster-desktop-dark.png
PROOF: 02-settings-roster-desktop-light.png
PROOF: 03-settings-engines-list-dark.png
PROOF: 04-room-members-modal-dark.png
PROOF: 05-settings-roster-narrow-detail-dark.png
PROOF: 06-settings-roster-200zoom-dark.png

## 1. Summary of Changes
- **Single-Column Settings Shell & Top-Row Categories (`SettingsView.tsx`, `App.tsx`, `LeftSidebar.tsx`, `StageHeader.tsx`)**:
  - Moved Settings categories (`引擎管理` / `智能体角色` / `记忆与规则` / `通用`) into a top-row `.settings-category-bar` (`role="tablist"`), removing the duplicate 260px left Settings navigation sidebar so `RosterView` owns the single left role list column plus scrollable editor pane.
  - Removed the redundant duplicate sidebar footer entry `.sidebar-health-trigger` (`● N/N 引擎可用` / `N 运行中`) after verifying all equivalent paths (`设置 → 引擎管理`, Composer unavailable-engine direct link, `Cmd+K`, and running activity drawer).
- **Role ID Targeting, Real `skillIds` Binding & Save Feedback/Retry (`RosterView.tsx`)**:
  - Consumed `pendingRosterAgentId` so `Cmd+K` `open-role` selects the exact `role.id` (including non-first roles) and enters detail view on narrow viewports.
  - Wired real `skillIds` binding and unbinding (`#roster-skills-section`, `#roster-skill-add-select`, `data-unbind-skill-id`) for both create and update operations (fixing previously hardcoded `skillIds: []`).
  - Added inline save feedback (`.roster-save-bar`) next to Save controls, immediately clearing stale saved feedback on any subsequent edit, and added inline `role="alert"` + `#btn-roster-retry-save` on failure without losing form drafts.
  - Implemented `<=1023px` master/detail switching with `#btn-roster-back-list` restoring both selected row (`aria-current="true"`) and saved list scroll offset (`scrollTop`), and fixed `<900px` `.trust-radio` grid column placement so 200% zoom renders full-width readable descriptions.
- **Unsaved Changes Protection (`app-store.ts`, `useStudioNavigation.ts`, `UnsavedChangesDialog.tsx`, `RosterView.tsx`, `MemoryRulesView.tsx`)**:
  - Added reactive unsaved-draft guard preventing silent data loss on `Esc`, `返回工作区`, top-row category switch, role switch, or leaving dirty `MemoryRulesView` documents.
- **Clean Engines List & Direct Composer Recovery (`EnginesView.tsx`, `UnifiedComposer.tsx`)**:
  - Replaced nested bordered `.chip--wrap` boxes in `EnginesView` with a hairline-divided vertical list using `tabular-nums` for quota and concurrency, plus highlighted engine targeting (`pendingEngineAdapterId`) and inline `重新探测`.
  - Kept direct `#btn-composer-open-engines` (`检查引擎`) button visible in `UnifiedComposer` whenever the bound engine is unavailable (even when a fallback engine exists), remembering navigation origin so returning restores the original session and draft.
- **Group Members & Reply Strategy (`CenterEditorialStream.tsx`, `RoomMembersModal.tsx`, `palette-model.ts`, `WorkspaceCommandPalette.tsx`)**:
  - Consolidated group header actions into `#btn-group-menu` popover (`群成员与默认回复` + `收敛提炼需求卡`) and added `Cmd+K` command `管理群成员与回复策略` (`action:room-members`).
  - Stripped blue-dot `<Badge adapterId>` pills and nested closed-border boxes inside `RoomMembersModal`.

## 2. Verification Record

### Automated Tests (Clean Build)
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run clean` -> exit 0
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` -> exit 0
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` -> **74 suites / 312 tests passed, 0 failed** (including new `step2c2-settings-roster.test.tsx`, `left-center.test.tsx`, `phase3-ux.test.tsx`, `m2-stream-settings.test.tsx`, `m4-polish-lint.test.ts`; includes post-review fixes for `RosterView` unmount & `MemoryRulesView` workspace-switch draft reset, full unsaved-draft guard coverage across `Mod+2/3/4/N`, `Cmd+K`, `LeftSidebar`, `TodoDrawer`, and `MemoryRulesView` doc switches, plus fallback `Esc` modal focus preservation).

### Browser Verification (`isolated-wave2-daemon + Chromium`)
- **Pure Mouse Flow + Real Daemon Persistence (1440×900 dark & light)**:
  - Opened Settings via `#btn-sidebar-settings`, verified 0 `#left-sidebar` duplicate column and 0 `.sidebar-health-trigger`.
  - Selected non-first role (`后端执行者`), bound `worktree-safe-diff`, unbound `parser-boundary-guard`, verified bottom trust radio (`完全信任`) scrollable & focusable, triggered one-shot simulated 500 save failure -> verified honest alert + `#btn-roster-retry-save` -> retried against real daemon -> verified saved feedback -> returned to original session -> full `page.reload()` confirmed persisted `skillIds` from daemon.
- **Pure Keyboard Flow + Unsaved Guard**:
  - `Ctrl+K` -> typed non-first role (`安全合规审阅`) -> `Enter` opened exact role by ID -> edited prompt -> `Esc` opened `#unsaved-changes-dialog` (no silent loss) -> stayed & saved via keyboard -> `Esc` returned cleanly to original session.
- **Group Members & `Mod+4`**:
  - Opened `RoomMembersModal` from `#btn-group-menu` (0 `.badge-dot`, clean hairline rows); verified `Ctrl+4` opens `#assets-view` (`记忆与规则`) and `Esc` returns.
- **Narrow (`800×720`) & 200% Zoom (`720×450@2x`)**:
  - Verified narrow list → detail → `#btn-roster-back-list` restores `aria-current="true"` on selected row, and confirmed `0` horizontal overflow on both `800×720` and 200% zoom with readable trust options and reachable Save button.
- **Runtime Hygiene**: `errors: []`, Wave2 daemon cleanly disposed.
