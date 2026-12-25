import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocket } from 'ws';
import { type EventEnvelope, WsServerFrameSchema } from '@agent-delegate/contracts';
import type { RunningDaemonHandle } from '../cli/daemon-serve-runtime.js';
import {
  apiHeaders,
  cleanupDir,
  FAKE_BINS,
  type IsolatedEnv,
  isTerminal,
  listEvents,
  makeIsolatedEnv,
  type RawHttpResponse,
  startM5Daemon,
  waitForRunStatus,
} from './m5-test-fixture.js';

export {
  apiHeaders,
  cleanupDir,
  FAKE_BINS,
  type IsolatedEnv,
  isTerminal,
  listEvents,
  makeIsolatedEnv,
  type RawHttpResponse,
  startM5Daemon,
  waitForRunStatus,
};

export type M3HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface M3RawHttpRequestOptions {
  readonly method: M3HttpMethod;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
}

export function rawM3HttpRequest(
  handle: RunningDaemonHandle,
  options: M3RawHttpRequestOptions,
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

export async function m3Api<T = unknown>(
  handle: RunningDaemonHandle,
  method: M3HttpMethod,
  apiPath: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await rawM3HttpRequest(handle, {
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

export function createTempGitRepo(parentDir: string, name: string, branch = 'main'): string {
  const repoDir = path.join(parentDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', branch], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}
