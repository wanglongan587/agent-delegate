import http from 'node:http';
import {
  type DaemonInfo,
  type HealthResponse,
  HealthResponseSchema,
} from '@agent-delegate/contracts';
import { formatHostHeader } from '../security/loopback.js';

export const DEFAULT_HTTP_TIMEOUT_MS = 5000;
export const MAX_CLIENT_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB

export type DaemonHttpErrorKind =
  'network' | 'timeout' | 'http_status' | 'invalid_json' | 'response_too_large';

export class DaemonHttpError extends Error {
  readonly kind: DaemonHttpErrorKind;
  readonly statusCode?: number;
  readonly errnoCode?: string;
  readonly apiCode?: string;

  constructor(
    kind: DaemonHttpErrorKind,
    message: string,
    options?: {
      readonly statusCode?: number;
      readonly errnoCode?: string;
      readonly apiCode?: string;
      readonly cause?: unknown;
    },
  ) {
    super(message, { cause: options?.cause });
    this.name = 'DaemonHttpError';
    this.kind = kind;
    this.statusCode = options?.statusCode;
    this.errnoCode = options?.errnoCode;
    this.apiCode = options?.apiCode;
  }
}

export interface DaemonJsonRequestOptions {
  readonly host: string;
  readonly port: number;
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly daemonToken: string;
  readonly body?: unknown;
  readonly timeoutMs?: number;
}

export interface DaemonJsonResponse<T = unknown> {
  readonly statusCode: number;
  readonly body: T;
}

export type HealthProbeResult =
  | { readonly ok: true; readonly health: HealthResponse }
  | {
      readonly ok: false;
      readonly kind: DaemonHttpErrorKind | 'invalid_schema';
      readonly statusCode?: number;
      readonly errnoCode?: string;
      readonly message: string;
    };

function unbracketHost(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) {
    return host.slice(1, -1);
  }
  return host;
}

/**
 * Thin zero-`node:sqlite` loopback HTTP client (`agent: false`, `Connection: close`, no `Origin`,
 * strict `Host` + `Authorization: Bearer <daemonToken>`).
 */
export function requestDaemonJson<T = unknown>(
  options: DaemonJsonRequestOptions,
): Promise<DaemonJsonResponse<T>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const serializedBody = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const bodyBuffer = serializedBody !== undefined ? Buffer.from(serializedBody, 'utf8') : undefined;

  const headers: Record<string, string | number> = {
    Host: formatHostHeader(options.host, options.port),
    Authorization: `Bearer ${options.daemonToken}`,
    Accept: 'application/json',
    Connection: 'close',
  };

  if (bodyBuffer !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    headers['Content-Length'] = bodyBuffer.byteLength;
  }

  return new Promise<DaemonJsonResponse<T>>((resolve, reject) => {
    let settled = false;

    const finishResolve = (result: DaemonJsonResponse<T>) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    const finishReject = (err: DaemonHttpError) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    };

    const req = http.request(
      {
        hostname: unbracketHost(options.host),
        port: options.port,
        path: options.path,
        method: options.method,
        agent: false,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          if (settled) {
            return;
          }
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_CLIENT_RESPONSE_BYTES) {
            req.destroy();
            finishReject(
              new DaemonHttpError(
                'response_too_large',
                'Daemon HTTP response exceeded maximum allowed size.',
              ),
            );
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) {
            return;
          }
          const statusCode = res.statusCode ?? 0;
          const rawText =
            totalBytes === 0 ? '' : Buffer.concat(chunks, totalBytes).toString('utf8');

          let parsedBody: unknown;
          if (rawText.trim().length === 0) {
            parsedBody = null;
          } else {
            try {
              parsedBody = JSON.parse(rawText);
            } catch (err) {
              if (statusCode >= 200 && statusCode < 300) {
                finishReject(
                  new DaemonHttpError(
                    'invalid_json',
                    `Daemon returned invalid JSON (HTTP ${statusCode}).`,
                    {
                      statusCode,
                      cause: err,
                    },
                  ),
                );
                return;
              }
              parsedBody = { message: rawText.slice(0, 256) };
            }
          }

          if (statusCode < 200 || statusCode >= 300) {
            const errObj =
              parsedBody !== null && typeof parsedBody === 'object'
                ? (parsedBody as Record<string, unknown>)
                : null;
            const apiCode = typeof errObj?.['code'] === 'string' ? errObj['code'] : undefined;
            const apiMessage =
              typeof errObj?.['message'] === 'string'
                ? errObj['message']
                : `Daemon returned HTTP ${statusCode}.`;
            finishReject(
              new DaemonHttpError('http_status', `HTTP ${statusCode}: ${apiMessage}`, {
                statusCode,
                apiCode,
              }),
            );
            return;
          }

          finishResolve({ statusCode, body: parsedBody as T });
        });

        res.on('error', (err: NodeJS.ErrnoException) => {
          finishReject(
            new DaemonHttpError('network', `Failed reading daemon response: ${err.message}`, {
              errnoCode: err.code,
              cause: err,
            }),
          );
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finishReject(
        new DaemonHttpError('timeout', `Daemon request timed out after ${timeoutMs}ms.`),
      );
    });

    req.on('error', (err: NodeJS.ErrnoException) => {
      finishReject(
        new DaemonHttpError('network', `Failed connecting to daemon: ${err.message}`, {
          errnoCode: err.code,
          cause: err,
        }),
      );
    });

    if (bodyBuffer !== undefined) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

/**
 * Probes `GET /api/health` and validates the payload strictly against `HealthResponseSchema`.
 */
export async function probeDaemonHealth(
  info: Pick<DaemonInfo, 'host' | 'port'>,
  daemonToken: string,
  timeoutMs = 2000,
): Promise<HealthProbeResult> {
  try {
    const response = await requestDaemonJson<unknown>({
      host: info.host,
      port: info.port,
      method: 'GET',
      path: '/api/health',
      daemonToken,
      timeoutMs,
    });
    const parsed = HealthResponseSchema.safeParse(response.body);
    if (!parsed.success) {
      return {
        ok: false,
        kind: 'invalid_schema',
        statusCode: response.statusCode,
        message: 'Daemon /api/health response did not match HealthResponseSchema.',
      };
    }
    return { ok: true, health: parsed.data };
  } catch (err) {
    if (err instanceof DaemonHttpError) {
      return {
        ok: false,
        kind: err.kind,
        statusCode: err.statusCode,
        errnoCode: err.errnoCode,
        message: err.message,
      };
    }
    return {
      ok: false,
      kind: 'network',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
