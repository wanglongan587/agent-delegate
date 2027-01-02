import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskRoutingGroupSchema, PostChannelMessageRequestSchema } from '@agent-delegate/contracts';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { DEFAULT_MIGRATIONS } from '../../adapters/sqlite/migrations.js';
import { ChannelTasks } from './channel-tasks.js';

import { teamRules } from './team-library.js';

const ids = ['pi', 'back', 'third'];
const group = TaskRoutingGroupSchema.parse({
  id: 'daily',
  workspaceId: null,
  name: '日常开发',
  mainPlannerRoleId: 'plan',
  revision: 1,
  updatedAt: new Date().toISOString(),
  classifierConfig: {
    sources: [...ids, 'plan', 'review'].map((roleId) => ({
      roleId,
      adapterId: 'pi',
      model: roleId,
    })),
  },
  rules: teamRules({
    plan: ['plan'],
    execute: ids,
    test: ids,
    review: ['review'],
    design: ['review'],
  }),
});
function seed(store: SqliteStore) {
  const { channels, workspaces } = store.repos;
  for (const id of ['a', 'b']) {
    workspaces.create({ id, name: id, kind: 'virtual' });
    channels.create({
      id: 'ch_' + id,
      workspaceId: id,
      type: 'planner',
      title: '多任务',
      plannerAgentId: null,
    });
  }
}
it('upgrades a WAL database, preserves scope, candidates and frozen revisions and opens the private backup as version 18', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ad-library-'));
  const dbPath = join(dir, 'old.sqlite');
  const migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 18);
  try {
    const old = new SqliteStore({ dbPath, migrations });
    seed(old);
    const memo = join(dir, 'MEMORY.md');
    writeFileSync(memo, '手写偏好：原样保留');
    old.repos.rosterAgents.create({ id: 'plan', displayName: '主 Agent', adapterId: 'codex' });
    const plan = old.repos.executionPlans.create({
      id: 'unfinished',
      workspaceId: 'a',
      plannerChannelId: 'ch_a',
      plannerAgentId: 'plan',
      title: '待批准',
      summary: '待执行的方案',
      status: 'awaiting_approval',
    });
    const uncertain = old.repos.messages.create({
      channelId: 'ch_a',
      senderType: 'user',
      content: '无修订记录',
    });
    old.run(
      'UPDATE messages SET metadata_json=? WHERE id=?',
      JSON.stringify({ routingReceipt: { routingGroupId: 'private', routingRevision: 999 } }),
      uncertain.id,
    );
    for (const g of [group, { ...group, id: 'private', workspaceId: 'a' }]) {
      old.run(
        'INSERT INTO task_routing_groups VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        g.id,
        g.workspaceId,
        g.name,
        '',
        'plan',
        '[]',
        JSON.stringify(g.classifierConfig),
        '[]',
        JSON.stringify(g.rules),
        1,
        g.updatedAt,
      );
      old.run(
        'INSERT INTO task_routing_group_revisions VALUES(?,?,?,?,?,?,?)',
        'rev_' + g.id,
        g.id,
        1,
        'manual',
        '',
        JSON.stringify(g),
        g.updatedAt,
      );
    }
    const msg = old.repos.messages.create({
      channelId: 'ch_a',
      senderType: 'user',
      content: '修复订单',
    });
    old.run(
      'UPDATE messages SET metadata_json=? WHERE id=?',
      JSON.stringify({ routingReceipt: { routingGroupId: 'private', routingRevision: 1 } }),
      msg.id,
    );
    old.repos.channelQueue.enqueue({
      queueItemId: 'waiting',
      workspaceId: 'a',
      channelId: 'ch_a',
      content: '导出',
      attachmentIds: ['attached'],
      createdAt: group.updatedAt,
    });
    const legacyConnection = new DatabaseSync(dbPath);
    legacyConnection.prepare('SELECT * FROM workspaces').all();
    const up = new SqliteStore({ dbPath });
    try {
      assert.throws(
        () => legacyConnection.exec("UPDATE workspaces SET name='legacy' WHERE id='a'"),
        /Upgrade required|ad_writer_version/,
      );
    } finally {
      legacyConnection.close();
      old.close();
    }
    try {
      const r = up.repos.routingGroups;
      assert.equal(r.findActive('a').group?.id, 'private');
      assert.equal(up.repos.workspaces.list().length, 2);
      assert.equal(r.forTask('a', uncertain.id), null);
      assert.equal(
        up.queryOne<{ content: string }>('SELECT content FROM messages WHERE id=?', uncertain.id)
          ?.content,
        uncertain.content,
      );
      assert.deepEqual(up.repos.executionPlans.findById(plan.id), plan);
      assert.equal(readFileSync(memo, 'utf8'), '手写偏好：原样保留');
      assert.deepEqual(r.findActive('b').group?.rules.at(-1)?.targetRoleIds, ids);
      assert.equal(r.tasks.list('ch_a').tasks[0]?.taskId, msg.id);
      assert.equal(up.repos.channelQueue.peekNextQueued('ch_a')?.legacyUnconfirmed, true);
      assert.deepEqual(up.repos.channelQueue.peekNextQueued('ch_a')?.attachmentIds, ['attached']);
      const service = new ChannelTasks(r, up.repos.channels);
      const change = {
        action: 'retarget' as const,
        queueItemId: 'waiting',
        expectedVersion: 1,
        targetTaskId: msg.id,
      };
      assert.throws(() => service.change('ch_a', change), { code: 'TASK_CONFLICT' });
      const confirmed = { ...change, confirmReviewed: true };
      assert.throws(() => service.change('ch_b', confirmed), { code: 'TASK_CONFLICT' });
      const result = service.change('ch_a', confirmed);
      assert.equal(result.queued?.[0]?.version, 2);
      assert.equal(result.queued?.[0]?.targetTaskId, msg.id);
      assert.equal(up.repos.channelQueue.peekNextQueued('ch_a')?.legacyUnconfirmed, undefined);
      assert.deepEqual(up.repos.channelQueue.peekNextQueued('ch_a')?.attachmentIds, ['attached']);
      assert.equal(r.tasks.request('ch_a', 'waiting', true)?.group?.id, 'private');
      assert.throws(() => service.change('ch_a', confirmed), { code: 'TASK_CONFLICT' });
      up.repos.channelQueue.markDispatching('waiting', {
        afterMessageId: msg.id,
        dispatchStartedAt: group.updatedAt,
      });
      assert.throws(() => service.change('ch_a', { ...confirmed, expectedVersion: 2 }), {
        code: 'TASK_CONFLICT',
      });
      assert.deepEqual(up.queryAll('PRAGMA foreign_key_check'), []);
      assert.deepEqual(up.runMigrations(), []);
    } finally {
      up.close();
    }
    const backup = join(
      dir,
      readdirSync(dir).find((f) => f.startsWith('old.sqlite.before-'))!,
      'database.sqlite',
    );
    const restored = new SqliteStore({ dbPath: backup, migrations });
    try {
      assert.equal(restored.listAppliedMigrations().at(-1)?.version, 18);
      assert.deepEqual(restored.repos.executionPlans.findById(plan.id), plan);
      assert.deepEqual(restored.repos.channelQueue.peekNextQueued('ch_a')?.attachmentIds, [
        'attached',
      ]);
      assert.equal(restored.queryAll('SELECT id FROM task_routing_group_revisions').length, 2);
      assert.deepEqual(restored.queryAll('PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
    } finally {
      restored.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('rolls back the upgrade on orphaned channels and leaves a recoverable database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ad-orphan-'));
  const dbPath = join(dir, 'broken.sqlite');
  const migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 18);
  try {
    const old = new SqliteStore({ dbPath, migrations });
    try {
      seed(old);
      old.exec(
        "PRAGMA foreign_keys=OFF; UPDATE channels SET workspace_id='missing' WHERE id='ch_a'",
      );
    } finally {
      old.close();
    }
    assert.throws(() => new SqliteStore({ dbPath }), /Foreign key check failed after migration 19/);
    const retry = new SqliteStore({ dbPath, migrations });
    try {
      assert.equal(retry.listAppliedMigrations().at(-1)?.version, 18);
      assert.equal(
        retry.queryOne("SELECT name FROM sqlite_master WHERE name='task_requests'"),
        null,
      );
      retry.run("UPDATE channels SET workspace_id='a' WHERE id='ch_a'");
    } finally {
      retry.close();
    }
    const up = new SqliteStore({ dbPath });
    try {
      assert.deepEqual(up.queryAll('PRAGMA foreign_key_check'), []);
    } finally {
      up.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('pins queue and follow-up snapshots, rejects cross-channel references and stale changes', async () => {
  const db = new SqliteStore({ dbPath: ':memory:' });

  try {
    seed(db);
    const { routingGroups: r, channels, messages } = db.repos;
    r.save(group);
    r.override('a', 'team_test', [{ adapterId: 'pi', model: 'third', roleId: 'third' }]);
    const changed = {
      ...group,
      rules: teamRules({
        plan: ['plan'],
        execute: ids,
        test: ['back'],
        review: ['review'],
        design: ['review'],
      }),
    };
    r.save({ ...changed, expectedRevision: 1 });
    assert.throws(() => r.save({ ...group, expectedRevision: 1 }), { code: 'ROUTING_CONFLICT' });
    assert.deepEqual(r.findActive('a').group?.rules.at(-2)?.targetRoleIds, ['third']);
    assert.deepEqual(r.findActive('b').group?.rules.at(-2)?.targetRoleIds, ['back']);
    r.override('a', 'team_test', null);
    assert.deepEqual(r.findActive('a').group?.rules.at(-2)?.targetRoleIds, ['back']);
    const service = new ChannelTasks(r, channels);
    const ch = channels.findById('ch_a')!;
    if (ch.type !== 'planner') throw new Error();
    const post = async (content: string, requestId: string, targetTaskId?: number | null) => {
      const input = PostChannelMessageRequestSchema.parse({ content, requestId, targetTaskId });
      const req = await service.prepare(ch, input);
      if (!req.messageId) {
        const msg = messages.create({ channelId: ch.id, senderType: 'user', content });
        service.record(req, msg);
        return msg.id;
      }
      return req.messageId;
    };
    const a = await post('订单去重', 'request_a');
    assert.equal(
      (
        await service.prepare(
          ch,
          PostChannelMessageRequestSchema.parse({ content: '修复导出并补测试' }),
        )
      ).targetId,
      null,
    );
    await service.enqueue(ch, { content: 'CSV 导出', requestId: 'request_b' }, () => ({
      queueItemId: 'q1',
    }));
    const next = r.save({ ...changed, workspaceId: 'a', create: true, name: '节约额度' }).group;
    const queued = await service.prepare(
      ch,
      PostChannelMessageRequestSchema.parse({ content: 'CSV 导出' }),
      'q1',
    );
    assert.equal(queued.group?.id, group.id);
    const b = messages.create({ channelId: ch.id, senderType: 'user', content: 'CSV 导出' });
    service.record(queued, b);
    assert.equal(r.forTask('a', a)?.id, group.id);
    assert.equal(r.forTask('b', a), null);
    assert.equal(r.forTask('a', 99999), null);
    const c = await post('天气组件', 'request_c', null);
    assert.equal(r.forTask('a', c)?.id, next.id);
    const follow = await service.prepare(
      ch,
      PostChannelMessageRequestSchema.parse({ content: '给订单补个并发测试' }),
    );
    assert.equal(follow.targetId, a);
    assert.equal(follow.group?.id, group.id);
    await assert.rejects(post('再补个测试', 'ambiguous'), { code: 'TASK_AMBIGUOUS' });
    const f = await post('再补个测试', 'follow_a', a);
    assert.equal(await post('再补个测试', 'follow_a', a), f);
    assert.notEqual(await post('再补个测试', 'follow_b', b.id), f);
    await assert.rejects(post('再补个测试', 'follow_a', b.id), { code: 'TASK_CONFLICT' });
    const other = channels.findById('ch_b')!;
    if (other.type !== 'planner') throw new Error();
    await assert.rejects(
      service.prepare(
        other,
        PostChannelMessageRequestSchema.parse({ content: '继续', targetTaskId: a }),
      ),
      { code: 'TASK_CONFLICT' },
    );
    service.change(ch.id, { action: 'switch', taskId: a, expectedVersion: 1 });
    assert.equal(r.forTask('a', a)?.id, next.id);
    assert.equal(r.forTask('a', b.id)?.id, group.id);
    service.change(ch.id, {
      action: 'correct',
      taskId: c,
      expectedVersion: 1,
      messageId: c,
      targetTaskId: b.id,
    });
    assert.equal(
      messages.listDelegation(ch.id, { taskId: b.id }).some((m) => m.id === c),
      true,
    );
    service.change(ch.id, {
      action: 'correct',
      taskId: b.id,
      expectedVersion: 1,
      messageId: c,
      targetTaskId: null,
    });
    assert.equal(
      messages.listDelegation(ch.id, { taskId: b.id }).some((m) => m.id === c),
      false,
    );
    assert.equal(service.list(ch.id).corrections.length, 1);
    assert.equal(
      messages.listDelegation(ch.id, { taskId: c }).some((m) => m.id === c),
      true,
    );
    assert.throws(
      () => service.change(ch.id, { action: 'switch', taskId: a, expectedVersion: 1 }),
      { code: 'TASK_CONFLICT' },
    );
  } finally {
    db.close();
  }
});
