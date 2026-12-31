import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as fc from 'fast-check';
import { formatRouteErrorLine, REDACTED, redactSecrets } from './log-redaction.js';

describe('domain/security/log-redaction', () => {
  it('redacts exact configured secrets, ignoring undefined and empty entries', () => {
    const out = redactSecrets('prefix my-custom-secret-val middle my-custom-secret-val suffix', {
      secrets: [undefined, '', 'my-custom-secret-val'],
    });
    assert.equal(out, `prefix ${REDACTED} middle ${REDACTED} suffix`);
  });

  it('redacts Bearer tokens, quoted/unquoted key-value secrets, and preserves already-redacted values', () => {
    assert.equal(
      redactSecrets('Authorization: Bearer super_secret_jwt_123, ok'),
      `Authorization: Bearer ${REDACTED}, ok`,
    );
    assert.equal(
      redactSecrets('{"token":"tok_abc123","mcpToken":"mcp_xyz","safe":"keep"}'),
      `{"token":"${REDACTED}","mcpToken":"${REDACTED}","safe":"keep"}`,
    );
    assert.equal(
      redactSecrets(`token=plain_val&password='p@ss;1'&api_key=${REDACTED}`),
      `token=${REDACTED}&password='${REDACTED}'&api_key=${REDACTED}`,
    );
    assert.equal(
      redactSecrets(
        'sessionmcptoken=s1 apikey=s2 "daemon-token":"s3" secret="already_[REDACTED]_inside"',
      ),
      `sessionmcptoken=${REDACTED} apikey=${REDACTED} "daemon-token":"${REDACTED}" secret="already_[REDACTED]_inside"`,
    );
    assert.equal(redactSecrets('Stryker was here'), 'Stryker was here');
  });

  it('preserves JS regex literals while still redacting slash-wrapped plain secrets and exact tokens', () => {
    assert.equal(
      redactSecrets('const token=/^(foo|bar)\\d+$/i; const apiKey=/[a-z0-9]+/;'),
      'const token=/^(foo|bar)\\d+$/i; const apiKey=/[a-z0-9]+/;',
    );
    assert.equal(redactSecrets('token=/supersecret/g'), `token=${REDACTED}`);
    assert.equal(redactSecrets('token=/plain/'), `token=${REDACTED}`);
    assert.equal(
      redactSecrets('token=/^exact_secret_123$/', { secrets: ['/^exact_secret_123$/'] }),
      `token=${REDACTED}`,
    );
  });

  it('redacts >=32-char lowercase hex runs (including glued prefixes) while keeping shorter hex', () => {
    const hex31 = 'a'.repeat(31);
    const hex32 = 'b'.repeat(32);
    const hex64 = '0123456789abcdef'.repeat(4);
    assert.equal(redactSecrets(`short=${hex31}`), `short=${hex31}`);
    assert.equal(
      redactSecrets(`min=${hex32} glued=ERR_${hex64}`),
      `min=${REDACTED} glued=ERR_${REDACTED}`,
    );
  });

  it('redacts delimited 24-char mixed alphanumeric base64url tokens while preserving paths and pure-alpha/digit runs', () => {
    const secret24 = 'Abcdefghij0123456789_-Zz'; // 24 chars, letters + digits
    const lettersOnly24 = 'Abcdefghijklmnopqrstuvwx';
    const digitsOnly24 = '012345678901234567890123';
    assert.equal(redactSecrets(`pw ${secret24} end`), `pw ${REDACTED} end`);
    assert.equal(redactSecrets(secret24), REDACTED);
    assert.equal(redactSecrets(`/tmp/${secret24}/file`), `/tmp/${secret24}/file`);
    assert.equal(
      redactSecrets(`word ${lettersOnly24} ${digitsOnly24}`),
      `word ${lettersOnly24} ${digitsOnly24}`,
    );
  });

  it('enforces maxLength boundary accurately (exact length untouched, +1 truncated with ellipsis)', () => {
    assert.equal(redactSecrets('12345', { maxLength: 5 }), '12345');
    assert.equal(redactSecrets('123456', { maxLength: 5 }), '12345…');
    const exactDefault = 'x'.repeat(4096);
    assert.equal(redactSecrets(exactDefault), exactDefault);
    assert.equal(redactSecrets(`${exactDefault}y`).length, 4097);
    assert.equal(redactSecrets(`${exactDefault}y`).endsWith('…'), true);
  });

  it('formats route error lines on a single flattened line with code, bounded stack frames, and non-Error fallbacks', () => {
    const err = Object.assign(new Error('boom\r\nline2\rcarriage'), {
      name: 'Custom\nErr',
      code: 'E_FAIL\n1',
      stack: [
        'CustomErr: boom',
        '    at frameOne (a.ts:1:1)',
        '',
        '    at frameTwo (b.ts:2:2)',
        '    at frameThree (c.ts:3:3)',
        '    at frameFour (d.ts:4:4)',
      ].join('\n'),
    });

    const line = formatRouteErrorLine({
      method: 'POST',
      pathname: '/api/test',
      error: err,
      secrets: ['frameTwo'],
    });
    assert.equal(line.includes('\n'), false);
    assert.equal(line.includes('\r'), false);
    assert.match(
      line,
      /method=POST path=\/api\/test name=Custom \| Err code=E_FAIL \| 1 message=boom \| line2 \| carriage/,
    );
    assert.match(
      line,
      /stack=\[at frameOne \(a\.ts:1:1\) \| at \[REDACTED\] \(b\.ts:2:2\) \| at frameThree \(c\.ts:3:3\)\]/,
    );
    assert.equal(line.includes('frameFour'), false);

    const customFrames = formatRouteErrorLine({
      method: 'GET',
      pathname: '/api/one',
      error: err,
      stackFrames: 1,
    });
    assert.equal(customFrames.includes('frameOne'), true);
    assert.equal(customFrames.includes('frameTwo'), false);

    const noStackErr = new Error('plain');
    noStackErr.stack = '';
    const noStackLine = formatRouteErrorLine({
      method: 'GET',
      pathname: '/api/nostack',
      error: noStackErr,
    });
    assert.equal(noStackLine.includes('stack='), false);
    assert.equal(noStackLine.includes('code='), false);

    const nonErrorWithNonStringCode = formatRouteErrorLine({
      method: 'DELETE',
      pathname: '/api/raw',
      error: { code: ['not-a-string'] },
    });
    assert.match(nonErrorWithNonStringCode, /name=object message=\[object Object\]/);
    assert.equal(nonErrorWithNonStringCode.includes('code='), false);

    const emptyCodeLine = formatRouteErrorLine({
      method: 'DELETE',
      pathname: '/api/empty-code',
      error: { code: '' },
    });
    assert.equal(emptyCodeLine.includes('code='), false);

    const undefStackErr = Object.assign(new Error('no-stack-prop'), {
      stack: undefined as unknown as string,
    });
    assert.equal(
      formatRouteErrorLine({
        method: 'GET',
        pathname: '/api/undef',
        error: undefStackErr,
      }).includes('stack='),
      false,
    );

    const primitiveErrLine = formatRouteErrorLine({
      method: 'GET',
      pathname: '/api/str',
      error: 'plain-primitive',
    });
    assert.match(primitiveErrLine, /name=string message=plain-primitive/);

    const nullErrorLine = formatRouteErrorLine({
      method: 'GET',
      pathname: '/api/null',
      error: null,
    });
    assert.match(nullErrorLine, /name=object message=null/);
  });

  it('guarantees configured non-empty secrets never survive in output (fast-check property)', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 8, maxLength: 32 }).filter((s) => !REDACTED.includes(s)),
        fc.string({ maxLength: 80 }),
        fc.string({ maxLength: 80 }),
        (secret, before, after) => {
          const scrubbed = redactSecrets(`${before}${secret}${after}`, {
            secrets: [secret],
            maxLength: 500,
          });
          assert.equal(scrubbed.includes(secret), false);
        },
      ),
      { numRuns: 50 },
    );
  });
});
