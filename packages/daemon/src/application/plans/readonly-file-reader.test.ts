import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { READ_REVIEW_FILE_MAX_LINES } from '@agent-delegate/contracts';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import type { ActiveMcpSessionPort } from '../../ports/runtime.js';
import { changeDigest } from './delegation-record.js';
import {
  readBoundedFileSnapshot,
  readReviewFile,
  searchWorkspaceReadonly,
  type ReadonlyFileReadAuditEntry,
} from './readonly-file-reader.js';

function makeSession(
  overrides: Partial<ActiveMcpSessionPort> & { cwd: string },
): ActiveMcpSessionPort {
  return {
    sessionId: 'sess_ro_1',
    runId: 'run_ro_1',
    adapterId: 'codex',
    token: 'tok_secret_session_value_999',
    processRunId: 'proc_ro_1',
    workspaceId: 'ws_1',
    channelId: 'ch_1',
    subtaskId: null,
    agentId: 'ag_1',
    mcpSessionRole: 'executor',
    trustContext: {
      cwd: overrides.cwd,
      readOnly: true,
      workspaceBound: true,
      disableAllTools: false,
      trustMode: 'sandbox_smart',
    },
    abortController: new AbortController(),
    ...overrides,
  };
}

describe('application/plans/readonly-file-reader', () => {
  it('reads paginated line ranges with line numbers, redacts secrets, keeps regex literals, and enforces 300-line cap', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-ro-reader-'));
    try {
      const ws = path.join(tmp, 'ws');
      fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
      const lines = Array.from({ length: 420 }, (_, i) => {
        if (i === 2) return 'const apiKey = "super_secret_value_123";';
        if (i === 3) return 'const token=/^(foo|bar)\\d+$/i;';
        if (i === 4) return 'const leaked = "tok_secret_session_value_999";';
        return `export const line_${i + 1} = ${i + 1};`;
      });
      fs.writeFileSync(path.join(ws, 'src', 'big.ts'), lines.join('\n') + '\n', 'utf8');

      const audits: ReadonlyFileReadAuditEntry[] = [];
      const session = makeSession({ cwd: ws });
      const page1 = readReviewFile(
        {
          localFs: nodeLocalFs,
          onAudit: (a) => audits.push(a),
          getExtraSecrets: () => ['MASTER_D_TOKEN_XYZ'],
        },
        { path: 'src/big.ts', startLine: 1, endLine: 500 },
        session,
      );
      assert.equal(page1.path, 'src/big.ts');
      assert.equal(page1.startLine, 1);
      assert.equal(page1.endLine, READ_REVIEW_FILE_MAX_LINES);
      assert.equal(page1.totalLines, 420);
      assert.equal(page1.hasMore, true);
      assert.equal(page1.truncatedByCharBudget, false);
      assert.match(page1.content, /3\| const apiKey = "\[REDACTED\]";/);
      assert.match(page1.content, /4\| const token=\/\^\(foo\|bar\)\\d\+\$\/i;/);
      assert.match(page1.content, /5\| const leaked = "\[REDACTED\]";/);
      assert.doesNotMatch(page1.content, /super_secret_value_123|tok_secret_session_value_999/);

      const page2 = readReviewFile(
        { localFs: nodeLocalFs, onAudit: (a) => audits.push(a) },
        { path: 'src/big.ts', startLine: 301, endLine: 450 },
        session,
      );
      assert.equal(page2.startLine, 301);
      assert.equal(page2.endLine, 420);
      assert.equal(page2.hasMore, false);
      assert.match(page2.content, /420\| export const line_420 = 420;/);

      const pastEof = readReviewFile(
        { localFs: nodeLocalFs },
        { path: 'src/big.ts', startLine: 999 },
        session,
      );
      assert.equal(pastEof.content, '');
      assert.equal(pastEof.hasMore, false);

      assert.equal(audits.length, 2);
      assert.equal(audits[0]?.status, 'allowed');
      assert.equal(audits[1]?.startLine, 301);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects traversal, symlink escapes, sensitive files, protected assets, writable sessions, and revoked tokens', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-ro-sec-'));
    try {
      const ws = path.join(tmp, 'ws');
      const outside = path.join(tmp, 'outside.txt');
      fs.mkdirSync(path.join(ws, 'holdout-suites'), { recursive: true });
      fs.writeFileSync(outside, 'TOP_SECRET_OUTSIDE', 'utf8');
      fs.writeFileSync(path.join(ws, '.env'), 'SECRET=1', 'utf8');
      fs.writeFileSync(path.join(ws, 'id_rsa'), 'PRIVATE KEY', 'utf8');
      fs.writeFileSync(path.join(ws, 'server.key'), 'KEY', 'utf8');
      fs.writeFileSync(path.join(ws, 'cert.pem'), 'PEM', 'utf8');
      fs.writeFileSync(path.join(ws, 'bundle.pfx'), 'PFX', 'utf8');
      fs.writeFileSync(path.join(ws, 'daemon_token'), 'tok', 'utf8');
      fs.writeFileSync(path.join(ws, 'holdout-suites', 'case.json'), '{}', 'utf8');
      fs.writeFileSync(path.join(ws, 'ok.ts'), 'export const ok = true;\n', 'utf8');

      const outsideDir = path.join(tmp, 'outside-dir');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_DIR_ESCAPE', 'utf8');
      const escapeDirLink = path.join(ws, 'escape-dir');
      fs.symlinkSync(outsideDir, escapeDirLink, process.platform === 'win32' ? 'junction' : 'dir');

      const audits: ReadonlyFileReadAuditEntry[] = [];
      const session = makeSession({ cwd: ws });
      for (const badPath of [
        '../outside.txt',
        '/etc/passwd',
        'C:\\Windows\\win.ini',
        '.env',
        'id_rsa',
        'server.key',
        'cert.pem',
        'bundle.pfx',
        'daemon_token',
        'holdout-suites/case.json',
        'escape-dir/secret.txt',
      ]) {
        assert.throws(
          () =>
            readReviewFile(
              { localFs: nodeLocalFs, onAudit: (a) => audits.push(a) },
              { path: badPath, startLine: 1 },
              session,
            ),
          Error,
          `Expected rejection for ${badPath}`,
        );
      }

      // Deterministic symlink-to-.env alias check (works even on Windows without file-symlink privilege).
      const aliasFs = {
        ...nodeLocalFs,
        realpath: (p: string) =>
          p.endsWith('innocent.txt')
            ? path.join(nodeLocalFs.realpath(ws), '.env')
            : nodeLocalFs.realpath(p),
      };
      fs.writeFileSync(path.join(ws, 'innocent.txt'), 'harmless', 'utf8');
      assert.throws(
        () =>
          readReviewFile(
            { localFs: aliasFs, onAudit: (a) => audits.push(a) },
            { path: 'innocent.txt', startLine: 1 },
            session,
          ),
        /sensitive|protected/i,
      );
      assert.ok(audits.every((a) => a.status === 'denied'));

      const writable = makeSession({
        cwd: ws,
        trustContext: { cwd: ws, readOnly: false, workspaceBound: true, disableAllTools: false },
      });
      assert.throws(() =>
        readReviewFile({ localFs: nodeLocalFs }, { path: 'ok.ts', startLine: 1 }, writable),
      );

      const revoked = makeSession({ cwd: ws });
      revoked.abortController.abort();
      assert.throws(() =>
        readReviewFile({ localFs: nodeLocalFs }, { path: 'ok.ts', startLine: 1 }, revoked),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects read_review_file on verification turn when receipt.changeDigest drifts (TOCTOU guard)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-ro-toctou-'));
    try {
      const ws = path.join(tmp, 'ws');
      fs.mkdirSync(ws, { recursive: true });
      const target = path.join(ws, 'feature.ts');
      fs.writeFileSync(target, 'export const v = 1;\n', 'utf8');
      const changedFiles = [
        { path: 'feature.ts', status: 'modified' as const, added: 1, removed: 0 },
      ];
      const expectedChangeDigest = changeDigest(nodeLocalFs, ws, changedFiles)!;
      const audits: ReadonlyFileReadAuditEntry[] = [];
      const session = makeSession({
        cwd: ws,
        reviewContext: {
          isVerificationTurn: true,
          expectedChangeDigest,
          changedFiles,
          reviewedRunId: 'run_exec_1',
          taskMessageId: 10,
        },
      });

      const ok = readReviewFile(
        { localFs: nodeLocalFs, onAudit: (a) => audits.push(a) },
        { path: 'feature.ts', startLine: 1 },
        session,
      );
      assert.equal(ok.reviewDigestVerified, true);
      assert.match(ok.content, /export const v = 1;/);

      fs.writeFileSync(target, 'export const v = 2;\n', 'utf8');
      assert.throws(
        () =>
          readReviewFile(
            { localFs: nodeLocalFs, onAudit: (a) => audits.push(a) },
            { path: 'feature.ts', startLine: 1 },
            session,
          ),
        /changeDigest|drift/i,
      );
      assert.equal(audits.at(-1)?.reason, 'change_digest_drift');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports bounded snapshot reads and literal read-only workspace search skipping sensitive paths', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-ro-search-'));
    try {
      const ws = path.join(tmp, 'ws');
      fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
      fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(
        path.join(ws, 'src', 'a.ts'),
        'export const findMe = "ok";\nconst secret = "tok_secret_session_value_999"; findMe;\n',
        'utf8',
      );
      fs.writeFileSync(path.join(ws, '.env'), 'findMe=env_secret\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'daemon_token'), 'findMe=tok\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'x.js'), 'findMe\n', 'utf8');

      const snap = readBoundedFileSnapshot(nodeLocalFs, ws, 'src/a.ts', 40);
      assert.ok(snap !== null);
      assert.equal(snap.truncated, true);
      assert.equal(snap.totalLines, 2);
      assert.equal(readBoundedFileSnapshot(nodeLocalFs, ws, '.env', 1000), null);

      const session = makeSession({ cwd: ws });
      const res = searchWorkspaceReadonly(
        { localFs: nodeLocalFs },
        { query: 'findMe', maxResults: 10, caseSensitive: true },
        session,
      );
      assert.equal(res.matches.length, 2);
      assert.ok(res.matches.every((m) => m.path === 'src/a.ts'));
      assert.doesNotMatch(JSON.stringify(res), /env_secret|tok_secret_session_value_999/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
