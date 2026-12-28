import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  EventEnvelope,
  RosterAgent,
  TaskRoutingGroup,
  TaskRoutingReceipt,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { useAppStore } from '../../shared/state/app-store.js';
import { DelegationFlowPanel } from './index.js';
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
});
