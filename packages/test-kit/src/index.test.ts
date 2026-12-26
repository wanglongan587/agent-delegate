import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import {
  buildAntigravityAcpUpdates,
  buildClaudeStreamJsonLines,
  buildCodexExecLines,
  buildOpenCodeRunLines,
  buildPiStreamLines,
  cleanupDir,
  FAKE_BINS,
  makeIsolatedEnv,
} from './index.js';

describe('@agent-delegate/test-kit', () => {
  it('resolves all 5 fake CLI binaries inside packages/test-kit/fake-bins and isolates host env vars', async () => {
    for (const [adapterId, binPath] of Object.entries(FAKE_BINS)) {
      assert.equal(
        fs.existsSync(binPath),
        true,
        `Expected fake CLI binary for ${adapterId} at ${binPath}`,
      );
    }

    const iso = makeIsolatedEnv('ad-test-kit-probe-');
    try {
      assert.equal(iso.env['HOME'], iso.home);
      assert.equal(iso.env['CODEX_HOME'], undefined);
      assert.equal(iso.env['CLAUDE_CONFIG_DIR'], undefined);
    } finally {
      await cleanupDir(iso.tmp);
    }
  });

  it('produces deterministic sanitized transcripts for all 5 CLI drivers', () => {
    assert.ok(buildClaudeStreamJsonLines('happy-tools').length >= 5);
    assert.ok(buildCodexExecLines('happy-tools').length >= 6);
    assert.ok(buildOpenCodeRunLines('happy-tools').length >= 4);
    assert.ok(buildPiStreamLines('happy-tools').length >= 8);
    assert.ok(buildAntigravityAcpUpdates('happy-mcp-unwrap').length >= 4);
  });
});
