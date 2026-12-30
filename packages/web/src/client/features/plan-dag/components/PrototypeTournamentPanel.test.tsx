import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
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
const mkC = (i: number) => ({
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
});
const TRN = {
  id: 't1',
  workspaceId: 'w1',
  channelId: 'c1',
  title: 'Auth',
  status: 'ready',
  winnerCandidateId: null,
  candidates: [0, 1].map(mkC),
} as unknown as C.PrototypeTournament;

afterEach(() => setSharedApiClient(null));

describe('PrototypeTournamentPanel', () => {
  it('renders comparison/promoted state without auto-fetch and keeps discard enabled while launching', async () => {
    const win = new Window(),
      g = globalThis as Record<string, unknown>;
    const env = {
      window: win,
      document: win.document,
      HTMLElement: win.HTMLElement,
      Event: win.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const prev = Object.keys(env).map((k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const);
    Object.assign(g, env);
    let resolveCreate!: (v: C.CreateTournamentResponse) => void;
    let dropped = '';
    const pCreate = new Promise<C.CreateTournamentResponse>((r) => {
      resolveCreate = r;
    });
    const running = { ...TRN, id: 'trn_live', status: 'running' as const, candidates: [] };
    const api = createTestDaemonClient({
      listTournaments: async () => ({ workspaceId: 'w1', tournaments: [] }),
      createTournament: () => pCreate,
      discardTournament: async (id) => {
        dropped = id;
        return { tournament: { ...running, status: 'discarded' }, cleanedWorktreePaths: [] };
      },
    });
    setSharedApiClient(api);
    const { createRoot } = await import('react-dom/client');
    const host = win.document.body.appendChild(
      win.document.createElement('div'),
    ) as unknown as HTMLElement;
    const root = createRoot(host);
    const base = { workspaceId: 'w1', channelId: 'c1', rosterAgents: AG, autoFetch: false };
    const ev = {
      seq_id: 1,
      event_type: 'tournament.updated',
      workspace_id: 'w1',
      channel_id: 'c1',
      created_at: '2026-01-01T00:00:00.000Z',
      payload: { tournament: running },
    };
    try {
      await act(async () => {
        root.render(h(PrototypeTournamentPanel, { ...base, initialTournaments: [TRN] }));
      });
      assert.equal(api.calls.filter((c) => c.operation === 'listTournaments').length, 0);
      assert.match(
        host.innerHTML,
        /Auth.*全部丢弃.*\+10.*通过 \(0\).*失败 \(1\).*触发高风险熔断.*查看 Diff.*胜出并合入/s,
      );
      await act(async () => {
        for (const [sel, val] of [
          ['input[aria-label="锦标赛标题"]', 'T'],
          ['textarea[aria-label="锦标赛提示词"]', 'P'],
        ] as const) {
          const el = host.querySelector(sel) as unknown as {
            value: string;
            dispatchEvent(e: Event): void;
          };
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, val);
          el.dispatchEvent(new (win.Event as unknown as typeof Event)('input', { bubbles: true }));
        }
        (host.querySelector('button.ui-btn--primary') as unknown as { click(): void }).click();
        dispatchDomainEvent(ev as never);
      });
      const dropBtn = host.querySelector('button.ui-btn--danger') as unknown as {
        disabled: boolean;
        click(): void;
      };
      assert.ok(dropBtn && !dropBtn.disabled);
      await act(async () => {
        dropBtn.click();
        resolveCreate({ tournament: { ...running, status: 'discarded' } });
      });
      assert.equal(dropped, 'trn_live');
      await act(async () => {
        root.render(
          h(PrototypeTournamentPanel, {
            key: 'promoted',
            ...base,
            initialTournaments: [{ ...TRN, status: 'promoted', winnerCandidateId: 'c0' }],
          }),
        );
      });
      assert.match(host.innerHTML, /已合入胜出.*胜出/s);
      await act(async () => {
        root.unmount();
      });
    } finally {
      await win.close();
      for (const [k, d] of prev)
        if (d) Object.defineProperty(g, k, d);
        else delete g[k];
    }
  });
});
