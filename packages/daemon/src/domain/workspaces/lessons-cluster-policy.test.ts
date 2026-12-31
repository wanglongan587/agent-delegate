import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LessonSignalSource, WorkspaceLesson } from '@agent-delegate/contracts';
import * as P from './lessons-cluster-policy.js';

const mk = (row: string) => {
  const [refId, d, summary, filePath, category, source] = row.split('|');
  return {
    source: (source || 'subtask_failure') as LessonSignalSource,
    refId: refId!,
    observedAt: `${d}T10:00:00.000Z`,
    summary: summary!,
    filePath: filePath || null,
    category: category || null,
  };
};

describe('lessons-cluster-policy (Seen 3x pure domain)', () => {
  it('normalizes signals, checks calendar days, and promotes only on Seen 3x distinct days', () => {
    const N = P.normalizeCorrectionSignal;
    const days = [
      '2026-12-30T01:00:00Z',
      '2026-12-30T23:30:00-05:00',
      '2026-02-30T00:00:00Z',
      'bad',
    ];
    assert.deepEqual(days.map(P.extractCalendarDay), ['2026-12-30', '2026-12-31', null, null]);
    for (const r of [' |2026-12-30|x', 'r|2026-12-30| ', 'r|bad|x']) assert.equal(N(mk(r)), null);
    for (const [sum, key, cat] of [
      ['.unref()', 'unref_timer', 'runtime_timer'],
      ['GIT_INDEX_FILE', 'git_env_leak', 'git_isolation'],
      ['out-of-scope', 'allow_paths_violation', 'scope_guardrail'],
      ['depcruise', 'layer_boundary_violation', 'architecture_boundary'],
    ] as const) {
      const n = N(mk(`${key}|2026-12-28|${sum}|././a\\b.ts//||maker_blocker`))!;
      assert.equal(`${n.patternKey}|${n.category}|${n.sample.filePath}`, `${key}|${cat}|a/b.ts`);
      assert.ok(n.title && n.ruleSummary && n.rootCause);
    }
    assert.equal(N(mk('sr|2026-12-28|---|/|  |diff_revert_mark'))?.sample.filePath, '/');
    const fb = N(
      mk('d1|2026-12-28|Reverted deadbeef 42|src/App.tsx|Diff Revert!!|diff_revert_mark'),
    )!;
    assert.equal(
      `${fb.patternKey}|${fb.title}`,
      'diff_revert_mark:diff_revert:src_app_tsx|Recurring diff_revert_mark on src/App.tsx',
    );
    assert.match(fb.ruleSummary, /^Avoid diff_revert corrections: Reverted/);
    const np = N(mk('t1|2026-12-28|___!!!___|   ||turn_rollback'))!;
    assert.equal(
      `${np.sample.filePath}|${np.patternKey}|${np.title}`,
      'null|turn_rollback:turn_rollback:general|Recurring turn_rollback on turn_rollback',
    );
    const lg = N(mk(`l1|2026-12-28|${'x'.repeat(300)}|${'a'.repeat(130)}|${'A'.repeat(80)}`))!;
    assert.deepEqual(
      [lg.category.length, lg.patternKey.length, lg.title.length, lg.rootCause.length],
      [64, 96, 120, 240],
    );

    const C = P.clusterCorrectionSignals;
    assert.equal(P.SEEN_3X_DISTINCT_DAYS_THRESHOLD, 3);
    const same = C(
      [
        '|2026-12-28|bad',
        's1|2026-12-28|.unref() a',
        's2|2026-12-28|.unref() b',
        's3|2026-12-28|.unref() c',
      ].map(mk),
      [],
    );
    assert.equal(
      `${same.normalizedCount}|${same.drafts[0]?.status}|${same.drafts[0]?.promotedAt}`,
      '3|observed|null',
    );
    assert.equal(
      C(['s1|2026-12-28|GIT_INDEX_FILE', 's2|2026-12-29|GIT_DIR'].map(mk), []).drafts[0]?.status,
      'observed',
    );

    const rows = [
      'z1|2026-12-30|.unref() z|c.ts||maker_blocker',
      'm2|2026-12-29|GIT_DIR|b.ts||maker_blocker',
      'm1|2026-12-28|GIT_INDEX_FILE|a.ts||maker_blocker',
      'm4|2026-12-30|GIT_WORK_TREE|||maker_blocker',
      'm3|2026-12-30|GIT_WORK_TREE 2|a.ts||maker_blocker',
    ];
    const three = C(rows.map(mk), [], {
      nowIso: '2026-12-30T02:00:00.000Z',
      maxSamplesPerLesson: 2,
    });
    assert.deepEqual(
      three.drafts.map((d) => d.patternKey),
      ['git_env_leak', 'unref_timer'],
    );
    assert.deepEqual(three.newlyPromotionReadyKeys, ['git_env_leak']);
    const d = three.drafts[0]!;
    assert.equal(
      `${d.status}|${d.newlyPromoted}|${d.observationCount}|${d.samples.map((x) => x.refId).join(',')}`,
      'promotion_ready|true|4|m3,m4',
    );
    assert.deepEqual(d.distinctDays, ['2026-12-28', '2026-12-29', '2026-12-30']);
    assert.ok(
      d.suggestedCheckScript.includes('if (!fs.existsSync("a.ts")) process.exit(0);') &&
        d.suggestedCheckScript.split('\n').length === 5,
    );

    const ts = '2026-12-29T00:00:00.000Z';
    const base: WorkspaceLesson = {
      ...three.drafts[1]!,
      id: 'les_1',
      workspaceId: 'ws_1',
      title: 'T0',
      category: 'c0',
      ruleSummary: 'R0',
      rootCause: '',
      distinctDays: ['2026-12-27', '2026-12-28', '2026-12-29'],
      observationCount: 5,
      promotedAt: ts,
      hardenedAt: '2026-12-29T01:00:00.000Z',
      createdAt: ts,
      updatedAt: ts,
    };
    for (const st of ['hardened', 'dismissed', 'promotion_ready'] as const) {
      const ld = C([mk('s4|2026-12-30|.unref()')], [{ ...base, status: st }], {
        nowIso: '2026-12-30T01:00:00.000Z',
      }).drafts[0]!;
      assert.equal(
        `${ld.status}|${ld.newlyPromoted}|${ld.title}|${ld.category}|${ld.ruleSummary}|${ld.observationCount}|${ld.samples.length}`,
        `${st}|false|T0|c0|R0|5|2`,
      );
      assert.equal(
        `${ld.promotedAt}|${ld.hardenedAt}|${ld.rootCause}`,
        '2026-12-29T00:00:00.000Z|2026-12-29T01:00:00.000Z|Never call .unref() on bounded timeout timers awaiting Promises.',
      );
    }
    const custom = P.buildDeterministicCheckScriptDraft({
      patternKey: 'custom',
      category: 'c',
      title: 'T',
      ruleSummary: 'Do X',
      filePaths: [],
    });
    assert.ok(
      custom.suggestedCheckScript.includes('packages/daemon/src') &&
        custom.howToFix.includes('affected module'),
    );

    assert.equal(P.summarizePromptTelemetry('ws_1', []).overallHitRate, 0);
    const bt = { workspaceId: 'ws_1', lastMountedAt: ts };
    const tel = P.summarizePromptTelemetry('ws_1', [
      {
        ...bt,
        skillName: 'tdd',
        mountCount: 3,
        readHitCount: 3,
        lastReadHitAt: ts,
        isZombieRule: false,
      },
      {
        ...bt,
        skillName: 'unused-rule',
        mountCount: 2,
        readHitCount: 0,
        lastReadHitAt: null,
        isZombieRule: true,
      },
    ]);
    assert.equal(
      `${tel.skills.length}|${tel.totalMounts}|${tel.totalReadHits}|${tel.overallHitRate}`,
      '2|5|3|0.6',
    );
    assert.deepEqual(tel.zombieSkillNames, ['unused-rule']);
  });
});
