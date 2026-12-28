import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createFakeLocalFs } from '@agent-delegate/test-kit';
import { hasPiSessionFile, safeUnlinkPiSessionFile } from './pi-session-file.js';

describe('application/runs/pi-session-file', () => {
  it('checks containment and rejects missing, directory, or symlink session files', () => {
    const fake = createFakeLocalFs();
    const root = path.resolve('state-sessions');
    const sessionDir = path.join(root, 'sess_1');
    const outsideDir = path.resolve('outside-sessions');
    const sessionFile = path.join(sessionDir, 'pi-agent', 'session.jsonl');

    fake.addFile(sessionFile, '{"type":"session"}\n');
    fake.addFile(path.join(outsideDir, 'pi-agent', 'session.jsonl'), 'bad');

    assert.equal(hasPiSessionFile(sessionDir, root, fake), true);
    assert.equal(hasPiSessionFile(root, root, fake), false);
    assert.equal(hasPiSessionFile(outsideDir, root, fake), false);
    assert.equal(hasPiSessionFile(path.join(root, 'missing'), root, fake), false);

    const symlinkSession = path.join(root, 'sess_sym');
    const symlinkFile = path.join(symlinkSession, 'pi-agent', 'session.jsonl');
    fake.addSymlink(symlinkFile, sessionFile);
    assert.equal(hasPiSessionFile(symlinkSession, root, fake), false);
  });

  it('safely unlinks only regular contained session.jsonl files and ignores unsafe targets', () => {
    const fake = createFakeLocalFs();
    const root = path.resolve('state-sessions-unlink');
    const outside = path.resolve('outside-target');
    const goodDir = path.join(root, 'good');
    const goodFile = path.join(goodDir, 'pi-agent', 'session.jsonl');
    const escapedDir = path.join(root, 'escaped');
    const symPiDir = path.join(root, 'sym-pi');
    const symFileDir = path.join(root, 'sym-file');

    fake.addFile(goodFile, '{}');
    fake.addDir(outside);
    fake.addFile(path.join(outside, 'pi-agent', 'session.jsonl'), 'keep');
    fake.addSymlink(escapedDir, outside);
    fake.addDir(symPiDir);
    fake.addSymlink(path.join(symPiDir, 'pi-agent'), path.join(outside, 'pi-agent'));
    fake.addSymlink(
      path.join(symFileDir, 'pi-agent', 'session.jsonl'),
      path.join(outside, 'pi-agent', 'session.jsonl'),
    );

    // Regular file named session.jsonl? A directory named session.jsonl must return false.
    const dirNamedFile = path.join(root, 'dir-as-file');
    fake.addDir(path.join(dirNamedFile, 'pi-agent', 'session.jsonl'));
    assert.equal(hasPiSessionFile(dirNamedFile, root, fake), false);

    // Track unlink calls so guard-clause mutants cannot silently invoke unlink on rejected paths.
    const unlinked: string[] = [];
    const spyFs = {
      ...fake,
      unlink: (p: string) => {
        unlinked.push(p);
        fake.unlink(p);
      },
    };

    // Outside root is rejected without touching files or calling unlink
    safeUnlinkPiSessionFile(outside, root, spyFs);
    safeUnlinkPiSessionFile(root, root, spyFs);
    safeUnlinkPiSessionFile(path.join(root, '..'), root, spyFs);
    assert.equal(unlinked.length, 0);

    // File in place of session dir or pi-agent dir must be rejected
    const fileAsSession = path.join(root, 'file-as-session');
    fake.addFile(fileAsSession, 'not-a-dir');
    const fileAsPiDir = path.join(root, 'file-as-pi');
    fake.addFile(path.join(fileAsPiDir, 'pi-agent'), 'not-a-dir');

    // Symlinked session dir, pi-agent dir, or session.jsonl, and dir-as-file are ignored
    safeUnlinkPiSessionFile(escapedDir, root, spyFs);
    safeUnlinkPiSessionFile(symPiDir, root, spyFs);
    safeUnlinkPiSessionFile(symFileDir, root, spyFs);
    safeUnlinkPiSessionFile(fileAsSession, root, spyFs);
    safeUnlinkPiSessionFile(fileAsPiDir, root, spyFs);
    safeUnlinkPiSessionFile(dirNamedFile, root, spyFs);
    assert.equal(unlinked.length, 0);
    assert.equal(fake.exists(path.join(outside, 'pi-agent', 'session.jsonl')), true);

    // Symlink pointing outside when realSessionsRoot check runs (via custom lstat returning dir)
    const sneakyRoot = path.join(root, 'sneaky');
    const sneakyFs = {
      ...spyFs,
      lstat: (p: string) =>
        p === sneakyRoot
          ? { isFile: false, isDirectory: true, isSymbolicLink: false }
          : spyFs.lstat(p),
      realpath: (p: string) => (p === sneakyRoot ? outside : spyFs.realpath(p)),
    };
    safeUnlinkPiSessionFile(sneakyRoot, root, sneakyFs);
    assert.equal(unlinked.length, 0);

    // Missing session is a safe no-op
    safeUnlinkPiSessionFile(path.join(root, 'missing'), root, spyFs);
    assert.equal(unlinked.length, 0);

    // Contained regular file is unlinked cleanly
    safeUnlinkPiSessionFile(goodDir, root, spyFs);
    assert.deepEqual(unlinked, [goodFile]);
    assert.equal(fake.exists(goodFile), false);
    assert.equal(fake.exists(path.join(goodDir, 'pi-agent')), true);
  });
});
