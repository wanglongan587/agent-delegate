import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { ApiErrorResponseSchema } from '@agent-delegate/contracts';
import type { ReadJsonBodyOptions } from './types.js';

export const DEFAULT_MAX_JSON_BODY_BYTES = 1_048_576; // 1 MiB

export class HttpRequestError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly details?: unknown;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    options?: {
      readonly extraHeaders?: Readonly<Record<string, string>>;
      readonly details?: unknown;
      readonly cause?: unknown;
    },
  ) {
    super(message, { cause: options?.cause });
    this.name = 'HttpRequestError';
    this.statusCode = statusCode;
    this.code = code;
    this.extraHeaders = options?.extraHeaders;
    this.details = options?.details;
  }
}

export function sendJsonResponse(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const serialized = JSON.stringify(payload);
  const bodyBuffer = Buffer.from(serialized, 'utf8');
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bodyBuffer.byteLength,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers[key] = value;
    }
  }
  res.writeHead(statusCode, headers);
  res.end(bodyBuffer);
}

export function sendApiError(
  res: ServerResponse,
  statusCode: number,
  code: string,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
  details?: unknown,
): void {
  const errorPayload = ApiErrorResponseSchema.parse({
    code,
    message,
    error: code,
    ...(details !== undefined ? { details } : {}),
  });
  sendJsonResponse(res, statusCode, errorPayload, extraHeaders);
}

/**
 * Reads and parses a bounded UTF-8 JSON request body from a native Node `IncomingMessage`.
 * Enforces `maxBytes` via both `Content-Length` pre-check and streaming byte accumulation.
 */
export function readJsonRequestBody<T = unknown>(
  req: IncomingMessage,
  options: ReadJsonBodyOptions = {},
): Promise<T> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_JSON_BODY_BYTES;
  const allowEmpty = options.allowEmpty ?? false;

  const contentLengthRaw = req.headers['content-length'];
  if (typeof contentLengthRaw === 'string' && /^\d+$/.test(contentLengthRaw.trim())) {
    const declaredLength = Number(contentLengthRaw.trim());
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return Promise.reject(
        new HttpRequestError(
          413,
          'PAYLOAD_TOO_LARGE',
          'Request body exceeds maximum allowed size.',
          {
            extraHeaders: { Connection: 'close' },
          },
        ),
      );
    }
  }

  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        req.pause();
        fail(
          new HttpRequestError(
            413,
            'PAYLOAD_TOO_LARGE',
            'Request body exceeds maximum allowed size.',
            { extraHeaders: { Connection: 'close' } },
          ),
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();

      const raw = totalBytes === 0 ? '' : Buffer.concat(chunks, totalBytes).toString('utf8');
      if (raw.trim().length === 0) {
        if (allowEmpty) {
          resolve(undefined as T);
          return;
        }
        reject(new HttpRequestError(400, 'INVALID_JSON', 'Request body must be valid JSON.'));
        return;
      }

      try {
        resolve(JSON.parse(raw) as T);
      } catch (err) {
        reject(
          new HttpRequestError(400, 'INVALID_JSON', 'Request body must be valid JSON.', {
            cause: err,
          }),
        );
      }
    };

    const onError = (err: Error) => {
      fail(
        new HttpRequestError(400, 'REQUEST_READ_ERROR', 'Failed to read request body.', {
          cause: err,
        }),
      );
    };

    const onAborted = () => {
      fail(new HttpRequestError(400, 'REQUEST_ABORTED', 'Request stream was aborted.'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

/**
 * Writes a raw HTTP/1.1 JSON error response directly to an upgrade `Duplex` socket and closes it
 * cleanly so WebSocket clients receive exact HTTP status codes (`400`/`401`/`403`/`404`/`405`/`503`).
 */
export function rejectUpgradeHttp(
  socket: Duplex,
  statusCode: number,
  code: string,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (socket.destroyed || !socket.writable) {
    return;
  }

  const body = JSON.stringify(
    ApiErrorResponseSchema.parse({
      code,
      message,
      error: code,
    }),
  );
  const bodyLength = Buffer.byteLength(body, 'utf8');
  const statusText = STATUS_CODES[statusCode] ?? 'Error';

  const lines = [
    `HTTP/1.1 ${statusCode} ${statusText}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${bodyLength}`,
    'Cache-Control: no-store',
    'X-Content-Type-Options: nosniff',
    'Connection: close',
  ];

  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (!/[\r\n]/.test(key) && !/[\r\n]/.test(value)) {
        lines.push(`${key}: ${value}`);
      }
    }
  }

  lines.push('', body);
  try {
    socket.end(lines.join('\r\n'));
  } catch {
    try {
      socket.destroy();
    } catch {
      // Ignore socket teardown errors.
    }
  }
}
