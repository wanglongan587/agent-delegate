import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createFakeLocalFs } from '@agent-delegate/test-kit';
import { type StatePaths, StateRootSecurityError } from '../../domain/paths/state-paths-policy.js';
import {
  assertRunCwdUsable,
  canonicalizeFilesystemPathForMatch,
  isSkillIdMountFault,
  raceWithDeadline,
  resolveMergedSkillPaths,
} from './run-cwd-and-skills.js';
import { DriverRunServiceError } from './run-types.js';

describe('application/runs/run-cwd-and-skills', () => {
  it('raceWithDeadline settles on resolve, reject, or timeout', async () => {
    const t0 = Date.now();
    let resolved = false;
    await raceWithDeadline(
      new Promise<void>((resolve) =>
        setTimeout(() => {
          resolved = true;
          resolve();
        }, 15),
      ),
      2000,
    );
    assert.equal(resolved, true);
    const rejected = Promise.reject(new Error('boom'));
    rejected.catch(() => {});
    await raceWithDeadline(rejected, 2000);
    assert.ok(Date.now() - t0 < 1000, 'should settle before deadline');
    await raceWithDeadline(new Promise(() => {}), 5);
  });

  it('assertRunCwdUsable validates NUL, directory checks, access permissions, and errno mappings', () => {
    const fake = createFakeLocalFs();
    const dir = path.resolve('valid-cwd');
    const file = path.join(dir, 'file.txt');
    fake.addFile(file, 'x');

    assertRunCwdUsable(dir, fake);
    assert.throws(() => assertRunCwdUsable('bad\0cwd', fake), /not a valid path/);
    assert.throws(() => assertRunCwdUsable(file, fake), /is not a directory/);
    assert.throws(() => assertRunCwdUsable(path.join(dir, 'missing'), fake), /does not exist/);

    fake.deniedAccessPaths.add(dir);
    assert.throws(() => assertRunCwdUsable(dir, fake), /is not accessible/);
    fake.deniedAccessPaths.delete(dir);

    for (const code of ['EPERM', 'ENOENT', 'ENOTDIR', 'EIO']) {
      const accessFailFs = {
        ...fake,
        accessReadExecute: () => {
          throw Object.assign(new Error(code), { code });
        },
      };
      if (code === 'EIO') {
        assert.throws(() => assertRunCwdUsable(dir, accessFailFs), { code: 'EIO' });
      } else {
        assert.throws(() => assertRunCwdUsable(dir, accessFailFs), /is not accessible/);
      }
    }

    for (const [code, msgRe] of [
      ['EACCES', /is not accessible/],
      ['EPERM', /is not accessible/],
      ['ENOTDIR', /is not a directory/],
      ['ELOOP', /is not a valid directory/],
      ['ENAMETOOLONG', /is not a valid directory/],
      ['EINVAL', /is not a valid directory/],
    ] as const) {
      const target = path.resolve(`err-${code}`);
      fake.setError(target, code);
      assert.throws(
        () => assertRunCwdUsable(target, fake),
        (err: unknown) =>
          err instanceof DriverRunServiceError &&
          err.code === 'INVALID_CWD' &&
          msgRe.test(err.message),
      );
    }
    const unexpected = path.resolve('err-EIO');
    fake.setError(unexpected, 'EIO');
    assert.throws(() => assertRunCwdUsable(unexpected, fake), { code: 'EIO' });
  });

  it('detects skill mount faults strictly against canonical skill directories', () => {
    const fake = createFakeLocalFs();
    const skillDir = path.resolve('skills-root', 'alpha');
    const skillMd = path.join(skillDir, 'SKILL.md');
    fake.addFile(skillMd, '---\nname: alpha\n---\n');
    const set = new Set([fake.realpath(skillDir)]);

    assert.equal(isSkillIdMountFault(new Error('nope'), new Set(), fake), false);
    assert.equal(isSkillIdMountFault('not-an-error', set, fake), false);
    const sbErr = new StateRootSecurityError('SYMLINK_REJECTED', 'bad', { targetPath: skillDir });
    sbErr.name = 'SandboxError';
    assert.equal(isSkillIdMountFault(sbErr, set, fake), false);

    for (const code of [
      'INVALID_PATH',
      'SYMLINK_REJECTED',
      'NOT_A_DIRECTORY',
      'NOT_A_REGULAR_FILE',
      'WRONG_OWNER',
    ] as const) {
      assert.equal(
        isSkillIdMountFault(
          new StateRootSecurityError(code, 'bad', { targetPath: skillMd }),
          set,
          fake,
        ),
        true,
      );
    }
    assert.equal(
      isSkillIdMountFault(
        new StateRootSecurityError('INVALID_TOKEN', 'bad', { targetPath: skillMd }),
        set,
        fake,
      ),
      false,
    );
    assert.equal(
      isSkillIdMountFault(
        Object.assign(new Error('bad target'), { targetPath: 42, code: 'ENOENT' }),
        set,
        fake,
      ),
      false,
    );
    assert.equal(
      isSkillIdMountFault(
        Object.assign(new Error('bad path'), { path: 42, code: 'ENOENT' }),
        set,
        fake,
      ),
      false,
    );
    const namedSecErr = Object.assign(new Error('bad'), {
      name: 'StateRootSecurityError',
      code: 'INVALID_PATH',
      targetPath: skillMd,
    });
    assert.equal(isSkillIdMountFault(namedSecErr, set, fake), true);

    for (const code of ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG']) {
      assert.equal(
        isSkillIdMountFault(Object.assign(new Error(code), { code, path: skillDir }), set, fake),
        true,
      );
    }
    assert.equal(
      isSkillIdMountFault(
        Object.assign(new Error('io'), { code: 'EIO', path: skillDir }),
        set,
        fake,
      ),
      false,
    );
    assert.equal(
      isSkillIdMountFault(
        Object.assign(new Error('other'), { code: 'ENOENT', path: path.resolve('other') }),
        set,
        fake,
      ),
      false,
    );
    assert.equal(isSkillIdMountFault(new Error('no target'), set, fake), false);
  });

  it('merges and deduplicates skillIds and explicit skillPaths with fake FS canonicalization', () => {
    const fake = createFakeLocalFs();
    const statePaths = { skillsDir: path.resolve('state-skills', 'skills') } as StatePaths;
    const dirA = path.join(statePaths.skillsDir, 'skill-a');
    const dirB = path.join(statePaths.skillsDir, 'skill-b');
    const aliasB = path.resolve('alias-b');
    fake.addFile(path.join(dirA, 'SKILL.md'), '');
    fake.addFile(path.join(dirB, 'SKILL.md'), '');
    fake.addSymlink(aliasB, dirB);

    const repo = {
      findById: (id: string) => {
        if (id === 's_a') return { id, skillMdPath: path.join(dirA, 'SKILL.md'), enabled: true };
        if (id === 's_b') return { id, skillMdPath: path.join(dirB, 'SKILL.md'), enabled: true };
        if (id === 's_off') return { id, skillMdPath: path.join(dirA, 'SKILL.md'), enabled: false };
        return null;
      },
    };

    assert.deepEqual(
      resolveMergedSkillPaths({
        req: { adapterId: 'pi', prompt: 'hi' },
        agent: null,
        skillsIndexRepo: undefined,
        statePaths: undefined,
        localFs: fake,
      }),
      { combinedSkillPaths: [], resolvedSkillIdCanonicalSet: new Set() },
    );
    assert.throws(
      () =>
        resolveMergedSkillPaths({
          req: { adapterId: 'pi', prompt: 'hi', skillIds: ['s_a'] },
          agent: null,
          skillsIndexRepo: undefined,
          statePaths,
          localFs: fake,
        }),
      (err: unknown) =>
        err instanceof DriverRunServiceError &&
        err.code === 'UNKNOWN_SKILL' &&
        err.message.includes('SkillsIndexRepository'),
    );
    assert.throws(
      () =>
        resolveMergedSkillPaths({
          req: { adapterId: 'pi', prompt: 'hi', skillIds: ['s_missing'] },
          agent: null,
          skillsIndexRepo: repo as never,
          statePaths,
          localFs: fake,
        }),
      (err: unknown) =>
        err instanceof DriverRunServiceError &&
        err.code === 'UNKNOWN_SKILL' &&
        err.message.includes('s_missing') &&
        (err.details as { skillId: string }).skillId === 's_missing',
    );

    const merged = resolveMergedSkillPaths({
      req: { adapterId: 'pi', prompt: 'hi', skillIds: ['s_b', 's_off'], skillPaths: [aliasB] },
      agent: { skillIds: ['s_a'] } as never,
      skillsIndexRepo: repo as never,
      statePaths,
      localFs: fake,
    });
    assert.deepEqual(merged.combinedSkillPaths, [dirA, aliasB]);
    assert.deepEqual([...merged.resolvedSkillIdCanonicalSet], [dirA]);

    assert.equal(
      canonicalizeFilesystemPathForMatch(aliasB, fake),
      process.platform === 'win32' ? dirB.toLowerCase() : dirB,
    );
    const missing = path.resolve('gone-dir');
    assert.equal(
      canonicalizeFilesystemPathForMatch(missing, fake),
      process.platform === 'win32' ? missing.toLowerCase() : missing,
    );
  });
});
