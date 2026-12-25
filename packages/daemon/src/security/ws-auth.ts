import type { IncomingMessage } from 'node:http';
import { WsClientAuthFrameSchema } from '@agent-delegate/contracts';
import type WebSocket from 'ws';
import { timingSafeTokenEqual } from './auth.js';
import {
  type LoopbackSecurityPolicy,
  parseSafeRequestUrl,
} from './headers.js';
import { extractAllHeaderValues } from './raw-headers.js';

export const DEFAULT_WS_AUTH_TIMEOUT_MS = 5000;
export const DEFAULT_WS_MAX_AUTH_FRAME_BYTES = 4096;
export const DEFAULT_WS_MAX_CLIENT_FRAME_BYTES = 16_384;
export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 1_048_576; // 1 MiB
export const WS_CLOSE_POLICY_VIOLATION = 1008;
export const WS_CLOSE_GOING_AWAY = 1001;

const UNSIGNED_DIGITS_REGEX = /^\d+$/;

export type WsUpgradeAuthMode = 'header' | 'first_frame';

export type WsUpgradeValidationResult =
  | {
      readonly ok: true;
      readonly authMode: WsUpgradeAuthMode;
      readonly queryAfterSeq: number | undefined;
    }
  | {
      readonly ok: false;
      readonly statusCode: 400 | 401 | 403 | 404 | 405;
      readonly code: string;
      readonly message: string;
      readonly extraHeaders?: Readonly<Record<string, string>>;
    };

export type WsFirstAuthFrameResult =
  | {
      readonly ok: true;
      readonly afterSeq: number | undefined;
    }
  | {
      readonly ok: false;
      readonly closeCode: typeof WS_CLOSE_POLICY_VIOLATION;
      readonly closeReason: string;
    };

/**
 * Computes exact UTF-8 byte length of a `ws` `RawData` payload without allocating full copies.
 */
export function rawWsDataByteLength(rawData: WebSocket.RawData | string): number {
  if (typeof rawData === 'string') {
    return Buffer.byteLength(rawData, 'utf8');
  }
  if (Buffer.isBuffer(rawData)) {
    return rawData.byteLength;
  }
  if (Array.isArray(rawData)) {
    let total = 0;
    for (const chunk of rawData) {
      total += chunk.byteLength;
    }
    return total;
  }
  if (rawData instanceof ArrayBuffer) {
    return rawData.byteLength;
  }
  if (ArrayBuffer.isView(rawData)) {
    return (rawData as ArrayBufferView).byteLength;
  }
  return 0;
}

/**
 * Converts a `ws` `RawData` frame payload into a UTF-8 string.
 */
export function rawWsDataToUtf8(rawData: WebSocket.RawData | string): string {
  if (typeof rawData === 'string') {
    return rawData;
  }
  if (Buffer.isBuffer(rawData)) {
    return rawData.toString('utf8');
  }
  if (Array.isArray(rawData)) {
    return Buffer.concat(rawData).toString('utf8');
  }
  if (rawData instanceof ArrayBuffer) {
    return Buffer.from(rawData).toString('utf8');
  }
  if (ArrayBuffer.isView(rawData)) {
    const view = rawData as ArrayBufferView;
    return Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString('utf8');
  }
  return '';
}

/**
 * Pre-upgrade validation pipeline for `GET /ws` / `GET /ws?after_seq=<n>`.
 * Enforces strict order:
 * 1. `Host` allowlist (`403`)
 * 2. `Origin` & legacy `Sec-WebSocket-Origin` allowlist (`403`)
 * 3. Safe URL (`400`) and exact `/ws` path (`404`)
 * 4. Query checks: forbid `?token=` (`400`), validate optional non-duplicate `after_seq` (`400`)
 * 5. Method `GET` (`405`), `Upgrade: websocket` (`400`), `Sec-WebSocket-Version: 13` (`400`)
 * 6. Dual auth: validate `Authorization: Bearer <token>` if present (`401`), else defer to first-frame auth.
 */
export function parseWsUpgradeRequest(
  req: Pick<IncomingMessage, 'method' | 'url' | 'headers' | 'rawHeaders'>,
  policy: LoopbackSecurityPolicy,
): WsUpgradeValidationResult {
  const hostCheck = policy.checkHost(req);
  if (!hostCheck.ok) {
    return {
      ok: false,
      statusCode: hostCheck.statusCode,
      code: hostCheck.code,
      message: hostCheck.message,
    };
  }

  const originCheck = policy.checkOrigin(req);
  if (!originCheck.ok) {
    return {
      ok: false,
      statusCode: originCheck.statusCode,
      code: originCheck.code,
      message: originCheck.message,
    };
  }

  const urlResult = parseSafeRequestUrl(req.url);
  if (!urlResult.ok) {
    return {
      ok: false,
      statusCode: urlResult.statusCode,
      code: urlResult.code,
      message: urlResult.message,
    };
  }

  if (urlResult.pathname !== '/ws') {
    return {
      ok: false,
      statusCode: 404,
      code: 'NOT_FOUND',
      message: 'WebSocket endpoint not found.',
    };
  }

  if (urlResult.searchParams.has('token')) {
    return {
      ok: false,
      statusCode: 400,
      code: 'TOKEN_IN_QUERY_FORBIDDEN',
      message: 'Authentication tokens must not be passed in URL query parameters.',
    };
  }

  const afterSeqValues = urlResult.searchParams.getAll('after_seq');
  let queryAfterSeq: number | undefined;
  if (afterSeqValues.length > 1) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_QUERY',
      message: 'Duplicate after_seq query parameter.',
    };
  }
  if (afterSeqValues.length === 1) {
    const raw = afterSeqValues[0]!;
    if (!UNSIGNED_DIGITS_REGEX.test(raw)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_QUERY',
        message: 'Invalid after_seq query parameter: must be a non-negative integer.',
      };
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_QUERY',
        message: 'Invalid after_seq query parameter: must be a safe integer.',
      };
    }
    queryAfterSeq = parsed;
  }

  const method = (req.method ?? '').toUpperCase();
  if (method !== 'GET') {
    return {
      ok: false,
      statusCode: 405,
      code: 'METHOD_NOT_ALLOWED',
      message: 'WebSocket upgrade requires GET.',
      extraHeaders: { Allow: 'GET' },
    };
  }

  const upgradeValues = extractAllHeaderValues(req, 'upgrade');
  if (upgradeValues.length !== 1 || upgradeValues[0]!.trim().toLowerCase() !== 'websocket') {
    return {
      ok: false,
      statusCode: 400,
      code: 'BAD_UPGRADE',
      message: 'Missing or invalid Upgrade: websocket header.',
    };
  }

  const versionValues = extractAllHeaderValues(req, 'sec-websocket-version');
  if (versionValues.length !== 1 || versionValues[0]!.trim() !== '13') {
    return {
      ok: false,
      statusCode: 400,
      code: 'UNSUPPORTED_WS_VERSION',
      message: 'Unsupported WebSocket protocol version; expected 13.',
      extraHeaders: { 'Sec-WebSocket-Version': '13' },
    };
  }

  const authValues = extractAllHeaderValues(req, 'authorization');
  if (authValues.length > 0) {
    const bearerResult = policy.checkBearerAuth(req);
    if (!bearerResult.ok) {
      return {
        ok: false,
        statusCode: 401,
        code: bearerResult.code,
        message: bearerResult.message,
        extraHeaders: { 'WWW-Authenticate': 'Bearer' },
      };
    }
    return {
      ok: true,
      authMode: 'header',
      queryAfterSeq,
    };
  }

  return {
    ok: true,
    authMode: 'first_frame',
    queryAfterSeq,
  };
}

/**
 * Validates the very first WebSocket frame in browser first-frame authentication mode.
 * Any violation (binary frame, empty/oversized frame, malformed JSON, non-auth frame, invalid
 * `after_seq`, or token mismatch) yields WebSocket close code `1008` (Policy Violation) without
 * ever echoing token material.
 */
export function parseWsFirstAuthFrame(
  rawData: WebSocket.RawData,
  isBinary: boolean,
  expectedToken: string,
  maxBytes: number = DEFAULT_WS_MAX_AUTH_FRAME_BYTES,
): WsFirstAuthFrameResult {
  if (isBinary) {
    return {
      ok: false,
      closeCode: WS_CLOSE_POLICY_VIOLATION,
      closeReason: 'Binary auth frame not allowed',
    };
  }

  const byteLength = rawWsDataByteLength(rawData);
  if (byteLength === 0) {
    return {
      ok: false,
      closeCode: WS_CLOSE_POLICY_VIOLATION,
      closeReason: 'Empty auth frame not allowed',
    };
  }
  if (byteLength > maxBytes) {
    return {
      ok: false,
      closeCode: WS_CLOSE_POLICY_VIOLATION,
      closeReason: 'Auth frame exceeds maximum size',
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawWsDataToUtf8(rawData));
  } catch {
    return {
      ok: false,
      closeCode: WS_CLOSE_POLICY_VIOLATION,
      closeReason: 'Invalid JSON in auth frame',
    };
  }

  const frameResult = WsClientAuthFrameSchema.safeParse(parsedJson);
  if (!frameResult.success) {
    return {
      ok: false,
      closeCode: WS_CLOSE_POLICY_VIOLATION,
      closeReason: 'First frame must be a valid auth frame',
    };
  }

  if (!timingSafeTokenEqual(frameResult.data.token, expectedToken)) {
    return {
      ok: false,
      closeCode: WS_CLOSE_POLICY_VIOLATION,
      closeReason: 'Invalid authentication token',
    };
  }

  return {
    ok: true,
    afterSeq: frameResult.data.after_seq,
  };
}
