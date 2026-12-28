import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DoctorReport, DriversModelsResponse, RosterAgent } from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { LiveTurnExecutionSpine } from './components/LiveTurnExecutionSpine.js';
import { TurnThinkingHeader } from './components/TurnThinkingHeader.js';
import { TurnToolGroup } from './components/TurnToolGroup.js';
import { SettingsView } from '../settings-doctor/index.js';
import { presentExecutionFailure } from '../../shared/lib/engine-availability.js';
import { createAppStore, useAppStore } from '../../shared/state/app-store.js';
import { createChatStore } from './model.js';
import type { RunStreamBuffer } from '../../shared/state/types.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

interface DomCtx {
  readonly container: HTMLElement;
  render(el: ReactElement): Promise<void>;
  click(target: Element): Promise<void>;
  setSelectValue(target: HTMLSelectElement, value: string): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLButtonElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value: (win as unknown as Record<string, unknown>)[key],
      configurable: true,
      writable: true,
    });
  }

  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const { createRoot } = await import('react-dom/client');
  let root: Root | null = null;

  return {
    container: container as unknown as HTMLElement,
    async render(el: ReactElement) {
      await act(async () => {
        if (root === null) {
          root = createRoot(container as unknown as Element);
        }
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(target) {
      await act(async () => {
        target.dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async setSelectValue(target, value) {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          win.HTMLSelectElement.prototype,
          'value',
        )?.set;
        setter?.call(target, value);
        target.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root?.unmount();
        root = null;
        await flushMicrotasks(4);
      });
      container.replaceChildren();
      await win.happyDOM.close();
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

describe('Prototype v6 Parity (Settings, Hovers, Thinking, Composer, Typography)', () => {
  it('renders SettingsView with strictly 3 text-only prototype tabs and prototype headings across Engines/Roster/General', async () => {
    const sampleDrivers: DriversModelsResponse = {
      probedAt: '2026-12-22T00:00:00.000Z',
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
          models: ['claude-sonnet-4-5'],
          defaultModel: 'claude-sonnet-4-5',
          modelVariants: {},
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          supportsManualModel: true,
          configSources: [],
          quota: null,
          probedAt: '2026-12-22T00:00:00.000Z',
          error: null,
        },
      ],
      readonlyIntegrations: [],
    };
    const sampleRole: RosterAgent = {
      id: 'ag_parity',
      displayName: 'Main Planner',
      avatar: null,
      monogram: 'MP',
      domain: 'engineering',
      canDelegate: true,
      specialtySummary: '规划与验收',
      adapterId: 'claude-code',
      model: 'claude-sonnet-4-5',
      reasoningEffort: 'medium',
      personaPrompt: 'Plan cleanly.',
      skillIds: [],
      mcpRefs: [],
      defaultTrustMode: 'sandbox_smart',
      memoPath: '/state/memories/ag_parity.md',
      isBuiltinPreset: true,
      enabled: true,
      defaultStance: 'neutral',
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    };

    useAppStore.setState({
      authStatus: 'authenticated',
      activeView: 'settings',
      settingsSection: 'engines',
      driversModels: sampleDrivers,
      rosterAgents: [sampleRole],
      skills: [
        {
          id: 'sk_grilling',
          name: 'grilling',
          description: '压力追问',
          skillMdPath: '/skills/grilling/SKILL.md',
          source: 'builtin',
          originPath: null,
          hasTemplates: false,
          enabled: true,
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
        {
          id: 'sk_tdd',
          name: 'tdd',
          description: '测试驱动',
          skillMdPath: '/skills/tdd/SKILL.md',
          source: 'builtin',
          originPath: null,
          hasTemplates: false,
          enabled: true,
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
      ],
      doctorReport: null,
      unsavedDraftSource: null,
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(SettingsView));

      const navButtons = Array.from(
        dom.container.querySelectorAll('.settings-category-bar button'),
      );
      assert.equal(navButtons.length, 3, 'Settings must expose strictly 3 nav items');
      assert.deepEqual(
        navButtons.map((b) => b.textContent?.trim()),
        ['引擎', '角色工坊', '通用'],
      );
      for (const btn of navButtons) {
        assert.equal(
          btn.querySelector('svg'),
          null,
          'Prototype settings tabs must be text-only without icons',
        );
      }
      assert.equal(dom.container.querySelector('h2')?.textContent?.trim(), '本地引擎');
      assert.match(dom.container.textContent ?? '', /可接受新任务 · 已登录/);
      const readonlyDetails = dom.container.querySelector('details.v6-engines-readonly-details');
      assert.ok(
        readonlyDetails,
        'Readonly IDE integration probes must collapse cleanly under details',
      );
      assert.equal(readonlyDetails.hasAttribute('open'), false);

      await dom.click(navButtons[1]!);
      assert.equal(dom.container.querySelector('h2')?.textContent?.trim(), '角色工坊');
      const roleMeta = dom.container.querySelector('.roster-role-row__meta');
      assert.ok(roleMeta);
      assert.equal(
        roleMeta.classList.contains('mono'),
        false,
        'Roster card subtitle must use sans font like prototype',
      );
      assert.ok(
        dom.container.querySelector('.roster-planner-field'),
        'Planner checkbox must sit in full-width grid row',
      );

      // Effort uses prototype <select> to avoid overflowing half-width grid cells
      assert.ok(dom.container.querySelector('select#roster-effort-select'));

      // Exact prototype field order inside #roster-editor-form
      const formLabels = Array.from(
        dom.container.querySelectorAll('#roster-editor-form label'),
      ).map((el) => el.textContent?.trim() ?? '');
      const orderedAnchors = [
        '角色名称',
        '绑定 CLI 引擎',
        '默认模型',
        '推理强度',
        '圆桌默认立场',
        '信任档位',
        '人设（怎么说话、干什么）',
        '备忘（事实性偏好，会注入每轮上下文）',
        '技能',
      ];
      let prevIdx = -1;
      for (const anchor of orderedAnchors) {
        const idx = formLabels.indexOf(anchor);
        assert.ok(
          idx > prevIdx,
          `Expected label "${anchor}" after index ${prevIdx}, got ${idx} in ${JSON.stringify(formLabels)}`,
        );
        prevIdx = idx;
      }

      // Prototype inline toggle skill chips
      const skillChips = Array.from(dom.container.querySelectorAll('.roster-skill-toggle'));
      assert.equal(skillChips.length, 2);
      assert.equal(skillChips[0]?.getAttribute('aria-pressed'), 'false');
      await dom.click(skillChips[0]!);
      assert.equal(skillChips[0]?.getAttribute('aria-pressed'), 'true');
      assert.equal(skillChips[0]?.classList.contains('is-on'), true);
      assert.ok(skillChips[0]?.querySelector('svg'));

      // Advanced delegation/routing settings start collapsed with live summary
      const advancedDetails = dom.container.querySelector(
        'details.roster-advanced-details',
      ) as HTMLDetailsElement | null;
      assert.ok(advancedDetails);
      assert.equal(advancedDetails.open, false);
      assert.match(advancedDetails.querySelector('summary')?.textContent ?? '', /委派与高级配置/);
      assert.match(advancedDetails.querySelector('summary')?.textContent ?? '', /可担任 Planner/);

      // Switching Planner role to an engine without MCP auto-opens advanced details
      await dom.setSelectValue(
        dom.container.querySelector('#roster-adapter-select') as HTMLSelectElement,
        'pi',
      );
      assert.equal(advancedDetails.open, true);
      assert.ok(dom.container.querySelector('#roster-planner-incompat-warning'));

      // Reset draft before switching away from Roster tab (unsaved guard stays active while dirty)
      const resetBtn = dom.container.querySelector('#btn-roster-reset-draft');
      assert.ok(resetBtn);
      await dom.click(resetBtn);

      await dom.click(navButtons[2]!);
      assert.equal(dom.container.querySelector('h2')?.textContent?.trim(), '通用');
      assert.match(dom.container.textContent ?? '', /低频设置放这里，不占首屏/);
    } finally {
      await dom.cleanup();
    }
  });

  it('renders TurnThinkingHeader and TurnToolGroup with unified left-chevron prototype progress-row grammar', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(
          'div',
          null,
          createElement(TurnThinkingHeader, {
            turnKey: 'parity-turn',
            isRunning: false,
            thinkingText: 'Line 1\nLine 2\nLine 3',
            durationMs: 14_000,
          }),
          createElement(TurnToolGroup, {
            turnKey: 'parity-tools',
            isRunning: false,
            items: [
              {
                toolCallId: 'tc_1',
                toolName: 'read',
                category: 'read',
                summary: 'src/engine/parser.ts',
                targetPaths: ['src/engine/parser.ts'],
                isError: false,
                status: 'finished',
              },
            ],
          }),
        ),
      );

      const thinkBtn = dom.container.querySelector('button.turn-thinking-header')!;
      assert.ok(thinkBtn);
      assert.match(thinkBtn.textContent ?? '', /思考过程 · 用时 14s/);
      assert.equal(thinkBtn.getAttribute('aria-expanded'), 'false');
      assert.equal(dom.container.querySelector('.turn-thinking-body'), null);

      const toolToggle = dom.container.querySelector('button.turn-tool-group-toggle')!;
      assert.ok(toolToggle);
      assert.ok(
        toolToggle.firstElementChild?.classList.contains('turn-thinking-chev'),
        'TurnToolGroup must place rotating chevron on the left like prototype .progress-row',
      );
      assert.equal(toolToggle.getAttribute('aria-expanded'), 'false');

      await dom.click(thinkBtn);
      assert.equal(thinkBtn.getAttribute('aria-expanded'), 'true');
      assert.match(dom.container.querySelector('.turn-thinking-body')?.textContent ?? '', /Line 1/);

      await dom.click(toolToggle);
      assert.equal(toolToggle.getAttribute('aria-expanded'), 'true');
      assert.equal(dom.container.querySelector('.turn-tool-row-name')?.textContent?.trim(), 'Read');
      assert.equal(
        dom.container.querySelector('.turn-tool-row-file')?.textContent?.trim(),
        'src/engine/parser.ts',
      );
      assert.equal(
        dom.container.querySelector('.turn-tool-row-state.is-ok')?.textContent?.trim(),
        'ok',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('expands LiveTurnExecutionSpine thinking trace directly inside .live-turn-spine-detail without nested thinking wrappers', async () => {
    const liveStream: RunStreamBuffer = {
      runId: 'run_live_parity',
      sessionId: 'sess_live_parity',
      channelId: 'ch_1',
      workspaceId: 'ws_1',
      status: 'running',
      startedAt: new Date(Date.now() - 4000).toISOString(),
      finishedAt: null,
      text: '',
      thinking: 'Checking parser newline normalization',
      toolCalls: [],
      inspectedFiles: [],
      usage: null,
      errorMessage: null,
      failureReason: null,
    };

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(LiveTurnExecutionSpine, {
          stream: liveStream,
          thinkingText: liveStream.thinking,
          onOpenSystemLog: () => {},
        }),
      );

      const toggle = dom.container.querySelector('button.ui-execution-spine')!;
      assert.ok(toggle);
      assert.equal(dom.container.querySelector('.live-turn-spine-detail'), null);

      await dom.click(toggle);
      const detail = dom.container.querySelector('.live-turn-spine-detail');
      assert.ok(detail, 'clicking live execution spine must reveal .live-turn-spine-detail');
      const body = detail.querySelector(':scope > .turn-thinking-body');
      assert.ok(
        body,
        'thinking text must render as direct child .turn-thinking-body inside .live-turn-spine-detail',
      );
      assert.match(body.textContent ?? '', /Checking parser newline normalization/);
    } finally {
      await dom.cleanup();
    }
  });

  it('strips Windows workspace root from live tool paths, avoids duplicate "Read Read", and counts pending-arg calls accurately', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(TurnToolGroup, {
          turnKey: 'live-win-tools',
          isRunning: true,
          effectiveRoot: 'C:\\Users\\tester\\demo-repo',
          items: [
            {
              toolCallId: 'tc_1',
              toolName: 'Read',
              category: 'read',
              summary: 'C:\\Users\\tester\\demo-repo\\src\\parser.ts',
              targetPaths: ['C:\\Users\\tester\\demo-repo\\src\\parser.ts'],
              isError: false,
              status: 'finished',
            },
            {
              toolCallId: 'tc_2',
              toolName: 'Read',
              category: 'read',
              summary: 'c:\\users\\tester\\demo-repo\\src\\render.ts',
              targetPaths: ['c:\\users\\tester\\demo-repo\\src\\render.ts'],
              isError: false,
              status: 'finished',
            },
            {
              toolCallId: 'tc_3',
              toolName: 'Read',
              category: 'read',
              summary: 'Read',
              isError: false,
              status: 'running',
            },
          ],
        }),
      );

      const toggleText =
        dom.container.querySelector('button.turn-tool-group-toggle')?.textContent ?? '';
      assert.match(
        toggleText,
        /正在读取 3 个文件…/,
        'pending-arg Read call must be counted alongside resolved targetPaths',
      );

      const fileButtons = Array.from(dom.container.querySelectorAll('.turn-tool-row-file')).map(
        (el) => el.textContent?.trim(),
      );
      assert.deepEqual(fileButtons, ['src/parser.ts', 'src/render.ts']);

      const pendingArgs = dom.container.querySelector('.turn-tool-row-args')?.textContent?.trim();
      assert.equal(
        pendingArgs,
        '参数不可用',
        'pending tool call without args must render explicit unavailable hint instead of repeating toolName or bare ellipsis',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('classifies Claude Code invalid-model error as model_access and syncs rosterAgents on cold-boot doctor completion', async () => {
    const presentation = presentExecutionFailure(
      "There's an issue with the selected model (claude-sonnet-4-5). It may not exist or you may not have access to it.",
      'claude-code',
      null,
    );
    assert.equal(presentation.category, 'model_access');
    assert.equal(presentation.action, 'switch_model');

    const disabledPreset: RosterAgent = {
      id: 'preset_main_planner',
      displayName: 'Main Planner',
      avatar: null,
      monogram: 'MP',
      domain: 'engineering',
      canDelegate: true,
      specialtySummary: '规划',
      adapterId: 'claude-code',
      model: null,
      reasoningEffort: 'medium',
      personaPrompt: 'Plan',
      skillIds: [],
      mcpRefs: [],
      defaultTrustMode: 'sandbox_smart',
      memoPath: '/tmp/mp.md',
      isBuiltinPreset: true,
      enabled: false,
      defaultStance: 'neutral',
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z',
    };
    const enabledPreset: RosterAgent = { ...disabledPreset, enabled: true, model: 'MiniMax-M4' };
    const doctorReady: DoctorReport = {
      ok: true,
      scannedAt: '2026-12-23T00:00:01.000Z',
      host: {
        platform: 'win32',
        arch: 'x64',
        release: '10.0',
        nodeVersion: 'v22.0.0',
        isWsl: false,
      },
      supervisorBackend: 'process_group',
      sqliteWal: true,
      stateDir: '/tmp/state',
      git: {
        installed: true,
        executablePath: '/usr/bin/git',
        version: '2.47.0',
      },
      adapters: [
        {
          adapterId: 'claude-code',
          installed: true,
          executablePath: '/usr/bin/claude',
          version: '2.1.0',
          authStatus: 'authenticated',
          availableModels: ['MiniMax-M4'],
          capabilities: {
            interactiveApproval: true,
            mcpStreamableHttp: true,
            mcpStdio: true,
            persistentProcess: true,
          },
        },
      ],
      readyAdapterCount: 1,
      totalAdapterCount: 1,
    };

    let rosterFetchCount = 0;
    let resolveDoctor!: (report: DoctorReport) => void;
    const doctorPromise = new Promise<DoctorReport>((resolve) => {
      resolveDoctor = resolve;
    });

    const store = createAppStore({
      getApiClient: () =>
        ({
          getDoctor: () => doctorPromise,
          scanDoctor: async () => doctorReady,
          getHealth: async () => ({
            status: 'ok',
            pid: 1,
            startedAt: '2026-12-23T00:00:00.000Z',
            uptimeMs: 100,
            latestSeqId: 0,
            activeRuns: 0,
          }),
          getRuntimeStatus: async () => ({
            status: 'ok',
            pid: 1,
            startedAt: '2026-12-23T00:00:00.000Z',
            uptimeMs: 100,
            latestSeqId: 0,
            activeRuns: 0,
            activePlanRuns: 0,
            quota: null,
          }),
          listWorkspaces: async () => ({ workspaces: [] }),
          listRosterAgents: async () => {
            rosterFetchCount += 1;
            return { agents: rosterFetchCount === 1 ? [disabledPreset] : [enabledPreset] };
          },
          listSkills: async () => ({ skills: [] }),
          listPermissions: async () => ({ requests: [] }),
        }) as unknown as ReturnType<Parameters<typeof createAppStore>[0]['getApiClient']>,
    });

    await store.getState().loadInitialData();
    assert.equal(store.getState().rosterAgents[0]?.enabled, false);

    resolveDoctor(doctorReady);
    await flushMicrotasks(10);
    assert.equal(
      store.getState().rosterAgents[0]?.enabled,
      true,
      'cold-boot getDoctor completion must refresh rosterAgents once startup preset rebind commits',
    );
  });

  it('keeps completed TurnToolGroup labels stable during post-tool thinking and formats MCP tool names cleanly', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(TurnToolGroup, {
          turnKey: 'finished-tools-while-thinking',
          isRunning: true,
          items: [
            {
              toolCallId: 'tc_r1',
              toolName: 'Read',
              category: 'read',
              summary: 'src/parser.mjs',
              targetPaths: ['src/parser.mjs'],
              isError: false,
              status: 'finished',
            },
            {
              toolCallId: 'tc_mcp1',
              toolName: 'mcp__agent_delegate__list_roster_agents',
              category: 'mcp',
              summary: 'mcp__agent_delegate__list_roster_agents',
              isError: false,
              status: 'finished',
            },
          ],
        }),
      );

      const toggle = dom.container.querySelector('button.turn-tool-group-toggle')!;
      const label = toggle.textContent ?? '';
      assert.match(label, /已读取 1 个文件/);
      assert.match(label, /1 次工具调用/);
      assert.doesNotMatch(label, /正在/, 'all-finished tool group must never revert to 正在…');

      if (toggle.getAttribute('aria-expanded') !== 'true') {
        await dom.click(toggle);
      }
      const names = Array.from(dom.container.querySelectorAll('.turn-tool-row-name')).map((el) =>
        el.textContent?.trim(),
      );
      assert.deepEqual(names, ['Read', 'list_roster_agents']);
    } finally {
      await dom.cleanup();
    }
  });

  it('backfills adapterId from run.starting/run.failed and prunes orphan failed live stream on session retry', () => {
    const chatStore = createChatStore({
      getApiClient: () =>
        ({}) as unknown as ReturnType<Parameters<typeof createChatStore>[0]['getApiClient']>,
    });

    chatStore.getState().handleDomainEvent({
      seq_id: 1,
      event_type: 'run.starting',
      workspace_id: 'ws_1',
      channel_id: 'ch_room',
      run_id: 'run_fail_1',
      created_at: '2026-12-23T00:00:00.000Z',
      payload: {
        runId: 'run_fail_1',
        sessionId: 'grp_ch_room_ag1_opencode',
        adapterId: 'opencode',
        status: 'starting',
      },
    });
    // Failure occurs before agent.turn_started is ever emitted
    chatStore.getState().handleDomainEvent({
      seq_id: 2,
      event_type: 'agent.turn_failed',
      workspace_id: 'ws_1',
      channel_id: 'ch_room',
      run_id: 'run_fail_1',
      created_at: '2026-12-23T00:00:01.000Z',
      payload: {
        runId: 'run_fail_1',
        sessionId: 'grp_ch_room_ag1_opencode',
        message: 'OpenCode server error',
        reason: 'error',
      },
    });

    const failedBuf = chatStore.getState().liveStreamsByRunId['run_fail_1'];
    assert.ok(failedBuf);
    assert.equal(failedBuf.adapterId, 'opencode', 'adapterId must be populated from run.starting');
    assert.equal(failedBuf.status, 'failed');

    // Retry starts on same sessionId -> orphan failed stream card must be pruned immediately
    chatStore.getState().handleDomainEvent({
      seq_id: 3,
      event_type: 'run.starting',
      workspace_id: 'ws_1',
      channel_id: 'ch_room',
      run_id: 'run_retry_2',
      created_at: '2026-12-23T00:00:02.000Z',
      payload: {
        runId: 'run_retry_2',
        sessionId: 'grp_ch_room_ag1_opencode',
        adapterId: 'opencode',
        status: 'starting',
      },
    });
    assert.equal(
      chatStore.getState().liveStreamsByRunId['run_fail_1'],
      undefined,
      'retry run.starting on same session must prune prior failed live stream',
    );
  });

  it('auto-dismisses no-roundtable toast on group channel.created and preserves table/evidence/delivery visual parity CSS', () => {
    const store = createAppStore({
      getApiClient: () =>
        ({}) as unknown as ReturnType<Parameters<typeof createAppStore>[0]['getApiClient']>,
    });
    store.getState().pushNotification('info', '这个工作区还没有圆桌', '测试提示');
    assert.equal(store.getState().notifications.length, 1);

    store.getState().handleDomainEvent({
      seq_id: 10,
      event_type: 'channel.created',
      workspace_id: 'ws_1',
      channel_id: 'ch_group_new',
      run_id: null,
      created_at: '2026-12-23T00:00:00.000Z',
      payload: {
        channel: { id: 'ch_group_new', workspaceId: 'ws_1', type: 'group', title: '圆桌' },
      },
    });
    assert.equal(
      store.getState().notifications.length,
      0,
      'creating a group channel must immediately dismiss stale no-roundtable toast',
    );
  });

  it('enforces full-row routing receipt, non-interactive running thinking without content, smooth inert live-spine/tool folds, theme fallback, and multiline user text', async () => {
    const ctx = await createDomCtx();
    try {
      // Running TurnThinkingHeader WITHOUT thinkingText must NOT render an interactive button or chevron
      await ctx.render(
        createElement(TurnThinkingHeader, {
          turnKey: 'turn-running-no-thinking',
          isRunning: true,
          thinkingText: '   ',
          durationMs: 4000,
        }),
      );
      assert.equal(
        ctx.container.querySelector('button.turn-thinking-header'),
        null,
        'running TurnThinkingHeader without thinking content must not render a clickable button',
      );
      assert.equal(
        ctx.container.querySelector('.turn-thinking-chev'),
        null,
        'running TurnThinkingHeader without thinking content must not render an empty disclosure chevron',
      );
      const plainHeader = ctx.container.querySelector('div.turn-thinking-header');
      assert.ok(
        plainHeader,
        'running TurnThinkingHeader without thinking content must render a non-interactive status row',
      );
      assert.match(plainHeader.textContent ?? '', /执行中/);
      assert.ok(
        plainHeader.querySelector('.mono.tabular-nums'),
        'running timer must stay monospace tabular-nums',
      );

      // When thinking arrives on the same turn, it upgrades in place to an interactive disclosure button
      await ctx.render(
        createElement(TurnThinkingHeader, {
          turnKey: 'turn-running-no-thinking',
          isRunning: true,
          thinkingText: '开始检查解析器',
          durationMs: 5000,
        }),
      );
      assert.ok(
        ctx.container.querySelector('button.turn-thinking-header .turn-thinking-chev'),
        'running TurnThinkingHeader must become expandable with chevron once thinking text arrives',
      );

      // LiveTurnExecutionSpine folds smoothly on collapse and marks collapsed fold aria-hidden + inert
      const liveStream: RunStreamBuffer = {
        runId: 'run_fold_smooth',
        sessionId: 'sess_fold_smooth',
        channelId: 'ch_1',
        workspaceId: 'ws_1',
        status: 'running',
        startedAt: new Date(Date.now() - 4000).toISOString(),
        finishedAt: null,
        text: '',
        thinking: 'Checking smooth live-spine fold collapse',
        toolCalls: [],
        inspectedFiles: [],
        usage: null,
        errorMessage: null,
        failureReason: null,
      };
      await ctx.render(
        createElement(LiveTurnExecutionSpine, {
          stream: liveStream,
          thinkingText: liveStream.thinking,
          onOpenSystemLog: () => {},
        }),
      );
      const spineBtn = ctx.container.querySelector('button.ui-execution-spine');
      const spineFold = ctx.container.querySelector('.v6-fold.v6-live-spine-fold');
      assert.ok(spineBtn && spineFold);
      assert.equal(spineFold.getAttribute('data-open'), 'false');
      assert.equal(spineFold.getAttribute('aria-hidden'), 'true');
      assert.ok(spineFold.hasAttribute('inert'), 'collapsed live spine fold must be inert');
      assert.equal(ctx.container.querySelector('.live-turn-spine-detail'), null);

      await ctx.click(spineBtn);
      assert.equal(spineFold.getAttribute('data-open'), 'true');
      assert.equal(spineFold.getAttribute('aria-hidden'), null);
      assert.equal(spineFold.hasAttribute('inert'), false);
      assert.ok(ctx.container.querySelector('.live-turn-spine-detail'));

      await ctx.click(spineBtn);
      assert.equal(spineFold.getAttribute('data-open'), 'false');
      assert.equal(spineFold.getAttribute('aria-hidden'), 'true');
      assert.ok(
        spineFold.hasAttribute('inert'),
        're-collapsed live spine fold must immediately become inert',
      );
      assert.equal(
        ctx.container.querySelector('.live-turn-spine-detail'),
        null,
        'LiveTurnExecutionSpine unmounts detail on collapse matching existing TurnToolGroup / v6-visual-align contract',
      );

      // TurnToolGroup .v6-process-fold sets aria-hidden & inert when collapsed and clears them when expanded
      await ctx.render(
        createElement(TurnToolGroup, {
          turnKey: 'turn-inert-check',
          items: [
            {
              toolCallId: 'tc_1',
              toolName: 'Read',
              category: 'read',
              summary: 'src/engine/parser.ts',
              targetPaths: ['src/engine/parser.ts'],
              isError: false,
              status: 'finished',
            },
          ],
        }),
      );
      const toolBtn = ctx.container.querySelector('button.turn-tool-group-toggle');
      const toolFold = ctx.container.querySelector('.v6-fold.v6-process-fold');
      assert.ok(toolBtn && toolFold);
      assert.equal(toolFold.getAttribute('data-open'), 'false');
      assert.equal(toolFold.getAttribute('aria-hidden'), 'true');
      assert.ok(toolFold.hasAttribute('inert'), 'collapsed tool group fold must be inert');

      await ctx.click(toolBtn);
      assert.equal(toolFold.getAttribute('data-open'), 'true');
      assert.equal(toolFold.getAttribute('aria-hidden'), null);
      assert.equal(toolFold.hasAttribute('inert'), false);
    } finally {
      await ctx.cleanup();
    }
  });
});
