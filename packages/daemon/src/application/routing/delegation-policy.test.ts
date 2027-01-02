import { it } from 'node:test';
import assert from 'node:assert/strict';
import {
  RosterAgentSchema,
  TaskRoutingGroupSchema,
  type DoctorReport,
} from '@agent-delegate/contracts';
import {
  activeCooldowns,
  matchesSource,
  reviewCandidates,
  dutyCandidates,
  isExecutionSource,
} from './delegation-policy.js';

const now = new Date().toISOString();
const developer = RosterAgentSchema.parse({
  id: 'dev',
  displayName: '执行',
  adapterId: 'pi',
  model: 'small',
  avatar: null,
  memoPath: null,
  createdAt: now,
  updatedAt: now,
  permissionMode: 'workspace_write',
});
const tester = { ...developer, id: 'test' };
const reviewer = {
  ...developer,
  id: 'review',
  adapterId: 'codex' as const,
  model: null,
  permissionMode: 'readonly_review' as const,
};
const backup = { ...reviewer, id: 'backup', adapterId: 'antigravity' as const };
const agents = [developer, tester, backup, reviewer];
const group = TaskRoutingGroupSchema.parse({
  id: 'team',
  name: '分工',
  workspaceId: null,
  mainPlannerRoleId: 'lead',
  revision: 1,
  updatedAt: now,
  classifierConfig: {
    sources: agents.map((a) => ({ roleId: a.id, adapterId: a.adapterId, model: a.model })),
  },
  rules: ['team_execute', 'team_test', 'team_review'].map((id, i) => ({
    id,
    priority: i,
    name: id,
    conditions: [{ kind: 'cross_domain', value: true }],
    targetRoleIds: [['dev'], ['test'], ['review', 'backup']][i],
  })),
});

it('authorizes exact role, adapter, model and duty for writable steps', () => {
  assert.equal(
    matchesSource(
      { ...group, classifierConfig: { ...group.classifierConfig, sources: undefined } },
      developer,
    ),
    true,
  );
  assert.equal(isExecutionSource(group, developer), true);
  assert.equal(isExecutionSource(group, tester), false);
  assert.equal(isExecutionSource(group, tester, 'team_test'), true);
  assert.equal(isExecutionSource(group, developer, 'team_test'), false);
  for (const candidate of [
    { ...developer, id: 'other' },
    { ...developer, model: null },
    { ...developer, adapterId: 'codex' as const },
  ])
    assert.equal(matchesSource(group, candidate), false);
  for (const candidate of [
    { ...developer, enabled: false },
    { ...developer, permissionMode: 'readonly_review' as const },
    { ...reviewer, permissionMode: 'workspace_write' as const },
    { ...developer, model: 'magpie/group/dynamic' },
  ])
    assert.equal(isExecutionSource(group, candidate), false);
  assert.equal(
    isExecutionSource(
      { ...group, rules: group.rules.map((r) => ({ ...r, enabled: false })) },
      developer,
    ),
    false,
  );
});
it('does not promote a limited, offline, disabled or rebound reviewer', () => {
  assert.deepEqual(reviewCandidates(group, agents, null), [reviewer, backup]);
  assert.deepEqual(reviewCandidates(group, agents, null, new Set(['review'])), [backup]);
  assert.deepEqual(
    reviewCandidates(
      group,
      [
        { ...reviewer, enabled: false },
        { ...backup, model: 'other' },
      ],
      null,
    ),
    [],
  );
  assert.deepEqual(reviewCandidates(group, [], null), []);
  assert.deepEqual(
    reviewCandidates(
      { ...group, rules: group.rules.map((r) => ({ ...r, enabled: false })) },
      agents,
      null,
    ),
    [],
  );
  const doctor = {
    adapters: [
      { adapterId: 'antigravity', installed: false },
      { adapterId: 'codex', installed: true, authStatus: 'authenticated' },
    ],
  } as unknown as DoctorReport;
  assert.deepEqual(reviewCandidates(group, agents, doctor), [reviewer]);
});

it('expires stale entries and only shares a cooldown across identical local engine bindings', () => {
  const until = new Map([
    ['dev', Date.now() + 60000],
    ['backup', 0],
  ]);
  assert.deepEqual([...activeCooldowns(until, () => agents)], ['dev', 'test']);
  assert.equal(until.has('backup'), false);
  assert.equal(activeCooldowns(new Map(), () => agents).size, 0);
});

it('limits use by purpose and prevents a read-only role from writing even when assigned', () => {
  const withPurposes = (purposes: ('classification' | 'foreground')[]) => ({
    ...group,
    classifierConfig: {
      ...group.classifierConfig,
      sources: group.classifierConfig.sources!.map((s) => ({ ...s, purposes })),
    },
  });
  assert.equal(matchesSource(withPurposes(['classification']), developer), false);
  assert.equal(matchesSource(withPurposes(['foreground']), developer), true);
  for (const [role, agent] of [
    ['team_execute', developer],
    ['team_test', tester],
  ] as const) {
    assert.deepEqual(dutyCandidates(group, role, [agent], null), [agent]);
    assert.deepEqual(
      dutyCandidates(group, role, [{ ...agent, permissionMode: 'readonly_review' }], null),
      [],
    );
  }
  assert.deepEqual(dutyCandidates(group, 'missing', agents, null), []);
});
it('only propagates a cooldown to another source when both model and adapter match', () => {
  const now = Date.now();
  const until = new Map([
    ['dev', now + 60000],
    ['review', now + 60000],
  ]);
  const roster = [
    ...agents,
    { ...developer, id: 'changed', model: 'other' },
    { ...developer, id: 'cross', adapterId: 'opencode' as const },
  ];
  assert.deepEqual([...activeCooldowns(until, () => roster)], ['dev', 'review', 'test']);
  activeCooldowns(new Map(), () => assert.fail('an idle queue should not scan the roster'));
});
