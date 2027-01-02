import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { ensureStateDirectories, resolveStatePaths } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/index.js';
import { TaskTriageRouter } from './task-triage-router.js';
import { RosterService } from '../workspaces/roster-service.js';
import { RoutingGroupService } from './routing-group-service.js';
import { it } from 'node:test';
import { createTaskClassifier } from './task-classifier.js';
it('keeps current authorizations on rollback and handles manual review and fixed leadership', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-team-'));
  const statePaths = resolveStatePaths(path.join(tmp, 'state'));
  ensureStateDirectories(statePaths);
  const store = new SqliteStore({ dbPath: statePaths.dbPath });
  try {
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const rosterService = new RosterService({
      localFs: nodeLocalFs,
      memoryFiles: memoryFilesAdapter,
      statePaths,
      rosterRepo: store.repos.rosterAgents,
      skillsRepo: store.repos.skillsIndex,
      eventBus,
    });
    const triageRouter = new TaskTriageRouter();
    const doctorReport = null;
    const driversModels = null;

    const routingGroups = new RoutingGroupService({
      localFs: nodeLocalFs,
      routingGroupsRepo: store.repos.routingGroups,
      channelsRepo: store.repos.channels,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      workspacesRepo: store.repos.workspaces,
      rosterService,
      triageRouter,
      eventBus,
      getDoctorReport: () => doctorReport,
      getDriversModels: async () => driversModels,
      userHomeDir: tmp,
    });

    const strong = [{ adapterId: 'codex' as const, model: 'strong' }];
    const economy = [{ adapterId: 'pi' as const, model: 'small' }];
    const input = {
      name: '默认',
      workspaceId: null,
      lead: strong,
      execute: economy,
      test: economy,
      review: strong,
      design: strong,
      expectedVersion: 0,
      expectedRevision: 0,
    };
    const first = routingGroups.updateTeam({ ...input, classifyWithSubscription: true });
    const hasConsent = (g: typeof first.group) =>
      g.classifierConfig.sources?.some((s) => s.purposes?.includes('classification'));
    assert.ok(hasConsent(first.group));
    const second = routingGroups.updateTeam({
      ...input,
      groupId: first.group.id,
      expectedRevision: 1,
      expectedVersion: first.library!.version,
      classifyWithSubscription: false,
    });
    assert.equal(hasConsent(second.group), false);
    const group = routingGroups.rollbackToRevision(first.group.id, 1, 2).group;
    assert.equal(hasConsent(group), false);
    const reviewer = group.rules.find((r) => r.id === 'team_review')!.targetRoleIds[0]!;
    const base = {
      routingGroup: group,
      rosterAgents: store.repos.rosterAgents
        .list()
        .map((a) => ({ ...a, permissionMode: 'workspace_write' as const })),
      doctorReport: null,
      workspaceId: null,
    };
    for (const mentionedAgentIds of [[], [reviewer]]) {
      const d = await triageRouter.triage({ ...base, prompt: '审核代码', mentionedAgentIds });
      const preview = await routingGroups.dryRun({
        workspaceId: null,
        prompt: '审核代码',
        mentionedAgentIds,
        hasImage: false,
        isSubtaskOrigin: false,
        candidatePaths: [],
      });
      assert.equal(preview.receipt.selectedRoleId, d.targetAgent.id);
      assert.equal(preview.receipt.readOnly, d.readOnly);
      assert.equal(d.readOnly, true);
      assert.equal(d.receipt.matchedRuleId, 'team_review');
    }
    const tests = await triageRouter.triage({ ...base, prompt: '给订单补个并发测试' });
    assert.equal(tests.receipt.matchedRuleId, 'team_test');
    store.repos.workspaces.create({ id: 'ws', name: 'ws', kind: 'virtual' });
    const lead = group.mainPlannerRoleId;
    const channel = store.repos.channels.create({
      id: 'ch',
      type: 'planner',
      workspaceId: 'ws',
      title: '固定',
      plannerAgentId: lead,
    });
    if (channel.type !== 'planner') throw new Error();
    const fixed = await triageRouter.triage({
      ...base,
      prompt: '为什么会出错',
      channel: { ...channel, defaultRoleId: lead },
    });
    assert.equal(fixed.targetAgent.id, lead);
    assert.equal(fixed.readOnly, true);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it('classifies only authorized, safe candidates and rejects ambiguous or foreign responses', async () => {
  let allowed = true;
  let called = 0;
  const tasks = [{ taskId: 2, title: '订单重复提交' }];
  let answer = '{"taskId":2,"confidence":0.95}';
  const choose = createTaskClassifier(
    () => ({
      roleId: 'pi',
      adapterId: 'pi',
      connectionId: 'pi',
      model: 'small',
      authorized: allowed,
      billing: 'subscription',
      available: true,
    }),
    async (_source, prompt) => {
      called++;
      assert.ok(prompt.includes('订单重复提交'));
      return answer;
    },
  );
  assert.equal(await choose('a', '再检查一次', tasks), 2);
  await choose('a', '再检查一次', [{ taskId: 2, title: 'token=secret1234567890' }]);
  assert.equal(called, 1);
  for (answer of [
    '{}',
    '{"taskId":9,"confidence":1}',
    '{"taskId":2,"confidence":0.7}',
    '{"taskId":2,"confidence":1,"uncertainty":"需确认"}',
  ]) {
    assert.equal(await choose('a', '再检查一次', tasks), undefined);
  }
  allowed = false;
  await choose('a', '再检查一次', tasks);
  assert.equal(called, 5);
});
