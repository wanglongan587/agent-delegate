import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  Channel,
  ChannelMember,
  DriversModelsResponse,
  RosterAgent,
  Skill,
  UpdateChannelRequest,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import { UnifiedComposer } from './index.js';
import { CommandDialog } from '../../shared/ui/index.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';

(globalThis as unknown as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  readonly render: (el: ReactElement) => Promise<void>;
  readonly click: (el: Element) => Promise<void>;
  readonly setInputValue: (
    el: HTMLInputElement | HTMLTextAreaElement,
    value: string,
  ) => Promise<void>;
  readonly key: (
    el: { dispatchEvent(ev: unknown): boolean },
    key: string,
    init?: { readonly isComposing?: boolean; readonly keyCode?: number },
  ) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'navigator',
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
    'File',
    'Blob',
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
    navigator: win.navigator,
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
    PointerEvent: (win as unknown as Record<string, unknown>).PointerEvent ?? win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
    File: win.File,
    Blob: win.Blob,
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
    async render(el) {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el) {
      await act(async () => {
        (el as unknown as { dispatchEvent(ev: unknown): boolean }).dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        await flushMicrotasks();
      });
    },
    async setInputValue(el, value) {
      await act(async () => {
        const proto =
          el.tagName === 'TEXTAREA'
            ? win.HTMLTextAreaElement.prototype
            : win.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        setter?.call(el, value);
        el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        await flushMicrotasks();
      });
    },
    async key(el, key, init = {}) {
      await act(async () => {
        const ev = new globalThis.KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
        });
        if (init.isComposing) {
          Object.defineProperty(ev, 'isComposing', { value: true });
        }
        if (init.keyCode !== undefined) {
          Object.defineProperty(ev, 'keyCode', { value: init.keyCode });
        }
        el.dispatchEvent(ev);
        await flushMicrotasks();
      });
    },
    async cleanup() {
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

const gitWs: Workspace = {
  id: 'ws_picker',
  name: 'ora-project',
  kind: 'git',
  repoPath: 'D:/repos/ora-project',
  defaultBranch: 'main',
  currentBranch: 'feat/composer-picker',
  gitHeadState: 'branch',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/ws_picker.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
};

const plannerCh: Channel = {
  id: 'ch_picker_planner',
  workspaceId: 'ws_picker',
  type: 'planner',
  title: '输入框改造',
  pinned: false,
  isolationMode: 'worktree',
  defaultRoleId: 'ag_planner',
  sessionAdapterOverride: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_planner',
  activePlanId: null,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
};

const groupCh: Channel = {
  ...plannerCh,
  id: 'ch_picker_group',
  type: 'group',
  title: '方案圆桌',
  isolationMode: 'local',
  defaultRoleId: null,
  defaultResponderMode: 'auto',
  defaultResponderMemberId: null,
};

const agentPlanner: RosterAgent = {
  id: 'ag_planner',
  displayName: 'Main Planner',
  avatar: null,
  monogram: 'MP',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: '任务拆解与集成审查',
  adapterId: 'claude-code',
  model: 'claude-sonnet-4-5',
  reasoningEffort: 'medium',
  personaPrompt: 'Planner persona',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: null,
  isBuiltinPreset: true,
  enabled: true,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
};

const agentReviewer: RosterAgent = {
  ...agentPlanner,
  id: 'ag_reviewer',
  displayName: 'Security Reviewer',
  monogram: 'SR',
  adapterId: 'codex',
  model: 'gpt-5-codex',
  defaultTrustMode: 'strict',
};

const agentOpenCode: RosterAgent = {
  ...agentPlanner,
  id: 'ag_oc',
  displayName: 'Frontend Specialist',
  monogram: 'FS',
  adapterId: 'opencode',
  model: 'anthropic/claude-sonnet-4-5',
  defaultTrustMode: 'full_trust',
};

const groupMembers: readonly ChannelMember[] = [
  {
    channelId: groupCh.id,
    rosterAgentId: agentPlanner.id,
    roleInRoom: '主控',
    addedAt: '2026-12-24T00:00:00.000Z',
  },
  {
    channelId: groupCh.id,
    rosterAgentId: agentReviewer.id,
    roleInRoom: '安全评审',
    addedAt: '2026-12-24T00:00:00.000Z',
  },
];

const sampleSkill: Skill = {
  id: 'sk_review',
  name: 'code-review',
  description: '代码审查规范',
  skillMdPath: '/skills/code-review/SKILL.md',
  source: 'builtin',
  originPath: null,
  hasTemplates: false,
  enabled: true,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
};

const richDriversModels: DriversModelsResponse = {
  probedAt: '2026-12-24T00:00:00.000Z',
  cached: true,
  engines: [
    {
      adapterId: 'claude-code',
      displayName: 'Claude Code',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/claude',
      version: '2.1.0',
      authStatus: 'authenticated',
      credentialSource: null,
      models: ['claude-sonnet-4-5', 'claude-opus-4-5', 'claude-haiku-4-5'],
      defaultModel: 'claude-sonnet-4-5',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: '2026-12-24T00:00:00.000Z',
      error: null,
    },
    {
      adapterId: 'codex',
      displayName: 'Codex',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/codex',
      version: '1.0.0',
      authStatus: 'authenticated',
      credentialSource: null,
      models: [
        'gpt-5-codex',
        'gpt-5.1-codex',
        'gpt-5.1-codex-mini',
        'openai/o4-mini',
        'openai/o3',
        'anthropic/claude-sonnet-4-5',
      ],
      defaultModel: 'gpt-5-codex',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: '2026-12-24T00:00:00.000Z',
      error: null,
    },
    {
      adapterId: 'opencode',
      displayName: 'OpenCode',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/opencode',
      version: '0.9.0',
      authStatus: 'authenticated',
      credentialSource: null,
      models: [
        'anthropic/claude-sonnet-4-5',
        'anthropic/claude-opus-4-5',
        'openai/gpt-5',
        'google/gemini-2.5-pro',
        'deepseek/deepseek-r1',
        'ollama/qwen3-coder',
      ],
      defaultModel: 'anthropic/claude-sonnet-4-5',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsManualModel: false,
      configSources: [],
      quota: null,
      probedAt: '2026-12-24T00:00:00.000Z',
      error: null,
    },
    {
      adapterId: 'pi',
      displayName: 'Pi',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/pi',
      version: '0.5.0',
      authStatus: 'unauthenticated',
      credentialSource: null,
      models: ['anthropic/claude-sonnet-4-5'],
      defaultModel: 'anthropic/claude-sonnet-4-5',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: '2026-12-24T00:00:00.000Z',
      error: null,
    },
  ],
  readonlyIntegrations: [],
};

afterEach(() => {
  useAppStore.getState().reset();
  useChatStore.getState().reset();
});

describe('Composer Agent/Model Picker (Ora Desktop–inspired redesign)', () => {
  it('places Agent/Model pill on the right beside Send, shows brand icon & short model, and keeps budget <= 4 with zero warnings across all 4 states', async () => {
    const dom = await createDomCtx();
    useAppStore.setState({ workspaces: [gitWs], selectedWorkspaceId: gitWs.id });
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };

    try {
      const renderState = async (ch: Channel, hasActiveRun: boolean) => {
        await dom.render(
          createElement(UnifiedComposer, {
            channel: ch,
            activeRole: ch.type === 'group' ? undefined : agentPlanner,
            rosterAgents: [agentPlanner, agentReviewer, agentOpenCode],
            members: ch.type === 'group' ? groupMembers : [],
            skills: [sampleSkill],
            driversModels: richDriversModels,
            draft: '',
            hasActiveRun,
            submitting: false,
            composerError: null,
            composerRef: { current: null },
            onChangeDraft: () => {},
            onUpdateChannel: async () => {},
            onOpenSettings: () => {},
            onSendMessage: async () => ({ ok: true }),
            onQueue: async () => ({ ok: true }),
            onSteer: async () => ({ ok: true }),
            onAbort: async () => true,
          }),
        );
      };

      for (const ch of [plannerCh, groupCh]) {
        for (const running of [false, true]) {
          await renderState(ch, running);
          const shell = dom.container.querySelector('.ui-composer-shell')!;
          assert.equal(shell.getAttribute('data-budget-exceeded'), 'false');
          assert.ok(Number(shell.getAttribute('data-anchor-count')) <= 4);

          const left = dom.container.querySelector('.ui-composer-shell__anchors-left')!;
          const right = dom.container.querySelector('.ui-composer-shell__anchors-right')!;
          assert.ok(left.querySelector('[data-composer-overflow-trigger="true"]'));

          if (ch.type === 'planner') {
            const pill = left.querySelector('.composer-agent-pill')!;
            assert.ok(
              pill,
              'Planner context/role trigger must render in left anchors matching prototype',
            );
            assert.equal(
              left.firstElementChild,
              pill,
              'Context/role trigger must sit flush first on left',
            );
            assert.match(
              pill.querySelector('.composer-context-branch')?.textContent ?? '',
              /feat\/composer-picker/,
            );
            assert.match(pill.querySelector('.composer-env-worktree')?.textContent ?? '', /工作树/);
            assert.match(
              pill.querySelector('.capsule-role-label')?.textContent ?? '',
              /Main Planner/,
            );
            if (!running) {
              assert.match(
                right.querySelector('.composer-key-hint')?.textContent ?? '',
                /Enter 发送/,
              );
            } else {
              assert.ok(left.querySelector('#btn-composer-run-actions'));
              assert.match(
                right.querySelector('.composer-key-hint')?.textContent ?? '',
                /Enter 排队/,
              );
            }
          } else {
            assert.ok(
              left.querySelector('.composer-group-mention-pill'),
              'Group mention pill must render in left anchors matching prototype',
            );
          }
        }
      }

      assert.equal(warnings.length, 0, 'Must emit zero ComposerShell budget warnings');
    } finally {
      console.warn = origWarn;
      await dom.cleanup();
    }
  });

  it('shows roles first, separates temporary choices from pins and searches across engines', async () => {
    const dom = await createDomCtx();
    useAppStore.setState({ workspaces: [gitWs], selectedWorkspaceId: gitWs.id });
    const patches: UpdateChannelRequest[] = [];
    let openedSettings: string | null = null;
    let currentChannel: Channel = plannerCh;
    let currentRole: RosterAgent = agentPlanner;

    const render = async () => {
      await dom.render(
        createElement(UnifiedComposer, {
          channel: currentChannel,
          activeRole: currentRole,
          rosterAgents: [agentPlanner, agentReviewer, agentOpenCode],
          members: [],
          skills: [sampleSkill],
          driversModels: richDriversModels,
          draft: '',
          hasActiveRun: false,
          submitting: false,
          composerError: null,
          composerRef: { current: null },
          onChangeDraft: () => {},
          onUpdateChannel: async (patch) => {
            patches.push(patch);
            currentChannel = { ...currentChannel, ...patch } as Channel;
            if ('defaultRoleId' in patch && patch.defaultRoleId) {
              const found = [agentPlanner, agentReviewer, agentOpenCode].find(
                (a) => a.id === patch.defaultRoleId,
              );
              if (found) currentRole = found;
            }
            await render();
          },
          onOpenSettings: (section) => {
            openedSettings = section;
          },
          onSendMessage: async () => ({ ok: true }),
          onQueue: async () => ({ ok: true }),
          onSteer: async () => ({ ok: true }),
          onAbort: async () => true,
        }),
      );
    };

    try {
      await render();
      const trigger = dom.container.querySelector('.composer-agent-pill') as HTMLButtonElement;
      await dom.click(trigger);

      const menu = dom.container.querySelector('.composer-role-menu')!;
      assert.ok(menu);
      assert.equal(menu.getAttribute('data-align'), 'start');
      assert.equal(menu.getAttribute('data-picker-view'), 'roles');
      assert.ok(menu.querySelector('.composer-role-row'));
      assert.equal(menu.querySelector('.composer-engine-tab'), null);
      assert.match(menu.querySelector('.composer-context-summary')?.textContent ?? '', /工作树/);
      const click = async (selector: string) => {
        const el = dom.container.querySelector(selector);
        assert.ok(el, selector);
        await dom.click(el);
      };
      await click('[data-role-id="ag_reviewer"]');
      assert.equal(patches.length, 0);
      assert.match(dom.container.textContent ?? '', /仅本次/);
      await click('[aria-label="固定角色"]');
      assert.equal(currentChannel.defaultRoleId, agentReviewer.id);
      assert.equal(currentChannel.plannerAgentId, agentPlanner.id);
      await dom.click(trigger);
      await click('[data-picker-target="models"]');
      const search = dom.container.querySelector('.composer-model-search') as HTMLInputElement;
      await dom.setInputValue(search, 'anthropic/claude-sonnet');
      assert.equal(
        dom.container.querySelectorAll('[data-model-id="anthropic/claude-sonnet-4-5"]').length,
        2,
      );
      await dom.key(search, 'Enter');
      assert.equal(patches.length, 1);
      await click('[data-adapter-id="opencode"][data-model-id="anthropic/claude-sonnet-4-5"]');
      assert.equal(patches.length, 1);
      await click('[aria-label="取消本次模型"]');
      assert.equal(currentChannel.defaultRoleId, agentReviewer.id);
      await dom.click(trigger);
      await click('[data-picker-target="models"]');
      await click('[data-picker-target="effort"]');
      await click('[data-effort="xhigh"]');
      assert.equal(currentChannel.sessionEffortOverride, null);
      await click('[aria-label="固定推理强度"]');
      assert.equal(currentChannel.sessionEffortOverride, 'xhigh');
      await dom.click(trigger);
      await click('.composer-picker-manage-link');
      assert.equal(openedSettings, 'roster');
    } finally {
      await dom.cleanup();
    }
  });

  it('deduplicates shared Magpie model prefix, supports ArrowRight/ArrowLeft view drill-down, and Enter quick-select in model search', async () => {
    const dom = await createDomCtx();
    useAppStore.setState({ workspaces: [gitWs], selectedWorkspaceId: gitWs.id });
    const magpieModels = [
      'magpie/auto/deepseek-v4.1-flash-1214',
      'magpie/auto/glm-5.4',
      'magpie/blue/deepseek-v4-flash',
      'magpie/blue/volcengine/deepseek-v4.1-flash',
      'magpie/blue/baidu/deepseek-v4.1-flash',
      'magpie/auto/qwen3-coder',
    ];
    const piDrivers: DriversModelsResponse = {
      ...richDriversModels,
      engines: richDriversModels.engines.map((e) =>
        e.adapterId === 'pi'
          ? {
              ...e,
              authStatus: 'authenticated',
              models: magpieModels,
              defaultModel: magpieModels[0]!,
            }
          : e,
      ),
    };
    const piAgent: RosterAgent = {
      ...agentPlanner,
      id: 'ag_pi',
      displayName: 'Pi Fast',
      monogram: 'PI',
      adapterId: 'pi',
      model: magpieModels[3]!,
    };
    let currentChannel: Channel = {
      ...plannerCh,
      id: 'ch_magpie',
      defaultRoleId: piAgent.id,
      plannerAgentId: piAgent.id,
      sessionModelOverride: magpieModels[3]!,
    };

    const render = async () => {
      await dom.render(
        createElement(UnifiedComposer, {
          channel: currentChannel,
          activeRole: piAgent,
          rosterAgents: [piAgent, agentReviewer],
          members: [],
          skills: [],
          driversModels: piDrivers,
          draft: '',
          hasActiveRun: false,
          submitting: false,
          composerError: null,
          composerRef: { current: null },
          onChangeDraft: () => {},
          onUpdateChannel: async (patch) => {
            currentChannel = { ...currentChannel, ...patch } as Channel;
            await render();
          },
          onOpenSettings: () => {},
          onSendMessage: async () => ({ ok: true }),
          onQueue: async () => ({ ok: true }),
          onSteer: async () => ({ ok: true }),
          onAbort: async () => true,
        }),
      );
    };

    try {
      await render();
      // Capsule trigger title shows leaf segment without nested magpie/blue/volcengine prefix
      const triggerTitle =
        dom.container.querySelector('.composer-agent-pill')?.getAttribute('title') ?? '';
      assert.match(triggerTitle, /deepseek-v4\.1-flash/);
      assert.equal(triggerTitle.includes('magpie/'), false);

      const trigger = dom.container.querySelector('.composer-agent-pill') as HTMLButtonElement;
      await dom.click(trigger);

      const menu = dom.container.querySelector('.composer-role-menu')!;
      const modelLink = menu.querySelector('[data-picker-target="models"]')!;
      await dom.key(modelLink, 'ArrowRight');
      assert.equal(menu.getAttribute('data-picker-view'), 'models');
      const autoRow = menu.querySelector(
        `[data-model-id="${magpieModels[0]}"]`,
      ) as HTMLButtonElement;
      assert.equal(
        autoRow.querySelector('.composer-model-item__name')?.textContent?.trim(),
        'deepseek-v4.1-flash-1214',
      );
      assert.equal(
        autoRow.querySelector('.composer-model-item__meta')?.textContent?.trim(),
        'auto',
      );

      const volcRow = menu.querySelector(
        `[data-model-id="${magpieModels[3]}"]`,
      ) as HTMLButtonElement;
      assert.equal(
        volcRow.querySelector('.composer-model-item__name')?.textContent?.trim(),
        'deepseek-v4.1-flash',
      );
      assert.equal(
        volcRow.querySelector('.composer-model-item__meta')?.textContent?.trim(),
        'blue/volcengine',
      );
      assert.equal(
        menu.textContent?.includes('magpie'),
        false,
        'Shared leading magpie prefix must be deduplicated from visible model rows',
      );

      await dom.key(menu, 'ArrowLeft');
      assert.equal(menu.getAttribute('data-picker-view'), 'roles');
      assert.equal(
        dom.window.document.activeElement,
        menu.querySelector('[data-picker-target="models"]'),
      );
      await dom.click(menu.querySelector('[data-picker-target="models"]')!);
      const search = menu.querySelector('.composer-model-search') as HTMLInputElement;
      await dom.setInputValue(search, 'glm-5.4');
      await dom.key(search, 'Enter');
      assert.equal(dom.container.querySelector('.composer-role-menu'), null);
      assert.equal(currentChannel.sessionModelOverride, magpieModels[3]);
      await dom.click(dom.container.querySelector('[aria-label="固定模型"]')!);
      assert.equal(currentChannel.sessionModelOverride, 'magpie/auto/glm-5.4');
      await dom.click(trigger);
      await dom.click(dom.container.querySelector('[data-picker-target="models"]')!);
      const input = dom.container.querySelector('.composer-model-search') as HTMLInputElement;
      await dom.setInputValue(input, 'custom-pi-model');
      await dom.key(input, 'Enter');
      assert.ok(dom.container.querySelector('.composer-role-menu'));
      assert.equal(dom.container.querySelector('[data-custom-model]'), null);
      await dom.click(dom.container.querySelector('[data-picker-target="custom"]')!);
      await dom.setInputValue(
        dom.container.querySelector('.composer-model-search') as HTMLInputElement,
        'custom-pi-model',
      );
      await dom.click(dom.container.querySelector('[data-custom-model][data-adapter-id="pi"]')!);
      await dom.click(dom.container.querySelector('[aria-label="固定模型"]')!);
      assert.equal(currentChannel.sessionModelOverride, 'custom-pi-model');
    } finally {
      await dom.cleanup();
    }
  });

  it('respects IME Escape guard and LIFO stacking with CommandDialog', async () => {
    const dom = await createDomCtx();
    useAppStore.setState({ workspaces: [gitWs], selectedWorkspaceId: gitWs.id });
    let paletteOpen = false;
    const renderPair = async () => {
      await dom.render(
        createElement(
          'div',
          null,
          createElement(UnifiedComposer, {
            channel: plannerCh,
            activeRole: agentPlanner,
            rosterAgents: [agentPlanner],
            members: [],
            skills: [],
            driversModels: richDriversModels,
            draft: '',
            hasActiveRun: false,
            submitting: false,
            composerError: null,
            composerRef: { current: null },
            onChangeDraft: () => {},
            onUpdateChannel: async () => {},
            onOpenSettings: () => {},
            onSendMessage: async () => ({ ok: true }),
            onQueue: async () => ({ ok: true }),
            onSteer: async () => ({ ok: true }),
            onAbort: async () => true,
          }),
          createElement(CommandDialog, {
            open: paletteOpen,
            onClose: () => {
              paletteOpen = false;
            },
            query: '',
            activeItemId: 'noop',
            onQueryChange: () => {},
            onActiveItemChange: () => {},
            onSelectItem: () => {},
            groups: [{ id: 'a', heading: '动作', items: [{ id: 'noop', label: '示例' }] }],
          }),
        ),
      );
    };

    try {
      await renderPair();
      const trigger = dom.container.querySelector('.composer-agent-pill') as HTMLButtonElement;
      await dom.click(trigger);
      assert.ok(dom.container.querySelector('.composer-role-menu'));

      await dom.key(dom.window.document, 'Escape', { isComposing: true, keyCode: 229 });
      assert.ok(dom.container.querySelector('.composer-role-menu'));

      paletteOpen = true;
      await renderPair();
      await dom.key(dom.window.document, 'Escape');
      assert.equal(paletteOpen, false);
      await renderPair();
      assert.ok(dom.container.querySelector('.composer-role-menu'));

      await dom.key(dom.window.document, 'Escape');
      assert.equal(dom.container.querySelector('.composer-role-menu'), null);
      assert.equal(dom.window.document.activeElement, trigger);
    } finally {
      await dom.cleanup();
    }
  });
});
it('keeps temporary role and model through failure, consumes them once on send or enqueue and leaves the next draft alone', async () => {
  const dom = await createDomCtx();
  const calls: unknown[] = [];
  const patches: UpdateChannelRequest[] = [];
  let running = false,
    success = false;
  const render = () =>
    dom.render(
      createElement(UnifiedComposer, {
        channel: plannerCh,
        activeRole: agentPlanner,
        rosterAgents: [agentPlanner, agentReviewer],
        members: [],
        skills: [],
        driversModels: richDriversModels,
        draft: '请审核',
        hasActiveRun: running,
        submitting: false,
        composerError: null,
        composerRef: { current: null },
        onChangeDraft: () => {},
        onUpdateChannel: async (patch) => {
          patches.push(patch);
        },
        onOpenSettings: () => {},
        onSendMessage: async (_text, ids, _skills, _images, options) => {
          calls.push(['send', ids, options]);
          return { ok: success, shouldClearReferences: success };
        },
        onQueue: async (_text, ids, _skills, _images, options) => {
          calls.push(['queue', ids, options]);
          return { ok: success, shouldClearReferences: success };
        },
        onSteer: async () => ({ ok: true }),
        onAbort: async () => true,
      }),
    );
  const click = async (sel: string) => {
    const el = dom.container.querySelector(sel);
    assert.ok(el, sel);
    await dom.click(el);
  };
  const send = () => dom.key(dom.container.querySelector('#composer-input')!, 'Enter');
  const pick = async () => {
    await click('.composer-role-trigger');
    await click('[data-role-id="ag_reviewer"]');
    await click('.composer-role-trigger');
    await click('[data-picker-target="models"]');
    await click('[data-adapter-id="opencode"][data-model-id="google/gemini-2.5-pro"]');
  };
  const expected = [
    ['ag_reviewer'],
    { adapterOverride: 'opencode', modelOverride: 'google/gemini-2.5-pro' },
  ];
  try {
    await render();
    await pick();
    await send();
    assert.equal(dom.container.querySelectorAll('.composer-turn-tag').length, 2);
    success = true;
    await send();
    assert.equal(dom.container.querySelector('.composer-turn-tag'), null);
    await send();
    running = true;
    await render();
    await pick();
    await send();
    assert.equal(dom.container.querySelector('.composer-turn-tag'), null);
    assert.deepEqual(calls, [
      ['send', ...expected],
      ['send', ...expected],
      ['send', [], {}],
      ['queue', ...expected],
    ]);
    assert.deepEqual(patches, []);
  } finally {
    await dom.cleanup();
  }
});
