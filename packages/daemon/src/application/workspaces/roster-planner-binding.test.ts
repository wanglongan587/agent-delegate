import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ADAPTER_IDS } from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { ensureStateDirectories, resolveStatePaths, type StatePaths } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/index.js';
import { RosterService } from './roster-service.js';
import { DaemonServiceError } from '../../ports/service-errors.js';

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
      localFs: nodeLocalFs,
      memoryFiles: memoryFilesAdapter,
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

  interface PlannerBindingRejectionExpectation {
    readonly rosterAgentId?: string;
    readonly adapterId: 'pi';
    readonly canDelegate: boolean;
  }

  function expectPlannerBindingRejection(
    fn: () => unknown,
    expected: PlannerBindingRejectionExpectation,
  ): DaemonServiceError {
    let caught: unknown;
    try {
      fn();
    } catch (err) {
      caught = err;
    }
    assert.ok(
      caught instanceof DaemonServiceError,
      'expected a DaemonServiceError from the Planner binding guard',
    );
    assert.equal(caught.statusCode, 400);
    assert.equal(caught.code, 'UNSUPPORTED_PLANNER_ADAPTER');

    const details = caught.details as Record<string, unknown> | undefined;
    assert.ok(details !== undefined, 'rejection must carry structured details');
    assert.deepEqual(Object.keys(details).sort(), ['adapterId', 'canDelegate', 'rosterAgentId']);
    assert.equal(details['adapterId'], expected.adapterId);
    assert.equal(details['canDelegate'], expected.canDelegate);
    if (expected.rosterAgentId !== undefined) {
      assert.equal(details['rosterAgentId'], expected.rosterAgentId);
    } else {
      assert.match(String(details['rosterAgentId']), /^agent_guard_\d+$/);
    }

    const rosterAgentId = String(details['rosterAgentId']);
    assert.match(caught.message, new RegExp(`RosterAgent "${rosterAgentId}"`));
    assert.match(caught.message, new RegExp(`adapter "${expected.adapterId}"`));
    assert.match(caught.message, /\(antigravity, claude-code, codex or opencode\)/);
    assert.match(caught.message, /turn off canDelegate/i);
    assert.match(caught.message, /specialist/i);
    return caught;
  }

  it('rejects creating a delegating agent on an adapter without Planner MCP tools', () => {
    // canDelegate defaults to true, so a plain create on pi is exactly the shape that used to
    // leave a Planner silently unable to host the Planner role.
    expectPlannerBindingRejection(
      () => rosterService.createAgent({ displayName: 'Pi Planner', adapterId: 'pi' }),
      { adapterId: 'pi', canDelegate: true },
    );
    assert.equal(rosterService.listAgents().length, 0);

    expectPlannerBindingRejection(
      () =>
        rosterService.createAgent({
          displayName: 'Pi Planner',
          adapterId: 'pi',
          canDelegate: true,
        }),
      { adapterId: 'pi', canDelegate: true },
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

  it('rejects a disabled delegating pi agent and still allows a disabled pi specialist', () => {
    // Disabling an agent must not relax the binding guard: `enabled: false` with the default
    // canDelegate=true on pi is still a delegating binding, so it must be rejected with the same
    // code/details as an enabled one.
    expectPlannerBindingRejection(
      () =>
        rosterService.createAgent({
          displayName: 'Pi Planner (disabled)',
          adapterId: 'pi',
          enabled: false,
        }),
      { adapterId: 'pi', canDelegate: true },
    );
    assert.equal(rosterService.listAgents().length, 0);

    // A disabled pi specialist (canDelegate: false) remains a legal binding.
    const disabledSpecialist = rosterService.createAgent({
      displayName: 'Pi Specialist (disabled)',
      adapterId: 'pi',
      canDelegate: false,
      enabled: false,
    });
    assert.equal(disabledSpecialist.adapterId, 'pi');
    assert.equal(disabledSpecialist.canDelegate, false);
    assert.equal(disabledSpecialist.enabled, false);
    assert.equal(rosterService.listAgents().length, 1);
  });

  it('allows delegation on every Planner-compatible adapter and specialist bindings on every adapter', () => {
    for (const adapterId of ADAPTER_IDS) {
      const specialist = rosterService.createAgent({
        displayName: `Specialist ${adapterId}`,
        adapterId,
        canDelegate: false,
      });
      assert.equal(specialist.adapterId, adapterId);
      assert.equal(specialist.canDelegate, false);

      if (adapterId === 'pi') {
        expectPlannerBindingRejection(
          () => rosterService.createAgent({ displayName: 'Pi Planner', adapterId }),
          { adapterId: 'pi', canDelegate: true },
        );
        continue;
      }

      const delegating = rosterService.createAgent({
        displayName: `Planner ${adapterId}`,
        adapterId,
      });
      assert.equal(delegating.adapterId, adapterId);
      assert.equal(delegating.canDelegate, true);
    }
  });

  it('allows promoting a pi specialist after switching to a Planner-compatible adapter, then turning delegation off', () => {
    const specialist = rosterService.createAgent({
      displayName: 'Pi Specialist',
      adapterId: 'pi',
      canDelegate: false,
    });
    const promoted = rosterService.updateAgent(specialist.id, {
      adapterId: 'claude-code',
      canDelegate: true,
    });
    assert.equal(promoted.adapterId, 'claude-code');
    assert.equal(promoted.canDelegate, true);

    const demoted = rosterService.updateAgent(promoted.id, { canDelegate: false });
    assert.equal(demoted.adapterId, 'claude-code');
    assert.equal(demoted.canDelegate, false);
  });

  it('rejects rebinding an existing delegating agent onto pi and rejects promoting a pi specialist', () => {
    const planner = rosterService.createAgent({
      displayName: 'Planner',
      adapterId: 'claude-code',
      canDelegate: true,
    });
    expectPlannerBindingRejection(
      () => rosterService.updateAgent(planner.id, { adapterId: 'pi' }),
      { rosterAgentId: planner.id, adapterId: 'pi', canDelegate: true },
    );
    const unchanged = rosterService.getAgent(planner.id);
    assert.equal(unchanged.adapterId, 'claude-code');
    assert.equal(unchanged.canDelegate, true);

    const specialist = rosterService.createAgent({
      displayName: 'Pi Specialist',
      adapterId: 'pi',
      canDelegate: false,
    });
    expectPlannerBindingRejection(
      () => rosterService.updateAgent(specialist.id, { canDelegate: true }),
      { rosterAgentId: specialist.id, adapterId: 'pi', canDelegate: true },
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
    expectPlannerBindingRejection(
      () => rosterService.updateAgent(legacyAgain.id, { adapterId: 'pi' }),
      { rosterAgentId: legacyAgain.id, adapterId: 'pi', canDelegate: true },
    );
    expectPlannerBindingRejection(
      () => rosterService.updateAgent(legacyAgain.id, { canDelegate: true }),
      { rosterAgentId: legacyAgain.id, adapterId: 'pi', canDelegate: true },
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
    expectPlannerBindingRejection(
      () =>
        rosterService.updateAgent(
          custom.id,
          { adapterId: 'pi' },
          { allowPlannerIncompatibleAdapter: true },
        ),
      { rosterAgentId: custom.id, adapterId: 'pi', canDelegate: true },
    );
  });

  it('allows creating and updating delegating pi roles when live doctor reports Pi built-in MCP support', () => {
    const liveRosterService = new RosterService({
      localFs: nodeLocalFs,
      memoryFiles: memoryFilesAdapter,
      statePaths,
      rosterRepo: store.repos.rosterAgents,
      skillsRepo: store.repos.skillsIndex,
      eventBus,
      idGenerator: () => `agent_live_${++idSeq}`,
      getDoctorReport: () => ({
        ok: true,
        scannedAt: '2026-12-24T00:00:00.000Z',
        host: {
          platform: 'win32',
          arch: 'x64',
          release: '10.0',
          nodeVersion: '22.19.0',
          isWsl: false,
        },
        supervisorBackend: 'process_group',
        sqliteWal: true,
        stateDir: statePaths.stateDir,
        git: { installed: true, executablePath: 'git', version: '2.47.0' },
        adapters: [
          {
            adapterId: 'pi',
            installed: true,
            executablePath: 'pi',
            version: '1.11.0',
            authStatus: 'authenticated',
            availableModels: ['magpie/group/dynamic'],
            capabilities: {
              interactiveApproval: true,
              mcpStreamableHttp: true,
              mcpStdio: true,
              persistentProcess: true,
            },
          },
        ],
      }),
    });

    const piPlanner = liveRosterService.createAgent({
      displayName: 'Pi Live Planner',
      adapterId: 'pi',
      canDelegate: true,
    });
    assert.equal(piPlanner.adapterId, 'pi');
    assert.equal(piPlanner.canDelegate, true);

    const specialist = liveRosterService.createAgent({
      displayName: 'Pi Specialist',
      adapterId: 'pi',
      canDelegate: false,
    });
    const promoted = liveRosterService.updateAgent(specialist.id, { canDelegate: true });
    assert.equal(promoted.adapterId, 'pi');
    assert.equal(promoted.canDelegate, true);
  });
});
