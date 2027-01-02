import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type PlanDiffResponse,
  PlanDiffResponseSchema,
  ScopedDiffResponseSchema,
  decodeHunkId,
  encodeHunkId,
  extractRejectedHunksPatch,
  hunkLineStats,
  parsePlanDiffToScopedDiff,
  planHunkKey,
} from '../index.js';

const UNIFIED = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' export const line1 = 1;',
  '-export const line2 = 2;',
  '+export const line2 = 2; // changed',
  '+// extra line',
  ' export const line3 = 3;',
  '@@ -30,3 +31,3 @@',
  ' export const line29 = 29;',
  '-export const line30 = 30;',
  '+export const line30 = 30; // rejected later',
  ' export const line31 = 31;',
  'diff --git a/src/b.ts b/src/b.ts',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/src/b.ts',
  '@@ -0,0 +1,1 @@',
  '+export const b = 2;',
].join('\n');

function makePlanDiff(): PlanDiffResponse {
  return PlanDiffResponseSchema.parse({
    planId: 'plan_1',
    subtaskId: null,
    baseRef: 'base',
    headRef: 'integration/plan_1',
    dirtySnapshotCommit: null,
    files: [
      { path: 'src/a.ts', status: 'modified', additions: 3, deletions: 2, previousPath: null },
      { path: 'src/b.ts', status: 'added', additions: 1, deletions: 0, previousPath: null },
    ],
    unifiedDiff: UNIFIED,
    truncated: false,
  });
}

describe('parsePlanDiffToScopedDiff (M1 shared hunk identity)', () => {
  it('produces stable hunkKeys shared by web and daemon', () => {
    const scoped = parsePlanDiffToScopedDiff('ws_1', 'git', 'all_plan', makePlanDiff());
    assert.ok(ScopedDiffResponseSchema.safeParse(scoped).success);
    const a = scoped.files.find((f) => f.filePath === 'src/a.ts');
    const b = scoped.files.find((f) => f.filePath === 'src/b.ts');
    assert.ok(a && b);
    assert.equal(a.hunks.length, 2);
    assert.equal(b.hunks.length, 1);
    assert.equal(a.hunks[0].hunkKey, planHunkKey('src/a.ts', 0));
    assert.equal(a.hunks[1].hunkKey, planHunkKey('src/a.ts', 1));
    assert.equal(b.hunks[0].hunkKey, planHunkKey('src/b.ts', 0));
    assert.equal(b.status, 'added');
  });

  it('counts lines per hunk for totals that exclude rejected hunks', () => {
    const scoped = parsePlanDiffToScopedDiff('ws_1', 'git', 'all_plan', makePlanDiff());
    const a = scoped.files.find((f) => f.filePath === 'src/a.ts')!;
    const s0 = hunkLineStats(a.hunks[0]);
    const s1 = hunkLineStats(a.hunks[1]);
    assert.deepEqual(s0, { add: 2, del: 1 });
    assert.deepEqual(s1, { add: 1, del: 1 });
    // 总计只统计未拒绝 hunk：拒绝 a.hunks[1] 后（a:3+ b:1 = 4 总增，减 1）
    const totalAdd = scoped.totalAdditions - s1.add;
    const totalDel = scoped.totalDeletions - s1.del;
    assert.equal(totalAdd, 4 - 1);
    assert.equal(totalDel, 2 - 1);
  });

  it('renders every data line (render completeness baseline)', () => {
    const scoped = parsePlanDiffToScopedDiff('ws_1', 'git', 'all_plan', makePlanDiff());
    const a = scoped.files.find((f) => f.filePath === 'src/a.ts')!;
    // hunk0: 5 lines, hunk1: 4 lines
    assert.equal(a.hunks[0].lines.length, 5);
    assert.equal(a.hunks[1].lines.length, 4);
  });

  it('falls back to stat-only files when unifiedDiff is empty', () => {
    const pd = makePlanDiff();
    const scoped = parsePlanDiffToScopedDiff('ws_1', 'git', 'all_plan', {
      ...pd,
      unifiedDiff: null,
    });
    assert.equal(scoped.files.length, 2);
    assert.equal(scoped.files[0].hunks.length, 0);
    assert.equal(scoped.totalAdditions, 4);
  });

  it('hunkId base64url round-trips (slash-free, unicode-safe) and strictly rejects invalid tokens', () => {
    for (const key of ['legacy-src/a.ts-0', 'legacy-docs/中文.md-3', 'legacy-x-1']) {
      const id = encodeHunkId(key);
      assert.ok(!id.includes('/') && !id.includes('+') && !id.includes('='), id);
      assert.equal(decodeHunkId(id), key);
    }
    // Raw unencoded hunkKeys with dots/slashes/padding/invalid base64url/invalid UTF-8/control chars MUST throw
    for (const bad of [
      '',
      'legacy-.env.qa-0',
      'legacy-run-qa.sh-0',
      'not/valid',
      'abc=def',
      'a', // length % 4 === 1
      'AB', // non-zero trailing padding bits
      '_w', // invalid UTF-8 0xff
      'AA', // NUL control character 0x00
    ]) {
      assert.throws(
        () => decodeHunkId(bad),
        /Invalid|UTF-8|control/i,
        `expected throw for "${bad}"`,
      );
    }
  });

  it('extractRejectedHunksPatch keeps only rejected hunks verbatim', () => {
    const rejected = new Set([planHunkKey('src/a.ts', 1)]);
    const patch = extractRejectedHunksPatch(UNIFIED, rejected);
    assert.ok(patch.includes('diff --git a/src/a.ts b/src/a.ts'));
    assert.ok(patch.includes('@@ -30,3 +31,3 @@'));
    assert.ok(patch.includes('hunk-two') || patch.includes('rejected later'));
    // hunk0 (line2) must NOT be present
    assert.ok(!patch.includes('@@ -1,3 +1,4 @@'));
    assert.ok(!patch.includes('src/b.ts'));
    assert.equal(extractRejectedHunksPatch(UNIFIED, new Set()), '');
  });
});
