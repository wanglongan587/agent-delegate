import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createFakeLocalFs } from './fake-local-fs.js';

describe('test-kit/fake-local-fs', () => {
  it('tracks files, directories, symlinks, errors, and recursive removals in memory', () => {
    const fake = createFakeLocalFs();
    const root = path.resolve('virtual-root');
    const file = path.join(root, 'nested', 'a.txt');
    const link = path.join(root, 'link.txt');

    fake.addFile(file, 'hello');
    fake.addSymlink(link, file);

    assert.equal(fake.exists(file), true);
    assert.equal(fake.lstat(link).isSymbolicLink, true);
    assert.equal(fake.stat(link).isFile, true);
    assert.equal(fake.realpath(link), file);
    assert.equal(fake.readFileUtf8(link), 'hello');

    fake.deniedAccessPaths.add(root);
    assert.throws(() => fake.accessReadExecute(root), { code: 'EACCES' });
    fake.deniedAccessPaths.delete(root);
    fake.accessReadExecute(root);

    const errTarget = path.join(root, 'boom');
    fake.setError(errTarget, 'EPERM');
    assert.throws(() => fake.lstat(errTarget), { code: 'EPERM' });

    fake.unlink(link);
    assert.equal(fake.exists(link), false);

    fake.rmRecursiveForce(path.join(root, 'nested'));
    assert.equal(fake.exists(file), false);
  });
});
