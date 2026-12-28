import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  Channel,
  Message,
  RosterAgent,
  ScopedDiffResponse,
  Skill,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { App } from './App.js';
import { RightWorkbench } from './RightWorkbench.js';
import { CenterEditorialStream } from '../features/thread-stream/index.js';
import { ApiClient } from '../shared/api/api-client.js';
import { getTauriDaemonConnection } from '../shared/api/desktop-bridge.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { usePlanStore } from '../features/plan-dag/model.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(ticks = 12): Promise<void> {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  });
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

class StubWebSocket {
  static readonly OPEN = 1;
  readyState = StubWebSocket.OPEN;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLDivElement;
  render(element: React.ReactElement): Promise<void>;
  click(el: Element): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/' });
  const keys = [
    'window',
    'document',
    'location',
    'history',
    'sessionStorage',
    'localStorage',
    'HTMLElement',
    'Element',
    'Node',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'WebSocket',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const nextValues: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    sessionStorage: win.sessionStorage,
    localStorage: win.localStorage,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLSelectElement: win.HTMLSelectElement,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (time: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
    WebSocket: StubWebSocket,
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: nextValues[key],
      configurable: true,
      writable: true,
    });
  }

  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    window: win,
    container,
    async render(element) {
      await act(async () => {
        root.render(element);
        await flushMicrotasks();
      });
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async setInputValue(el, value) {
      const proto =
        el instanceof win.HTMLTextAreaElement
          ? win.HTMLTextAreaElement.prototype
          : win.HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      await act(async () => {
        if (descriptor?.set !== undefined) {
          descriptor.set.call(el, value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
      });
      await flushMicrotasks();
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const d = prev.get(key);
        if (d !== undefined) {
          Object.defineProperty(globalThis, key, d);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

function resetStores(): void {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
}

const sampleWs: Workspace = {
  id: 'ws_m4_ch',
  name: 'Challenger Repo',
  kind: 'git',
  repoPath: '/repo/challenger',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/ws_m4_ch.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

const plannerAgent: RosterAgent = {
  id: 'ag_ch_orch',
  displayName: 'Lead Planner',
  avatar: null,
  monogram: 'LP',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Orchestration',
  adapterId: 'claude-code',
  model: 'claude-sonnet-4-5',
  reasoningEffort: 'medium',
  personaPrompt: 'Plan cleanly.',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: null,
  isBuiltinPreset: true,
  enabled: true,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

function makeChannel(id: string, title: string): Channel {
  return {
    id,
    workspaceId: 'ws_m4_ch',
    type: 'planner',
    title,
    pinned: false,
    isolationMode: 'worktree',
    defaultRoleId: 'ag_ch_orch',
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    plannerAgentId: 'ag_ch_orch',
    activePlanId: null,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  };
}

afterEach(() => {
  resetStores();
});

describe('M4 Challenger Web Regression Probes', () => {
  it('AD-04 & AD-31 (R06): renders interrupted/failed liveStreamsByRunId card with errorMessage and Retry button after reconnect without locking composer', async () => {
    const retriedPrompts: string[] = [];
    const ch = makeChannel('ch_retry_stream', 'Retry Stream');
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_retry',
      fetchImpl: async (url, init) => {
        if (url.endsWith(`/api/channels/${ch.id}/messages`) && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body ?? '{}')) as { content: string };
          retriedPrompts.push(parsed.content);
          return makeJsonResponse(201, {
            message: {
              id: 2,
              channelId: ch.id,
              senderType: 'user',
              senderAgentId: null,
              content: parsed.content,
              metadata: {},
              createdAt: '2026-12-06T00:02:00.000Z',
            } satisfies Message,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_m4_ch',
      rosterAgents: [plannerAgent],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_m4_ch: [ch] },
      selectedChannelId: ch.id,
      messagesByChannel: {
        [ch.id]: [
          {
            id: 1,
            channelId: ch.id,
            senderType: 'user',
            senderAgentId: null,
            content: 'Re-run after daemon restart',
            metadata: {},
            createdAt: '2026-12-06T00:00:00.000Z',
          },
        ],
      },
      activeRunIdsByChannel: {},
      liveStreamsByRunId: {
        run_restarted_1: {
          runId: 'run_restarted_1',
          sessionId: 'sess_1',
          channelId: ch.id,
          workspaceId: 'ws_m4_ch',
          status: 'failed',
          text: '',
          thinking: '',
          toolCalls: [],
          inspectedFiles: [],
          usage: null,
          errorMessage: '后台引擎已重启，上一轮执行已中断。',
          failureReason: 'daemon_restarted',
          startedAt: '2026-12-06T00:00:01.000Z',
          finishedAt: '2026-12-06T00:00:05.000Z',
        },
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterEditorialStream));
      const text = dom.container.textContent ?? '';
      assert.match(text, /后台引擎已重启，上一轮执行已中断/);

      const retryBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '重试',
      ) as HTMLButtonElement | undefined;
      assert.ok(retryBtn, 'expected Retry button on failed stream card');
      assert.equal(retryBtn.disabled, false);

      await dom.click(retryBtn);
      assert.deepEqual(retriedPrompts, ['Re-run after daemon restart']);
    } finally {
      await dom.cleanup();
    }
  });

  it('AD-31 (A01): excludes disabled skills (enabled: false) from UnifiedComposer "/" autocomplete and mentionedSkillIds', async () => {
    const ch = makeChannel('ch_sk_filter', 'Skills Filter');
    const sentPayloads: Array<{ mentionedSkillIds?: readonly string[] }> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_sk',
      fetchImpl: async (url, init) => {
        if (url.endsWith(`/api/channels/${ch.id}/messages`) && init?.method === 'POST') {
          sentPayloads.push(
            JSON.parse(String(init.body ?? '{}')) as { mentionedSkillIds?: readonly string[] },
          );
          return makeJsonResponse(201, {
            message: {
              id: 1,
              channelId: ch.id,
              senderType: 'user',
              senderAgentId: null,
              content: 'ok',
              metadata: {},
              createdAt: '2026-12-06T00:00:00.000Z',
            } satisfies Message,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const enabledSkill: Skill = {
      id: 'sk_on',
      name: 'active-skill',
      description: 'Active skill',
      skillMdPath: '/skills/active/SKILL.md',
      source: 'user',
      originPath: null,
      hasTemplates: false,
      enabled: true,
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    };
    const disabledSkill: Skill = {
      ...enabledSkill,
      id: 'sk_off',
      name: 'disabled-skill',
      description: 'Disabled skill',
      enabled: false,
    };

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_m4_ch',
      rosterAgents: [plannerAgent],
      skills: [enabledSkill, disabledSkill],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_m4_ch: [ch] },
      selectedChannelId: ch.id,
      messagesByChannel: { [ch.id]: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterEditorialStream));
      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(textarea, '/disabled-skill');
      const popupText = dom.container.querySelector('.mention-popover')?.textContent ?? '';
      assert.equal(popupText.includes('disabled-skill'), false);

      const sendBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '发送',
      )!;
      await dom.click(sendBtn);
      assert.equal(sentPayloads.length, 1);
      assert.deepEqual(sentPayloads[0]?.mentionedSkillIds ?? [], []);
    } finally {
      await dom.cleanup();
    }
  });

  it('AD-18 & AD-22: isolates line-comment composerAnchors per channel so Channel A anchors never leak into Channel B sends', async () => {
    const chA = makeChannel('ch_anc_a', 'Channel A');
    const chB = makeChannel('ch_anc_b', 'Channel B');
    const sentToB: string[] = [];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_anc',
      fetchImpl: async (url, init) => {
        if (url.endsWith(`/api/channels/${chB.id}/messages`) && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body ?? '{}')) as { content: string };
          sentToB.push(parsed.content);
          return makeJsonResponse(201, {
            message: {
              id: 1,
              channelId: chB.id,
              senderType: 'user',
              senderAgentId: null,
              content: parsed.content,
              metadata: {},
              createdAt: '2026-12-06T00:00:00.000Z',
            } satisfies Message,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_m4_ch',
      rosterAgents: [plannerAgent],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_m4_ch: [chA, chB] },
      selectedChannelId: chB.id,
      draftByChannelId: {
        [chA.id]: '[批注 src/auth.ts:L11] Channel A comment',
        [chB.id]: 'Clean prompt for B',
      },
      messagesByChannel: { [chA.id]: [], [chB.id]: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterEditorialStream));
      const sendBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '发送',
      )!;
      await dom.click(sendBtn);
      assert.equal(sentToB.length, 1);
      assert.equal(sentToB[0], 'Clean prompt for B');
    } finally {
      await dom.cleanup();
    }
  });

  it('AD-28 (W03): deleteChannel sibling fallback hydrates unread sibling channel messages', async () => {
    const ch1 = makeChannel('ch_w03_1', 'First');
    const ch2 = makeChannel('ch_w03_2', 'Second');
    let fetchedSibling = false;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_w03',
      fetchImpl: async (url, init) => {
        if (url.endsWith(`/api/channels/${ch1.id}`) && init?.method === 'DELETE') {
          return makeJsonResponse(200, { deleted: true });
        }
        if (url.endsWith(`/api/channels/${ch2.id}`)) {
          return makeJsonResponse(200, { channel: ch2, members: [], sessions: [] });
        }
        if (url.includes(`/api/channels/${ch2.id}/messages`)) {
          fetchedSibling = true;
          return makeJsonResponse(200, {
            messages: [
              {
                id: 10,
                channelId: ch2.id,
                senderType: 'user',
                senderAgentId: null,
                content: 'Persisted sibling message',
                metadata: {},
                createdAt: '2026-12-06T00:00:00.000Z',
              } satisfies Message,
            ],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useChatStore.setState({
      channelsByWorkspace: { ws_m4_ch: [ch1, ch2] },
      selectedChannelId: ch1.id,
      messagesByChannel: { [ch1.id]: [] },
    });

    await useChatStore.getState().deleteChannel(ch1.id);
    assert.equal(useChatStore.getState().selectedChannelId, ch2.id);
    assert.equal(fetchedSibling, true);
    assert.equal(useChatStore.getState().messagesByChannel[ch2.id]?.length, 1);
  });

  it('AD-06 & AD-18: scrubs #token=&view=diff while authenticated, rejects whitespace Tauri tokens, and blocks Revert flip on 409 REVERT_CONFLICT', async () => {
    const dom = await createDomCtx();
    try {
      (dom.window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
        invoke: async () => ({
          baseUrl: 'http://127.0.0.1:4123/',
          wsUrl: 'ws://127.0.0.1:4123/ws',
          token: '   \n\t ',
        }),
      };
      assert.equal(await getTauriDaemonConnection(), null);
      delete (dom.window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

      let diffRefreshCount = 0;
      const baseDiff: ScopedDiffResponse = {
        workspaceId: 'ws_m4_ch',
        workspaceKind: 'git',
        scope: 'working_tree',
        scopeLabel: 'Working Tree',
        totalAdditions: 1,
        totalDeletions: 1,
        truncated: false,
        canApply: true,
        availableRoleCodes: [],
        generatedAt: '2026-12-06T00:00:00.000Z',
        files: [
          {
            filePath: 'a.txt',
            status: 'modified',
            oldPath: null,
            additions: 1,
            deletions: 1,
            isBinary: false,
            tooLarge: false,
            skippedReason: null,
            fileDecision: null,
            diskSha256: 'sha_stale',
            hunks: [
              {
                hunkKey: 'hk_1',
                header: '@@ -1,1 +1,1 @@',
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 1,
                decision: null,
                lines: [
                  { kind: 'remove', oldLineNo: 1, newLineNo: null, content: 'old' },
                  { kind: 'add', oldLineNo: null, newLineNo: 1, content: 'new' },
                ],
              },
            ],
          },
        ],
      };

      const api = new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_ok',
        fetchImpl: async (url) => {
          if (url.endsWith('/api/health')) {
            return makeJsonResponse(200, {
              ok: true,
              status: 'ok',
              version: '0.1.0',
              pid: 1,
              uptimeMs: 1,
              sqliteWal: true,
              supervisorBackend: 'node',
              latestSeqId: 0,
              daemonInstanceId: 'inst_ad06_2',
            });
          }
          if (url.includes('/api/runtime/status')) {
            return makeJsonResponse(200, {
              activeRuns: 0,
              globalMaxParallel: 4,
              perAdapterActive: {},
              codexQuota: null,
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
              latestSeqId: 0,
            });
          }
          if (url.includes('/api/drivers/models')) {
            return makeJsonResponse(200, {
              probedAt: '2026-12-06T00:00:00.000Z',
              cached: true,
              engines: [],
              readonlyIntegrations: [],
            });
          }
          if (url.includes('/api/doctor')) {
            return makeJsonResponse(200, {
              ok: true,
              scannedAt: '2026-12-06T00:00:00.000Z',
              host: {
                platform: 'win32',
                arch: 'x64',
                release: '10.0',
                nodeVersion: 'v22.22.0',
                isWsl: false,
              },
              supervisorBackend: 'process_group',
              sqliteWal: true,
              stateDir: 'C:/state',
              git: { installed: true, executablePath: 'git', version: '2.43.0' },
              adapters: [],
              readyAdapterCount: 0,
              totalAdapterCount: 0,
              warnings: [],
            });
          }
          if (url.includes('/diff/decision')) {
            return makeJsonResponse(200, { workspaceId: 'ws_m4_ch', mark: null, diff: baseDiff });
          }
          if (url.includes('/diff/revert')) {
            return makeJsonResponse(409, {
              code: 'REVERT_CONFLICT',
              message: 'External edit mismatch',
            });
          }
          if (url.includes('/diff')) {
            diffRefreshCount += 1;
            return makeJsonResponse(200, baseDiff);
          }
          if (url.endsWith('/channels')) return makeJsonResponse(200, { channels: [] });
          if (url.endsWith('/plans')) return makeJsonResponse(200, { plans: [] });
          if (url.endsWith('/cards')) return makeJsonResponse(200, { cards: [] });
          if (url.endsWith('/worktrees')) {
            return makeJsonResponse(200, {
              workspaceId: 'ws_m4_ch',
              maxSlots: 15,
              activeCount: 0,
              protectedCount: 0,
              reclaimableCount: 0,
              worktreeInclude: [],
              snapshots: [],
            });
          }
          return makeJsonResponse(200, {
            workspaces: [sampleWs],
            agents: [plannerAgent],
            skills: [],
            templates: [],
            requests: [],
            scenarios: [],
          });
        },
      });
      setSharedApiClient(api);
      dom.window.sessionStorage.setItem('agent_delegate_daemon_token', 'tok_ok');
      await dom.render(createElement(App));
      await act(async () => {
        dom.window.location.hash = '#token=&view=diff';
        dom.window.dispatchEvent(new dom.window.Event('hashchange'));
        await flushMicrotasks();
      });
      assert.equal(dom.window.location.hash, '#view=diff');
      assert.equal(dom.window.sessionStorage.getItem('agent_delegate_daemon_token'), 'tok_ok');

      await act(async () => {
        useAppStore.setState({ diffPaneCollapsed: false, activeDiffScope: 'working_tree' });
      });
      await dom.render(createElement(RightWorkbench));
      const block = dom.container.querySelector('.diff-file-block[data-diff-path="a.txt"]')!;

      const beforeConflict = diffRefreshCount;
      const revertBtn = Array.from(block.querySelectorAll('.diff-file-head button')).find(
        (b) => b.textContent?.trim() === '还原',
      )!;
      await dom.click(revertBtn);
      const confirmRevertBtn = globalThis.document.querySelector(
        'button[data-act="confirm-revert"]',
      )!;
      await dom.click(confirmRevertBtn);
      assert.ok(diffRefreshCount > beforeConflict);
      assert.equal(block.textContent?.includes('已还原'), false);
    } finally {
      await dom.cleanup();
    }
  });
});
