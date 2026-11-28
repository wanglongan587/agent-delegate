import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildToolDescription,
  looksLikeAuthFile,
  normalizeToolResultContent,
  parseJsonlFrame,
  probeCliVersion,
  safeNonNegativeInt,
  safeNonNegativeNumber,
  type StdoutLineFrame,
  StderrTail,
  toRawLogPointer,
} from './driver-utils.js';

function frame(line: string, overrides: Partial<StdoutLineFrame> = {}): StdoutLineFrame {
  return {
    filePath: '/tmp/logs/run_x/agent.jsonl',
    byteOffset: 0,
    byteLength: Buffer.byteLength(line, 'utf8'),
    line,
    terminatedBy: 'lf',
    ...overrides,
  };
}

describe('drivers/_shared/driver-utils (pure helpers)', () => {
  it('parseJsonlFrame: valid object → ok with rawPointer; junk / blank / non-object → not ok with reason', () => {
    const ok = parseJsonlFrame(frame('{"type":"result","is_error":false}', { byteOffset: 17, byteLength: 30 }));
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.deepEqual(ok.value, { type: 'result', is_error: false });
      assert.deepEqual(ok.rawPointer, { filePath: '/tmp/logs/run_x/agent.jsonl', byteOffset: 17, byteLength: 30 });
    }

    const junk = parseJsonlFrame(frame('not-valid-json stray diagnostic banner'));
    assert.equal(junk.ok, false);
    if (!junk.ok) {
      assert.equal(junk.reason, 'invalid_json');
      assert.equal(junk.preview, 'not-valid-json stray diagnostic banner');
    }

    const unterminated = parseJsonlFrame(frame('{"type":"broken","unterminated":'));
    assert.equal(unterminated.ok, false);
    if (!unterminated.ok) {
      assert.equal(unterminated.reason, 'invalid_json');
    }

    const blank = parseJsonlFrame(frame(''));
    assert.equal(blank.ok, false);
    if (!blank.ok) {
      assert.equal(blank.reason, 'invalid_json');
      assert.equal(blank.preview, '');
    }

    const whitespace = parseJsonlFrame(frame('   '));
    assert.equal(whitespace.ok, false);

    const array = parseJsonlFrame(frame('[1,2,3]'));
    assert.equal(array.ok, false);
    if (!array.ok) {
      assert.equal(array.reason, 'not_an_object');
    }

    const number = parseJsonlFrame(frame('42'));
    assert.equal(number.ok, false);
    if (!number.ok) {
      assert.equal(number.reason, 'not_an_object');
    }
  });

  it('parseJsonlFrame: preview escapes control characters and truncates long lines', () => {
    const long = `x${'y'.repeat(500)}`;
    const res = parseJsonlFrame(frame(long));
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.preview.length < long.length);
      assert.ok(res.preview.endsWith('…'));
    }
    const control = parseJsonlFrame(frame('bad\x01line'));
    assert.equal(control.ok, false);
    if (!control.ok) {
      assert.equal(control.preview, 'bad\\x01line');
    }
  });

  it('toRawLogPointer strips frame to the exact pointer triple', () => {
    const f = frame('{}', { byteOffset: 99, byteLength: 2 });
    assert.deepEqual(toRawLogPointer(f), { filePath: f.filePath, byteOffset: 99, byteLength: 2 });
    assert.equal('line' in toRawLogPointer(f), false);
    assert.equal('terminatedBy' in toRawLogPointer(f), false);
  });

  it('normalizeToolResultContent: string / text blocks / nested content / object / empty', () => {
    assert.equal(normalizeToolResultContent('plain'), 'plain');
    assert.equal(normalizeToolResultContent([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb');
    assert.equal(normalizeToolResultContent({ content: [{ type: 'text', text: 'inner' }] }), 'inner');
    assert.equal(normalizeToolResultContent({ foo: 'bar' }), '{"foo":"bar"}');
    assert.equal(normalizeToolResultContent(undefined), '');
    assert.equal(normalizeToolResultContent(null), '');
    assert.equal(normalizeToolResultContent([]), '[]');
    assert.equal(normalizeToolResultContent([{ type: 'image', data: 'AAA' }]), '[{"type":"image","data":"AAA"}]');
    assert.equal(normalizeToolResultContent(42), '42');
  });

  it('safeNonNegativeInt / safeNonNegativeNumber accept only finite non-negative values', () => {
    assert.equal(safeNonNegativeInt(0), 0);
    assert.equal(safeNonNegativeInt(123), 123);
    assert.equal(safeNonNegativeInt(10n), 10);
    assert.equal(safeNonNegativeInt(-1), undefined);
    assert.equal(safeNonNegativeInt(1.5), undefined);
    assert.equal(safeNonNegativeInt(Number.NaN), undefined);
    assert.equal(safeNonNegativeInt(Number.POSITIVE_INFINITY), undefined);
    assert.equal(safeNonNegativeInt('5'), undefined);
    assert.equal(safeNonNegativeInt(null), undefined);
    assert.equal(safeNonNegativeNumber(0.0021), 0.0021);
    assert.equal(safeNonNegativeNumber(-0.5), undefined);
    assert.equal(safeNonNegativeNumber(Number.POSITIVE_INFINITY), undefined);
    assert.equal(safeNonNegativeNumber('1'), undefined);
  });

  it('buildToolDescription: command > targetPaths > cwdPaths > generic', () => {
    assert.equal(
      buildToolDescription('Bash', { targetPaths: [], cwdPaths: [], command: 'git push origin main' }),
      'Execute Bash: git push origin main',
    );
    assert.equal(
      buildToolDescription('Read', { targetPaths: ['README.md', 'src/x.ts'], cwdPaths: [] }),
      'Invoke Read on README.md, src/x.ts',
    );
    assert.equal(
      buildToolDescription('Bash', { targetPaths: [], cwdPaths: ['/repo'] }),
      'Invoke Bash in /repo',
    );
    assert.equal(buildToolDescription('Task', { targetPaths: [], cwdPaths: [] }), 'Invoke tool Task');
  });

  it('looksLikeAuthFile: existing regular file → authenticated; missing / directory → unauthenticated', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m5-authfile-'));
    try {
      const authFile = path.join(tmp, 'auth.json');
      assert.equal(looksLikeAuthFile(authFile), 'unauthenticated');
      fs.writeFileSync(authFile, '{}', 'utf8');
      assert.equal(looksLikeAuthFile(authFile), 'authenticated');
      assert.equal(looksLikeAuthFile(tmp), 'unauthenticated');
      assert.equal(looksLikeAuthFile(''), 'unauthenticated');
      assert.equal(looksLikeAuthFile(path.join(tmp, 'nope', 'auth.json')), 'unauthenticated');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('StderrTail keeps only the last 4 KiB of stderr', () => {
    const tail = new StderrTail();
    tail.append(Buffer.from('a'.repeat(3000), 'utf8'));
    tail.append('b'.repeat(3000));
    assert.equal(tail.value.length, 4096);
    assert.ok(tail.value.startsWith('a'));
    assert.ok(tail.value.endsWith('b'));
    assert.equal(new StderrTail(3).value, '');
  });

  it('probeCliVersion: ENOENT → installed:false code, non-zero exit → EXIT_1, empty output → EMPTY_OUTPUT, success → trimmed version (no shell)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m5-probe-'));
    try {
      const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '' };

      const missing = await probeCliVersion({
        binary: path.join(tmp, 'definitely-missing-binary'),
        env,
        timeoutMs: 5000,
      });
      assert.equal(missing.ok, false);
      if (!missing.ok) {
        assert.equal(missing.code, 'ENOENT');
      }

      const okBin = path.join(tmp, 'ok-cli');
      fs.writeFileSync(okBin, '#!/usr/bin/env node\nprocess.stdout.write("9.9.9 (fake)\\n");\n', { mode: 0o755 });
      const ok = await probeCliVersion({ binary: okBin, env, timeoutMs: 5000 });
      assert.deepEqual(ok, { ok: true, version: '9.9.9 (fake)' });

      const failBin = path.join(tmp, 'fail-cli');
      fs.writeFileSync(failBin, '#!/usr/bin/env node\nprocess.exit(3);\n', { mode: 0o755 });
      const failed = await probeCliVersion({ binary: failBin, env, timeoutMs: 5000 });
      assert.equal(failed.ok, false);
      if (!failed.ok) {
        assert.equal(failed.code, 'EXIT_3');
      }

      const emptyBin = path.join(tmp, 'empty-cli');
      fs.writeFileSync(emptyBin, '#!/usr/bin/env node\n', { mode: 0o755 });
      const empty = await probeCliVersion({ binary: emptyBin, env, timeoutMs: 5000 });
      assert.equal(empty.ok, false);
      if (!empty.ok) {
        assert.equal(empty.code, 'EMPTY_OUTPUT');
      }

      const hangBin = path.join(tmp, 'hang-cli');
      fs.writeFileSync(hangBin, '#!/usr/bin/env node\nsetTimeout(() => {}, 60000);\n', { mode: 0o755 });
      const timedOut = await probeCliVersion({ binary: hangBin, env, timeoutMs: 300 });
      assert.equal(timedOut.ok, false);
      if (!timedOut.ok) {
        assert.equal(timedOut.code, 'TIMEOUT');
      }

      // `shell: false` → a binary name with shell metacharacters is never interpreted by a shell.
      const injected = await probeCliVersion({ binary: 'echo pwned; echo', args: [], env, timeoutMs: 5000 });
      assert.equal(injected.ok, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
