import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type { EventEnvelope, RosterAgent, TaskRoutingGroup, TaskRoutingReceipt } from '@agent-delegate/contracts';
import { TaskRoutingReceiptBar } from '../roster-library/index.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { applyDomainEventToTraceFrame, buildDelegationTraceFrameFromReceipt, buildDelegationTraceFrameFromRule, DelegationFlowPanel } from './index.js';
import { remapEdgesForView } from './trace-model.js';

const NOW = '2026-12-26T00:00:00.000Z';
const mkAgent = (id: string, displayName: string, monogram: string, adapterId: RosterAgent['adapterId'], model: string, o: Partial<RosterAgent> = {}): RosterAgent => ({
  id, displayName, avatar: null, monogram, domain: 'engineering', canDelegate: false, specialtySummary: displayName, permissionMode: 'workspace_write',
  executionTarget: 'headless_cli', adapterId, model, reasoningEffort: 'high', personaPrompt: displayName, skillIds: [], mcpRefs: [], memoPath: null,
  defaultTrustMode: 'sandbox_smart', defaultStance: 'neutral', isBuiltinPreset: true, enabled: true, createdAt: NOW, updatedAt: NOW, ...o,
});
const ROSTER: readonly RosterAgent[] = [
  mkAgent('preset_main_planner', 'MP 主规划器', 'MP', 'codex', 'gpt-5.4', { canDelegate: true, permissionMode: 'readonly_review', reasoningEffort: 'xhigh' }),
  mkAgent('preset_frontend_executor', 'FE 前端专家', 'FE', 'antigravity', 'gemini-2.5-pro'),
  mkAgent('preset_backend_executor', 'BE 后端核心', 'BE', 'claude-code', 'claude-sonnet-4-6'),
  mkAgent('preset_code_reviewer', 'CR 独立复核', 'CR', 'codex', 'gpt-5.4', { permissionMode: 'readonly_review', reasoningEffort: 'xhigh' }),
];
const GROUP: TaskRoutingGroup = {
  id: 'rg_test', workspaceId: null, name: '默认路由组', note: '', revision: 1,
  classifierConfig: { mode: 'auto_fast', model: null, confidenceThreshold: 0.6 },
  mainPlannerRoleId: 'preset_main_planner', fallbackPlannerRoleIds: [], candidateRolePoolIds: ROSTER.map((r) => r.id),
  rules: [{ id: 'rule_fe', enabled: true, priority: 1, name: '前端页面开发', conditions: [{ kind: 'category', values: ['frontend'] }], executionMode: 'direct_specialist', targetRoleIds: ['preset_frontend_executor'], effortOverride: 'high', verifyReviewerRoleId: 'preset_code_reviewer' }],
  updatedAt: NOW,
};
const RECEIPT_FE: TaskRoutingReceipt = {
  routingGroupId: 'rg_test', tier: 'L1', matchedRuleId: 'rule_fe', matchedRuleIndex: 1, matchedRuleName: '前端页面开发', executionMode: 'direct_specialist',
  selectedRoleId: 'preset_frontend_executor', selectedRoleName: 'FE 前端专家', selectedRoleMonogram: 'FE', selectedAdapterId: 'antigravity',
  selectedModel: 'gemini-2.5-pro', selectedEffort: 'high', readOnly: false, usedFallbackFromRoleId: null, usedFallbackReason: null,
  verifyReviewerRoleId: 'preset_code_reviewer', verifyReviewerRoleName: 'CR 独立复核', isVerificationTurn: false, difficulty: 'medium', category: 'frontend', isCrossDomainMultiStep: false, reason: '命中前端规则', latencyMs: 9,
};

async function createDom() {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = ['window', 'document', 'location', 'HTMLElement', 'Element', 'Node', 'HTMLInputElement', 'Event', 'KeyboardEvent', 'MouseEvent', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const;
  const prev = new Map<string, PropertyDescriptor | undefined>(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const stubRo = class { observe() {} unobserve() {} disconnect() {} };
  const vals: Record<(typeof keys)[number], unknown> = { window: win, document: win.document, location: win.location, HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node, HTMLInputElement: win.HTMLInputElement, Event: win.Event, KeyboardEvent: win.KeyboardEvent, MouseEvent: win.MouseEvent, ResizeObserver: stubRo, requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0), cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true };
  for (const k of keys) Object.defineProperty(globalThis, k, { value: vals[k], configurable: true, writable: true });
  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div'); globalThis.document.body.appendChild(container);
  const root = createRoot(container);
  const tick = async () => { await new Promise((r) => setTimeout(r, 0)); };
  return {
    container,
    async render(el: ReturnType<typeof createElement>) { await act(async () => { root.render(el); await tick(); }); },
    async click(el: Element) { await act(async () => { el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true })); await tick(); }); },
    async cleanup() {
      await act(async () => { root.unmount(); await tick(); });
      container.remove(); await win.happyDOM.close();
      for (const k of keys) { const d = prev.get(k); if (d) Object.defineProperty(globalThis, k, d); else Reflect.deleteProperty(globalThis, k); }
    },
  };
}

let activeDom: Awaited<ReturnType<typeof createDom>> | null = null;
afterEach(async () => { if (activeDom) { await activeDom.cleanup(); activeDom = null; } });

describe('delegation-flow trace model & UI integration', () => {
  it('builds trace frames for direct specialist, DAG fault failover, rule preview, WS events & merged compaction', () => {
    const direct = buildDelegationTraceFrameFromReceipt(RECEIPT_FE, { group: GROUP, rosterAgents: ROSTER, prompt: '前端交互' });
    assert.equal(direct.maxBeat, 4);
    assert.equal(direct.nodes['cr'], 'review');
    assert.ok(direct.edges.some((e) => e.from === 'int' && e.to === 'cr' && e.route === 'top-rail'));
    assert.ok(direct.edges.some((e) => e.from === 'int' && e.to === 'diff' && e.route === 'vertical-down'));

    const failover = buildDelegationTraceFrameFromReceipt({ ...RECEIPT_FE, executionMode: 'planner_dag', selectedRoleId: 'preset_main_planner', selectedRoleName: 'MP 主规划器', selectedRoleMonogram: 'MP', selectedAdapterId: 'codex', readOnly: true }, { group: GROUP, rosterAgents: ROSTER, faults: { claudeRateLimited: true, agyQuotaBlocked: false } });
    assert.equal(failover.nodes['eng_cl'], 'blocked');
    assert.equal(failover.nodes['eng_oc'], 'active');
    assert.ok(failover.edges.some((e) => e.from === 'be' && e.to === 'eng_oc' && e.tone === 'opencode'));

    const ruleFrame = buildDelegationTraceFrameFromRule(GROUP.rules[0]!, 0, { group: GROUP, rosterAgents: ROSTER });
    assert.equal(ruleFrame.source, 'rule_preview');
    assert.equal(ruleFrame.matchedRuleId, 'rule_fe');

    const permEv: EventEnvelope = { seq_id: 9, event_type: 'permission.requested', workspace_id: 'ws_1', channel_id: 'ch_1', run_id: null, created_at: NOW, payload: { adapterId: 'claude-code', command: 'rm -rf /tmp' } };
    const wsFrame = applyDomainEventToTraceFrame(direct, permEv);
    assert.equal(wsFrame?.tone, 'attend');
    assert.equal(wsFrame?.nodes['inbox'], 'attend');

    const mergedEdges = remapEdgesForView(direct.edges, direct.nodes, 'merged', false);
    assert.ok(!mergedEdges.some((e) => e.from === 'eng_ag' || e.to === 'eng_ag'));
    assert.ok(mergedEdges.some((e) => e.from === 'fe' && e.to === 'int'));
  });

  it('supports dry-run focus switch, overview/reduced-motion, S5 Inbox approval, and one-click theater modal + Esc focus return', async () => {
    activeDom = await createDom();
    await act(async () => { useAppStore.setState({ rosterAgents: [...ROSTER], theme: 'light' }); });
    let lastPrompt = '';
    const renderPanel = (receipt: TaskRoutingReceipt | null, seq: number) => activeDom!.render(createElement(DelegationFlowPanel, {
      group: GROUP, rosterAgents: ROSTER, doctorReport: null, driversModels: null, dryRunPrompt: lastPrompt,
      onChangeDryRunPrompt: (p) => { lastPrompt = p; }, dryRunning: false, dryRunReceipt: receipt, dryRunSeq: seq, onDryRun: (p) => { lastPrompt = p; },
    }));
    await renderPanel(null, 0);
    const canvas = activeDom.container.querySelector('[data-testid="delegation-flow-canvas"]')!;
    assert.equal(canvas.getAttribute('data-canvas-mode'), 'overview');

    await activeDom.click(activeDom.container.querySelector('[data-act="df-dry-run-submit"]')!);
    await renderPanel(RECEIPT_FE, 1);
    assert.equal(canvas.getAttribute('data-canvas-mode'), 'focus');

    await activeDom.click(activeDom.container.querySelector('[data-act="df-toggle-canvas-mode"]')!);
    assert.equal(canvas.getAttribute('data-canvas-mode'), 'overview');
    await activeDom.click(activeDom.container.querySelector('[data-act="df-reduced-motion"]')!);
    assert.equal(activeDom.container.querySelector('[data-testid="delegation-flow-panel"]')?.getAttribute('data-reduced-motion'), 'true');

    await activeDom.click(activeDom.container.querySelector('[data-scenario-id="s5"]')!);
    await activeDom.click(activeDom.container.querySelectorAll('.df-frame-dot')[2]!);
    const denyBtn = activeDom.container.querySelector('[data-inbox-act="deny_perm"]');
    assert.ok(denyBtn);
    await activeDom.click(denyBtn!);
    assert.ok(activeDom.container.textContent?.includes('拒绝越界操作'));

    await activeDom.render(createElement(TaskRoutingReceiptBar, { receipt: RECEIPT_FE }));
    const openBtn = activeDom.container.querySelector<HTMLButtonElement>('[data-act="receipt-open-topology"]')!;
    openBtn.focus();
    await activeDom.click(openBtn);
    assert.ok(globalThis.document.querySelector('.df-theater-modal'));
    await act(async () => { globalThis.document.dispatchEvent(new globalThis.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await new Promise((r) => setTimeout(r, 0)); });
    assert.equal(globalThis.document.querySelector('.df-theater-modal'), null);
    assert.equal(globalThis.document.activeElement, openBtn);
  });
});
