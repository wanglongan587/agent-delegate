import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { normalizeQuotaResetsAt, resolveCodexAuthJsonPath } from './codex-quota-policy.js';

describe('domain/runs/codex-quota-policy', () => {
  it('normalizes epoch seconds, epoch milliseconds, boundary 1e12, digit strings, and ISO timestamps', () => {
    assert.equal(normalizeQuotaResetsAt(1_700_000_000), '2023-11-14T22:13:20.000Z');
    assert.equal(normalizeQuotaResetsAt(1_700_000_000_000), '2023-11-14T22:13:20.000Z');
    assert.equal(normalizeQuotaResetsAt(1_000_000_000_000), '2001-09-09T01:46:40.000Z');
    assert.equal(
      normalizeQuotaResetsAt(999_999_999_999),
      new Date(999_999_999_999 * 1000).toISOString(),
    );
    assert.equal(
      normalizeQuotaResetsAt(-1_000_000_000_000),
      new Date(-1_000_000_000_000).toISOString(),
    );
    assert.equal(normalizeQuotaResetsAt(0), '1970-01-01T00:00:00.000Z');
    assert.equal(normalizeQuotaResetsAt('  1700000000  '), '2023-11-14T22:13:20.000Z');
    assert.equal(normalizeQuotaResetsAt('-60'), '1969-12-31T23:59:00.000Z');
    assert.equal(normalizeQuotaResetsAt(' 2024-02-03T04:05:06Z '), '2024-02-03T04:05:06.000Z');
  });

  it('returns null for blank, out-of-range Date, non-finite numbers, and invalid inputs', () => {
    assert.equal(normalizeQuotaResetsAt(''), null);
    assert.equal(normalizeQuotaResetsAt('   '), null);
    assert.equal(normalizeQuotaResetsAt('not-a-date'), null);
    assert.equal(normalizeQuotaResetsAt('1700000000abc'), null);
    assert.equal(normalizeQuotaResetsAt(9e15), null);
    assert.equal(normalizeQuotaResetsAt('9000000000000000'), null);
    assert.equal(normalizeQuotaResetsAt(Number.NaN), null);
    assert.equal(normalizeQuotaResetsAt(Number.POSITIVE_INFINITY), null);
    assert.equal(normalizeQuotaResetsAt(null), null);
    assert.equal(normalizeQuotaResetsAt(undefined), null);
    assert.equal(normalizeQuotaResetsAt({}), null);
  });

  it('resolves CODEX_HOME/auth.json when CODEX_HOME is non-empty and falls back to userHomeDir/.codex/auth.json', () => {
    const home = path.resolve('/tmp/fake-home');
    const custom = path.resolve('/tmp/custom-codex');
    assert.equal(
      resolveCodexAuthJsonPath({ CODEX_HOME: `  ${custom}  ` }, home),
      path.join(custom, 'auth.json'),
    );
    assert.equal(
      resolveCodexAuthJsonPath({ CODEX_HOME: '' }, home),
      path.join(home, '.codex', 'auth.json'),
    );
    assert.equal(
      resolveCodexAuthJsonPath({ CODEX_HOME: '   ' }, home),
      path.join(home, '.codex', 'auth.json'),
    );
    assert.equal(resolveCodexAuthJsonPath({}, home), path.join(home, '.codex', 'auth.json'));
  });
});
