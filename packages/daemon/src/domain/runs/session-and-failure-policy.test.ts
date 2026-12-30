import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertSafeCliFlagValue,
  assertSafeNativeSessionId,
  assertSafeSessionId,
  buildSafeResumeArgs,
  classifyTurnFailure,
  InvalidSessionIdError,
  isRateLimitMessage,
  sanitizeNativeSessionId,
  sanitizeSessionId,
} from './session-and-failure-policy.js';

describe('domain/runs/session-and-failure-policy', () => {
  it('validates sessionId and nativeSessionId strictly against dash-injection, traversal, control chars, length >256, and non-strings', () => {
    assert.equal(sanitizeSessionId('sess_abc-123.v1:ok'), 'sess_abc-123.v1:ok');
    assert.equal(sanitizeSessionId('A'.repeat(256)), 'A'.repeat(256));
    assert.equal(sanitizeSessionId('A'.repeat(257)), null);
    assert.equal(assertSafeSessionId('sess_1'), 'sess_1');
    assert.equal(assertSafeNativeSessionId('thread_99'), 'thread_99');

    for (const bad of [
      null,
      123,
      '',
      '-flag-injection',
      '.leading-dot',
      ':leading-colon',
      'ok_prefix$trailing_bad',
      'a..b',
      'a/b',
      'a\\b',
      'bad\x07id_' + 'x'.repeat(40),
      'bad space',
    ]) {
      assert.equal(sanitizeSessionId(bad), null);
      assert.equal(sanitizeNativeSessionId(bad), null);
      assert.throws(
        () => assertSafeSessionId(bad),
        (e: unknown) =>
          e instanceof InvalidSessionIdError &&
          e.name === 'InvalidSessionIdError' &&
          e.code === 'INVALID_SESSION_ID' &&
          e.field === 'sessionId' &&
          e.message.includes('Invalid sessionId') &&
          (typeof bad === 'string'
            ? bad.includes('\x07')
              ? e.message.includes('\\x07') && !e.message.includes('x'.repeat(40))
              : true
            : e.message.includes(`<${typeof bad}>`)),
      );
      assert.throws(
        () => assertSafeNativeSessionId(bad),
        (e: unknown) =>
          e instanceof InvalidSessionIdError &&
          e.field === 'nativeSessionId' &&
          e.message.includes('Invalid nativeSessionId'),
      );
    }
  });

  it('enforces CLI flag value safety across single-line, multiline, and leading-dash modes', () => {
    assert.equal(assertSafeCliFlagValue('claude-sonnet-4-5', 'model'), 'claude-sonnet-4-5');
    assert.equal(
      assertSafeCliFlagValue('--allowed-leading', 'flag', { allowLeadingDash: true }),
      '--allowed-leading',
    );
    assert.equal(
      assertSafeCliFlagValue('line1\r\nline2\tindented', 'prompt', { allowMultiline: true }),
      'line1\r\nline2\tindented',
    );

    assert.throws(
      () => assertSafeCliFlagValue('', 'modelField'),
      (e: unknown) =>
        e instanceof InvalidSessionIdError &&
        e.field === 'cliFlag' &&
        e.message.includes('"modelField" must be a non-empty string'),
    );
    assert.throws(() => assertSafeCliFlagValue('   ', 'model'), InvalidSessionIdError);
    assert.throws(() => assertSafeCliFlagValue(42, 'model'), InvalidSessionIdError);
    assert.throws(
      () => assertSafeCliFlagValue('-inject', 'flagField'),
      (e: unknown) =>
        e instanceof InvalidSessionIdError &&
        e.field === 'cliFlag' &&
        e.message.includes('"flagField" must not start with "-"'),
    );
    assert.throws(
      () => assertSafeCliFlagValue('line1\nline2', 'singleLine'),
      (e: unknown) =>
        e instanceof InvalidSessionIdError &&
        e.field === 'cliFlag' &&
        e.message.includes('"singleLine" contains forbidden control characters'),
    );
    for (const ctrl of ['\x00', '\x08', '\x0b', '\x0c', '\x0e', '\x1f', '\x7f', '\x9f']) {
      assert.throws(
        () => assertSafeCliFlagValue(`bad${ctrl}char`, 'prompt', { allowMultiline: true }),
        InvalidSessionIdError,
      );
    }
  });

  it('builds adapter-specific safe resume CLI arguments across all 5 adapters', () => {
    assert.deepEqual(buildSafeResumeArgs('claude-code', 'sess_c1'), ['--resume', 'sess_c1']);
    assert.deepEqual(buildSafeResumeArgs('codex', 'thr_x1'), ['exec', 'resume', 'thr_x1']);
    assert.deepEqual(buildSafeResumeArgs('opencode', 'oc_1'), ['--session', 'oc_1']);
    assert.deepEqual(buildSafeResumeArgs('pi', 'pi_1'), []);
    assert.deepEqual(buildSafeResumeArgs('antigravity', 'conv_1'), ['--conversation', 'conv_1']);
    assert.throws(() => buildSafeResumeArgs('codex', '--bad'), InvalidSessionIdError);
    assert.throws(() => buildSafeResumeArgs('invalid' as 'codex', 'ok_1'));
  });

  it('detects every rate-limit text pattern without false positives on ordinary compiler/numeric output', () => {
    for (const nonRate of [
      null,
      undefined,
      123 as unknown as string,
      '',
      '   ',
      'src/file.ts: line 429: No overload matches this call',
      'port 4290 listening',
      'processed 1429 items',
      '429 trailing text',
      'prefix 429',
      'limit of array is 10',
      'status code 4290',
      'rate_limitextra',
      'quota_info',
      'usage_limit_info',
      'insufficientquota',
      'resourceexhausted',
      'throttling_info',
      'overloadederror',
    ]) {
      assert.equal(isRateLimitMessage(nonRate), false, String(nonRate));
    }

    for (const rateText of [
      'HTTP/1.1  429',
      'HTTP/2 429',
      'HTTP429',
      'status  code:  429',
      'status429',
      'error   code=429',
      'error429',
      '429  too  many  requests',
      '  429  ',
      'rate_limit',
      'rate-limited',
      'rate limiting',
      'rate_limit_exceeded',
      'rate_limitexceeded',
      'ratelimit_error',
      'ratelimiterror',
      'too  many  requests',
      'usage  limit  reached',
      'spending limits exceeded',
      '5hour limit hit',
      '5-hour limit hit',
      'weekly limit reached',
      'hit  your  5hour codex  limit',
      'reached  the  daily usage limit',
      'exceeded openai limit',
      'quota_exceeded',
      'quotaexceeded',
      'quota exhausted',
      'usage_limit reached',
      'rate_limit reached',
      'insufficient_quota',
      'resource_exhausted',
      'ThrottlingException',
      'request  was  throttled',
      'requests  were  throttled',
      'requests throttled',
      'request  per  minute  limit',
      'tokens  per  hour  quota',
      'requests per second exceeded',
      'rpm  limit',
      'tpm limit',
      'rpd limit',
      'tpd limit',
      'overloaded_error',
      'api_overloaded',
      'credit  balance  is  too  low',
    ]) {
      assert.equal(isRateLimitMessage(rateText), true, rateText);
    }
  });

  it('classifies turn failures across all abort, errorCode, httpStatus, and diagnostic branches', () => {
    assert.equal(classifyTurnFailure({ aborted: true, httpStatus: 429 }), 'aborted');
    assert.equal(classifyTurnFailure({ stopRequested: true, isRateLimitFlag: true }), 'aborted');

    for (const reason of ['aborted', 'cancelled', 'canceled', 'interrupted', 'user_aborted']) {
      assert.equal(
        classifyTurnFailure({ stopReason: ` ${reason} `, httpStatus: 429 }),
        'aborted',
        reason,
      );
      assert.equal(classifyTurnFailure({ stopReason: `not_${reason}` }), 'error');
      assert.equal(classifyTurnFailure({ stopReason: `${reason}_extra` }), 'error');
    }
    for (const code of ['ABORT_ERR', 'ERR_ABORTED', 'CANCELLED', 'CANCELED']) {
      assert.equal(
        classifyTurnFailure({ errorCode: ` ${code} `, httpStatus: 429 }),
        'aborted',
        code,
      );
      assert.equal(classifyTurnFailure({ errorCode: `NOT_${code}` }), 'error');
      assert.equal(classifyTurnFailure({ errorCode: `${code}_EXTRA` }), 'error');
    }

    assert.equal(classifyTurnFailure({ isRateLimitFlag: true }), 'rate_limited');
    assert.equal(classifyTurnFailure({ httpStatus: 429 }), 'rate_limited');
    assert.equal(classifyTurnFailure({ httpStatus: 500 }), 'error');
    assert.equal(classifyTurnFailure({ errorCode: 429 }), 'rate_limited');
    assert.equal(classifyTurnFailure({ errorCode: 500 }), 'error');
    assert.equal(classifyTurnFailure({ errorCode: ' 429 ' }), 'rate_limited');
    assert.equal(classifyTurnFailure({ errorCode: 'ENOENT' }), 'error');
    assert.equal(classifyTurnFailure({ errorCode: 'not_too_many_requests' }), 'error');
    assert.equal(classifyTurnFailure({ errorCode: 'too_many_requests_extra' }), 'error');

    for (const rlCode of [
      'rate_limit',
      'rate_limitexceeded',
      'ratelimit_exceeded',
      'rate_limit_reached',
      'rate_limit_error',
      'too_many_requests',
      'toomanyrequests',
      'quota_exceeded',
      'quotaexceeded',
      'quota_reached',
      'quota_exhausted',
      'usage_limit_reached',
      'usage_limitreached',
      'usagelimit_exceeded',
      'insufficient_quota',
      'resource_exhausted',
      'throttling_exception',
      'throttled_exception',
      'overloaded_error',
    ]) {
      assert.equal(classifyTurnFailure({ errorCode: ` ${rlCode} ` }), 'rate_limited', rlCode);
    }

    assert.equal(classifyTurnFailure({ message: 'too many requests' }), 'rate_limited');
    assert.equal(classifyTurnFailure({ stderr: 'too many requests' }), 'rate_limited');
    assert.equal(classifyTurnFailure({ stopReason: 'too many requests' }), 'rate_limited');
    assert.equal(
      classifyTurnFailure({ message: 'usage limit', stderr: 'reached', stopReason: null }),
      'rate_limited',
    );
    assert.equal(
      classifyTurnFailure({ message: 'rate', stderr: 'limit', stopReason: 'stop' }),
      'error',
    );
    assert.equal(classifyTurnFailure({ message: '', stderr: '', stopReason: '' }), 'error');
    assert.equal(classifyTurnFailure({ timedOut: true, exitCode: 1 }), 'error');
    assert.equal(classifyTurnFailure({}), 'error');
  });
});
