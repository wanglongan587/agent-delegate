import crypto from 'node:crypto';
import { extractAllHeaderValues, type HeaderCarrier } from './raw-headers.js';

/**
 * Process-scoped random HMAC key used so `timingSafeTokenEqual` compares fixed-length 32-byte
 * keyed digests via `crypto.timingSafeEqual` without early-exiting on length mismatches.
 */
const COMPARE_HMAC_KEY = crypto.randomBytes(32);

/**
 * Strict RFC-compliant Bearer scheme parser:
 * - Exact `'Bearer'` scheme (case-sensitive)
 * - Single ASCII space (`0x20`)
 * - Single visible non-whitespace, non-control token segment (no extra trailing spaces/segments)
 */
const BEARER_HEADER_REGEX = /^Bearer ([^\s\x00-\x1f\x7f]+)$/;

export type ParsedBearerResult =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly reason: 'missing' | 'duplicate' | 'malformed' };

export type BearerVerificationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly statusCode: 401;
      readonly code: 'UNAUTHORIZED';
      readonly message: string;
    };

/**
 * Constant-time token comparison resilient to differing string lengths and multi-byte UTF-8.
 * Never throws `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH` and never leaks token length via early return.
 */
export function timingSafeTokenEqual(candidate: string, expected: string): boolean {
  if (typeof candidate !== 'string' || typeof expected !== 'string' || expected.length === 0) {
    return false;
  }

  const candidateBuf = Buffer.from(candidate, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');

  const candidateMac = crypto.createHmac('sha256', COMPARE_HMAC_KEY).update(candidateBuf).digest();
  const expectedMac = crypto.createHmac('sha256', COMPARE_HMAC_KEY).update(expectedBuf).digest();

  const macEqual = crypto.timingSafeEqual(candidateMac, expectedMac);
  const lengthsEqual = candidateBuf.byteLength === expectedBuf.byteLength;
  const rawEqual = lengthsEqual
    ? crypto.timingSafeEqual(candidateBuf, expectedBuf)
    : crypto.timingSafeEqual(expectedBuf, expectedBuf) && false;

  return macEqual && lengthsEqual && rawEqual;
}

/**
 * Extracts a single `Authorization: Bearer <token>` header from `req.rawHeaders` (or `req.headers` fallback).
 * Rejects duplicate `Authorization` headers that Node.js `req.headers` would otherwise silently drop.
 */
export function parseBearerAuthorizationHeader(req: HeaderCarrier): ParsedBearerResult {
  const values = extractAllHeaderValues(req, 'authorization');
  if (values.length === 0) {
    return { ok: false, reason: 'missing' };
  }
  if (values.length > 1) {
    return { ok: false, reason: 'duplicate' };
  }

  const raw = values[0]!;
  const match = BEARER_HEADER_REGEX.exec(raw);
  if (match === null || match[1] === undefined) {
    return { ok: false, reason: 'malformed' };
  }
  return { ok: true, token: match[1] };
}

/**
 * Verifies `Authorization: Bearer <expectedToken>` using constant-time comparison.
 * Never echoes the expected token or the submitted candidate token in error payloads.
 */
export function verifyBearerAuthorization(
  req: HeaderCarrier,
  expectedToken: string,
): BearerVerificationResult {
  const parsed = parseBearerAuthorizationHeader(req);
  if (!parsed.ok || !timingSafeTokenEqual(parsed.token, expectedToken)) {
    return {
      ok: false,
      statusCode: 401,
      code: 'UNAUTHORIZED',
      message: 'Missing or invalid Authorization Bearer token.',
    };
  }
  return { ok: true };
}
