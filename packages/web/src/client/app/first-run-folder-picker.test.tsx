import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { DoctorReport, Workspace } from '@agent-delegate/contracts';
import { FirstRunView } from './FirstRunView.js';
import { ApiClient } from '../shared/api/api-client.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from '../shared/state/app-store.js';
import { useInboxStore } from './inbox/inbox-store.js';

(globalThis as unknown as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

interface DomTestContext {
  readonly window: Window;
  readonly container: HTMLElement;
  readonly render: (el: ReactElement) => Promise<void>;
  readonly click: (el: Element) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

async function createDomTestContext(): Promise<DomTestContext> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLFormElement',
    'Element',
    'Node',
    'localStorage',
    'sessionStorage',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'PointerEvent',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  }

  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLFormElement: win.HTMLFormElement,
    Element: win.Element,
    Node: win.Node,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: (win as unknown as Record<string, unknown>)['PointerEvent'] ?? win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
  };

  for (const k of keys) {
    Object.defineProperty(globalThis, k, { value: values[k], configurable: true, writable: true });
  }

  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    window: win,
    container,
    async render(el: ReactElement): Promise<void> {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el: Element): Promise<void> {
      await act(async () => {
        (el as unknown as { dispatchEvent(ev: unknown): boolean }).dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        await flushMicrotasks(12);
      });
    },
    async cleanup(): Promise<void> {
      await act(async () => {
        root.unmount();
        await flushMicrotasks(4);
      });
      await win.close();
      for (const k of keys) {
        const d = prev.get(k);
        if (d !== undefined) {
          Object.defineProperty(globalThis, k, d);
        } else {
          Reflect.deleteProperty(globalThis, k);
        }
      }
    },
  };
}

function makeImportedWorkspace(repoPath: string): Workspace {
  return {
    id: 'ws_o5_imported',
    name: 'o5-demo-repo',
    kind: 'git',
    repoPath,
    defaultBranch: 'main',
    defaultTrustMode: 'sandbox_smart',
    worktreeInitHook: null,
    worktreeInclude: [],
    memoryPath: '/state/memories/workspaces/ws_o5_imported.md',
    linkedRepoDocPaths: [],
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
  };
}

const emptyDoctorReport: DoctorReport = {
  ok: true,
  scannedAt: '2026-12-16T00:00:00.000Z',
  host: {
    platform: 'win32',
    arch: 'x64',
    release: '10.0.22631',
    nodeVersion: 'v22.23.5',
    isWsl: false,
  },
  supervisorBackend: 'process_group',
  sqliteWal: true,
  stateDir: '/state',
  git: {
    installed: true,
    executablePath: 'git',
    version: '2.47.0',
  },
  adapters: [],
  readyAdapterCount: 0,
  totalAdapterCount: 0,
};

function setupMockApi(): {
  readonly importRequests: Array<Record<string, unknown>>;
} {
  const importRequests: Array<Record<string, unknown>> = [];
  const api = new ApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    getToken: () => 'tok_o5',
    fetchImpl: async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/workspaces')) {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const parsed = JSON.parse(rawBody) as Record<string, unknown>;
        importRequests.push(parsed);
        const importedPath =
          typeof parsed['path'] === 'string' ? parsed['path'] : 'D:\\project\\o5-demo-repo';
        return makeJsonResponse(201, { workspace: makeImportedWorkspace(importedPath) });
      }
      if (method === 'POST' && url.endsWith('/api/doctor/scan')) {
        return makeJsonResponse(200, emptyDoctorReport);
      }
      return makeJsonResponse(200, {});
    },
  });
  setSharedApiClient(api);
  useAppStore.getState().reset();
  useInboxStore.getState().reset();
  useAppStore.setState({
    token: 'tok_o5',
    authStatus: 'authenticated',
    workspaces: [],
    selectedWorkspaceId: null,
    rosterAgents: [],
    doctorReport: null,
    notifications: [],
    activeView: 'workspaces',
  });
  return { importRequests };
}

describe('Track 5 O5 · FirstRunView native folder picker cancel & fallback behavior', () => {
  let activeDom: DomTestContext | null = null;

  afterEach(async () => {
    getSharedWsClient().close();
    if (activeDom !== null) {
      await activeDom.cleanup();
      activeDom = null;
    }
    useAppStore.getState().reset();
    useInboxStore.getState().reset();
  });

  it('Tauri 环境中取消原生文件夹选择器（返回 null）时静默 no-op，不误显降级提示、不展开粘贴输入、不触发导入', async () => {
    const dom = await createDomTestContext();
    activeDom = dom;
    const { importRequests } = setupMockApi();

    const invoked: string[] = [];
    (dom.window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {
      invoke: async (cmd: string) => {
        invoked.push(cmd);
        if (cmd === 'pick_local_folder') {
          return null;
        }
        return null;
      },
    };

    await dom.render(createElement(FirstRunView));

    const pickBtn = dom.container.querySelector('#btn-firstrun-pick');
    assert.ok(pickBtn, 'expected #btn-firstrun-pick button');
    await dom.click(pickBtn);

    assert.deepEqual(invoked, ['pick_local_folder']);
    assert.equal(
      dom.container.querySelector('[data-act="firstrun-pick-note"]')?.textContent?.trim() ?? null,
      null,
      'cancelling native folder dialog in Tauri must not show a fallback note',
    );
    assert.equal(
      (dom.container.textContent ?? '').includes('当前环境无法打开系统文件夹选择器'),
      false,
      'must not display browser fallback copy after user cancels native dialog',
    );
    assert.equal(
      Boolean(dom.container.querySelector('#firstrun-paste-form')),
      false,
      'must not auto-expand paste path form after user cancels native dialog',
    );
    assert.equal(
      Boolean(dom.container.querySelector('#firstrun-path')),
      false,
      'paste path input must remain closed',
    );
    assert.equal(
      importRequests.length,
      0,
      'cancelling folder picker must not trigger workspace import',
    );

    // Manual "或粘贴路径" button still opens paste input normally
    const pasteBtn = dom.container.querySelector('#btn-firstrun-paste');
    assert.ok(pasteBtn, 'expected manual #btn-firstrun-paste button');
    await dom.click(pasteBtn);
    assert.equal(
      Boolean(dom.container.querySelector('#firstrun-paste-form')),
      true,
      'manual paste button should still open paste form',
    );
  });

  it('Tauri 环境中选中有效目录路径时照常触发导入并进入 found 阶段（防回归）', async () => {
    const dom = await createDomTestContext();
    activeDom = dom;
    const { importRequests } = setupMockApi();

    const pickedPath = 'D:\\project\\o5-demo-repo';
    const invoked: string[] = [];
    (dom.window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {
      invoke: async (cmd: string) => {
        invoked.push(cmd);
        if (cmd === 'pick_local_folder') {
          return pickedPath;
        }
        return null;
      },
    };

    await dom.render(createElement(FirstRunView));

    const pickBtn = dom.container.querySelector('#btn-firstrun-pick');
    assert.ok(pickBtn, 'expected #btn-firstrun-pick button');
    await dom.click(pickBtn);

    assert.deepEqual(invoked, ['pick_local_folder']);
    assert.equal(importRequests.length, 1, 'should call workspace import once');
    assert.deepEqual(importRequests[0], { path: pickedPath });
    assert.equal(
      Boolean(dom.container.querySelector('#firstrun-found')),
      true,
      'should transition to found stage after import',
    );
    assert.equal(
      dom.container.querySelector('[data-act="firstrun-pick-note"]')?.textContent?.trim() ?? null,
      null,
    );
    assert.equal(Boolean(dom.container.querySelector('#firstrun-paste-form')), false);
  });

  it('非 Tauri 浏览器环境（无 __TAURI_INTERNALS__）保留诚实降级提示并自动展开粘贴路径输入', async () => {
    const dom = await createDomTestContext();
    activeDom = dom;
    const { importRequests } = setupMockApi();

    assert.equal(
      (dom.window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'],
      undefined,
      'browser test environment should not define __TAURI_INTERNALS__',
    );

    await dom.render(createElement(FirstRunView));

    const pickBtn = dom.container.querySelector('#btn-firstrun-pick');
    assert.ok(pickBtn, 'expected #btn-firstrun-pick button');
    await dom.click(pickBtn);

    const note = dom.container.querySelector('[data-act="firstrun-pick-note"]');
    assert.ok(note, 'browser environment must display honest fallback note');
    assert.equal(note.textContent?.trim(), '当前环境无法打开系统文件夹选择器，请粘贴项目路径。');
    assert.equal(
      Boolean(dom.container.querySelector('#firstrun-paste-form')),
      true,
      'browser fallback must expand paste form',
    );
    assert.equal(
      Boolean(dom.container.querySelector('#firstrun-path')),
      true,
      'browser fallback must render paste input',
    );
    assert.equal(
      importRequests.length,
      0,
      'browser fallback must not trigger import automatically',
    );
  });

  it('Tauri 环境中 pickLocalFolder 抛错时安全 catch，无未处理 rejection，给出不误导提示，再次取消时清空旧错误提示', async () => {
    const dom = await createDomTestContext();
    activeDom = dom;
    const { importRequests } = setupMockApi();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    let mode: 'error' | 'string' | 'cancel' = 'error';
    (dom.window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {
      invoke: async (cmd: string) => {
        if (cmd === 'pick_local_folder') {
          if (mode === 'error') {
            throw new Error('dialog backend busy');
          }
          if (mode === 'string') {
            throw 'IPC_TIMEOUT';
          }
          return null;
        }
        return null;
      },
    };

    try {
      await dom.render(createElement(FirstRunView));

      const pickBtn = dom.container.querySelector('#btn-firstrun-pick');
      assert.ok(pickBtn, 'expected #btn-firstrun-pick button');

      // 1) Error rejection
      await dom.click(pickBtn);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        unhandled.length,
        0,
        'Error rejection from pickLocalFolder must not become unhandledRejection',
      );
      const noteAfterErr = dom.container.querySelector('[data-act="firstrun-pick-note"]');
      assert.ok(noteAfterErr, 'expected failure note when pickLocalFolder rejects');
      assert.match(noteAfterErr.textContent ?? '', /打开系统文件夹选择器失败/);
      assert.match(noteAfterErr.textContent ?? '', /dialog backend busy/);
      assert.equal(
        (noteAfterErr.textContent ?? '').includes('当前环境无法打开系统文件夹选择器'),
        false,
        'error note must not mislead user into thinking environment lacks a picker',
      );
      assert.equal(Boolean(dom.container.querySelector('#firstrun-paste-form')), false);
      assert.equal(importRequests.length, 0);

      // 2) Tauri Rust Result<_, String> string rejection
      mode = 'string';
      await dom.click(pickBtn);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        unhandled.length,
        0,
        'String rejection from pickLocalFolder must not become unhandledRejection',
      );
      const noteAfterStr = dom.container.querySelector('[data-act="firstrun-pick-note"]');
      assert.ok(noteAfterStr, 'expected failure note on string rejection');
      assert.match(noteAfterStr.textContent ?? '', /打开系统文件夹选择器失败/);
      assert.match(noteAfterStr.textContent ?? '', /IPC_TIMEOUT/);
      assert.equal(
        (noteAfterStr.textContent ?? '').includes('当前环境无法打开系统文件夹选择器'),
        false,
      );

      // 3) Subsequent cancel clears stale error note silently
      mode = 'cancel';
      await dom.click(pickBtn);
      assert.equal(
        dom.container.querySelector('[data-act="firstrun-pick-note"]')?.textContent?.trim() ?? null,
        null,
        'subsequent cancel should clear previous error note',
      );
      assert.equal(Boolean(dom.container.querySelector('#firstrun-paste-form')), false);
      assert.equal(importRequests.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
