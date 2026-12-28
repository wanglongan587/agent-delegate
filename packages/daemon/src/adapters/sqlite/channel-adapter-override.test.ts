import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_MIGRATIONS, SqliteStore } from './index.js';

describe('channel session adapter override', () => {
  it('migrates existing channels non-destructively and persists per-channel engine choices', () => {
    const store = new SqliteStore({
      dbPath: ':memory:',
      migrations: DEFAULT_MIGRATIONS.slice(0, 6),
    });
    try {
      store.repos.workspaces.create({ id: 'ws_legacy', name: 'Legacy' });
      store.repos.rosterAgents.create({
        id: 'ag_legacy',
        displayName: 'Legacy Planner',
        adapterId: 'codex',
      });
      const now = new Date().toISOString();
      store.run(
        `INSERT INTO channels (id, workspace_id, type, title, planner_agent_id, created_at, updated_at)
         VALUES ('ch_legacy', 'ws_legacy', 'planner', 'Existing conversation', 'ag_legacy', ?, ?)`,
        now,
        now,
      );

      // Apply all migrations to an already populated legacy database, exactly as startup migration does.
      store.runMigrations(DEFAULT_MIGRATIONS);
      // M1：V8 plan_hunk_decisions + V9 via_bulk；M3：V10 requirement_cards.unresolved_json。
      assert.equal(
        store.listAppliedMigrations().at(-1)?.version,
        DEFAULT_MIGRATIONS.at(-1)?.version,
      );
      assert.equal(store.repos.channels.findById('ch_legacy')?.sessionAdapterOverride, null);

      const planner = store.repos.channels.create({
        id: 'ch_pi',
        workspaceId: 'ws_legacy',
        type: 'planner',
        title: 'Pi conversation',
        plannerAgentId: 'ag_legacy',
        sessionAdapterOverride: 'pi',
      });
      assert.equal(planner.sessionAdapterOverride, 'pi');
      assert.equal(store.repos.channels.findById(planner.id)?.sessionAdapterOverride, 'pi');

      const updated = store.repos.channels.update(planner.id, {
        sessionAdapterOverride: 'opencode',
      });
      assert.equal(updated?.sessionAdapterOverride, 'opencode');
      assert.equal(store.repos.channels.findById(planner.id)?.sessionAdapterOverride, 'opencode');

      const group = store.repos.channels.create({
        id: 'ch_group_pi',
        workspaceId: 'ws_legacy',
        type: 'group',
        title: 'Pi room',
        sessionAdapterOverride: 'pi',
      });
      assert.equal(store.repos.channels.findById(group.id)?.sessionAdapterOverride, 'pi');

      assert.throws(
        () =>
          store.run(
            "UPDATE channels SET session_adapter_override = 'unknown' WHERE id = ?",
            planner.id,
          ),
        /CHECK constraint failed/i,
      );
    } finally {
      store.close();
    }
  });
});
