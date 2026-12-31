import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isForbiddenReadonlyPath,
  isProtectedReadonlyAsset,
  isSensitiveFilePath,
  normalizeRelativeReadonlyPath,
} from './readonly-path-policy.js';

describe('domain/security/readonly-path-policy', () => {
  it('blocks sensitive credential, env, and private key paths across slash styles', () => {
    for (const p of [
      '.env',
      '.env.local',
      'apps/web/.env.production',
      '.npmrc',
      '.netrc',
      'config/auth.json',
      'credentials',
      'credentials.json',
      'credential.yaml',
      '~/.ssh/id_rsa',
      'id_rsa.pub',
      'keys/id_ed25519',
      'id_ecdsa',
      'id_dsa',
      'certs/server.key',
      'certs\\ca.pem',
      'bundle.pfx',
      'cert.p12',
      'app.keystore',
    ]) {
      assert.equal(isSensitiveFilePath(p), true, `Expected sensitive: ${p}`);
      assert.equal(isForbiddenReadonlyPath(p), true, `Expected forbidden: ${p}`);
    }
    for (const safe of [
      'src/index.ts',
      'src/token-utils.ts',
      'src/keyboard.ts',
      'docs/env-guide.md',
      'src/my-environment.ts',
      'packages/daemon/src/domain/security/log-redaction.ts',
    ]) {
      assert.equal(isSensitiveFilePath(safe), false, `Expected safe: ${safe}`);
    }
  });

  it('blocks daemon_token, state dir marker, and protected verification assets', () => {
    for (const p of [
      'daemon_token',
      'state/daemon_token',
      'AGENT_DELEGATE_STATE_DIR/foo',
      'holdout-suites/ws1/case.json',
      'tmp/holdout-sandboxes/run1/a.ts',
      'characterization/ws1/baseline.json',
    ]) {
      assert.equal(isProtectedReadonlyAsset(p), true, `Expected protected: ${p}`);
      assert.equal(isForbiddenReadonlyPath(p), true, `Expected forbidden: ${p}`);
    }
    assert.equal(isProtectedReadonlyAsset('src/my-holdout-suites-notes.md'), false);
    assert.equal(isProtectedReadonlyAsset('src/characterization_helper.ts'), false);
    assert.equal(isProtectedReadonlyAsset('src/app.ts'), false);
  });

  it('normalizes safe relative paths and rejects traversal, absolute, tilde, URL, and control inputs', () => {
    assert.equal(normalizeRelativeReadonlyPath('src/app.ts'), 'src/app.ts');
    assert.equal(normalizeRelativeReadonlyPath('./src\\nested\\a.ts'), 'src/nested/a.ts');
    assert.equal(normalizeRelativeReadonlyPath('.', { allowDot: true }), '.');
    assert.equal(normalizeRelativeReadonlyPath('.'), null);

    for (const bad of [
      '',
      '   ',
      ' src/app.ts',
      'src/app.ts ',
      'src/app\0.ts',
      '../secret.ts',
      'src/../../secret.ts',
      'src\\..\\other.ts',
      '/etc/passwd',
      'C:\\Windows\\System32\\cmd.exe',
      'C:/secret.txt',
      '\\\\server\\share\\file',
      '~/secret',
      '~',
      'file:///etc/passwd',
      '.git/config',
      'sub/.git/HEAD',
    ]) {
      assert.equal(
        normalizeRelativeReadonlyPath(bad),
        null,
        `Expected reject: ${JSON.stringify(bad)}`,
      );
    }
  });
});
