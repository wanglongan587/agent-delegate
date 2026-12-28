import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DEFAULT_DRIVER_CAPABILITIES, type DoctorReport } from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { ensureStateDirectories, resolveStatePaths, type StatePaths } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/index.js';
import { PresetInitializer } from './preset-initializer.js';
import { RosterService } from './roster-service.js';
import { SkillService } from '../../adapters/local-fs/skill-service.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeAllFourReadyDoctor(): DoctorReport {
  return {
    ok: true,
    scannedAt: '2026-12-24T00:00:00.000Z',
    host: {
      platform: process.platform,
      arch: process.arch,
      release: '10.0',
      nodeVersion: process.versions.node,
      isWsl: false,
    },
    supervisorBackend: 'process_group',
    sqliteWal: true,
    stateDir: '/tmp/fake-state',
    git: {
      installed: true,
      executablePath: '/usr/bin/git',
      version: '2.45.0',
    },
    adapters: (['claude-code', 'codex', 'opencode', 'pi'] as const).map((adapterId) => ({
      adapterId,
      installed: true,
      executablePath: `/usr/bin/${adapterId}`,
      version: '1.0.0',
      authStatus: 'authenticated' as const,
      availableModels:
        adapterId === 'codex'
          ? ['o4-mini', 'gpt-6.3-astra']
          : adapterId === 'pi'
            ? ['magpie/blue/volcengine/deepseek-v4.1-flash']
            : [`${adapterId}-default`],
      capabilities: DEFAULT_DRIVER_CAPABILITIES[adapterId],
    })),
  };
}

describe('M1 PresetInitializer Pi binding safety & startup healing', () => {
  let rootDir: string;
  let statePaths: StatePaths;
  let store: SqliteStore;
  let eventBus: EventBus;
  let skillService: SkillService;
  let rosterService: RosterService;
  let initializer: PresetInitializer;

  beforeEach(() => {
    rootDir = makeTempDir('ad-m1-pi-healing-');
    const homeDir = path.join(rootDir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    statePaths = resolveStatePaths(path.join(rootDir, 'state'));
    ensureStateDirectories(statePaths);
    store = new SqliteStore({ dbPath: statePaths.dbPath });
    eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    skillService = new SkillService({
      statePaths,
      skillsRepo: store.repos.skillsIndex,
      rosterRepo: store.repos.rosterAgents,
      withTransaction: (fn) => store.withTransaction(fn),
      eventBus,
      userHomeDir: homeDir,
    });
    rosterService = new RosterService({
      localFs: nodeLocalFs,
      memoryFiles: memoryFilesAdapter,
      statePaths,
      rosterRepo: store.repos.rosterAgents,
      skillsRepo: store.repos.skillsIndex,
      eventBus,
    });
    initializer = new PresetInitializer({
      localFs: nodeLocalFs,
      statePaths,
      skillsRepo: store.repos.skillsIndex,
      rosterRepo: store.repos.rosterAgents,
      skillService,
      rosterService,
      eventBus,
      isStoreOpen: () => store.isOpen,
    });
  });

  afterEach(async () => {
    await eventBus.close();
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('never creates an illegal { adapterId: pi, canDelegate: true } preset when all 4 engines are installed and sets readonly_review on reviewers', async () => {
    const report = makeAllFourReadyDoctor();
    const res = await initializer.initializeOnStartup(report);
    assert.equal(res.initialized, true);
    assert.equal(eventBus.getLatestSeqId(), 0);

    const piAgents = res.agents.filter((a) => a.adapterId === 'pi');
    assert.ok(piAgents.length >= 1, 'at least one specialist preset should diversify onto pi');
    for (const piAgent of piAgents) {
      assert.equal(
        piAgent.canDelegate,
        false,
        `Pi-bound preset "${piAgent.id}" must have canDelegate=false`,
      );
      // Editing and re-saving the same adapter/canDelegate via RosterService must succeed cleanly!
      const saved = rosterService.updateAgent(piAgent.id, {
        adapterId: piAgent.adapterId,
        canDelegate: piAgent.canDelegate,
        specialtySummary: 'Updated suitability description',
      });
      assert.equal(saved.canDelegate, false);
    }

    const architect = rosterService.getAgent('preset_architect');
    const reviewer = rosterService.getAgent('preset_code_reviewer');
    assert.equal(architect.permissionMode, 'readonly_review');
    assert.equal(reviewer.permissionMode, 'readonly_review');

    // Flagship model selection prefers gpt-6.3-astra over o4-mini when bound to codex
    const codexPresets = res.agents.filter(
      (a) =>
        a.adapterId === 'codex' &&
        (a.id === 'preset_main_planner' ||
          a.id === 'preset_architect' ||
          a.id === 'preset_code_reviewer'),
    );
    for (const cp of codexPresets) {
      assert.equal(cp.model, 'gpt-6.3-astra');
    }
  });

  it('silently heals historical dirty { isBuiltinPreset: true, adapterId: pi, canDelegate: true } rows on startup with 0 events', async () => {
    // Seed normal presets first
    await initializer.initializeOnStartup(makeAllFourReadyDoctor());

    // Simulate a legacy pre-fix dirty row written straight into SQLite
    store.repos.rosterAgents.update('preset_frontend_executor', {
      adapterId: 'pi',
      canDelegate: true,
      enabled: true,
    });
    assert.equal(rosterService.getAgent('preset_frontend_executor').canDelegate, true);

    const seqBefore = eventBus.getLatestSeqId();
    await initializer.initializeOnStartup(makeAllFourReadyDoctor());
    assert.equal(eventBus.getLatestSeqId(), seqBefore, 'startup healing must emit 0 events');

    const healed = rosterService.getAgent('preset_frontend_executor');
    assert.equal(healed.adapterId, 'pi');
    assert.equal(healed.canDelegate, false);
  });
});
