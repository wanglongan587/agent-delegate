import assert from 'node:assert/strict';
import http from 'node:http';
import {
  type DriverRunDetailResponse,
  DriverRunDetailResponseSchema,
  encodeHunkId,
  type EventEnvelope,
  EventEnvelopeSchema,
  parsePlanDiffToScopedDiff,
  PlanDiffResponseSchema,
  PlanReviewStateResponseSchema,
  WsServerFrameSchema,
} from '@agent-delegate/contracts';
import { WebSocket } from 'ws';

export interface DaemonHandleLike {
  readonly daemonToken: string;
  readonly address: {
    readonly host: string;
    readonly port: number;
    readonly baseUrl?: string;
  };
}

export type M3HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RawHttpRequestOptions {
  readonly method: M3HttpMethod;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
}

export type M3RawHttpRequestOptions = RawHttpRequestOptions;

export interface RawHttpResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly text: string;
}

export function apiHeaders(handle: DaemonHandleLike): Record<string, string> {
  return { Authorization: `Bearer ${handle.daemonToken}` };
}

export function rawHttpRequest(
  handle: DaemonHandleLike,
  options: RawHttpRequestOptions,
): Promise<RawHttpResponse> {
  const bodyBuffer = options.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined;
  const headers: Record<string, string | number> = { Connection: 'close', ...options.headers };
  if (bodyBuffer !== undefined) {
    headers['Content-Length'] = bodyBuffer.byteLength;
  }
  return new Promise<RawHttpResponse>((resolve, reject) => {
    const req = http.request(
      {
        hostname: handle.address.host,
        port: handle.address.port,
        path: options.path,
        method: options.method,
        agent: false,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.setTimeout(options.timeoutMs ?? 30_000, () => {
      req.destroy(new Error(`raw ${options.method} ${options.path} timed out`));
    });
    req.on('error', reject);
    if (bodyBuffer !== undefined) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

export const rawM3HttpRequest = rawHttpRequest;

export async function api<T = unknown>(
  handle: DaemonHandleLike,
  method: 'GET' | 'POST',
  apiPath: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  return m3Api<T>(handle, method, apiPath, body);
}

export async function m3Api<T = unknown>(
  handle: DaemonHandleLike,
  method: M3HttpMethod,
  apiPath: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await rawHttpRequest(handle, {
    method,
    path: apiPath,
    headers: {
      ...apiHeaders(handle),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  assert.ok(res.text.trim().length > 0, `${method} ${apiPath} returned an empty body`);
  return { status: res.status, body: JSON.parse(res.text) as T };
}

export async function preparePlanMergeGateHttp(
  handle: DaemonHandleLike,
  planId: string,
  workspaceId = 'ws',
) {
  const diffRes = await m3Api(handle, 'GET', `/api/plans/${planId}/diff`);
  const diff = PlanDiffResponseSchema.parse(diffRes.body);
  for (const f of parsePlanDiffToScopedDiff(workspaceId, 'git', 'all_plan', diff).files) {
    for (const h of f.hunks) {
      await m3Api(
        handle,
        'POST',
        `/api/plans/${planId}/hunks/${encodeHunkId(h.hunkKey)}/decision`,
        {
          decision: 'accepted',
        },
      );
    }
  }
  const rev = PlanReviewStateResponseSchema.parse(
    (await m3Api(handle, 'GET', `/api/plans/${planId}/review`)).body,
  );
  return {
    expectedIntegrationHeadSha: rev.mergeReadiness?.integrationHeadSha ?? '',
    expectedTargetHeadSha: rev.mergeReadiness?.targetHeadSha ?? '',
    highRiskFuse: rev.highRiskFuse ?? null,
  };
}

export async function getRun(
  handle: DaemonHandleLike,
  runId: string,
): Promise<DriverRunDetailResponse> {
  const res = await api<unknown>(handle, 'GET', `/api/driver-runs/${encodeURIComponent(runId)}`);
  assert.equal(res.status, 200, `GET run ${runId} -> ${res.status}`);
  return DriverRunDetailResponseSchema.parse(res.body);
}

export async function waitForRunStatus(
  handle: DaemonHandleLike,
  runId: string,
  predicate: (status: DriverRunDetailResponse['status']) => boolean,
  timeoutMs = 30_000,
): Promise<DriverRunDetailResponse> {
  const deadline = Date.now() + timeoutMs;
  let last: DriverRunDetailResponse | null = null;
  while (Date.now() < deadline) {
    last = await getRun(handle, runId);
    if (predicate(last.status)) {
      return last;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(
    `run ${runId} never satisfied status predicate within ${timeoutMs}ms (last=${last?.status})`,
  );
}

export const isTerminal = (s: DriverRunDetailResponse['status']): boolean =>
  s === 'completed' || s === 'failed' || s === 'aborted' || s === 'timed_out' || s === 'stopped';

export async function listEvents(handle: DaemonHandleLike): Promise<EventEnvelope[]> {
  const res = await api<{ events: unknown[] }>(handle, 'GET', '/api/events?after_seq=0&limit=5000');
  assert.equal(res.status, 200);
  return res.body.events.map((e) => EventEnvelopeSchema.parse(e));
}

export async function waitForNewRunId(
  handle: DaemonHandleLike,
  exclude: readonly string[],
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = await listEvents(handle);
    const starts = events.filter(
      (e) =>
        e.event_type === 'run.starting' && e.run_id !== null && !exclude.includes(e.run_id ?? ''),
    );
    for (let i = starts.length - 1; i >= 0; i -= 1) {
      const runId = starts[i]?.run_id;
      if (runId === undefined || runId === null) {
        continue;
      }
      const detail = await getRun(handle, runId);
      if (!isTerminal(detail.status)) {
        return runId;
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no new non-terminal run.starting event within ${timeoutMs}ms`);
}

export async function collectWsFrames(
  baseUrl: string,
  token: string,
  stop: Promise<void>,
): Promise<EventEnvelope[]> {
  const ws = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/ws?after_seq=0`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const frames: EventEnvelope[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const frame = WsServerFrameSchema.parse(JSON.parse(raw.toString('utf8')));
      if (frame.type === 'event') {
        frames.push(frame.event);
      }
    });
    ws.once('open', () => resolve());
  });
  await stop;
  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
    ws.close(1000, 'done');
    setTimeout(() => {
      if (ws.readyState !== ws.CLOSED) {
        ws.terminate();
      }
    }, 500).unref?.();
  });
  return frames;
}
