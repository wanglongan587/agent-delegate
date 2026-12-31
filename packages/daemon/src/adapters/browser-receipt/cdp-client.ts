import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { buildScrubbedEnv } from '../../config/env-sanitizer.js';
import { stopProcessGroupTree } from '../../config/process-tree-stopper.js';

export interface BrowserCaptureRequest {
  readonly executablePath: string;
  readonly targetUrl: string;
  readonly timeoutMs: number;
}
export interface BrowserCaptureResult {
  readonly pngBuffer: Buffer | null;
  readonly consoleErrorCount: number;
  readonly pageErrorCount: number;
  readonly httpErrorCount: number;
  readonly navigationError: string | null;
  readonly screenshotError: string | null;
}

const CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  win32: [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ],
};

export function resolveHostBrowserExecutable(
  explicitPath?: string | null,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const trimmed = explicitPath?.trim() ?? '';
  if (trimmed) return fs.existsSync(trimmed) ? trimmed : null;
  return (CANDIDATES[platform] ?? CANDIDATES['linux']!).find((c) => fs.existsSync(c)) ?? null;
}

// Keep timeout timer ref'd until promise settles (LESSONS.md Rule #1).
async function withRefdTimeout<T>(promise: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(msg)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function waitForDevToolsWsUrl(child: ChildProcess, timeoutMs: number): Promise<string> {
  return withRefdTimeout(
    new Promise<string>((resolve, reject) => {
      let buf = '';
      const cleanup = () => {
        child.stderr?.off('data', onData);
        child.off('error', onErr);
        child.off('exit', onExit);
      };
      const onData = (chunk: Buffer) => {
        buf = (buf + chunk.toString('utf8')).slice(-16384);
        const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/.exec(buf);
        if (m?.[1]) {
          cleanup();
          resolve(m[1]);
        }
      };
      const onErr = (err: Error) => (cleanup(), reject(err));
      const onExit = (code: number | null, sig: NodeJS.Signals | null) => (
        cleanup(),
        reject(new Error(`Browser exited early (code=${String(code)}, signal=${String(sig)}).`))
      );
      child.stderr?.on('data', onData);
      child.once('error', onErr);
      child.once('exit', onExit);
    }),
    timeoutMs,
    `Timed out after ${timeoutMs}ms waiting for DevTools endpoint.`,
  );
}

function createCdpConnection(wsUrl: string, timeoutMs: number) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  const handlers = new Set<(method: string, params: Record<string, unknown>) => void>();
  const rejectAll = (reason: Error) => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(reason);
    }
  };
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString('utf8')) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message ?? 'CDP error.'));
        else entry.resolve(msg.result ?? {});
      } else if (typeof msg.method === 'string') {
        for (const h of handlers) h(msg.method, msg.params ?? {});
      }
    } catch {
      /* ignore malformed frame */
    }
  });
  ws.on('close', () => rejectAll(new Error('CDP WebSocket closed.')));
  ws.on('error', rejectAll);
  const ready = withRefdTimeout(
    new Promise<void>((res, rej) => {
      ws.once('open', () => res());
      ws.once('error', rej);
    }),
    timeoutMs,
    `CDP connect timed out after ${timeoutMs}ms.`,
  );
  const send = (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    ms = timeoutMs,
  ) =>
    withRefdTimeout(
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(
          JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }),
          (err) => {
            if (err && pending.delete(id)) reject(err);
          },
        );
      }),
      ms,
      `CDP "${method}" timed out after ${ms}ms.`,
    );
  return {
    ready,
    send,
    onEvent: (fn: (m: string, p: Record<string, unknown>) => void) => (
      handlers.add(fn),
      () => handlers.delete(fn)
    ),
    close: () => {
      rejectAll(new Error('CDP closed.'));
      try {
        ws.close();
      } catch {
        /* best effort */
      }
    },
  };
}

export async function capturePageViaCdp(req: BrowserCaptureRequest): Promise<BrowserCaptureResult> {
  const deadline = Date.now() + req.timeoutMs;
  const rem = () => Math.max(250, deadline - Date.now());
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-browser-receipt-'));
  let child: ChildProcess | null = null;
  let childClosed: Promise<void> = Promise.resolve();
  let cdp: ReturnType<typeof createCdpConnection> | null = null;
  try {
    child = spawn(
      req.executablePath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-sync',
        '--disable-background-networking',
        '--disable-dev-shm-usage',
        '--disable-background-timer-throttling',
        '--window-size=1280,720',
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: buildScrubbedEnv(),
      },
    );
    childClosed = new Promise<void>((r) => child!.once('close', () => r()));
    cdp = createCdpConnection(await waitForDevToolsWsUrl(child, rem()), rem());
    await cdp.ready;
    const call = (m: string, p: Record<string, unknown> = {}, sid?: string) =>
      cdp!.send(m, p, sid, rem());
    const targetId = String(
      (await call('Target.createTarget', { url: 'about:blank' }))['targetId'] ?? '',
    );
    if (!targetId) throw new Error('CDP Target.createTarget missing targetId.');
    const sessionId = String(
      (await call('Target.attachToTarget', { targetId, flatten: true }))['sessionId'] ?? '',
    );
    if (!sessionId) throw new Error('CDP Target.attachToTarget missing sessionId.');
    let [consoleErrorCount, pageErrorCount, httpErrorCount] = [0, 0, 0];
    let navigationError: string | null = null;
    let resLoad!: () => void;
    let rejLoad!: (e: Error) => void;
    const loadPromise = new Promise<void>((res, rej) => ((resLoad = res), (rejLoad = rej)));
    const off = cdp.onEvent((m, p) => {
      if (m === 'Runtime.consoleAPICalled' && p['type'] === 'error') consoleErrorCount += 1;
      else if (
        m === 'Log.entryAdded' &&
        (p['entry'] as { level?: string; source?: string } | undefined)?.level === 'error' &&
        (p['entry'] as { source?: string }).source !== 'network'
      )
        consoleErrorCount += 1;
      else if (m === 'Runtime.exceptionThrown') pageErrorCount += 1;
      else if (
        m === 'Network.responseReceived' &&
        Number((p['response'] as { status?: number } | undefined)?.status) >= 400
      )
        httpErrorCount += 1;
      else if (m === 'Page.loadEventFired') resLoad();
      else if (m === 'Inspector.targetCrashed') rejLoad(new Error('Renderer target crashed.'));
    });
    try {
      for (const dom of ['Page.enable', 'Runtime.enable', 'Log.enable', 'Network.enable'])
        await call(dom, {}, sessionId);
      await call(
        'Emulation.setDeviceMetricsOverride',
        { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false },
        sessionId,
      );
      const nav = await call('Page.navigate', { url: req.targetUrl }, sessionId);
      if (typeof nav['errorText'] === 'string' && nav['errorText'])
        navigationError = nav['errorText'];
      else {
        await withRefdTimeout(loadPromise, rem(), `Page load timed out after ${req.timeoutMs}ms.`);
        await new Promise<void>((r) => setTimeout(r, Math.min(100, rem())));
      }
      let [pngBuffer, screenshotError]: [Buffer | null, string | null] = [null, null];
      if (!navigationError) {
        try {
          const shot = await cdp.send(
            'Page.captureScreenshot',
            { format: 'png' },
            sessionId,
            rem(),
          );
          if (typeof shot['data'] === 'string' && shot['data'])
            pngBuffer = Buffer.from(shot['data'], 'base64');
          else screenshotError = 'CDP returned empty screenshot data.';
        } catch (err) {
          screenshotError = err instanceof Error ? err.message : String(err);
        }
      }
      return {
        pngBuffer,
        consoleErrorCount,
        pageErrorCount,
        httpErrorCount,
        navigationError,
        screenshotError,
      };
    } finally {
      off();
    }
  } finally {
    cdp?.close();
    if (child && typeof child.pid === 'number' && child.exitCode === null)
      await stopProcessGroupTree(
        child.pid,
        process.platform !== 'win32' ? child.pid : null,
        1500,
        childClosed,
      );
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
