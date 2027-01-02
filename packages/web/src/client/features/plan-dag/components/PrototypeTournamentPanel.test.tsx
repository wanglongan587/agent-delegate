import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type * as C from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement as h } from 'react';
import { createTestDaemonClient } from '../../../shared/api/test-daemon-client.js';
import { dispatchDomainEvent, setSharedApiClient } from '../../../shared/state/app-store.js';
import { PrototypeTournamentPanel } from './PrototypeTournamentPanel.js';

const AG = [
  { id: 'ag_1', displayName: 'Claude', adapterId: 'claude-code', enabled: true },
  { id: 'ag_2', displayName: 'Codex', adapterId: 'codex', enabled: true },
] as unknown as C.RosterAgent[];
const TRN = {
  id: 't1',
  workspaceId: 'w1',
  title: 'Auth',
  status: 'ready',
  winnerCandidateId: null,
  candidates: [0, 1].map((i) => ({
    candidateId: `c${i}`,
    displayName: AG[i]!.displayName,
    modelFamily: i ? 'openai' : 'anthropic',
    status: 'completed',
    additions: 10,
    deletions: 0,
    netLines: 10,
    filesChanged: 1,
    verifyExitCode: i,
    diffSummary: 'a.ts',
    unifiedDiff: '+a',
    highRiskFuseTriggered: i === 1,
  })),
} as unknown as C.PrototypeTournament;

describe('PrototypeTournamentPanel', () => {
  it('renders comparison/promoted state without auto-fetch and keeps discard enabled', async () => {
    const win = new Window();
    const g = globalThis as Record<string, unknown>;
    const ks = ['window', 'document', 'HTMLElement', 'Event', 'IS_REACT_ACT_ENVIRONMENT'] as const;
    const vs = [win, win.document, win.HTMLElement, win.Event, true];
    const prev = ks.map(
      (k, i) => [k, Object.getOwnPropertyDescriptor(g, k), (g[k] = vs[i])] as const,
    );
    let resolveCreate!: (v: C.CreateTournamentResponse) => void;
    let dropped = '';
    const running = { ...TRN, id: 'trn_live', status: 'running' as const, candidates: [] };
    const api = createTestDaemonClient({
      listTournaments: async () => ({ workspaceId: 'w1', tournaments: [] }),
      createTournament: () => new Promise((r) => (resolveCreate = r)),
      discardTournament: async (id) => (
        (dropped = id),
        { tournament: { ...running, status: 'discarded' }, cleanedWorktreePaths: [] }
      ),
    });
    setSharedApiClient(api);
    const { createRoot } = await import('react-dom/client');
    const doc = win.document;
    const host = doc.body.appendChild(doc.createElement('div')) as unknown as HTMLElement;
    const root = createRoot(host);
    const setV = (sel: string, val: string) => {
      const el = host.querySelector(sel) as unknown as HTMLInputElement;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, val);
      el.dispatchEvent(new (win.Event as unknown as typeof Event)('input', { bubbles: true }));
    };
    const T2 = { ...TRN, id: 't2', status: 'promoted' as const, winnerCandidateId: 'c0' };
    try {
      await act(async () =>
        root.render(
          h(PrototypeTournamentPanel, {
            workspaceId: 'w1',
            channelId: 'c1',
            rosterAgents: AG,
            autoFetch: false,
            initialTournaments: [TRN, T2],
          }),
        ),
      );
      assert.equal(api.calls.filter((c) => c.operation === 'listTournaments').length, 0);
      assert.match(host.innerHTML, /Auth.*全部丢弃.*\+10.*通过 \(0\).*失败 \(1\)/s);
      assert.match(host.innerHTML, /触发高风险熔断.*查看 Diff.*胜出并合入.*已合入胜出.*胜出/s);
      await act(async () => {
        setV('input[aria-label="锦标赛标题"]', 'T');
        setV('textarea[aria-label="锦标赛提示词"]', 'P');
        (host.querySelector('button.ui-btn--primary') as unknown as HTMLButtonElement).click();
        dispatchDomainEvent({
          seq_id: 1,
          event_type: 'tournament.updated',
          workspace_id: 'w1',
          payload: { tournament: running },
        } as never);
      });
      const dropBtn = host.querySelector('button.ui-btn--danger') as unknown as HTMLButtonElement;
      assert.ok(dropBtn && !dropBtn.disabled);
      await act(async () => {
        dropBtn.click();
        resolveCreate({ tournament: { ...running, status: 'discarded' } });
      });
      assert.equal(dropped, 'trn_live');

      // UX-04: readonly_review roles are filtered out from selectable tournament candidates
      const withReadOnly = [
        ...AG,
        {
          id: 'ag_ro',
          displayName: 'ReadOnly Reviewer',
          adapterId: 'codex',
          permissionMode: 'readonly_review',
          enabled: true,
        },
      ] as unknown as C.RosterAgent[];
      await act(async () =>
        root.render(
          h(PrototypeTournamentPanel, {
            workspaceId: 'w1',
            channelId: 'c1',
            rosterAgents: withReadOnly,
            autoFetch: false,
            initialTournaments: [],
          }),
        ),
      );
      assert.equal(host.textContent?.includes('ReadOnly Reviewer'), false);
      assert.match(host.textContent ?? '', /已自动排除 1 个只读审查角色/);
      await act(async () => root.unmount());
    } finally {
      setSharedApiClient(null);
      await win.close();
      for (const [k, d] of prev) {
        if (d) Object.defineProperty(g, k, d);
        else delete g[k];
      }
    }
  });
});
