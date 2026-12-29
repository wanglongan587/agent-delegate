import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  Channel,
  EventEnvelope,
  Message,
  RosterAgent,
  TaskRoutingGroup,
  TaskRoutingReceipt,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { AppTopologyModal } from '../../app/AppTopologyModal.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { TaskRoutingReceiptBar } from '../roster-library/index.js';
import { DelegationFlowPanel, DelegationLiveSidebar } from './index.js';
import {
  applyDomainEventToTraceFrame,
  buildDelegationTraceFrameFromReceipt,
  buildDelegationTraceFrameFromRule,
  buildIdleGroupOverviewFrame,
} from './trace-model.js';
import {
  computeFocusNodeSet,
  computeLineage,
  getEffectiveNodeStates,
  remapEdgesForView,
} from './trace-graph-ops.js';
import {
  ARROW_TIP_OVERHANG,
  collectObstacleRects,
  computeEdgeGeometry,
  findBestBadgePlacement,
  measureLayoutMetrics,
  toneArrowId,
  toneColorVar,
} from './topology-geometry.js';
import {
  type ActivePathAnim,
  type HoverFocus,
  renderTopologySvg,
  stepFlowAnimation,
} from './topology-svg-renderer.js';
import {
  BASE_FLOW_EDGES,
  BASE_FLOW_NODES,
  describeTopologyPattern,
  FLOW_DRY_RUN_SAMPLES,
  FLOW_LANES,
  hydrateFlowNodes,
  type DelegationStepItem,
  type DelegationTraceFrame,
  type EdgeTone,
  type FlowCanvasMode,
  type FlowEdgeSpec,
  type FlowNodeSpec,
  type FlowNodeView,
  type NodeVisualTone,
  type TurnTraceStatus,
} from './trace-types.js';

const NOW = '2026-12-26T00:00:00.000Z';
const mkAgent = (
  id: string,
  displayName: string,
  monogram: string,
  adapterId: RosterAgent['adapterId'],
  model: string,
  o: Partial<RosterAgent> = {},
): RosterAgent => ({
  id,
  displayName,
  avatar: null,
  monogram,
  domain: 'engineering',
  canDelegate: false,
  specialtySummary: displayName,
  permissionMode: 'workspace_write',
  executionTarget: 'headless_cli',
  adapterId,
  model,
  reasoningEffort: 'high',
  personaPrompt: displayName,
  skillIds: [],
  mcpRefs: [],
  memoPath: null,
  defaultTrustMode: 'sandbox_smart',
  defaultStance: 'neutral',
  isBuiltinPreset: true,
  enabled: true,
  createdAt: NOW,
  updatedAt: NOW,
  ...o,
});

const ROSTER: readonly RosterAgent[] = [
  mkAgent('preset_main_planner', 'MP 主规划器', 'MP', 'codex', 'gpt-5.4', {
    canDelegate: true,
    permissionMode: 'readonly_review',
    reasoningEffort: 'xhigh',
  }),
  mkAgent('preset_frontend_executor', 'FE 前端专家', 'FE', 'antigravity', 'gemini-2.5-pro'),
  mkAgent('preset_backend_executor', 'BE 后端核心', 'BE', 'claude-code', 'claude-sonnet-4-6'),
  mkAgent('preset_code_reviewer', 'CR 独立复核', 'CR', 'codex', 'gpt-5.4', {
    permissionMode: 'readonly_review',
    reasoningEffort: 'xhigh',
  }),
];

const GROUP: TaskRoutingGroup = {
  id: 'rg_test',
  workspaceId: null,
  name: '默认路由组',
  note: '',
  revision: 1,
  classifierConfig: { mode: 'auto_fast', model: null, confidenceThreshold: 0.6 },
  mainPlannerRoleId: 'preset_main_planner',
  fallbackPlannerRoleIds: [],
  candidateRolePoolIds: ROSTER.map((r) => r.id),
  rules: [
    {
      id: 'rule_fe',
      enabled: true,
      priority: 1,
      name: '前端页面开发',
      conditions: [{ kind: 'category', values: ['frontend'] }],
      executionMode: 'direct_specialist',
      targetRoleIds: ['preset_frontend_executor'],
      effortOverride: 'high',
      verifyReviewerRoleId: 'preset_code_reviewer',
    },
  ],
  updatedAt: NOW,
};

const RECEIPT_FE: TaskRoutingReceipt = {
  routingGroupId: 'rg_test',
  tier: 'L1',
  matchedRuleId: 'rule_fe',
  matchedRuleIndex: 1,
  matchedRuleName: '前端页面开发',
  executionMode: 'direct_specialist',
  selectedRoleId: 'preset_frontend_executor',
  selectedRoleName: 'FE 前端专家',
  selectedRoleMonogram: 'FE',
  selectedAdapterId: 'antigravity',
  selectedModel: 'gemini-2.5-pro',
  selectedEffort: 'high',
  readOnly: false,
  usedFallbackFromRoleId: null,
  usedFallbackReason: null,
  verifyReviewerRoleId: 'preset_code_reviewer',
  verifyReviewerRoleName: 'CR 独立复核',
  isVerificationTurn: false,
  difficulty: 'medium',
  category: 'frontend',
  isCrossDomainMultiStep: false,
  reason: '命中前端规则',
  latencyMs: 9,
};

const RECEIPT_MANUAL_OVERRIDE: TaskRoutingReceipt = {
  ...RECEIPT_FE,
  selectedAdapterId: 'codex',
  selectedModel: 'gpt-6.3-astra',
  selectedEffort: 'xhigh',
  manualOverride: true,
  reason: '命中前端规则；已按本轮手选覆盖为 Codex (gpt-6.3-astra)',
};

const PLANNER_CHANNEL: Channel = {
  id: 'ch_planner_1',
  workspaceId: 'ws_1',
  type: 'planner',
  title: '修复对话流',
  pinned: false,
  plannerAgentId: null,
  activePlanId: null,
  defaultRoleId: null,
  sessionAdapterOverride: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  isolationMode: 'local',
  autoApprovePlans: false,
  createdAt: NOW,
  updatedAt: NOW,
};

const DOM_KEYS = [
  'window',
  'document',
  'location',
  'HTMLElement',
  'Element',
  'Node',
  'HTMLInputElement',
  'Event',
  'KeyboardEvent',
  'MouseEvent',
  'ResizeObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
] as const;
let activeCleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (activeCleanup) {
    await activeCleanup();
    activeCleanup = null;
  }
});

async function mountDom() {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const prev = new Map<string, PropertyDescriptor | undefined>(
    DOM_KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  const vals: Record<(typeof DOM_KEYS)[number], unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    HTMLInputElement: win.HTMLInputElement,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const k of DOM_KEYS)
    Object.defineProperty(globalThis, k, { value: vals[k], configurable: true, writable: true });
  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);
  const tick = () => new Promise((r) => setTimeout(r, 0));
  activeCleanup = async () => {
    await act(async () => {
      root.unmount();
      await tick();
    });
    container.remove();
    await win.happyDOM.close();
    for (const k of DOM_KEYS) {
      const d = prev.get(k);
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
    useAppStore.setState({
      topologySidebarOpen: false,
      pinnedTopologySelection: null,
      topologyModalState: null,
      latestRoutingReceiptByChannelId: {},
    });
  };
  return {
    container,
    render: (el: ReturnType<typeof createElement>) =>
      act(async () => {
        root.render(el);
        await tick();
      }),
    click: (el: Element) =>
      act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await tick();
      }),
  };
}

describe('delegation-flow trace model & geometry', () => {
  it('classifies topology patterns and builds honest running/completed/failed conversation frames', () => {
    assert.equal(describeTopologyPattern(RECEIPT_FE).kind, 'direct_review');
    assert.equal(
      describeTopologyPattern({
        ...RECEIPT_FE,
        verifyReviewerRoleId: null,
        verifyReviewerRoleName: null,
      }).kind,
      'direct',
    );
    assert.equal(
      describeTopologyPattern({ ...RECEIPT_FE, readOnly: true }).kind,
      'readonly_review',
    );
    assert.equal(
      describeTopologyPattern({ ...RECEIPT_FE, executionMode: 'planner_dag' }).kind,
      'planner_dag',
    );
    assert.equal(
      describeTopologyPattern({ ...RECEIPT_FE, isVerificationTurn: true }).kind,
      'verification',
    );

    const status: TurnTraceStatus = 'running';
    const runningLocal: DelegationTraceFrame = buildDelegationTraceFrameFromReceipt(
      RECEIPT_MANUAL_OVERRIDE,
      {
        group: GROUP,
        rosterAgents: ROSTER,
        entryNodeId: 'e_chat',
        turnStatus: status,
        isolationMode: 'local',
      },
    );
    assert.ok(!runningLocal.badge.includes('试算命中'));
    assert.ok(runningLocal.badge.includes('本轮手选'));
    assert.equal(runningLocal.nodes['int'], undefined);
    assert.equal(runningLocal.nodes['diff'], 'pending');
    assert.equal(runningLocal.nodes['eng_cx'], 'active');
    assert.equal(runningLocal.engineOverrides?.['eng_cx']?.model, 'gpt-6.3-astra');
    assert.equal(runningLocal.engineOverrides?.['eng_cx']?.manualOverride, true);
    const stepNums = runningLocal.edges
      .map((e) => e.stepNum)
      .filter((n): n is number => n !== undefined);
    assert.deepEqual(stepNums, [1, 2, 3, 4, 5]);

    const failedLocal = buildDelegationTraceFrameFromReceipt(RECEIPT_FE, {
      group: GROUP,
      rosterAgents: ROSTER,
      entryNodeId: 'e_chat',
      turnStatus: 'failed',
      isolationMode: 'local',
    });
    assert.equal(failedLocal.tone, 'del');
    assert.equal(failedLocal.nodes['fe'], 'del');
    assert.equal(failedLocal.nodes['diff'], 'blocked');
    const step3: DelegationStepItem | undefined = failedLocal.steps.find((s) => s.step === 3);
    assert.equal(step3?.status, 'failed');

    const worktreeDirect = buildDelegationTraceFrameFromReceipt(RECEIPT_FE, {
      group: GROUP,
      rosterAgents: ROSTER,
      entryNodeId: 'e_chat',
      turnStatus: 'completed',
      isolationMode: 'worktree',
    });
    assert.equal(worktreeDirect.nodes['int'], 'add');
    assert.equal(worktreeDirect.nodes['diff'], 'add');
    assert.ok(
      worktreeDirect.edges.some((e) => e.from === 'int' && e.to === 'cr' && e.route === 'top-rail'),
    );
    assert.ok(
      worktreeDirect.edges.some(
        (e) => e.from === 'int' && e.to === 'diff' && e.route === 'vertical-down',
      ),
    );

    const failover = buildDelegationTraceFrameFromReceipt(
      {
        ...RECEIPT_FE,
        executionMode: 'planner_dag',
        selectedRoleId: 'preset_main_planner',
        selectedRoleName: 'MP 主规划器',
        selectedRoleMonogram: 'MP',
        selectedAdapterId: 'codex',
        readOnly: true,
      },
      {
        group: GROUP,
        rosterAgents: ROSTER,
        faults: { claudeRateLimited: true, agyQuotaBlocked: false },
      },
    );
    assert.equal(failover.nodes['eng_cl'], 'blocked');
    assert.equal(failover.nodes['eng_oc'], 'pending');
    assert.ok(
      failover.edges.some((e) => e.from === 'be' && e.to === 'eng_oc' && e.tone === 'opencode'),
    );

    const ruleFrame = buildDelegationTraceFrameFromRule(GROUP.rules[0]!, 0, {
      group: GROUP,
      rosterAgents: ROSTER,
    });
    assert.equal(ruleFrame.source, 'rule_preview');
    assert.equal(ruleFrame.matchedRuleId, 'rule_fe');

    const permEv: EventEnvelope = {
      seq_id: 9,
      event_type: 'permission.requested',
      workspace_id: 'ws_1',
      channel_id: 'ch_1',
      run_id: null,
      created_at: NOW,
      payload: { adapterId: 'claude-code', command: 'rm -rf /tmp' },
    };
    const wsFrame = applyDomainEventToTraceFrame(worktreeDirect, permEv);
    assert.equal(wsFrame?.tone, 'attend');
    assert.equal(wsFrame?.nodes['inbox'], 'attend');

    const view: FlowNodeView = 'merged';
    const mergedEdges: FlowEdgeSpec[] = remapEdgesForView(
      worktreeDirect.edges,
      worktreeDirect.nodes,
      view,
      false,
    );
    assert.ok(!mergedEdges.some((e) => e.from === 'eng_ag' || e.to === 'eng_ag'));
    assert.ok(mergedEdges.some((e) => e.from === 'fe' && e.to === 'int'));
  });

  it('hydrates idle overview frames, lineage helpers, and SVG layout geometry calculations', async () => {
    assert.equal(FLOW_LANES.length, 5);
    assert.ok(FLOW_DRY_RUN_SAMPLES.length >= 3);
    assert.ok(BASE_FLOW_EDGES.length > 0 && BASE_FLOW_NODES['router'] !== undefined);

    const idle = buildIdleGroupOverviewFrame(GROUP, ROSTER);
    const hydrated: Record<string, FlowNodeSpec> = hydrateFlowNodes(ROSTER, GROUP, null, null);
    assert.equal(hydrated['fe']?.name, 'FE 前端专家');
    const mode: FlowCanvasMode = 'overview';
    const effective: Record<string, NodeVisualTone> = getEffectiveNodeStates(idle, mode, 'split');
    assert.equal(effective['router'], 'active');
    const focusIds = computeFocusNodeSet(idle, 'split');
    assert.ok(focusIds.has('router'));
    const lineage = computeLineage(['router'], BASE_FLOW_EDGES);
    assert.ok(lineage.lineageNodes.has('fe'));

    const tone: EdgeTone = 'review';
    assert.equal(toneColorVar(tone), 'var(--sig-review)');
    assert.equal(toneArrowId('df1', tone), 'url(#df1-arrow-review)');

    const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1200, height: 800 });
    const prevHtmlEl = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
    Object.defineProperty(globalThis, 'HTMLElement', {
      value: win.HTMLElement,
      configurable: true,
      writable: true,
    });
    try {
      const vp = win.document.createElement('div') as unknown as HTMLElement;
      const grid = win.document.createElement('div') as unknown as HTMLElement;
      const svg = win.document.createElementNS(
        'http://www.w3.org/2000/svg',
        'svg',
      ) as unknown as SVGSVGElement;
      const nodeA = win.document.createElement('div') as unknown as HTMLElement;
      nodeA.className = 'df-node';
      nodeA.dataset['nodeId'] = 'e_chat';
      const nodeB = win.document.createElement('div') as unknown as HTMLElement;
      nodeB.className = 'df-node';
      nodeB.dataset['nodeId'] = 'router';
      Object.defineProperty(nodeA, 'offsetParent', { value: vp });
      Object.defineProperty(nodeB, 'offsetParent', { value: vp });
      nodeA.getBoundingClientRect = () =>
        ({
          left: 20,
          right: 160,
          top: 80,
          bottom: 130,
          width: 140,
          height: 50,
          x: 20,
          y: 80,
          toJSON() {},
        }) as DOMRect;
      nodeB.getBoundingClientRect = () =>
        ({
          left: 240,
          right: 380,
          top: 80,
          bottom: 130,
          width: 140,
          height: 50,
          x: 240,
          y: 80,
          toJSON() {},
        }) as DOMRect;
      vp.appendChild(grid);
      grid.appendChild(nodeA);
      grid.appendChild(nodeB);

      const metrics = measureLayoutMetrics(vp, grid, svg, null);
      const geom = computeEdgeGeometry(
        { id: 'e1', from: 'e_chat', to: 'router', route: 'forward', tone: 'verify' },
        vp,
        grid,
        metrics,
        'focus',
        false,
      );
      assert.ok(geom?.d.startsWith('M '));
      const obs = collectObstacleRects(vp, new Set(['e_chat']));
      assert.ok(obs.length >= 2);
      const pathEl = win.document.createElementNS(
        'http://www.w3.org/2000/svg',
        'path',
      ) as unknown as SVGPathElement;
      const placed = findBestBadgePlacement(pathEl, 120, geom!, 28, 22, obs, [], 800, 400);
      assert.equal(placed.boxW, 28);
    } finally {
      await win.happyDOM.close();
      if (prevHtmlEl) Object.defineProperty(globalThis, 'HTMLElement', prevHtmlEl);
      else Reflect.deleteProperty(globalThis, 'HTMLElement');
    }
  });

  it('maps Backend (BA) and Frontend (FR/claude-code) consistently in trace model and role overrides', async () => {
    const legacyRoster: readonly RosterAgent[] = [
      mkAgent('preset_main_planner', 'Main Planner', 'MP', 'codex', 'gpt-5.4', {
        canDelegate: true,
      }),
      mkAgent(
        'preset_backend_executor',
        'Backend Executor',
        'BA',
        'claude-code',
        'claude-sonnet-4-6',
        {
          specialtySummary: 'Server, database, API',
        },
      ),
      mkAgent(
        'preset_frontend_executor',
        'Frontend Executor',
        'FR',
        'claude-code',
        'claude-sonnet-4-6',
        {
          specialtySummary: 'UI components, state stores',
        },
      ),
      mkAgent('preset_code_reviewer', 'Code Reviewer', 'CR', 'codex', 'gpt-5.4', {
        permissionMode: 'readonly_review',
      }),
    ];
    const nodes = hydrateFlowNodes(legacyRoster, GROUP, null, null);
    assert.equal(nodes['be']?.name, 'Backend Executor');
    assert.equal(nodes['fe']?.name, 'Frontend Executor');
    const feReceipt: TaskRoutingReceipt = {
      ...RECEIPT_MANUAL_OVERRIDE,
      selectedRoleId: 'preset_frontend_executor',
      selectedRoleName: 'Frontend Executor',
      selectedRoleMonogram: 'FR',
      selectedAdapterId: 'antigravity',
      selectedModel: 'gemini-4-neon-xhigh',
      verifyReviewerRoleId: 'preset_code_reviewer',
      verifyReviewerRoleName: 'Code Reviewer',
    };
    const frame = buildDelegationTraceFrameFromReceipt(feReceipt, {
      group: GROUP,
      rosterAgents: legacyRoster,
      entryNodeId: 'e_chat',
      turnStatus: 'running',
    });
    assert.equal(frame.nodes['fe'], 'active');
    assert.equal(frame.nodes['be'], undefined);
    assert.equal(frame.roleOverrides?.['fe']?.name, 'Frontend Executor');

    const customRoster: readonly RosterAgent[] = [
      mkAgent('custom_be', 'Backend Executor', 'BA', 'claude-code', 'claude-sonnet-4-6'),
      mkAgent('custom_fe', 'Frontend Executor', 'FR', 'claude-code', 'claude-sonnet-4-6'),
      mkAgent('custom_atlas', 'Atlas Worker', 'AW', 'claude-code', 'claude-sonnet-4-6'),
    ];
    const customNodes = hydrateFlowNodes(customRoster, null, null, null);
    assert.equal(customNodes['be']?.name, 'Backend Executor');
    assert.equal(customNodes['fe']?.name, 'Frontend Executor');
    const atlasFrame = buildDelegationTraceFrameFromReceipt(
      {
        ...feReceipt,
        selectedRoleId: 'custom_atlas',
        selectedRoleName: 'Atlas Worker',
        selectedRoleMonogram: 'AW',
      },
      { rosterAgents: customRoster, entryNodeId: 'e_chat', turnStatus: 'running' },
    );
    assert.equal(atlasFrame.roleOverrides?.['be']?.name, 'Atlas Worker');

    const dom = await mountDom();
    await act(async () => {
      useAppStore.setState({ rosterAgents: [...legacyRoster], theme: 'light' });
    });
    await dom.render(
      createElement(DelegationFlowPanel, {
        mode: 'conversation',
        variant: 'theater',
        group: GROUP,
        rosterAgents: legacyRoster,
        doctorReport: null,
        driversModels: null,
        initialReceipt: feReceipt,
        turnStatus: 'running',
        defaultInspectorOpen: true,
      }),
    );
    const activeRole = dom.container.querySelector(
      '.df-lane[data-lane="roles"] .df-node.is-active .df-node__name',
    );
    assert.equal(activeRole?.textContent, 'Frontend Executor');
    assert.ok(
      dom.container.querySelector('.df-inspector')?.textContent?.includes('Frontend Executor'),
    );
    assert.equal(
      dom.container
        .querySelector('.df-lane[data-lane="roles"] .df-node[data-node-id="be"]')
        ?.classList.contains('is-active'),
      false,
    );
  });

  it('studio panel removes demo scenarios & playback controls while keeping real dry-run and overview toggle', async () => {
    const dom = await mountDom();
    await act(async () => {
      useAppStore.setState({ rosterAgents: [...ROSTER], theme: 'light' });
    });
    let lastPrompt = '';
    const renderPanel = (receipt: TaskRoutingReceipt | null, seq: number) =>
      dom.render(
        createElement(DelegationFlowPanel, {
          mode: 'studio',
          group: GROUP,
          rosterAgents: ROSTER,
          doctorReport: null,
          driversModels: null,
          dryRunPrompt: lastPrompt,
          onChangeDryRunPrompt: (p) => {
            lastPrompt = p;
          },
          dryRunning: false,
          dryRunReceipt: receipt,
          dryRunSeq: seq,
          onDryRun: (p) => {
            lastPrompt = p;
          },
        }),
      );
    await renderPanel(null, 0);
    const canvas = dom.container.querySelector('[data-testid="delegation-flow-canvas"]')!;
    assert.equal(canvas.getAttribute('data-canvas-mode'), 'overview');
    assert.equal(dom.container.querySelector('.df-scenario-pill'), null);
    assert.equal(dom.container.querySelector('.df-frame-dot'), null);
    assert.equal(dom.container.querySelector('.df-fault-btn'), null);
    assert.ok(
      !dom.container
        .querySelector<HTMLInputElement>('.df-dryrun-input')!
        .placeholder.includes('/api/routing-groups/dry-run'),
    );
    await dom.click(dom.container.querySelector('[data-act="df-dry-run-submit"]')!);
    await renderPanel(RECEIPT_FE, 1);
    assert.equal(canvas.getAttribute('data-canvas-mode'), 'focus');
    assert.equal(dom.container.querySelector('[data-act="df-toggle-canvas-mode"]'), null);
    const overviewTab = Array.from(dom.container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '完整拓扑',
    )!;
    await dom.click(overviewTab);
    assert.equal(canvas.getAttribute('data-canvas-mode'), 'overview');
    const frameWithTime = buildDelegationTraceFrameFromReceipt(RECEIPT_MANUAL_OVERRIDE, {
      group: GROUP,
      rosterAgents: ROSTER,
      entryNodeId: 'e_chat',
      turnStatus: 'completed',
      startedAt: NOW,
    });
    const d = new Date(NOW);
    assert.equal(
      frameWithTime.steps[0]?.meta,
      `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`,
    );
  });

  it('routes forward curves with horizontal entry/exit lead segments and monotonic control handles', async () => {
    const prevHtmlEl = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
    const win = new Window({ url: 'http://localhost:4310/' });
    Object.defineProperty(globalThis, 'HTMLElement', {
      configurable: true,
      value: win.HTMLElement,
    });
    try {
      const vp = win.document.createElement('div') as unknown as HTMLElement;
      const grid = win.document.createElement('div') as unknown as HTMLElement;
      const svg = win.document.createElementNS(
        'http://www.w3.org/2000/svg',
        'svg',
      ) as unknown as SVGSVGElement;
      const nodeA = win.document.createElement('div') as unknown as HTMLElement;
      nodeA.className = 'df-node';
      nodeA.dataset['nodeId'] = 'router';
      const nodeB = win.document.createElement('div') as unknown as HTMLElement;
      nodeB.className = 'df-node';
      nodeB.dataset['nodeId'] = 'fe';
      Object.defineProperty(nodeA, 'offsetParent', { value: vp });
      Object.defineProperty(nodeB, 'offsetParent', { value: vp });
      vp.appendChild(grid);
      grid.appendChild(nodeA);
      grid.appendChild(nodeB);
      const metrics = measureLayoutMetrics(vp, grid, svg, null);

      for (const gap of [28, 44, 68]) {
        nodeA.getBoundingClientRect = () =>
          ({
            left: 20,
            right: 160,
            top: 80,
            bottom: 130,
            width: 140,
            height: 50,
            x: 20,
            y: 80,
            toJSON() {},
          }) as DOMRect;
        nodeB.getBoundingClientRect = () =>
          ({
            left: 160 + gap,
            right: 300 + gap,
            top: 140,
            bottom: 190,
            width: 140,
            height: 50,
            x: 160 + gap,
            y: 140,
            toJSON() {},
          }) as DOMRect;
        const g = computeEdgeGeometry(
          { id: 'dr-2', from: 'router', to: 'fe', route: 'forward', tone: 'add' },
          vp,
          grid,
          metrics,
          'focus',
          false,
        )!;
        const m = g.d.match(
          /^M ([\d.-]+) ([\d.-]+) L ([\d.-]+) ([\d.-]+) C ([\d.-]+) ([\d.-]+), ([\d.-]+) ([\d.-]+), ([\d.-]+) ([\d.-]+) L ([\d.-]+) ([\d.-]+)$/,
        );
        assert.ok(m, `Expected flat-lead cubic path for gap=${gap}, got: ${g.d}`);
        const [, x0, y0, x1, y1, cx1, cy1, cx2, cy2, x2, y2, x3, y3] = m.map(Number);
        assert.equal(y0, y1);
        assert.equal(y0, cy1);
        assert.equal(y2, y3);
        assert.equal(cy2, y3);
        assert.ok(
          x1! > x0! && cx1! >= x1! && cx2! >= cx1! && x2! >= cx2! && x3! > x2!,
          `Non-monotonic x for gap=${gap}: ${g.d}`,
        );
      }
      nodeB.getBoundingClientRect = () =>
        ({
          left: 220,
          right: 360,
          top: 80,
          bottom: 130,
          width: 140,
          height: 50,
          x: 220,
          y: 80,
          toJSON() {},
        }) as DOMRect;
      const flat = computeEdgeGeometry(
        { id: 'dr-1', from: 'router', to: 'fe', route: 'forward', tone: 'add' },
        vp,
        grid,
        metrics,
        'focus',
        false,
      )!;
      assert.match(flat.d, /^M [\d.-]+ [\d.-]+ L [\d.-]+ [\d.-]+$/);
    } finally {
      await win.happyDOM.close();
      if (prevHtmlEl) Object.defineProperty(globalThis, 'HTMLElement', prevHtmlEl);
      else Reflect.deleteProperty(globalThis, 'HTMLElement');
    }
  });

  it('renders SVG topology edges and steps animation particles without rebuilding hover targets', async () => {
    const win = new Window({ url: 'http://localhost:4310/' });
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const prevHtmlEl = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document });
    Object.defineProperty(globalThis, 'HTMLElement', {
      configurable: true,
      value: win.HTMLElement,
    });
    try {
      const vp = win.document.createElement('div') as unknown as HTMLDivElement;
      const grid = win.document.createElement('div') as unknown as HTMLDivElement;
      const svg = win.document.createElementNS(
        'http://www.w3.org/2000/svg',
        'svg',
      ) as unknown as SVGSVGElement;
      const defs = win.document.createElementNS(
        'http://www.w3.org/2000/svg',
        'defs',
      ) as unknown as SVGDefsElement;
      const baseG = win.document.createElementNS(
        'http://www.w3.org/2000/svg',
        'g',
      ) as unknown as SVGGElement;
      const activeG = win.document.createElementNS(
        'http://www.w3.org/2000/svg',
        'g',
      ) as unknown as SVGGElement;
      const partG = win.document.createElementNS(
        'http://www.w3.org/2000/svg',
        'g',
      ) as unknown as SVGGElement;
      const labelG = win.document.createElementNS(
        'http://www.w3.org/2000/svg',
        'g',
      ) as unknown as SVGGElement;
      const mkNode = (id: string, left: number) => {
        const el = win.document.createElement('div') as unknown as HTMLElement;
        el.className = 'df-node';
        el.dataset['nodeId'] = id;
        Object.defineProperty(el, 'offsetParent', { value: vp });
        el.getBoundingClientRect = () =>
          ({
            left,
            right: left + 140,
            top: 80,
            bottom: 130,
            width: 140,
            height: 50,
            x: left,
            y: 80,
            toJSON() {},
          }) as DOMRect;
        return el;
      };
      vp.appendChild(grid);
      grid.appendChild(mkNode('e_chat', 20));
      grid.appendChild(mkNode('router', 220));
      svg.append(defs, baseG, activeG, partG, labelG);
      vp.appendChild(svg);

      const frame = buildDelegationTraceFrameFromReceipt(RECEIPT_FE, {
        group: GROUP,
        rosterAgents: ROSTER,
        entryNodeId: 'e_chat',
        turnStatus: 'running',
      });
      const hovers: Array<HoverFocus | null> = [];
      const anims: ActivePathAnim[] = renderTopologySvg({
        vp,
        grid,
        svg,
        gridSvg: null,
        defs,
        baseG,
        activeG,
        partG,
        labelG,
        frame,
        effectiveNodes: frame.nodes,
        visibleLaneIds: ['entry', 'triage'],
        canvasMode: 'focus',
        nodeView: 'split',
        reducedMotion: false,
        theme: 'light',
        svgPrefix: 't1',
        onHover: (h) => hovers.push(h),
        onSelectEdge: () => {},
      });
      assert.ok(activeG.children.length >= 1);
      assert.ok(Array.isArray(anims));
      stepFlowAnimation(anims, 0.25);
      assert.equal(hovers.length, 0);
    } finally {
      await win.happyDOM.close();
      if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
      else Reflect.deleteProperty(globalThis, 'document');
      if (prevHtmlEl) Object.defineProperty(globalThis, 'HTMLElement', prevHtmlEl);
      else Reflect.deleteProperty(globalThis, 'HTMLElement');
    }
  });

  it('supports conversation modal simplification, real selectedModel/manual override display, Esc focus return, and pinned right live sidebar', async () => {
    const dom = await mountDom();
    await act(async () => {
      useAppStore.setState({
        rosterAgents: [...ROSTER],
        theme: 'light',
        activeRoutingGroupByScope: {
          __global__: { persisted: true, inheritedFromGlobal: false, group: GROUP },
        },
        latestRoutingReceiptByChannelId: {},
      });
    });
    const persistedMsg: Message = {
      id: 42,
      channelId: PLANNER_CHANNEL.id,
      senderType: 'agent',
      senderAgentId: 'preset_frontend_executor',
      content: '已完成页面改造',
      metadata: { routingReceipt: RECEIPT_MANUAL_OVERRIDE },
      createdAt: NOW,
    };
    await dom.render(
      createElement(
        'div',
        null,
        createElement(TaskRoutingReceiptBar, {
          receipt: RECEIPT_MANUAL_OVERRIDE,
          turnStatus: 'completed',
          isolationMode: 'local',
          startedAt: NOW,
          channelId: PLANNER_CHANNEL.id,
          messageId: persistedMsg.id,
        }),
        createElement(DelegationLiveSidebar, {
          activeChannel: PLANNER_CHANNEL,
          messages: [persistedMsg],
          channelLiveStreams: [],
        }),
        createElement(AppTopologyModal),
      ),
    );
    assert.ok(dom.container.textContent?.includes('直派 + 复核'));
    assert.ok(dom.container.textContent?.includes('本轮手选'));

    const openBtn = dom.container.querySelector<HTMLButtonElement>(
      '[data-act="receipt-open-topology"]',
    )!;
    openBtn.focus();
    await dom.click(openBtn);
    const modal = globalThis.document.querySelector('.df-theater-modal');
    assert.ok(modal?.textContent?.includes('本轮委派拓扑 · 专职直派 + 自动复核'));
    assert.ok(modal!.textContent?.includes('gpt-6.3-astra'));
    assert.equal(modal!.querySelector('[data-act="df-modal-theme-toggle"]'), null);
    assert.equal(modal!.querySelector('[data-act="df-modal-reduced-motion"]'), null);
    assert.equal(modal!.querySelector('.df-dryrun-bar'), null);
    assert.equal(modal!.querySelector('.df-scenario-pill'), null);
    assert.equal(modal!.querySelector<HTMLDetailsElement>('.df-inspector__details')?.open, false);

    await act(async () => {
      globalThis.document.dispatchEvent(
        new globalThis.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.equal(globalThis.document.querySelector('.df-theater-modal'), null);
    assert.equal(globalThis.document.activeElement, openBtn);

    await dom.click(
      dom.container.querySelector<HTMLButtonElement>('[data-act="receipt-pin-topology"]')!,
    );
    const sidebar = dom.container.querySelector('[data-testid="delegation-live-sidebar"]');
    assert.ok(
      sidebar?.textContent?.includes('专职直派 + 自动复核') &&
        sidebar.textContent.includes('gpt-6.3-astra'),
    );
    assert.ok(sidebar!.querySelector('[data-testid="df-sidebar-mini-topo"]'));

    await act(async () => {
      useAppStore.setState({
        latestRoutingReceiptByChannelId: {
          [PLANNER_CHANNEL.id]: {
            ...RECEIPT_FE,
            executionMode: 'planner_dag',
            selectedRoleName: 'MP 主规划器',
            selectedAdapterId: 'claude-code',
            selectedModel: 'claude-sonnet-4-6',
            verifyReviewerRoleId: null,
            verifyReviewerRoleName: null,
          },
        },
      });
    });
    await dom.click(
      dom.container.querySelector<HTMLButtonElement>('[data-act="df-sidebar-follow-latest"]')!,
    );
    await dom.render(
      createElement(DelegationLiveSidebar, {
        activeChannel: PLANNER_CHANNEL,
        messages: [persistedMsg],
        channelLiveStreams: [],
        activePlanSubtasks: [
          {
            id: 'sub_1',
            planId: 'plan_1',
            title: '前端改造',
            prompt: 'fe',
            status: 'merged',
            dependsOn: [],
            allowPaths: [],
            optional: false,
            assigneeRosterId: 'preset_frontend_executor',
            ephemeralSpec: null,
            verifyCommand: null,
            orderIndex: 0,
            createdAt: NOW,
            updatedAt: NOW,
          } as never,
          {
            id: 'sub_2',
            planId: 'plan_1',
            title: '后端修复',
            prompt: 'be',
            status: 'running',
            dependsOn: [],
            allowPaths: [],
            optional: false,
            assigneeRosterId: 'preset_backend_executor',
            ephemeralSpec: null,
            verifyCommand: null,
            orderIndex: 1,
            createdAt: NOW,
            updatedAt: NOW,
          } as never,
        ],
        pendingPermissionCount: 1,
      }),
    );
    const liveSidebar = dom.container.querySelector('[data-testid="delegation-live-sidebar"]');
    assert.ok(
      liveSidebar?.textContent?.includes('MP 主规划器') &&
        liveSidebar.textContent.includes('1/2 完成'),
    );
    assert.ok(liveSidebar?.querySelector('[data-testid="df-sidebar-permission-alert"]'));

    await dom.click(
      dom.container.querySelector<HTMLButtonElement>('[data-act="df-sidebar-close"]')!,
    );
    assert.equal(dom.container.querySelector('[data-testid="delegation-live-sidebar"]'), null);
  });

  it('keeps hovered edge chip DOM intact without rebuilding SVG and widens theater modal', async () => {
    const dom = await mountDom();
    await act(async () => {
      useAppStore.setState({
        rosterAgents: [...ROSTER],
        theme: 'light',
        activeRoutingGroupByScope: {
          __global__: { persisted: true, inheritedFromGlobal: false, group: GROUP },
        },
      });
    });
    await dom.render(
      createElement(
        'div',
        null,
        createElement(TaskRoutingReceiptBar, {
          receipt: RECEIPT_MANUAL_OVERRIDE,
          turnStatus: 'running',
          isolationMode: 'local',
          startedAt: NOW,
          channelId: PLANNER_CHANNEL.id,
          messageId: 99,
        }),
        createElement(AppTopologyModal),
      ),
    );
    await dom.click(
      dom.container.querySelector<HTMLButtonElement>('[data-act="receipt-open-topology"]')!,
    );
    const modal = globalThis.document.querySelector<HTMLElement>('.df-theater-modal')!;
    assert.equal(modal.style.getPropertyValue('--modal-max-width'), '1560px');
    const chip = modal.querySelector<SVGGElement>('.df-edge-chip[data-edge-id="dr-2"]')!;
    assert.ok(chip);
    await act(async () => {
      chip.dispatchEvent(new globalThis.MouseEvent('mouseenter', { bubbles: false }));
    });
    assert.equal(modal.querySelector('.df-edge-chip[data-edge-id="dr-2"]'), chip);
    const meta = modal.querySelector('.df-narration__meta')!;
    assert.ok(meta.getAttribute('title')?.includes('命中规则'));
    await act(async () => {
      chip.dispatchEvent(new globalThis.MouseEvent('mouseleave', { bubbles: false }));
    });
    assert.equal(modal.querySelector('.df-edge-chip[data-edge-id="dr-2"]'), chip);
  });

  it('compensates 0.98 modal transform scale and snaps forward edges to anchor outer edges', async () => {
    const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
    const prevHtmlEl = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
    Object.defineProperty(globalThis, 'HTMLElement', {
      configurable: true,
      value: win.HTMLElement,
    });
    try {
      const scale = 0.98;
      const ox = 100;
      const oy = 50;
      const mkScaledRect = (x: number, y: number, w: number, h: number): DOMRect =>
        ({
          left: ox + x * scale,
          top: oy + y * scale,
          right: ox + (x + w) * scale,
          bottom: oy + (y + h) * scale,
          width: w * scale,
          height: h * scale,
          x: ox + x * scale,
          y: oy + y * scale,
          toJSON() {},
        }) as DOMRect;
      const vp = win.document.createElement('div') as unknown as HTMLElement;
      Object.defineProperty(vp, 'offsetWidth', { value: 1200 });
      Object.defineProperty(vp, 'offsetHeight', { value: 600 });
      Object.defineProperty(vp, 'clientWidth', { value: 1200 });
      Object.defineProperty(vp, 'clientHeight', { value: 600 });
      Object.defineProperty(vp, 'scrollWidth', { value: 1200 });
      Object.defineProperty(vp, 'scrollHeight', { value: 600 });
      vp.getBoundingClientRect = () => mkScaledRect(0, 0, 1200, 600);

      const grid = win.document.createElement('div') as unknown as HTMLElement;
      grid.getBoundingClientRect = () => mkScaledRect(32, 104, 1136, 260);
      const svg = win.document.createElementNS(
        'http://www.w3.org/2000/svg',
        'svg',
      ) as unknown as SVGSVGElement;

      const mkNodeWithAnchors = (id: string, x: number, y: number, w: number, h: number) => {
        const el = win.document.createElement('div') as unknown as HTMLElement;
        el.className = 'df-node';
        el.dataset['nodeId'] = id;
        Object.defineProperty(el, 'offsetParent', { value: vp });
        el.getBoundingClientRect = () => mkScaledRect(x, y, w, h);
        const leftAnc = win.document.createElement('span') as unknown as HTMLElement;
        leftAnc.dataset['anchorSide'] = 'left';
        leftAnc.getBoundingClientRect = () => mkScaledRect(x - 4.5, y + h / 2 - 4, 8, 8);
        const rightAnc = win.document.createElement('span') as unknown as HTMLElement;
        rightAnc.dataset['anchorSide'] = 'right';
        rightAnc.getBoundingClientRect = () => mkScaledRect(x + w - 3.5, y + h / 2 - 4, 8, 8);
        el.append(leftAnc, rightAnc);
        return el;
      };

      vp.appendChild(grid);
      grid.appendChild(mkNodeWithAnchors('e_chat', 100, 200, 160, 60));
      grid.appendChild(mkNodeWithAnchors('router', 340, 200, 160, 60));

      const metrics = measureLayoutMetrics(vp, grid, svg, null);
      const edge: FlowEdgeSpec = {
        id: 'e-scale',
        from: 'e_chat',
        to: 'router',
        route: 'forward',
        tone: 'verify',
      };
      const baseGeom = computeEdgeGeometry(edge, vp, grid, metrics, 'focus', false, 0)!;
      assert.equal(baseGeom.d, 'M 264.5 230.0 L 335.5 230.0');

      const activeGeom = computeEdgeGeometry(
        edge,
        vp,
        grid,
        metrics,
        'focus',
        false,
        ARROW_TIP_OVERHANG,
      )!;
      assert.equal(
        activeGeom.d,
        `M 264.5 230.0 L ${(335.5 - ARROW_TIP_OVERHANG).toFixed(1)} 230.0`,
      );
    } finally {
      await win.happyDOM.close();
      if (prevHtmlEl) Object.defineProperty(globalThis, 'HTMLElement', prevHtmlEl);
      else Reflect.deleteProperty(globalThis, 'HTMLElement');
    }
  });

  it('routes all non-horizontal edge kinds and stacked vertical mode strictly via left/right anchors', async () => {
    const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1200, height: 800 });
    const prevHtmlEl = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
    Object.defineProperty(globalThis, 'HTMLElement', {
      configurable: true,
      value: win.HTMLElement,
    });
    try {
      const mkRect = (x: number, y: number, w: number, h: number): DOMRect =>
        ({
          left: x,
          top: y,
          right: x + w,
          bottom: y + h,
          width: w,
          height: h,
          x,
          y,
          toJSON() {},
        }) as DOMRect;
      const vp = win.document.createElement('div') as unknown as HTMLElement;
      Object.defineProperty(vp, 'offsetWidth', { value: 1200 });
      Object.defineProperty(vp, 'offsetHeight', { value: 800 });
      Object.defineProperty(vp, 'clientWidth', { value: 1200 });
      Object.defineProperty(vp, 'clientHeight', { value: 800 });
      Object.defineProperty(vp, 'scrollWidth', { value: 1200 });
      Object.defineProperty(vp, 'scrollHeight', { value: 800 });
      vp.getBoundingClientRect = () => mkRect(0, 0, 1200, 800);

      const grid = win.document.createElement('div') as unknown as HTMLElement;
      grid.getBoundingClientRect = () => mkRect(32, 104, 1136, 400);
      const svg = win.document.createElementNS(
        'http://www.w3.org/2000/svg',
        'svg',
      ) as unknown as SVGSVGElement;

      const nodeMap = new Map<
        string,
        {
          leftX: number;
          leftY: number;
          rightX: number;
          rightY: number;
          top: number;
          bottom: number;
        }
      >();
      const addBox = (
        parent: HTMLElement,
        id: string,
        x: number,
        y: number,
        w: number,
        h: number,
        cls = 'df-node',
      ) => {
        const el = win.document.createElement('div') as unknown as HTMLElement;
        el.className = cls;
        el.dataset['nodeId'] = id;
        Object.defineProperty(el, 'offsetParent', { value: vp });
        el.getBoundingClientRect = () => mkRect(x, y, w, h);
        const leftAnc = win.document.createElement('span') as unknown as HTMLElement;
        leftAnc.dataset['anchorSide'] = 'left';
        leftAnc.getBoundingClientRect = () => mkRect(x - 4.5, y + h / 2 - 4, 8, 8);
        const rightAnc = win.document.createElement('span') as unknown as HTMLElement;
        rightAnc.dataset['anchorSide'] = 'right';
        rightAnc.getBoundingClientRect = () => mkRect(x + w - 3.5, y + h / 2 - 4, 8, 8);
        el.append(leftAnc, rightAnc);
        parent.appendChild(el);
        nodeMap.set(id, {
          leftX: x - 4.5,
          leftY: y + h / 2,
          rightX: x + w + 4.5,
          rightY: y + h / 2,
          top: y,
          bottom: y + h,
        });
      };

      const laneRoles = win.document.createElement('div') as unknown as HTMLElement;
      laneRoles.className = 'df-lane';
      laneRoles.dataset['lane'] = 'roles';
      Object.defineProperty(laneRoles, 'offsetParent', { value: vp });
      laneRoles.getBoundingClientRect = () => mkRect(400, 104, 160, 400);
      addBox(laneRoles, 'cr', 400, 120, 160, 60);
      addBox(laneRoles, 'mp', 400, 220, 160, 60);
      addBox(laneRoles, 'fe', 400, 320, 160, 60);

      const laneEngines = win.document.createElement('div') as unknown as HTMLElement;
      laneEngines.className = 'df-lane';
      laneEngines.dataset['lane'] = 'engines';
      Object.defineProperty(laneEngines, 'offsetParent', { value: vp });
      laneEngines.getBoundingClientRect = () => mkRect(660, 104, 160, 400);
      addBox(laneEngines, 'eng_cl', 660, 220, 160, 60);

      const laneDelivery = win.document.createElement('div') as unknown as HTMLElement;
      laneDelivery.className = 'df-lane';
      laneDelivery.dataset['lane'] = 'delivery';
      Object.defineProperty(laneDelivery, 'offsetParent', { value: vp });
      laneDelivery.getBoundingClientRect = () => mkRect(920, 104, 160, 400);
      addBox(laneDelivery, 'int', 920, 120, 160, 60);
      addBox(laneDelivery, 'diff', 920, 260, 160, 60);

      grid.append(laneRoles, laneEngines, laneDelivery);
      vp.appendChild(grid);
      addBox(vp, 'inbox', 240, 560, 720, 68, 'df-inbox');

      const metrics = measureLayoutMetrics(vp, grid, svg, null);
      const endpoints = (d: string) => {
        const start = d.match(/^M ([\d.-]+) ([\d.-]+)/)!;
        const end = d.match(/([\d.-]+) ([\d.-]+)$/)!;
        return {
          sx: Number(start[1]),
          sy: Number(start[2]),
          ex: Number(end[1]),
          ey: Number(end[2]),
        };
      };

      const cases: readonly {
        readonly edge: FlowEdgeSpec;
        readonly isVert: boolean;
        readonly sx: number;
        readonly sy: number;
        readonly ex: number;
        readonly ey: number;
      }[] = [
        {
          edge: { id: 'r-top', from: 'int', to: 'cr', route: 'top-rail', tone: 'review' },
          isVert: false,
          sx: nodeMap.get('int')!.rightX,
          sy: nodeMap.get('int')!.rightY,
          ex: nodeMap.get('cr')!.leftX - ARROW_TIP_OVERHANG,
          ey: nodeMap.get('cr')!.leftY,
        },
        {
          edge: { id: 'r-vdown', from: 'int', to: 'diff', route: 'vertical-down', tone: 'add' },
          isVert: false,
          sx: nodeMap.get('int')!.rightX,
          sy: nodeMap.get('int')!.rightY,
          ex: nodeMap.get('diff')!.leftX - ARROW_TIP_OVERHANG,
          ey: nodeMap.get('diff')!.leftY,
        },
        {
          edge: {
            id: 'r-arc',
            from: 'mp',
            to: 'fe',
            route: 'col-arc',
            arcSide: 'left',
            tone: 'antigravity',
          },
          isVert: false,
          sx: nodeMap.get('mp')!.leftX,
          sy: nodeMap.get('mp')!.leftY,
          ex: nodeMap.get('fe')!.leftX - ARROW_TIP_OVERHANG,
          ey: nodeMap.get('fe')!.leftY,
        },
        {
          edge: { id: 'r-bot', from: 'eng_cl', to: 'inbox', route: 'bottom-rail', tone: 'attend' },
          isVert: false,
          sx: nodeMap.get('eng_cl')!.rightX,
          sy: nodeMap.get('eng_cl')!.rightY,
          ex: nodeMap.get('inbox')!.rightX + ARROW_TIP_OVERHANG,
          ey: nodeMap.get('inbox')!.rightY,
        },
        {
          edge: { id: 'r-bret', from: 'inbox', to: 'mp', route: 'bottom-return', tone: 'attend' },
          isVert: false,
          sx: nodeMap.get('inbox')!.leftX,
          sy: nodeMap.get('inbox')!.leftY,
          ex: nodeMap.get('mp')!.leftX - ARROW_TIP_OVERHANG,
          ey: nodeMap.get('mp')!.leftY,
        },
        {
          edge: { id: 'r-top-v', from: 'int', to: 'cr', route: 'top-rail', tone: 'review' },
          isVert: true,
          sx: nodeMap.get('int')!.rightX,
          sy: nodeMap.get('int')!.rightY,
          ex: nodeMap.get('cr')!.leftX - ARROW_TIP_OVERHANG,
          ey: nodeMap.get('cr')!.leftY,
        },
        {
          edge: { id: 'r-fwd-v', from: 'mp', to: 'fe', route: 'forward', tone: 'verify' },
          isVert: true,
          sx: nodeMap.get('mp')!.rightX,
          sy: nodeMap.get('mp')!.rightY,
          ex: nodeMap.get('fe')!.leftX - ARROW_TIP_OVERHANG,
          ey: nodeMap.get('fe')!.leftY,
        },
      ];

      for (const c of cases) {
        const g = computeEdgeGeometry(
          c.edge,
          vp,
          grid,
          metrics,
          'focus',
          c.isVert,
          ARROW_TIP_OVERHANG,
        );
        assert.ok(g, `Expected geometry for ${c.edge.id}`);
        const pt = endpoints(g.d);
        assert.equal(pt.sx, c.sx, `${c.edge.id} start x`);
        assert.equal(pt.sy, c.sy, `${c.edge.id} start y`);
        assert.equal(pt.ex, c.ex, `${c.edge.id} end x`);
        assert.equal(pt.ey, c.ey, `${c.edge.id} end y`);
      }
    } finally {
      await win.happyDOM.close();
      if (prevHtmlEl) Object.defineProperty(globalThis, 'HTMLElement', prevHtmlEl);
      else Reflect.deleteProperty(globalThis, 'HTMLElement');
    }
  });

  it('renders symmetrical border anchors without internal status dots on canvas nodes and preserves sidebar mini-node dots', async () => {
    const dom = await mountDom();
    await act(async () => {
      useAppStore.setState({
        rosterAgents: [...ROSTER],
        theme: 'light',
        activeRoutingGroupByScope: {
          __global__: { persisted: true, inheritedFromGlobal: false, group: GROUP },
        },
        latestRoutingReceiptByChannelId: {},
      });
    });

    const persistedMsg: Message = {
      id: 77,
      channelId: PLANNER_CHANNEL.id,
      senderType: 'agent',
      senderAgentId: 'preset_frontend_executor',
      content: '已完成',
      metadata: { routingReceipt: RECEIPT_FE },
      createdAt: NOW,
    };
    await dom.render(
      createElement(
        'div',
        null,
        createElement(DelegationFlowPanel, {
          mode: 'conversation',
          variant: 'theater',
          group: GROUP,
          rosterAgents: ROSTER,
          doctorReport: null,
          driversModels: null,
          initialReceipt: RECEIPT_FE,
          turnStatus: 'completed',
          isolationMode: 'local',
        }),
        createElement(DelegationLiveSidebar, {
          activeChannel: PLANNER_CHANNEL,
          messages: [persistedMsg],
          channelLiveStreams: [],
        }),
        createElement(AppTopologyModal),
      ),
    );

    const canvas = dom.container.querySelector('[data-testid="delegation-flow-canvas"]')!;
    const nodes = Array.from(canvas.querySelectorAll<HTMLElement>('.df-node'));
    assert.ok(nodes.length >= 5);
    for (const node of nodes) {
      assert.ok(node.querySelector('[data-anchor-side="left"]'), `${node.dataset['nodeId']} left`);
      assert.ok(
        node.querySelector('[data-anchor-side="right"]'),
        `${node.dataset['nodeId']} right`,
      );
      assert.equal(node.querySelector('.df-status-dot'), null, `${node.dataset['nodeId']} dot`);
    }

    const isConn = (id: string, side: 'left' | 'right') =>
      canvas
        .querySelector(`[data-node-id="${id}"] [data-anchor-side="${side}"]`)
        ?.classList.contains('is-connected');
    assert.equal(isConn('e_chat', 'left'), false);
    assert.equal(isConn('e_chat', 'right'), true);
    assert.equal(isConn('router', 'left'), true);
    assert.equal(isConn('router', 'right'), true);
    assert.equal(isConn('fe', 'left'), true);
    assert.equal(isConn('fe', 'right'), true);
    assert.equal(isConn('diff', 'left'), true);
    assert.equal(isConn('diff', 'right'), true);

    const marker = canvas.querySelector('marker');
    assert.ok(marker);
    assert.equal(marker.getAttribute('markerUnits'), 'userSpaceOnUse');
    assert.equal(marker.getAttribute('refX'), '4');

    const activePath = canvas.querySelector('.df-edge-active');
    assert.ok(activePath);
    assert.equal(activePath.getAttribute('stroke-linecap'), 'butt');

    await act(async () => {
      useAppStore.setState({ topologySidebarOpen: true });
    });
    assert.ok(
      dom.container.querySelector(
        '[data-testid="df-sidebar-mini-topo"] .df-mini-node .df-status-dot',
      ),
    );

    const noVerifyReceipt: TaskRoutingReceipt = {
      ...RECEIPT_FE,
      verifyReviewerRoleId: null,
      verifyReviewerRoleName: null,
    };
    await dom.render(
      createElement(
        'div',
        null,
        createElement(TaskRoutingReceiptBar, {
          receipt: noVerifyReceipt,
          turnStatus: 'completed',
          isolationMode: 'local',
          startedAt: NOW,
          channelId: PLANNER_CHANNEL.id,
          messageId: 78,
        }),
        createElement(AppTopologyModal),
      ),
    );
    await dom.click(
      dom.container.querySelector<HTMLButtonElement>('[data-act="receipt-open-topology"]')!,
    );
    const modal = globalThis.document.querySelector<HTMLElement>('.df-theater-modal')!;
    assert.equal(
      modal
        .querySelector('[data-node-id="diff"] [data-anchor-side="right"]')
        ?.classList.contains('is-connected'),
      false,
    );
    assert.equal(
      modal
        .querySelector('[data-node-id="diff"] [data-anchor-side="left"]')
        ?.classList.contains('is-connected'),
      true,
    );

    await act(async () => {
      const ev = new globalThis.Event('transitionend', { bubbles: false });
      Object.defineProperty(ev, 'propertyName', { value: 'transform' });
      modal.dispatchEvent(ev);
      await new Promise((r) => setTimeout(r, 0));
    });
  });

  it('remaps writable custom codex executor off cr slot when post-verify review is enabled', () => {
    const customRoster: readonly RosterAgent[] = [
      ...ROSTER,
      mkAgent('custom_cx_worker', 'Codex Worker', 'CW', 'codex', 'gpt-5.4', {
        permissionMode: 'workspace_write',
      }),
    ];
    const frame = buildDelegationTraceFrameFromReceipt(
      {
        ...RECEIPT_FE,
        selectedRoleId: 'custom_cx_worker',
        selectedRoleName: 'Codex Worker',
        selectedRoleMonogram: 'CW',
        selectedAdapterId: 'codex',
        selectedModel: 'gpt-5.4',
        readOnly: false,
        verifyReviewerRoleId: 'preset_code_reviewer',
        verifyReviewerRoleName: 'CR 独立复核',
      },
      {
        group: GROUP,
        rosterAgents: customRoster,
        entryNodeId: 'e_dry',
        turnStatus: 'dryrun',
      },
    );
    assert.equal(frame.nodes['be'], 'active');
    assert.equal(frame.nodes['cr'], 'review');
    assert.equal(frame.roleOverrides?.['be']?.name, 'Codex Worker');
    assert.equal(frame.roleOverrides?.['cr']?.name, 'CR 独立复核');
    assert.ok(frame.edges.some((e) => e.id === 'dr-cr' && e.to === 'cr' && e.route === 'top-rail'));
  });
});
