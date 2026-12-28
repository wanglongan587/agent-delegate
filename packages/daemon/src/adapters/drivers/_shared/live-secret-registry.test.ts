import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LiveSecretRegistry, processLiveSecrets } from '../../../ports/live-secret-registry.js';

// ---------------------------------------------------------------------------
// Wave 2 / B1 — LiveSecretRegistry: the exact-value list behind the daemon's route-error
// stderr redaction. Contract: bounded (every `add` MUST be paired with its unregister),
// refcounted, and `list()` is a read-only snapshot.
// ---------------------------------------------------------------------------

describe('W2 B1 LiveSecretRegistry', () => {
  it('add / list / size: a registered value is listed; unregister removes it; size returns to 0', () => {
    const registry = new LiveSecretRegistry();
    assert.equal(registry.size, 0);
    assert.deepEqual(registry.list(), []);

    const unregister = registry.add('pw-AAAAAAAAAAAAAAAAAAAA');
    assert.equal(registry.size, 1);
    assert.deepEqual(registry.list(), ['pw-AAAAAAAAAAAAAAAAAAAA']);

    unregister();
    assert.equal(registry.size, 0, 'empty after unregister');
    assert.deepEqual(registry.list(), []);
  });

  it('two entries are independent: unregistering one keeps the other', () => {
    const registry = new LiveSecretRegistry();
    const removeA = registry.add('AAAAAAAAAAAAAAAAAAAAAAAA');
    const removeB = registry.add('BBBBBBBBBBBBBBBBBBBB');
    assert.equal(registry.size, 2);
    assert.deepEqual(
      new Set(registry.list()),
      new Set(['AAAAAAAAAAAAAAAAAAAAAAAA', 'BBBBBBBBBBBBBBBBBBBB']),
    );

    removeA();
    assert.equal(registry.size, 1);
    assert.deepEqual(registry.list(), ['BBBBBBBBBBBBBBBBBBBB']);

    removeB();
    assert.equal(registry.size, 0);
  });

  it('unregister is idempotent and refcounted: same value added twice needs two unregisters', () => {
    const registry = new LiveSecretRegistry();
    const first = registry.add('same-secret-value-1234');
    const second = registry.add('same-secret-value-1234');
    assert.equal(registry.size, 1, 'distinct values are counted once');
    assert.deepEqual(registry.list(), ['same-secret-value-1234']);

    first();
    first(); // idempotent: a second call is a no-op, never underflows
    assert.equal(registry.size, 1, 'second owner still holds the registration');

    second();
    assert.equal(registry.size, 0);
  });

  it('empty secret is ignored (never registered, unregister is a no-op)', () => {
    const registry = new LiveSecretRegistry();
    const unregister = registry.add('');
    assert.equal(registry.size, 0);
    assert.deepEqual(registry.list(), []);
    unregister();
    assert.equal(registry.size, 0);
  });

  it('list() returns a fresh snapshot: mutating the result does not affect the registry', () => {
    const registry = new LiveSecretRegistry();
    const remove = registry.add('x'.repeat(24));
    const snapshot: string[] = [...registry.list()];
    snapshot.push('injected');
    snapshot.length = 0;
    assert.deepEqual(registry.list(), ['x'.repeat(24)], 'registry unaffected by caller mutations');
    remove();
    assert.deepEqual(registry.list(), []);
  });

  it('processLiveSecrets is a LiveSecretRegistry instance (the daemon-wide default)', () => {
    assert.ok(processLiveSecrets instanceof LiveSecretRegistry);
  });
});
