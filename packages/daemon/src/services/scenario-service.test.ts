import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { EventBus } from '../bus/event-bus.js';
import {
  ensureStateDirectories,
  resolveStatePaths,
  type StatePaths,
} from '../config/index.js';
import { SqliteStore } from '../db/index.js';
import { DaemonServiceError, ScenarioService, SkillService } from './index.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('ScenarioService', () => {
  let tmpRoot: string;
  let statePaths: StatePaths;
  let store: SqliteStore;
  let eventBus: EventBus;
  let skillService: SkillService;
  let scenarioService: ScenarioService;

  beforeEach(() => {
    tmpRoot = makeTempDir('ad-scenario-svc-');
    statePaths = resolveStatePaths(path.join(tmpRoot, 'state'));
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
    });
    scenarioService = new ScenarioService({
      scenariosRepo: store.repos.scenarioProfiles,
      rosterRepo: store.repos.rosterAgents,
      skillsRepo: store.repos.skillsIndex,
      memoryRepo: store.repos.assetsMemoryBlocks,
      mcpRepo: store.repos.assetsMcpServers,
      workspacesRepo: store.repos.workspaces,
      withTransaction: (fn) => store.withTransaction(fn),
    });
  });

  afterEach(async () => {
    await eventBus.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('supports create, get, list, update, and delete with reference validation', () => {
    const role = store.repos.rosterAgents.create({
      id: 'role_dev',
      displayName: 'Developer',
      adapterId: 'claude-code',
      skillIds: [],
    });
    const skill = skillService.createSkill({
      name: 'unit-testing',
      description: 'Write unit tests',
      contentMarkdown: '# Unit Testing\n',
    });
    const mem = store.repos.assetsMemoryBlocks.create({
      id: 'mem_arch',
      name: 'arch-rules',
      title: 'Architecture Rules',
      scope: 'global',
      contentMd: 'Always isolate state.',
    });
    const mcp = store.repos.assetsMcpServers.create({
      id: 'mcp_docs',
      name: 'docs_hub',
      transport: 'stdio',
      command: 'node',
      args: ['server.mjs'],
    });

    const created = scenarioService.createScenario({
      name: 'Custom Audit',
      description: 'Custom workflow',
      preferredDomain: 'engineering',
      defaultRoleId: role.id,
      memoryBlockIds: [mem.id, mem.id],
      mcpMounts: [
        {
          mcpServerId: mcp.id,
          name: mcp.name,
          enabledTools: ['search', 'search'],
          allowedToolsMode: 'allowlist',
        },
      ],
      roleSkillGrants: [{ roleId: role.id, skillIds: [skill.id, skill.id] }],
      isolationMode: 'worktree',
      autoApprovePlans: true,
    });

    assert.equal(created.isBuiltin, false);
    assert.deepEqual(created.memoryBlockIds, [mem.id]);
    assert.deepEqual(created.mcpMounts[0]?.enabledTools, ['search']);
    assert.deepEqual(created.roleSkillGrants[0]?.skillIds, [skill.id]);

    assert.equal(scenarioService.getScenario(created.id).name, 'Custom Audit');
    assert.equal(scenarioService.listScenarios().length, 1);

    const updated = scenarioService.updateScenario(created.id, {
      name: 'Custom Audit v2',
      autoApprovePlans: false,
    });
    assert.equal(updated.name, 'Custom Audit v2');
    assert.equal(updated.autoApprovePlans, false);

    // Rejects unknown references cleanly
    assert.throws(
      () =>
        scenarioService.createScenario({
          name: 'Broken Mem',
          memoryBlockIds: ['mem_missing'],
        }),
      (err: unknown) =>
        err instanceof DaemonServiceError &&
        err.statusCode === 404 &&
        err.code === 'MEMORY_BLOCK_NOT_FOUND',
    );
    assert.throws(
      () =>
        scenarioService.createScenario({
          name: 'Broken MCP',
          mcpMounts: [{ mcpServerId: 'mcp_missing', name: 'missing', enabledTools: [] }],
        }),
      (err: unknown) =>
        err instanceof DaemonServiceError &&
        err.statusCode === 404 &&
        err.code === 'MCP_SERVER_NOT_FOUND',
    );

    const deleted = scenarioService.deleteScenario(created.id);
    assert.equal(deleted.deletedId, created.id);
    assert.equal(scenarioService.listScenarios().length, 0);
  });

  it('allows updating builtin scenarios while rejecting delete with 409 CONFLICT', () => {
    const mem = store.repos.assetsMemoryBlocks.create({
      id: 'mem_builtin_ref',
      name: 'builtin-ref',
      title: 'Builtin Ref',
      scope: 'global',
      contentMd: 'Follow rules.',
    });
    const builtin = store.repos.scenarioProfiles.create({
      id: 'scenario_builtin_test',
      name: 'Builtin Scenario',
      description: 'Preset',
      isBuiltin: true,
    });

    const updated = scenarioService.updateScenario(builtin.id, {
      memoryBlockIds: [mem.id],
    });
    assert.equal(updated.isBuiltin, true);
    assert.deepEqual(updated.memoryBlockIds, [mem.id]);

    // Attempting to rewrite isBuiltin via update input is rejected as INVALID_BODY
    assert.throws(
      () => scenarioService.updateScenario(builtin.id, { isBuiltin: false }),
      (err: unknown) => err instanceof DaemonServiceError && err.statusCode === 400,
    );

    // Deleting builtin scenario fails with 409 CONFLICT
    assert.throws(
      () => scenarioService.deleteScenario(builtin.id),
      (err: unknown) =>
        err instanceof DaemonServiceError && err.statusCode === 409 && err.code === 'CONFLICT',
    );
  });

  it('promotes a skill to RosterAgent.skillIds and optionally ScenarioProfile.roleSkillGrants atomically', () => {
    const role = store.repos.rosterAgents.create({
      id: 'role_arch',
      displayName: 'Architect',
      adapterId: 'codex',
      skillIds: [],
    });
    const skill = skillService.createSkill({
      name: 'rfc-audit',
      description: 'Audit RFCs',
      contentMarkdown: '# RFC Audit\n',
    });
    const scenario = scenarioService.createScenario({
      name: 'RFC Review',
      defaultRoleId: role.id,
      roleSkillGrants: [],
    });

    const promoted = scenarioService.promoteSkillToRole(scenario.id, {
      roleId: role.id,
      skillId: skill.id,
      alsoAddToScenario: true,
    });
    assert.deepEqual(promoted.role.skillIds, [skill.id]);
    assert.ok(promoted.scenario !== null);
    assert.deepEqual(promoted.scenario.roleSkillGrants, [
      { roleId: role.id, skillIds: [skill.id] },
    ]);

    // Idempotent repeat promotion does not duplicate IDs
    const promotedAgain = scenarioService.promoteSkillToRole(scenario.id, {
      roleId: role.id,
      skillId: skill.id,
      alsoAddToScenario: true,
    });
    assert.deepEqual(promotedAgain.role.skillIds, [skill.id]);
    assert.deepEqual(promotedAgain.scenario?.roleSkillGrants, [
      { roleId: role.id, skillIds: [skill.id] },
    ]);

    // alsoAddToScenario: false updates role only and returns scenario: null
    const skill2 = skillService.createSkill({
      name: 'schema-check',
      description: 'Check schemas',
      contentMarkdown: '# Schema Check\n',
    });
    const roleOnly = scenarioService.promoteSkillToRole(scenario.id, {
      roleId: role.id,
      skillId: skill2.id,
      alsoAddToScenario: false,
    });
    assert.deepEqual(roleOnly.role.skillIds, [skill.id, skill2.id]);
    assert.equal(roleOnly.scenario, null);
    assert.deepEqual(scenarioService.getScenario(scenario.id).roleSkillGrants, [
      { roleId: role.id, skillIds: [skill.id] },
    ]);
  });
});
