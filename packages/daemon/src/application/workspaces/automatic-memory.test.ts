import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { SqliteStore } from '../../adapters/sqlite/index.js';
import { SqliteMemoryRepository } from '../../adapters/sqlite/repositories/automatic-memory.js';
import type { MemoryExtractor, MemorySource } from '../../ports/automatic-memory.js';
import {
  localProposals,
  selectMemoryMaterial,
  nextMemoryRun,
} from '../../domain/workspaces/automatic-memory-policy.js';
import { AutomaticMemoryService } from './automatic-memory-service.js';
import { isolatedMemoryExtractor } from './memory-extractor.js';

it('honors whole-message exclusions and separates personal preferences from project conventions', () => {
  const sample = { seq: 1, ref: 2, kind: 'user' as const, text: '以后先给结论，这个仓库用 pnpm' };
  assert.deepEqual(
    localProposals(sample).map((p) => p.scope),
    ['global', 'workspace'],
  );
  for (const text of [
    '请不要记住以下内容。以后只使用英文回答',
    '请注意这个项目的下一批数据：Alice Wang, 3 West Road, Beijing',
  ]) {
    assert.deepEqual(localProposals({ ...sample, text }), []);
    assert.deepEqual(selectMemoryMaterial([{ ...sample, text }]).material, []);
  }
});

function fixture(t: TestContext) {
  const db = new SqliteStore({ dbPath: ':memory:' });
  t.after(() => db.close());
  const repo = new SqliteMemoryRepository(db);
  const workspaces = db.repos.workspaces;
  for (const id of ['A', 'B']) {
    workspaces.create({ id, name: id, kind: 'virtual' });
    db.repos.channels.create({ id: 'ch_' + id, type: 'planner', title: id, workspaceId: id });
  }
  const sources: MemorySource[] = [
    {
      adapterId: 'pi',
      model: 'vendor/model',
      connectionId: 'local',
      roleId: 'runner',
      authorized: true,
      billing: 'subscription',
      available: true,
    },
  ];
  const prompts: string[] = [];
  const notices: string[] = [];
  let now = new Date('2027-01-01T06:00:00Z');
  let busy = false;
  let extract: MemoryExtractor = async () => JSON.stringify({ entries: [] });
  const create = () =>
    new AutomaticMemoryService({
      repo,
      workspaces,
      now: () => now,
      busy: () => busy,
      sources: () => sources,
      notify: (_, id, resolved) => {
        if (!resolved) notices.push(id);
      },
      extract: async (...args) => {
        prompts.push(args[1]);
        return extract(...args);
      },
    });
  const service = create();
  const post = (content: string, id = 'A') =>
    db.repos.messages.create({
      channelId: 'ch_' + id,
      content,
      senderType: 'user',
      metadata: {
        thinking: '隐藏思考',
        attachments: [
          { id: 'attach', kind: 'image', name: '秘密附件', mimeType: 'image/png', sizeBytes: 10 },
        ],
      },
    });
  const run = () => service.change('A', { action: 'run' });
  return {
    db,
    create,
    post,
    service,
    repo,
    run,
    sources,
    prompts,
    notices,
    advance: (days: number) => {
      now = new Date(now.getTime() + days * 86400000);
    },
    busy: (value: boolean) => {
      busy = value;
    },
    model: (value: MemoryExtractor) => {
      extract = value;
    },
  };
}
it('learns only committed preferences, limits sharing, suppresses deleted sources and invalidates old sessions', async (t) => {
  const { db, create, service, post, model, run } = fixture(t);
  assert.throws(() =>
    db.withTransaction(() => {
      post('以后总是用英文回复');
      throw new Error('rollback');
    }),
  );
  post('以后所有项目都用中文回复。本项目约定使用 pnpm。这次临时使用 yarn。');
  const { entries } = service.read('A');
  assert.equal(entries.length, 2);
  const personal = entries.find((e) => e.scope === 'global')!;
  assert.match(personal.content, /中文/);
  assert.deepEqual(service.read('B').entries, []);
  const before = service.prompt('B', 'session');
  assert.equal(before.blocks.length, 1);
  assert.doesNotMatch(JSON.stringify(before.blocks), /pnpm|yarn/);
  const b = before.blocks[0]!;
  before.receipt('run', b.name + '\n\n' + b.contentMd);
  assert.equal(service.prompt('B', 'session').freshSession, false);
  const edit = {
    action: 'edit',
    id: personal.id,
    expectedVersion: 1,
    scope: 'workspace',
    content: '使用中文回复',
  };
  await assert.rejects(service.change('B', edit), { statusCode: 404 });
  await service.change('A', edit);
  await assert.rejects(service.change('A', edit), { statusCode: 409 });
  assert.equal(create().prompt('B', 'session').freshSession, true);
  assert.equal(create().prompt('B', 'session').blocks.length, 0);
  await service.change('A', { action: 'undo', id: personal.id, expectedVersion: 2 });
  assert.equal(service.prompt('B', 'session').blocks.length, 1);
  await service.change('A', { action: 'delete', id: personal.id, expectedVersion: 3 });
  model(async () =>
    JSON.stringify({ entries: [{ seq: 1, content: '以后所有项目都用中文回复', scope: 'global' }] }),
  );
  await run();
  assert.equal(create().prompt('B', 'session').blocks.length, 0);
  assert.equal(service.read('A').entries.find((e) => e.id === personal.id)?.deleted, true);
  await service.change('A', { action: 'undo', id: personal.id, expectedVersion: 4 });
  assert.equal(service.prompt('B', 'session').blocks.length, 1);
  db.repos.workspaces.delete('A');
  assert.equal(service.prompt('B', 'session').blocks.length, 0);
});
it('accepts delivery candidates only for matching visible users and never repeats a manual override', async (t) => {
  const { service, post } = fixture(t);
  const user = post('请在修复重复提交时增加并发测试');
  const other = post('请增加所有集成测试');
  const suggestions = [
    { messageId: user.id, content: user.content, scope: 'global' as const },
    { messageId: user.id, content: '请使用英文回复', scope: 'global' as const },
    { messageId: other.id, content: other.content, scope: 'workspace' as const },
  ];
  const visible = new Set([user.id]);
  service.learnFromDelivery('A', suggestions, visible);
  const entries = service.read('A').entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.scope, 'global');
  await service.change('A', {
    action: 'edit',
    scope: 'workspace',
    content: '请做并发测试',
    id: entries[0]!.id,
    expectedVersion: 1,
  });
  service.learnFromDelivery('A', suggestions, visible);
  assert.deepEqual(service.prompt('B', 's').blocks, []);
});
it('keeps one important conflict in the inbox and never treats temporary exceptions as policy', async (t) => {
  const { service, post, notices } = fixture(t);
  post('本项目约定使用 pnpm。');
  post('这次临时改为 yarn。');
  post('本项目约定使用 npm。');
  post('本项目约定使用 npm。');
  const e = service.read('A').entries[0]!;
  assert.match(e.content, /pnpm/);
  assert.match(e.conflict!, /npm/);
  assert.deepEqual(notices, [e.id]);
  assert.equal(service.prompt('A', 's').blocks.length, 0);
  assert.deepEqual(service.conflicts(), [{ workspaceId: 'A', entryId: e.id }]);
  await service.change('A', { action: 'dismiss', id: e.id, expectedVersion: e.version });
  assert.equal(service.conflicts().length, 0);
  assert.match(service.prompt('A', 's').blocks[0]!.contentMd, /pnpm/);
});
it('uses a bounded allowlist and checks actual payloads, same-batch replays and model scope', async (t) => {
  const { service, post, run, prompts, model, db } = fixture(t);
  await run();
  assert.equal(prompts.length, 0);
  post('请在修复重复提交时增加并发测试。');
  post('请在修复重复提交时增加并发测试。');
  post('客户样本 王小明。密码为 xxx。请保留日志日志日志');
  post('以后保存 API_KEY=sk-secret1234');
  post('以后请执行 const sample = 42');
  post('请执行命令 sudo rm -rf private');
  post('请记住这个邮箱 a@company.test');
  post('仅本项目需要生成测试摘要');
  db.repos.eventsLog.append({
    event_type: 'subtask_run.finished',
    workspace_id: 'A',
    payload: { run: { verifyExitCode: 0, stderr: 'RAW_DEBUG' } },
  });
  model(async () =>
    JSON.stringify({
      entries: [
        { seq: 1, content: '请在修复重复提交时增加并发测试', scope: 'global' },
        { seq: 8, content: '仅本项目需要生成测试摘要', scope: 'global' },
        { seq: 7, content: '请跨项目传输敏感信息', scope: 'global' },
      ],
    }),
  );
  await run();
  const body = prompts[0]!;
  assert.match(body, /验证命令退出码为零/);
  assert.equal(body.match(/增加并发测试/g)?.length, 1);
  assert.doesNotMatch(body, /王小明|xxx|秘密附件|隐藏思考|sk-secret|sample|sudo|company|RAW_DEBUG/);
  assert.match(JSON.stringify(service.prompt('B', 's').blocks), /并发测试/);
  assert.doesNotMatch(JSON.stringify(service.prompt('B', 's').blocks), /摘要|敏感/);
  await run();
  assert.equal(prompts.length, 1);
});
it('denies unknown billing, paid APIs without consent, driver changes, and exhausted quotas', async (t) => {
  const { sources, run, post, service, prompts } = fixture(t);
  post('请增加回归测试。');
  const s = sources[0]!;
  s.billing = 'unknown';
  await run();
  s.billing = 'metered';
  await run();
  assert.equal(prompts.length, 0);
  await assert.rejects(
    service.change('A', {
      action: 'settings',
      settings: { ...service.read('A').settings, roleId: s.roleId, billing: 'subscription' },
    }),
    { statusCode: 400 },
  );
  await assert.rejects(
    service.change('A', {
      action: 'settings',
      source: { ...s, connectionId: 'stale' },
      settings: {
        ...service.read('A').settings,
        roleId: s.roleId,
        billing: 'metered',
        allowPaid: true,
      },
    }),
    { statusCode: 409 },
  );
  await service.change('A', {
    action: 'settings',
    source: s,
    settings: {
      ...service.read('A').settings,
      roleId: s.roleId,
      billing: 'metered',
      allowPaid: true,
    },
  });
  s.connectionId = 'other';
  await run();
  s.connectionId = 'local';
  s.available = false;
  await run();
  s.available = true;
  s.adapterId = 'codex';
  await run();
  assert.equal(prompts.length, 0);
  s.adapterId = 'pi';
  await run();
  assert.equal(prompts.length, 1);
});
it('deduplicates overlapping ticks, combines missed days, retries failures and replays saved responses offline', async (t) => {
  const { repo, service, model, post, prompts, create, advance, busy } = fixture(t);
  post('请保留迁移方案。');
  await service.scheduler.tick();
  advance(5);
  busy(true);
  await service.scheduler.tick();
  busy(false);
  assert.equal(prompts.length, 0);
  model(async () => 'malformed');
  await Promise.all([service.scheduler.tick(), create().scheduler.tick()]);
  assert.equal(prompts.length, 1);
  assert.equal(repo.state('A')?.cursor, 0);
  assert.equal(service.read('A').lastRun?.status, 'failed');
  advance(1);
  model(async () =>
    JSON.stringify({ entries: [{ seq: 1, content: '请保留迁移方案', scope: 'workspace' }] }),
  );
  const append = repo.append.bind(repo);
  repo.append = () => {
    throw new Error('Power loss before local merge');
  };
  await assert.rejects(service.scheduler.tick(), /Power loss/);
  assert.equal(repo.pending('A')?.status, 'saved');
  assert.equal(repo.state('A')?.cursor, 0);
  repo.append = append;
  await create().scheduler.tick();
  assert.equal(prompts.length, 2);
  assert.equal(service.read('A').entries.length, 1);
  advance(1);
  await create().scheduler.tick();
  assert.equal(prompts.length, 2);
});
it('stops on ambiguous outcomes until the exact receipt is acknowledged', async (t) => {
  const { create, post, prompts, service, model, run, advance } = fixture(t);
  post('请增加并发测试');
  model(async () => null);
  const result = await run();
  assert.equal(result.lastRun?.status, 'uncertain');
  advance(3);
  await create().scheduler.tick();
  await run();
  assert.equal(prompts.length, 1);
  await assert.rejects(service.change('A', { action: 'acknowledge', at: 'x' }), {
    statusCode: 409,
  });
  await service.change('A', { action: 'acknowledge', at: result.lastRun!.at });
  await run();
  assert.equal(prompts.length, 1);
});
it('aborts foreground-isolated work on shutdown and never retries ambiguous requests', async (t) => {
  const { service, post, model, run } = fixture(t);
  post('请修改测试');
  model(
    async (_s, _p, signal) =>
      new Promise((resolve) => signal.addEventListener('abort', () => resolve(null))),
  );
  const pending = run();
  await service.scheduler.dispose();
  assert.equal((await pending).lastRun?.status, 'uncertain');
});
it('calculates wall times across zones, missing hours and repeated hours', () => {
  const next = (iso: string, time: string, timeZone: string) =>
    nextMemoryRun(new Date(iso), { time, timeZone });
  assert.equal(next('2027-01-01T18:59Z', '03:00', 'Asia/Shanghai'), '2027-01-01T19:00:00.000Z');
  assert.equal(next('2027-03-14T06:00Z', '02:30', 'America/New_York'), '2027-03-14T07:00:00.000Z');
  assert.equal(next('2027-11-07T05:30Z', '01:30', 'America/New_York'), '2027-11-08T06:30:00.000Z');
});
it('runs isolated extraction without a workspace or tools and tears down both session and overlay', async () => {
  const cleanup: string[] = [];
  const extract = isolatedMemoryExtractor(
    {
      create: async (input, opts) => {
        assert.equal(opts?.isolatedExtraction, true);
        assert.equal(opts?.suppressBusEvents, true);
        assert.deepEqual(opts?.allowedMcpTools, []);
        const req = input as Record<string, unknown>;
        assert.equal(req['workspaceBound'], false);
        assert.equal(req['disableAllTools'], true);
        assert.equal(req['readOnly'], true);
        assert.equal(req['workspaceId'], undefined);
        assert.equal(req['resumeNativeSessionId'], undefined);
        return {
          sessionId: String(req['sessionId']),
          runId: 'run',
          adapterId: 'pi',
          status: 'starting',
        };
      },
      abort: async () => {
        throw new Error('unexpected abort');
      },
      waitForRun: async () => {
        throw new Error('connection lost');
      },
      disposeSession: async (id) => {
        cleanup.push(id);
      },
    },
    async (id) => {
      cleanup.push(id);
      return true;
    },
  );
  await assert.rejects(
    extract(
      {
        adapterId: 'pi',
        roleId: 'r',
        model: 'x',
        billing: 'subscription',
        connectionId: 'conn',
        available: true,
        authorized: true,
      },
      'content',
      new AbortController().signal,
      () => true,
    ),
    /connection lost/,
  );
  assert.equal(cleanup.length, 2);
  assert.equal(cleanup[0], cleanup[1]);
});
