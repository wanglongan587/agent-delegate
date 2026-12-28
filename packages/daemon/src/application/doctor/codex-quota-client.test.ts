import { HARNESS_DIR } from '@agent-delegate/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { QuotaSnapshotSchema } from '@agent-delegate/contracts';
import {
  normalizeQuotaResetsAt,
  resolveCodexAuthJsonPath,
} from '../../domain/runs/codex-quota-policy.js';
import { CodexQuotaClient } from './codex-quota-client.js';

const FAKE_CODEX = path.join(HARNESS_DIR, 'fake-codex');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function isolatedEnv(tmp: string, home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'] ?? '',
    HOME: home,
    TMPDIR: tmp,
    FAKE_CLI_STATE_DIR: path.join(tmp, 'fake-state'),
    AGENT_DELEGATE_CODEX_BIN: FAKE_CODEX,
    ...extra,
  };
}

describe('F20 CodexQuotaClient (real fake-codex app-server)', () => {
  it('maps epoch-seconds resetsAt to ISO, default 24%/12% windows, blocked:false, via AGENT_DELEGATE_CODEX_BIN + $HOME/.codex/auth.json', async () => {
    const tmp = makeTempDir('ad-quota-default-');
    try {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"OPENAI_API_KEY":"sk-test"}\n');
      const env = isolatedEnv(tmp, home);

      const client = new CodexQuotaClient({
        env,
        userHomeDir: home,
        now: () => '2026-05-06T07:08:09.000Z',
      });
      const snapshot = await client.fetchQuota({ timeoutMs: 15_000 });
      assert.notEqual(snapshot, null);
      const parsed = QuotaSnapshotSchema.parse(snapshot);
      assert.equal(parsed.adapterId, 'codex');
      assert.equal(parsed.fetchedAt, '2026-05-06T07:08:09.000Z');
      assert.equal(parsed.primary?.usedPercent, 24);
      assert.equal(parsed.primary?.windowDurationMins, 300);
      assert.equal(parsed.secondary?.usedPercent, 12);
      assert.equal(parsed.secondary?.windowDurationMins, 10080);
      assert.equal(parsed.blocked, false);
      assert.equal(parsed.blockedReason, null);
      assert.equal(parsed.recommendedMaxParallel, 4);
      assert.equal(parsed.blockPercent, 95);
      // resetsAt must be an ISO timestamp in the future (fake emits now+7200s / now+345600s).
      for (const win of [parsed.primary, parsed.secondary]) {
        assert.match(win?.resetsAt ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        assert.ok(Date.parse(win?.resetsAt ?? '') - Date.now() > 60_000);
      }
      const deltaPrimary = Date.parse(parsed.primary?.resetsAt ?? '') - Date.now();
      assert.ok(
        deltaPrimary > 7_000_000 && deltaPrimary < 7_300_000,
        `primary resetsAt ≈ now+2h, got ${deltaPrimary}ms`,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('honors CODEX_HOME/auth.json and the rate-limit scenario → blocked:true, recommendedMaxParallel:0', async () => {
    const tmp = makeTempDir('ad-quota-blocked-');
    try {
      const home = path.join(tmp, 'home');
      const codexHome = path.join(tmp, 'codex-home');
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}\n');
      const env = isolatedEnv(tmp, home, {
        CODEX_HOME: codexHome,
        FAKE_CLI_SCENARIO: JSON.stringify({ codex: { scenario: 'rate-limit' } }),
      });

      const snapshot = await new CodexQuotaClient({ env, userHomeDir: home }).fetchQuota();
      assert.notEqual(snapshot, null);
      assert.equal(snapshot?.blocked, true);
      assert.equal(snapshot?.recommendedMaxParallel, 0);
      assert.equal(snapshot?.primary?.usedPercent, 100);
      assert.equal(snapshot?.secondary?.usedPercent, 98);
      assert.equal(snapshot?.blockedReason, 'Codex reports a reached quota limit');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('honors explicit quota overrides (epoch-ms and ISO resetsAt) from FAKE_CLI_SCENARIO', async () => {
    const tmp = makeTempDir('ad-quota-override-');
    try {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}\n');
      const isoReset = '2030-01-01T00:00:00.000Z';
      const env = isolatedEnv(tmp, home, {
        FAKE_CLI_SCENARIO: JSON.stringify({
          codex: {
            quota: {
              primary: { usedPercent: 80, windowDurationMins: 60, resetsAt: Date.parse(isoReset) },
              secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: isoReset },
              ordinaryUsageAllowed: true,
              rateLimitReachedType: null,
            },
          },
        }),
      });
      const snapshot = await new CodexQuotaClient({ env, userHomeDir: home }).fetchQuota();
      assert.notEqual(snapshot, null);
      assert.equal(snapshot?.primary?.usedPercent, 80);
      assert.equal(snapshot?.primary?.windowDurationMins, 60);
      assert.equal(
        snapshot?.primary?.resetsAt,
        isoReset,
        'epoch-ms must normalize to the same ISO',
      );
      assert.equal(snapshot?.secondary?.resetsAt, isoReset, 'ISO string must pass through');
      assert.equal(snapshot?.blocked, false);
      assert.equal(snapshot?.recommendedMaxParallel, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('returns null when the binary is missing, auth.json is absent, or the RPC cannot complete', async () => {
    const tmp = makeTempDir('ad-quota-null-');
    try {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}\n');

      // 1. Missing binary (absolute path override that does not exist).
      const missingBin = await new CodexQuotaClient({
        env: isolatedEnv(tmp, home, { AGENT_DELEGATE_CODEX_BIN: path.join(tmp, 'no-such-codex') }),
        userHomeDir: home,
      }).fetchQuota({ timeoutMs: 3000 });
      assert.equal(missingBin, null);

      // 2. Missing auth.json (isolated HOME without ~/.codex).
      const emptyHome = path.join(tmp, 'empty-home');
      fs.mkdirSync(emptyHome, { recursive: true });
      const noAuth = await new CodexQuotaClient({
        env: isolatedEnv(tmp, emptyHome),
        userHomeDir: emptyHome,
      }).fetchQuota({ timeoutMs: 3000 });
      assert.equal(noAuth, null);

      // 3. Binary that is not an app-server (e.g. `true`-like node one-liner that exits immediately).
      const bogusBin = path.join(tmp, 'bogus-codex.js');
      fs.writeFileSync(bogusBin, '#!/usr/bin/env node\nprocess.exit(0);\n');
      const bogusEnv = isolatedEnv(tmp, home, {
        AGENT_DELEGATE_CODEX_BIN: process.execPath,
      });
      // Use a wrapper that ignores args: node <script> app-server → exits immediately.
      const wrapper = path.join(tmp, 'bogus-codex');
      fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${bogusBin}"\n`);
      fs.chmodSync(wrapper, 0o755);
      bogusEnv['AGENT_DELEGATE_CODEX_BIN'] = wrapper;
      const exited = await new CodexQuotaClient({ env: bogusEnv, userHomeDir: home }).fetchQuota({
        timeoutMs: 3000,
      });
      assert.equal(exited, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('returns null on timeout when the server never answers', async () => {
    const tmp = makeTempDir('ad-quota-timeout-');
    try {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}\n');
      // A "codex" that reads stdin forever and never responds.
      const silentBin = path.join(tmp, 'silent-codex');
      fs.writeFileSync(
        silentBin,
        `#!/bin/sh\nexec "${process.execPath}" -e "process.stdin.resume(); setInterval(() => {}, 1000);"\n`,
      );
      fs.chmodSync(silentBin, 0o755);
      const env = isolatedEnv(tmp, home, { AGENT_DELEGATE_CODEX_BIN: silentBin });
      const started = Date.now();
      const snapshot = await new CodexQuotaClient({ env, userHomeDir: home }).fetchQuota({
        timeoutMs: 400,
      });
      assert.equal(snapshot, null);
      assert.ok(Date.now() - started < 5000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('normalizeQuotaResetsAt handles seconds, milliseconds, digit strings, ISO strings and garbage', () => {
    assert.equal(normalizeQuotaResetsAt(1_700_000_000), '2023-11-14T22:13:20.000Z');
    assert.equal(normalizeQuotaResetsAt(1_700_000_000_000), '2023-11-14T22:13:20.000Z');
    assert.equal(normalizeQuotaResetsAt('1700000000'), '2023-11-14T22:13:20.000Z');
    assert.equal(normalizeQuotaResetsAt('2024-02-03T04:05:06Z'), '2024-02-03T04:05:06.000Z');
    assert.equal(normalizeQuotaResetsAt(''), null);
    assert.equal(normalizeQuotaResetsAt('not-a-date'), null);
    assert.equal(normalizeQuotaResetsAt(null), null);
    assert.equal(normalizeQuotaResetsAt(undefined), null);
    assert.equal(normalizeQuotaResetsAt(Number.NaN), null);
  });

  it('resolveCodexAuthJsonPath prefers CODEX_HOME over ~/.codex', () => {
    const home = path.resolve(path.join(os.tmpdir(), 'ad-quota-home'));
    const codexHome = path.resolve(path.join(os.tmpdir(), 'ad-quota-codex-home'));
    assert.equal(
      resolveCodexAuthJsonPath({ CODEX_HOME: codexHome }, home),
      path.join(codexHome, 'auth.json'),
    );
    assert.equal(
      resolveCodexAuthJsonPath({ CODEX_HOME: '  ' }, home),
      path.join(home, '.codex', 'auth.json'),
    );
    assert.equal(resolveCodexAuthJsonPath({}, home), path.join(home, '.codex', 'auth.json'));
  });

  it('AUD-P2-07: uses injected ProcessSupervisor and reaps child on abort & timeout', async () => {
    const { initializeStateRoot } = await import('../../config/index.js');
    const { SqliteStore } = await import('../../adapters/sqlite/sqlite-store.js');
    const { ProcessSupervisor } = await import('../../adapters/supervisor/process-supervisor.js');
    const tmp = makeTempDir('ad-quota-sup-test-');
    let store: InstanceType<typeof SqliteStore> | null = null;
    let supervisor: InstanceType<typeof ProcessSupervisor> | null = null;
    try {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}\n');
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      store = new SqliteStore({ dbPath: ':memory:' });
      supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        backend: 'process_group',
      });

      let spawnCount = 0;
      const wrappedSupervisor = {
        spawnManaged: (
          spec: Parameters<InstanceType<typeof ProcessSupervisor>['spawnManaged']>[0],
        ) => {
          spawnCount += 1;
          return supervisor!.spawnManaged(spec);
        },
      };

      const env = isolatedEnv(tmp, home);
      const client = new CodexQuotaClient({
        env,
        userHomeDir: home,
        supervisor: wrappedSupervisor,
      });
      const snap = await client.fetchQuota({ timeoutMs: 10_000 });
      assert.notEqual(snap, null);
      assert.equal(spawnCount, 1);
      assert.equal(supervisor.activeCount, 0);

      // Abort mid-probe with silent binary -> returns null and reaps via supervisor
      const silentBin = path.join(tmp, 'silent-codex-abort');
      fs.writeFileSync(
        silentBin,
        `#!/bin/sh\nexec "${process.execPath}" -e "process.stdin.resume(); setInterval(() => {}, 1000);"\n`,
      );
      fs.chmodSync(silentBin, 0o755);
      const abortCtl = new AbortController();
      setTimeout(() => abortCtl.abort(), 80);
      const aborted = await client.fetchQuota({
        env: isolatedEnv(tmp, home, { AGENT_DELEGATE_CODEX_BIN: silentBin }),
        timeoutMs: 10_000,
        signal: abortCtl.signal,
      });
      assert.equal(aborted, null);
      assert.equal(spawnCount, 2);
      assert.equal(supervisor.activeCount, 0);
    } finally {
      await supervisor?.shutdownAll(100).catch(() => {});
      store?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
