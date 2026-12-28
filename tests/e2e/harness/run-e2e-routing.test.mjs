import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveTestFiles } from '../run-e2e.mjs';

describe('tests/e2e/run-e2e resolveTestFiles platform routing', () => {
  it('routes --platform auto to journeys + platform-windows on win32 and journeys + platform-posix on linux', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-e2e-route-'));
    try {
      for (const dir of ['journeys', 'platform-posix', 'platform-windows']) {
        fs.mkdirSync(path.join(tmp, dir), { recursive: true });
        fs.writeFileSync(path.join(tmp, dir, `${dir}.test.mjs`), '');
      }

      const winFiles = resolveTestFiles({
        platform: 'auto',
        suite: 'journeys',
        e2eRoot: tmp,
        hostPlatform: 'win32',
      }).map((f) => path.relative(tmp, f).replace(/\\/g, '/'));
      assert.deepEqual(winFiles, [
        'journeys/journeys.test.mjs',
        'platform-windows/platform-windows.test.mjs',
      ]);

      const linuxFiles = resolveTestFiles({
        platform: 'auto',
        suite: 'journeys',
        e2eRoot: tmp,
        hostPlatform: 'linux',
      }).map((f) => path.relative(tmp, f).replace(/\\/g, '/'));
      assert.deepEqual(linuxFiles, [
        'journeys/journeys.test.mjs',
        'platform-posix/platform-posix.test.mjs',
      ]);

      const crossFiles = resolveTestFiles({
        platform: 'cross',
        suite: 'journeys',
        e2eRoot: tmp,
        hostPlatform: 'win32',
      }).map((f) => path.relative(tmp, f).replace(/\\/g, '/'));
      assert.deepEqual(crossFiles, ['journeys/journeys.test.mjs']);

      const allFiles = resolveTestFiles({
        platform: 'all',
        suite: 'journeys',
        e2eRoot: tmp,
        hostPlatform: 'linux',
      }).map((f) => path.relative(tmp, f).replace(/\\/g, '/'));
      assert.deepEqual(allFiles, [
        'journeys/journeys.test.mjs',
        'platform-posix/platform-posix.test.mjs',
        'platform-windows/platform-windows.test.mjs',
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
