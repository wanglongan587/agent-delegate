import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { EventBus } from '../bus/event-bus.js';
import { ensureStateDirectories, resolveStatePaths, type StatePaths } from '../config/index.js';
import { SqliteStore } from '../db/index.js';
import { RosterService } from './roster-service.js';
import { DaemonServiceError } from './service-errors.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('RosterService planner binding guard', () => {
  let rootDir: string;
  let statePaths: StatePaths;
  let store: SqliteStore;
  let eventBus: EventBus;
  let idSeq: number;
  let rosterService: RosterService;

  beforeEach(() => {
    idSeq = 0;
    rootDir = makeTempDir('ad-roster-planner-guard-');
    statePaths = resolveStatePaths(path.join(rootDir, 'state'));
    ensureStateDirectories(statePaths);
    store = new SqliteStore({ dbPath: statePaths.dbPath });
    eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    rosterService = new RosterService({
      statePaths,
      rosterRepo: store.repos.rosterAgents,
      skillsRepo: store.repos.skillsIndex,
      eventBus,
      idGenerator: () => `agent_guard_${++idSeq}`,
    });
  });

  afterEach(async () => {
    await eventBus.close();
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function assertPlannerBindingRejected(fn: () => unknown): void {
    assert.throws(
      fn,
      (err: unknown) =>
        err instanceof DaemonServiceError &&
        err.statusCode === 400 &&
        err.code === 'UNSUPPORTED_PLANNER_ADAPTER',
    );
  }

  it('rejects creating a delegating agent on an adapter without Planner MCP tools', () => {
    // canDelegate defaults to true, so a plain create on pi is exactly the shape that used to
    // leave a Planner silently unable to host the Planner role.
    assertPlannerBindingRejected(() =>
      rosterService.createAgent({ displayName: 'Pi Planner', adapterId: 'pi' }),
    );
    assert.equal(rosterService.listAgents().length, 0);

    assertPlannerBindingRejected(() =>
      rosterService.createAgent({ displayName: 'Pi Planner', adapterId: 'pi', canDelegate: true }),
    );
    assert.equal(rosterService.listAgents().length, 0);

    // Non-delegating (specialist / group member) roles stay legal on every adapter.
    const specialist = rosterService.createAgent({
      displayName: 'Pi Specialist',
      adapterId: 'pi',
      canDelegate: false,
    });
    assert.equal(specialist.adapterId, 'pi');
    assert.equal(specialist.canDelegate, false);
  });

  it('rejects rebinding an existing delegating agent onto pi and rejects promoting a pi specialist', () => {
    const planner = rosterService.createAgent({
      displayName: 'Planner',
      adapterId: 'claude-code',
      canDelegate: true,
    });
    assertPlannerBindingRejected(() =>
      rosterService.updateAgent(planner.id, { adapterId: 'pi' }),
    );
    const unchanged = rosterService.getAgent(planner.id);
    assert.equal(unchanged.adapterId, 'claude-code');
    assert.equal(unchanged.canDelegate, true);

    const specialist = rosterService.createAgent({
      displayName: 'Pi Specialist',
      adapterId: 'pi',
      canDelegate: false,
    });
    assertPlannerBindingRejected(() =>
      rosterService.updateAgent(specialist.id, { canDelegate: true }),
    );
    assert.equal(rosterService.getAgent(specialist.id).canDelegate, false);

    // Switching both fields at once from "delegating codex" to "non-delegating pi" is legal.
    const demoted = rosterService.updateAgent(planner.id, {
      adapterId: 'pi',
      canDelegate: false,
    });
    assert.equal(demoted.adapterId, 'pi');
    assert.equal(demoted.canDelegate, false);
  });

  it('leaves patches that do not touch the binding alone, so legacy rows stay editable and repairable', () => {
    // Simulate a pre-guard row written straight through the repository.
    const legacy = store.repos.rosterAgents.create({
      id: 'ag_legacy_pi_planner',
      displayName: 'Legacy Planner',
      adapterId: 'pi',
      canDelegate: true,
      model: 'group/dynamic',
    });

    const renamed = rosterService.updateAgent(legacy.id, { displayName: 'Renamed Planner' });
    assert.equal(renamed.displayName, 'Renamed Planner');
    assert.equal(renamed.adapterId, 'pi');

    const modelOnly = rosterService.updateAgent(legacy.id, { model: 'zhipu/glm-5.4' });
    assert.equal(modelOnly.model, 'zhipu/glm-5.4');

    // Repairing the binding onto a planner-compatible engine is always allowed.
    const repaired = rosterService.updateAgent(legacy.id, { adapterId: 'codex' });
    assert.equal(repaired.adapterId, 'codex');
    assert.equal(repaired.canDelegate, true);

    // ...and an explicit no-op rebinding of the same illegal pair is still rejected.
    const legacyAgain = store.repos.rosterAgents.create({
      id: 'ag_legacy_pi_planner_2',
      displayName: 'Legacy Planner 2',
      adapterId: 'pi',
      canDelegate: true,
    });
    assertPlannerBindingRejected(() =>
      rosterService.updateAgent(legacyAgain.id, { adapterId: 'pi' }),
    );
    assertPlannerBindingRejected(() =>
      rosterService.updateAgent(legacyAgain.id, { canDelegate: true }),
    );
  });

  it('lets preset seeding and preset rebinding write degraded bindings on machines with no compatible engine', () => {
    // Builtin presets are seeded from the doctor report; on a pi-only machine they must still
    // come up (honestly degraded) instead of failing the whole seeding pass.
    const preset = rosterService.createAgent(
      { displayName: 'Backend Executor', adapterId: 'pi', canDelegate: true },
      { id: 'preset_guard_backend', isBuiltinPreset: true, emitEvents: false },
    );
    assert.equal(preset.adapterId, 'pi');

    const rebound = rosterService.updateAgent(
      'preset_guard_backend',
      { adapterId: 'pi', canDelegate: true },
      { allowPlannerIncompatibleAdapter: true, emitEvents: false },
    );
    assert.equal(rebound.adapterId, 'pi');

    // The opt-out is scoped to builtin presets; custom agents still get the guard.
    const custom = rosterService.createAgent({
      displayName: 'Custom',
      adapterId: 'codex',
      canDelegate: true,
    });
    assertPlannerBindingRejected(() =>
      rosterService.updateAgent(
        custom.id,
        { adapterId: 'pi' },
        { allowPlannerIncompatibleAdapter: true },
      ),
    );
  });
});
