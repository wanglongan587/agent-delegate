import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  IMAGE_ONLY_FALLBACK_CONTENT,
  type Channel,
  type DriversModelsResponse,
  type Message,
  type RosterAgent,
  type Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import { CenterStream } from '../../app/CenterStream.js';
import { ApiClient } from '../../shared/api/api-client.js';
import { setSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';
import { usePlanStore } from '../plan-dag/model.js';
import { useWorkbenchStore } from '../file-workbench/model.js';

(globalThis as unknown as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

const TINY_PNG_BYTES = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  ),
);

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function createDomCtx() {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLTextAreaElement',
    'HTMLInputElement',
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
  const bindings: Record<string, unknown> = {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLInputElement: win.HTMLInputElement,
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
  for (const [k, v] of Object.entries(bindings)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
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
        await flushMicrotasks();
      });
    },
    async cleanup(): Promise<void> {
      await act(async () => {
        root.unmount();
        await flushMicrotasks(4);
      });
      await win.close();
      for (const [k, desc] of prev.entries()) {
        if (desc === undefined) {
          Reflect.deleteProperty(globalThis, k);
        } else {
          Object.defineProperty(globalThis, k, desc);
        }
      }
    },
  };
}

function seedStores(): { ws: Workspace; channel: Channel } {
  const ws: Workspace = {
    id: 'ws_img_ui',
    name: 'img-ui',
    kind: 'git',
    repoPath: 'D:/repo/img-ui',
    defaultBranch: 'main',
    defaultTrustMode: 'sandbox_smart',
    worktreeInitHook: null,
    worktreeInclude: [],
    memoryPath: '/state/memories/workspaces/ws_img_ui.md',
    linkedRepoDocPaths: [],
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
  };
  const role: RosterAgent = {
    id: 'ag_img_ui',
    displayName: '架构师',
    avatar: null,
    monogram: 'AR',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: 'Architecture',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    personaPrompt: '',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'strict',
    memoPath: '/state/memories/agents/ag_img_ui.md',
    isBuiltinPreset: false,
    enabled: true,
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
  };
  const channel: Channel = {
    id: 'ch_img_ui',
    workspaceId: ws.id,
    type: 'planner',
    title: '新对话',
    pinned: false,
    isolationMode: 'local',
    defaultRoleId: role.id,
    plannerAgentId: role.id,
    activePlanId: null,
    sessionAdapterOverride: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
  };
  const driversModels: DriversModelsResponse = {
    probedAt: '2026-12-17T00:00:00.000Z',
    cached: true,
    readonlyIntegrations: [],
    engines: [
      {
        adapterId: 'claude-code',
        displayName: 'Claude Code',
        executable: true,
        installed: true,
        executablePath: '/usr/bin/claude',
        version: '2.0.0',
        authStatus: 'authenticated',
        credentialSource: '~/.claude/.credentials.json',
        models: ['claude-sonnet-4-5'],
        defaultModel: 'claude-sonnet-4-5',
        modelVariants: {},
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsManualModel: true,
        configSources: [],
        quota: null,
        probedAt: '2026-12-17T00:00:00.000Z',
        error: null,
      },
    ],
  };

  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useWorkbenchStore.getState().reset();

  useAppStore.setState({
    workspaces: [ws],
    selectedWorkspaceId: ws.id,
    rosterAgents: [role],
    driversModels,
    initialDataLoaded: true,
  });
  useChatStore.setState({
    channelsByWorkspace: { [ws.id]: [channel] },
    selectedChannelId: channel.id,
    messagesByChannel: { [channel.id]: [] },
  });
  return { ws, channel };
}

describe('Composer image input & message image rendering', () => {
  afterEach(() => {
    useAppStore.getState().reset();
    useChatStore.getState().reset();
    usePlanStore.getState().reset();
    useWorkbenchStore.getState().reset();
  });

  it('attaches an image via file picker, enables image-only send, uploads attachment, posts message, and renders it', async () => {
    const dom = await createDomCtx();
    const { channel } = seedStores();
    const uploadedRequests: Array<Record<string, unknown>> = [];
    const postedRequests: Array<Record<string, unknown>> = [];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_img_test',
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'POST' && url.endsWith(`/api/channels/${channel.id}/attachments`)) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          uploadedRequests.push(body);
          return makeJsonResponse(201, {
            attachment: {
              id: 'att_ui_1',
              kind: 'image',
              name: String(body['name'] ?? 'shot.png'),
              mimeType: 'image/png',
              sizeBytes: TINY_PNG_BYTES.length,
            },
          });
        }
        if (method === 'POST' && url.endsWith(`/api/channels/${channel.id}/messages`)) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          postedRequests.push(body);
          const msg: Message = {
            id: 1,
            channelId: channel.id,
            senderType: 'user',
            senderAgentId: null,
            content: IMAGE_ONLY_FALLBACK_CONTENT,
            metadata: {
              attachments: [
                {
                  id: 'att_ui_1',
                  kind: 'image',
                  name: 'shot.png',
                  mimeType: 'image/png',
                  sizeBytes: TINY_PNG_BYTES.length,
                },
              ],
            },
            createdAt: '2026-12-17T00:01:00.000Z',
          };
          return makeJsonResponse(201, {
            message: msg,
            triggeredTurnLoop: true,
            mentionedAgentIds: [],
          });
        }
        if (method === 'GET' && url.endsWith(`/api/channels/${channel.id}/attachments/att_ui_1`)) {
          return new Response(TINY_PNG_BYTES, {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    try {
      await dom.render(createElement(CenterStream));

      // Open unified '+' menu -> attach image button is accessible inside it and Send starts disabled.
      const moreTrigger = dom.container.querySelector(
        '[data-composer-overflow-trigger="true"]',
      ) as HTMLButtonElement | null;
      assert.ok(moreTrigger !== null, 'Unified + menu trigger should be rendered');
      await dom.click(moreTrigger);
      const attachBtn = globalThis.document.querySelector(
        '#btn-composer-attach-image',
      ) as HTMLButtonElement | null;
      assert.ok(attachBtn !== null, 'Attach image button should be rendered inside + menu');

      const sendBtn = dom.container.querySelector(
        '.composer-primary-cta',
      ) as HTMLButtonElement | null;
      assert.ok(sendBtn !== null);
      assert.equal(sendBtn.disabled, true);

      // Select an unsupported file -> shows accessible error banner.
      const fileInput = dom.container.querySelector(
        'input[type="file"]',
      ) as HTMLInputElement | null;
      assert.ok(fileInput !== null);
      const badFile = new File([new Uint8Array([1, 2, 3])], 'notes.txt', { type: 'text/plain' });
      Object.defineProperty(fileInput, 'files', {
        configurable: true,
        value: [badFile],
      });
      await act(async () => {
        fileInput.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
        await flushMicrotasks();
      });
      const errBanner = dom.container.querySelector('[role="alert"]');
      assert.ok(errBanner !== null && /格式不支持/.test(errBanner.textContent ?? ''));

      // Select a valid PNG file -> clears error, shows preview, enables Send without any text.
      const pngFile = new File([TINY_PNG_BYTES], 'shot.png', { type: 'image/png' });
      Object.defineProperty(fileInput, 'files', {
        configurable: true,
        value: [pngFile],
      });
      await act(async () => {
        fileInput.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
        await flushMicrotasks();
      });

      assert.equal(dom.container.querySelectorAll('.composer-attachment-item').length, 1);
      assert.equal(
        dom.container.querySelector('.ui-composer-shell__more-badge')?.textContent?.trim(),
        '1',
        '+ trigger badge should reflect attached image count',
      );
      assert.equal(sendBtn.disabled, false);

      // Click Send -> uploads image, posts message with attachmentIds, clears preview strip.
      await dom.click(sendBtn);
      await act(async () => {
        await flushMicrotasks(12);
      });

      assert.equal(uploadedRequests.length, 1);
      assert.equal(uploadedRequests[0]?.['name'], 'shot.png');
      assert.equal(uploadedRequests[0]?.['mimeType'], 'image/png');
      assert.equal(postedRequests.length, 1);
      assert.deepEqual(postedRequests[0]?.['attachmentIds'], ['att_ui_1']);
      assert.equal(dom.container.querySelectorAll('.composer-attachment-item').length, 0);

      // User message renders attachment container and omits redundant image-only fallback text.
      const userAtts = dom.container.querySelectorAll('.turn-user-attachment-item');
      assert.equal(userAtts.length, 1);
      const userBodies = dom.container.querySelectorAll('.turn-entry--user .turn-body');
      assert.equal(userBodies.length, 0);
    } finally {
      await dom.cleanup();
    }
  });

  it('M10-026: accumulates batch invalid image errors and keeps unrelated imageError when removing an attached image', async () => {
    const dom = await createDomCtx();
    seedStores();
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_img_test',
        fetchImpl: async () => makeJsonResponse(200, {}),
      }),
    );

    try {
      await dom.render(createElement(CenterStream));
      const fileInput = dom.container.querySelector('input[type="file"]') as HTMLInputElement;
      assert.ok(fileInput);

      const validPng = new File([TINY_PNG_BYTES], 'ok.png', { type: 'image/png' });
      const badTxt = new File([new Uint8Array([1, 2])], 'bad.txt', { type: 'text/plain' });
      const emptyPng = new File([], 'empty.png', { type: 'image/png' });
      Object.defineProperty(fileInput, 'files', {
        configurable: true,
        value: [validPng, badTxt, emptyPng],
      });
      await act(async () => {
        fileInput.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
        await flushMicrotasks();
      });

      assert.equal(dom.container.querySelectorAll('.composer-attachment-item').length, 1);
      const alertText = dom.container.querySelector('[role="alert"]')?.textContent ?? '';
      assert.match(alertText, /bad\.txt.*格式不支持/);
      assert.match(alertText, /empty\.png.*内容为空/);

      // Removing the valid image must NOT clear unrelated format/empty errors.
      const removeBtn = dom.container.querySelector(
        '.composer-attachment-remove',
      ) as HTMLButtonElement;
      assert.ok(removeBtn);
      await dom.click(removeBtn);
      assert.equal(dom.container.querySelectorAll('.composer-attachment-item').length, 0);
      const alertAfterRemove = dom.container.querySelector('[role="alert"]')?.textContent ?? '';
      assert.match(alertAfterRemove, /bad\.txt.*格式不支持/);
      assert.match(alertAfterRemove, /empty\.png.*内容为空/);
    } finally {
      await dom.cleanup();
    }
  });
});
