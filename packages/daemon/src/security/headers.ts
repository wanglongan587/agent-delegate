import type { IncomingHttpHeaders } from 'node:http';
import {
  type BearerVerificationResult,
  timingSafeTokenEqual,
  verifyBearerAuthorization,
} from './auth.js';
import { LoopbackSecurityError } from './errors.js';

export interface HeaderCarrier {
  readonly headers: IncomingHttpHeaders;
  readonly rawHeaders?: readonly string[];
}

export type HeaderCheckResult =
  | { readonly ok: true; readonly value: string | null }
  | {
      readonly ok: false;
      readonly statusCode: 403;
      readonly code: 'FORBIDDEN_HOST' | 'FORBIDDEN_ORIGIN';
      readonly message: string;
    };

export type SafeRequestUrlResult =
  | {
      readonly ok: true;
      readonly pathname: string;
      readonly searchParams: URLSearchParams;
      readonly rawQuery: string;
    }
  | {
      readonly ok: false;
      readonly statusCode: 400;
      readonly code: 'INVALID_REQUEST_URL';
      readonly message: string;
    };

export interface LoopbackSecurityPolicyOptions {
  readonly boundPort: number;
  readonly daemonToken: string;
  readonly allowedOrigins?: readonly string[];
}

export interface LoopbackSecurityPolicy {
  readonly boundPort: number;
  readonly allowedHosts: ReadonlySet<string>;
  readonly allowedOrigins: ReadonlySet<string>;
  checkHost(req: HeaderCarrier): HeaderCheckResult;
  checkOrigin(req: HeaderCarrier): HeaderCheckResult;
  checkLoopbackHeaders(req: HeaderCarrier): HeaderCheckResult;
  checkBearerAuth(req: HeaderCarrier): BearerVerificationResult;
  verifyToken(candidate: string): boolean;
}

const CONTROL_OR_WHITESPACE_REGEX = /[\s\x00-\x1f\x7f]/;
const FORBIDDEN_ENCODED_PATH_CHARS_REGEX = /%(?:2f|5c|00)/i;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

export const TAURI_ALLOWED_ORIGINS = [
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
] as const;

function assertValidBoundPort(boundPort: number): void {
  if (!Number.isSafeInteger(boundPort) || boundPort < 1 || boundPort > 65535) {
    throw new LoopbackSecurityError(
      'INVALID_LISTEN_PORT',
      `Invalid bound port ${String(boundPort)}: expected an integer between 1 and 65535.`,
    );
  }
}

/**
 * Extracts ALL occurrences of `headerNameLower` from `req.rawHeaders` when present.
 * Critical on Node.js 22 where `req.headers.host` and `req.headers.authorization` silently drop
 * duplicate headers instead of preserving them.
 */
export function extractAllHeaderValues(req: HeaderCarrier, headerNameLower: string): string[] {
  const target = headerNameLower.toLowerCase();
  if (Array.isArray(req.rawHeaders)) {
    const values: string[] = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]!.toLowerCase() === target) {
        values.push(req.rawHeaders[i + 1]!);
      }
    }
    return values;
  }

  const raw = req.headers[target];
  if (raw === undefined) {
    return [];
  }
  if (Array.isArray(raw)) {
    return [...raw];
  }
  return [raw];
}

/**
 * Validates an explicitly configured extra origin (e.g., a local dev UI origin like `http://localhost:5173`).
 * Requires exact canonical `http://` or `https://` origin serialization (`rawOrigin === url.origin`).
 */
export function validateConfiguredOrigin(rawOrigin: string): string {
  if (
    typeof rawOrigin !== 'string' ||
    rawOrigin.length === 0 ||
    CONTROL_OR_WHITESPACE_REGEX.test(rawOrigin) ||
    rawOrigin.endsWith('/')
  ) {
    throw new LoopbackSecurityError(
      'INVALID_ALLOWED_ORIGIN',
      `Invalid allowed origin ${JSON.stringify(rawOrigin)}: expected canonical http(s) origin without path or whitespace.`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch (err) {
    throw new LoopbackSecurityError(
      'INVALID_ALLOWED_ORIGIN',
      `Invalid allowed origin ${JSON.stringify(rawOrigin)}: malformed URL.`,
      { cause: err },
    );
  }

  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.origin === 'null' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    rawOrigin !== parsed.origin
  ) {
    throw new LoopbackSecurityError(
      'INVALID_ALLOWED_ORIGIN',
      `Invalid allowed origin ${JSON.stringify(rawOrigin)}: must match canonical http(s) origin serialization.`,
    );
  }

  return parsed.origin;
}

/**
 * Builds the strict `Host` header allowlist for a bound loopback port.
 */
export function buildAllowedHosts(boundPort: number): ReadonlySet<string> {
  assertValidBoundPort(boundPort);
  const hosts = new Set<string>([
    `127.0.0.1:${boundPort}`,
    `localhost:${boundPort}`,
    `[::1]:${boundPort}`,
  ]);
  if (boundPort === 80) {
    hosts.add('127.0.0.1');
    hosts.add('localhost');
    hosts.add('[::1]');
  }
  return hosts;
}

/**
 * Builds the strict `Origin` / `Sec-WebSocket-Origin` header allowlist for a bound loopback port,
 * plus any validated optional extra dev origins.
 */
export function buildAllowedOrigins(
  boundPort: number,
  extraOrigins: readonly string[] = [],
): ReadonlySet<string> {
  assertValidBoundPort(boundPort);
  const origins = new Set<string>([
    `http://127.0.0.1:${boundPort}`,
    `http://localhost:${boundPort}`,
    `http://[::1]:${boundPort}`,
    ...TAURI_ALLOWED_ORIGINS,
  ]);
  if (boundPort === 80) {
    origins.add('http://127.0.0.1');
    origins.add('http://localhost');
    origins.add('http://[::1]');
  }
  for (const extra of extraOrigins) {
    origins.add(validateConfiguredOrigin(extra));
  }
  return origins;
}

/**
 * Enforces strict anti-DNS-rebinding `Host` allowlist checking against `req.rawHeaders`.
 */
export function validateHostHeader(
  req: HeaderCarrier,
  allowedHosts: ReadonlySet<string>,
): HeaderCheckResult {
  const values = extractAllHeaderValues(req, 'host');
  if (values.length === 0) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_HOST',
      message: 'Missing Host header.',
    };
  }
  if (values.length > 1) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_HOST',
      message: 'Duplicate Host header is not allowed.',
    };
  }
  const value = values[0]!;
  if (!allowedHosts.has(value)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_HOST',
      message: 'Host header is not allowed.',
    };
  }
  return { ok: true, value };
}

/**
 * Enforces strict anti-CSRF `Origin` (and legacy `Sec-WebSocket-Origin`) allowlists when present.
 * Allows requests without any `Origin` / `Sec-WebSocket-Origin` header (CLI / Node clients).
 */
export function validateOriginHeader(
  req: HeaderCarrier,
  allowedOrigins: ReadonlySet<string>,
): HeaderCheckResult {
  const originValues = extractAllHeaderValues(req, 'origin');
  if (originValues.length > 1) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_ORIGIN',
      message: 'Duplicate Origin header is not allowed.',
    };
  }
  if (originValues.length === 1 && !allowedOrigins.has(originValues[0]!)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_ORIGIN',
      message: 'Origin header is not allowed.',
    };
  }

  const legacyValues = extractAllHeaderValues(req, 'sec-websocket-origin');
  if (legacyValues.length > 1) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_ORIGIN',
      message: 'Duplicate Sec-WebSocket-Origin header is not allowed.',
    };
  }
  if (legacyValues.length === 1 && !allowedOrigins.has(legacyValues[0]!)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_ORIGIN',
      message: 'Origin header is not allowed.',
    };
  }

  return { ok: true, value: originValues[0] ?? legacyValues[0] ?? null };
}

/**
 * Safely parses an incoming HTTP/WS origin-form request target (`req.url`).
 * Rejects missing targets, protocol-relative `'//'`, whitespace/control chars, fragments,
 * backslashes, dot-segment traversals (`..`, `.`, `%2e%2e`), encoded slashes (`%2f`, `%5c`, `%00`),
 * and malformed percent-encodings.
 */
export function parseSafeRequestUrl(rawUrl: string | undefined): SafeRequestUrlResult {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    !rawUrl.startsWith('/') ||
    rawUrl.startsWith('//') ||
    CONTROL_OR_WHITESPACE_REGEX.test(rawUrl) ||
    rawUrl.includes('#')
  ) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_REQUEST_URL',
      message: 'Malformed request URL.',
    };
  }

  const queryIndex = rawUrl.indexOf('?');
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? '' : rawUrl.slice(queryIndex + 1);

  if (rawPath.includes('\\') || FORBIDDEN_ENCODED_PATH_CHARS_REGEX.test(rawPath)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_REQUEST_URL',
      message: 'Malformed request path.',
    };
  }

  const segments = rawPath.split('/');
  for (let i = 1; i < segments.length; i += 1) {
    const rawSegment = segments[i]!;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_REQUEST_URL',
        message: 'Invalid percent-encoding in request path.',
      };
    }

    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      CONTROL_CHAR_REGEX.test(decoded)
    ) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_REQUEST_URL',
        message: 'Disallowed path segment in request URL.',
      };
    }
  }

  return {
    ok: true,
    pathname: rawPath,
    searchParams: new URLSearchParams(rawQuery),
    rawQuery,
  };
}

/**
 * Constructs a precomputed security policy bound to a listening port and `daemon_token`.
 */
export function createLoopbackSecurityPolicy(
  options: LoopbackSecurityPolicyOptions,
): LoopbackSecurityPolicy {
  if (
    typeof options.daemonToken !== 'string' ||
    options.daemonToken.length === 0 ||
    CONTROL_OR_WHITESPACE_REGEX.test(options.daemonToken)
  ) {
    throw new LoopbackSecurityError(
      'INVALID_DAEMON_TOKEN_CONFIG',
      'daemonToken must be a non-empty string with no whitespace or control characters.',
    );
  }

  const allowedHosts = buildAllowedHosts(options.boundPort);
  const allowedOrigins = buildAllowedOrigins(options.boundPort, options.allowedOrigins);
  const expectedToken = options.daemonToken;

  const checkHost = (req: HeaderCarrier): HeaderCheckResult =>
    validateHostHeader(req, allowedHosts);

  const checkOrigin = (req: HeaderCarrier): HeaderCheckResult =>
    validateOriginHeader(req, allowedOrigins);

  const checkLoopbackHeaders = (req: HeaderCarrier): HeaderCheckResult => {
    const hostResult = checkHost(req);
    if (!hostResult.ok) {
      return hostResult;
    }
    return checkOrigin(req);
  };

  const checkBearerAuth = (req: HeaderCarrier): BearerVerificationResult =>
    verifyBearerAuthorization(req, expectedToken);

  const verifyToken = (candidate: string): boolean =>
    timingSafeTokenEqual(candidate, expectedToken);

  return {
    boundPort: options.boundPort,
    allowedHosts,
    allowedOrigins,
    checkHost,
    checkOrigin,
    checkLoopbackHeaders,
    checkBearerAuth,
    verifyToken,
  };
}
