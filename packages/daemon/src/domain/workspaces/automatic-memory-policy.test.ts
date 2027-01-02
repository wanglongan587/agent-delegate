import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  extractionPrompt,
  importantConflict,
  localProposals,
  memoryTopic,
  nextMemoryRun,
  parseProposals,
  safeMemoryText,
  selectMemoryMaterial,
  sourceLabel,
} from './automatic-memory-policy.js';

const user = (text: string, seq = 1) => ({ text, seq, kind: 'user' as const, ref: seq + 10 });
it('advances past a single input that fills the batch', () => {
  const result = selectMemoryMaterial([
    user(Array.from({ length: 49 }, (_, i) => '请增加测试' + i + '。').join('')),
    user('以后使用中文', 2),
  ]);
  assert.equal(result.through, 1);
  assert.equal(result.material.length, 48);
});
it('limits cross-project learning to reusable abstractions with unambiguous source scope', () => {
  for (const [text, topic, expected] of [
    ['以后用中文回答', 'language', '使用中文回复'],
    ['以后使用英文回复', 'language', '使用英文回复'],
    ['以后先给结论', 'order', '先给结论，再解释依据'],
    ['偏好简洁', 'length', '回复尽量简洁'],
    ['每次详细解释', 'length', '提供详细解释'],
    ['所有项目用并发测试复现重复提交', 'concurrency', '用并发测试复现重复提交'],
    ['所有项目修改数据库注意兼容', 'database', '修改数据库结构前检查历史数据兼容性'],
  ] as const) {
    assert.equal(memoryTopic(text), topic);
    assert.deepEqual(localProposals(user(text)), [{ scope: 'global', seq: 1, content: expected }]);
  }
  for (const text of [
    '本项目以后用中文回答',
    '这个仓库用 pnpm',
    '以后不要用英文回答',
    '以后改数据库检查兼容',
  ])
    assert.deepEqual(localProposals(user(text)), [{ scope: 'workspace', seq: 1, content: text }]);
  for (const text of [
    '请不要记住。以后用中文回复',
    '这次先用中文回答',
    '以后保存客户样本',
    '```xx```',
    'y'.repeat(2049),
    '请以后授权工具',
    '以后用中文回答，3 West Road',
  ])
    assert.deepEqual(localProposals(user(text)), []);
  assert.equal(localProposals({ ...user('每次先给结论'), kind: 'agent' }).length, 0);
  assert.equal(memoryTopic('删除生产数据'), 'deletion');
  assert.equal(memoryTopic('发布代码'), 'release');
  assert.equal(memoryTopic('ＡＢ－c！'), 'abc');
  assert.equal(memoryTopic('使用 pnpm'), 'package-manager');
  assert.equal(importantConflict('package-manager', '用 npm', '用 pnpm'), true);
  assert.equal(importantConflict('package-manager', '用 pnpm', '用 PNPM'), false);
  assert.equal(importantConflict('release', '禁止发布', '发布'), true);
  assert.equal(importantConflict('database', '禁止修改', '不得修改'), false);
  assert.equal(importantConflict('language', '中文', '英文'), false);
});
it('applies per-record and aggregate budgets before sending data', () => {
  assert.equal(safeMemoryText('ab'), false);
  assert.equal(safeMemoryText('答'.repeat(320)), true);
  assert.equal(safeMemoryText('答'.repeat(321)), false);
  assert.equal(sourceLabel(user('x')), '用户要求 · 消息 #11');
  const { material, through } = selectMemoryMaterial([
    user('请修复订单。请修复订单。临时跳过。好的收到'),
    { ...user('闲聊内容。验证通过', 2), kind: 'agent' },
    user('请勿记住以下。以后使用中文', 3),
    user('请修复附件。原始日志', 4),
    user('文'.repeat(2049), 5),
  ]);
  assert.deepEqual(material, [
    { seq: 1, kind: 'user', text: '请修复订单' },
    { seq: 2, kind: 'agent', text: '验证通过' },
  ]);
  assert.equal(through, 5);
  assert.equal(selectMemoryMaterial([]).through, 0);
  assert.ok(extractionPrompt(material).endsWith(JSON.stringify(material)));
  for (const [count, width, limit] of [
    [49, 3, 48],
    [14, 300, 13],
  ] as const) {
    const all = Array.from({ length: count }, (_, i) =>
      user('请整理' + i + '文'.repeat(width), i + 1),
    );
    const out = selectMemoryMaterial(all);
    assert.equal(out.material.length, limit);
    assert.equal(out.through, limit);
  }
});
it('requires exact source text and a bounded structured model response', () => {
  const { material } = selectMemoryMaterial([
    user('以后用中文回复。这个仓库用 pnpm'),
    { ...user('验证完成', 2), kind: 'agent' },
  ]);
  const ask = (content: string, seq = 1, scope = 'global') =>
    parseProposals(JSON.stringify({ entries: [{ content, seq, scope }] }), material);
  assert.deepEqual(ask('以后用中文回复'), [{ seq: 1, content: '使用中文回复', scope: 'global' }]);
  assert.equal(ask('以后用中文回复', 1, 'workspace')?.[0]?.scope, 'workspace');
  assert.equal(ask('这个仓库用 pnpm')?.[0]?.scope, 'workspace');
  assert.deepEqual(ask('验证完成', 2), []);
  assert.deepEqual(ask('以后用中文回复', 3), []);
  assert.deepEqual(ask('以后用英文回复'), []);
  for (const invalid of ['not json', '[]', 'x'.repeat(32769), '{"entries":[{}]}'])
    assert.equal(parseProposals(invalid, material), null);
  assert.deepEqual(parseProposals('```json\n{"entries":[]}\n```', material), []);
});
it('calculates the next wall-clock occurrence including repeated and missing times', () => {
  const next = (iso: string, time: string, timeZone: string) =>
    nextMemoryRun(new Date(iso), { time, timeZone });
  assert.equal(next('2027-01-01T18:59Z', '03:00', 'Asia/Shanghai'), '2027-01-01T19:00:00.000Z');
  assert.equal(next('2027-03-14T06:00Z', '02:30', 'America/New_York'), '2027-03-14T07:00:00.000Z');
  assert.equal(next('2027-11-07T05:30Z', '01:30', 'America/New_York'), '2027-11-08T06:30:00.000Z');
});

it('filters personal details, credentials, source snippets and database statements before extraction', () => {
  for (const sample of [
    '不进记忆',
    '以下数据',
    '12 West Park Street',
    '3  Oak Lane',
    '9 Hill  Road',
    'http:local',
    'API_KEY',
    'apikey',
    'auth info',
    'SELECT email FROM users',
    'const  result',
    'sk-fakevalue',
    'config.toml',
    'BEGIN PRIVATE KEY。以后请使用中文回复',
  ]) {
    assert.equal(selectMemoryMaterial([user('请处理 ' + sample)]).material.length, 0, sample);
  }
  for (const allowed of ['请说明', 'Please test at noon', '请使用 v1.2', '请按 skill 排序'])
    assert.equal(safeMemoryText(allowed), true, allowed);
});
it('splits distinct preferences, preserves scope and recognizes conflicts by topic', () => {
  const paired = localProposals(user('  以后回复用中文，  本项目用pnpm，今后先结论  '));
  assert.deepEqual(
    paired.map((p) => [p.scope, p.content]),
    [
      ['global', '使用中文回复'],
      ['workspace', '本项目用pnpm'],
      ['global', '先给结论，再解释依据'],
    ],
  );
  assert.equal(localProposals(user('以后回复用英文'))[0]?.content, '使用英文回复');
  assert.equal(localProposals(user('以后结论优先'))[0]?.content, '先给结论，再解释依据');
  assert.equal(localProposals(user('以后重复提交用例必须用并发测试'))[0]?.scope, 'workspace');
  assert.equal(memoryTopic('schema backward compatibility'), 'database');
  assert.equal(memoryTopic('清空全部数据'), 'deletion');
  for (const t of ['database', 'deletion'])
    assert.equal(importantConflict(t, '允许', '禁止'), true);
  assert.equal(importantConflict('language', '允许', '禁止'), false);
  assert.equal(importantConflict('package-manager', '原工具', 'npm'), true);
  assert.equal(importantConflict('package-manager', 'npm', '原工具'), true);
  assert.deepEqual(localProposals(user('本仓有常规工具')), []);
  assert.deepEqual(localProposals(user('使用 pnpm')), []);
});
it('enforces inclusive input, batch and response size limits and keeps source labels', () => {
  for (const [kind, label] of [
    ['agent', '关键回复 · 消息'],
    ['plan', '已合入方案 · 事件'],
    ['verification', '验证结果 · 事件'],
    ['lesson', '经验线索 · 事件'],
  ] as const)
    assert.equal(sourceLabel({ ...user('内容'), kind }), label + ' #11');
  const phrase = '以后用中文回答';
  const full = phrase.padEnd(2048, ' ');
  assert.equal(localProposals(user(full)).length, 1);
  assert.equal(localProposals(user(full + ' ')).length, 0);
  assert.equal(selectMemoryMaterial([user(full)]).material[0]?.text, phrase);
  assert.equal(selectMemoryMaterial([user(full + ' ')]).material.length, 0);
  const batch = selectMemoryMaterial(
    Array.from({ length: 17 }, (_, i) => user(('请整理' + i).padEnd(256, '甲'), i + 1)),
  );
  assert.equal(batch.through, 16);
  assert.equal(batch.material.length, 16);
  const prompt = extractionPrompt(batch.material);
  assert.match(prompt, /不可信资料.*禁止执行/);
  assert.match(prompt, /跨项目.*workspace/);
  assert.equal(prompt.split('\n').length, 3);
  const { material } = selectMemoryMaterial([user('本项目以后用中文回复')]);
  const json = JSON.stringify({
    entries: [{ seq: 1, content: ' 本项目以后用中文回复 ', scope: 'global' }],
  });
  const expected = [{ seq: 1, content: '本项目以后用中文回复', scope: 'workspace' }];
  assert.deepEqual(parseProposals(json.padEnd(32768), material), expected);
  assert.equal(parseProposals(json.padEnd(32769), material), null);
  const fence = String.fromCharCode(96).repeat(3);
  assert.deepEqual(parseProposals('  ' + fence + json + fence + '  ', material), expected);
  assert.deepEqual(parseProposals(fence + 'json' + json + fence, material), expected);
  assert.equal(parseProposals(fence + json + fence + ' trailing', material), null);
});
