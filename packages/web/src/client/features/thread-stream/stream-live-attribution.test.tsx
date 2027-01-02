import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { Channel, RosterAgent, TaskRoutingReceipt } from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { RunStreamBuffer } from '../../shared/state/types.js';
import { usePlanStore } from '../plan-dag/model.js';
import { StreamLiveStreams } from './components/StreamLiveStreams.js';

const PLANNER_CHANNEL: Channel = {
  id: 'ch_live_attr',
  workspaceId: 'ws_live_attr',
  type: 'planner',
  title: 'Reload Attribution Thread',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: 'role_planner',
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'role_planner',
  activePlanId: null,
  createdAt: '2027-01-02T00:00:00.000Z',
  updatedAt: '2027-01-02T00:00:00.000Z',
};

const CODEX_PLANNER_ROLE: RosterAgent = {
  id: 'role_planner',
  displayName: 'Main Planner',
  avatar: null,
  monogram: 'MP',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Orchestration',
  adapterId: 'codex',
  model: 'gpt-5.4',
  reasoningEffort: 'medium',
  personaPrompt: 'Plan cleanly.',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: null,
  isBuiltinPreset: true,
  enabled: true,
  createdAt: '2027-01-02T00:00:00.000Z',
  updatedAt: '2027-01-02T00:00:00.000Z',
};

function makeReceipt(overrides: Partial<TaskRoutingReceipt> = {}): TaskRoutingReceipt {
  return {
    routingGroupId: null,
    tier: 'L1',
    matchedRuleId: 'rule_1',
    matchedRuleIndex: 1,
    matchedRuleName: 'Default',
    executionMode: 'direct_specialist',
    selectedRoleId: 'role_pi',
    selectedRoleName: 'Pi Coder',
    selectedRoleMonogram: 'PC',
    selectedAdapterId: 'pi',
    selectedModel: 'claude-sonnet',
    selectedEffort: 'medium',
    readOnly: false,
    usedFallbackFromRoleId: null,
    usedFallbackReason: null,
    verifyReviewerRoleId: null,
    verifyReviewerRoleName: null,
    isVerificationTurn: false,
    difficulty: null,
    category: null,
    isCrossDomainMultiStep: false,
    reason: 'matched',
    latencyMs: 12,
    ...overrides,
  };
}

function makeLiveStream(adapterId?: string): RunStreamBuffer {
  return {
    runId: 'run_live_1',
    sessionId: 'sess_live_1',
    channelId: PLANNER_CHANNEL.id,
    workspaceId: PLANNER_CHANNEL.workspaceId,
    status: 'running',
    adapterId,
    text: 'Streaming response body',
    thinking: '',
    toolCalls: [],
    inspectedFiles: [],
    usage: null,
    errorMessage: null,
    failureReason: null,
    startedAt: '2027-01-02T00:00:01.000Z',
    finishedAt: null,
  };
}

async function renderByline(options: {
  readonly adapterId?: string;
  readonly activeRole?: RosterAgent;
  readonly receipt?: TaskRoutingReceipt;
}): Promise<{ readonly name: string; readonly mono: string }> {
  const win = new Window({ url: 'http://127.0.0.1:4123/' });
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevHtml = globalThis.HTMLElement;
  const prevNode = globalThis.Node;
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', {
    value: win.document,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'HTMLElement', {
    value: win.HTMLElement,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'Node', {
    value: win.Node,
    configurable: true,
    writable: true,
  });

  const container = win.document.createElement('div') as unknown as HTMLElement;
  win.document.body.appendChild(
    container as unknown as Parameters<typeof win.document.body.appendChild>[0],
  );
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        createElement(StreamLiveStreams, {
          channelLiveStreams: [makeLiveStream(options.adapterId)],
          activeChannel: PLANNER_CHANNEL,
          isGroupChannel: false,
          workspaceId: PLANNER_CHANNEL.workspaceId,
          channelEffectiveRoot: null,
          activeRole: options.activeRole,
          rosterMap: new Map(
            options.activeRole ? [[options.activeRole.id, options.activeRole]] : [],
          ),
          driversModels: null,
          messages: [],
          messageById: new Map(),
          knownFiles: new Set<string>(),
          knownTopLevelDirs: new Set<string>(),
          unansweredByMessageId: new Map(),
          routingStatusByChannel: {},
          latestRoutingReceiptByChannelId: options.receipt
            ? { [PLANNER_CHANNEL.id]: options.receipt }
            : {},
          channelPendingPermissions: [],
          internalStreamRunIds: new Set<string>(),
          internalStreamThinkingRunIds: new Set<string>(),
          activeComposerSubmitting: false,
          hasActiveChannelRun: true,
          openSystemLogDockFromStream: () => {},
          handleOpenContentFile: () => {},
          handleRetryWithEngine: async () => {},
          handleSendRegular: async () => ({ ok: true, mode: 'direct' }),
        }),
      );
    });

    const name = container.querySelector('.v6-byline-name')?.textContent?.trim() ?? '';
    const mono = container.querySelector('.v6-byline-mono')?.textContent?.trim() ?? '';
    return { name, mono };
  } finally {
    await act(async () => {
      root.unmount();
    });
    await win.happyDOM.close();
    Object.defineProperty(globalThis, 'window', {
      value: prevWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: prevDoc,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'HTMLElement', {
      value: prevHtml,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'Node', {
      value: prevNode,
      configurable: true,
      writable: true,
    });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
}

afterEach(() => {
  usePlanStore.getState().reset();
});

describe('StreamLiveStreams reload byline attribution', () => {
  it('uses matching live routing receipt when selectedAdapterId matches stream.adapterId', async () => {
    const res = await renderByline({
      adapterId: 'pi',
      activeRole: CODEX_PLANNER_ROLE,
      receipt: makeReceipt({
        selectedAdapterId: 'pi',
        selectedRoleName: 'Pi Coder',
        selectedRoleMonogram: 'PC',
      }),
    });
    assert.deepEqual(res, { name: 'Pi Coder', mono: 'PC' });
  });

  it('falls back to actual engine name after reload when receipt is missing and stream adapter differs from default planner role', async () => {
    const res = await renderByline({
      adapterId: 'pi',
      activeRole: CODEX_PLANNER_ROLE,
    });
    assert.deepEqual(res, { name: 'Pi', mono: 'PI' });
  });

  it('falls back to actual engine name when activeRole is absent instead of generic 智能体', async () => {
    const res = await renderByline({
      adapterId: 'pi',
      activeRole: undefined,
    });
    assert.deepEqual(res, { name: 'Pi', mono: 'PI' });
  });

  it('ignores stale routing receipt whose selectedAdapterId mismatches the active stream adapter', async () => {
    const res = await renderByline({
      adapterId: 'pi',
      activeRole: CODEX_PLANNER_ROLE,
      receipt: makeReceipt({
        selectedAdapterId: 'codex',
        selectedRoleName: 'Main Planner',
        selectedRoleMonogram: 'MP',
      }),
    });
    assert.deepEqual(res, { name: 'Pi', mono: 'PI' });
  });
});
