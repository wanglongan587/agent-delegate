import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type * as C from '@agent-delegate/contracts';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { createTestDaemonClient } from '../../../shared/api/test-daemon-client.js';
import { setSharedApiClient } from '../../../shared/state/app-store.js';
import { PrototypeTournamentPanel } from './PrototypeTournamentPanel.js';

const AG = [
  { id: 'ag_1', displayName: 'Claude', adapterId: 'claude-code', model: null, enabled: true },
  { id: 'ag_2', displayName: 'Codex', adapterId: 'codex', model: null, enabled: true },
] as unknown as C.RosterAgent[];
const TRN = {
  id: 'trn_1',
  workspaceId: 'ws_1',
  channelId: 'ch_1',
  title: 'Auth Refactor',
  status: 'ready',
  winnerCandidateId: null,
  candidates: [0, 1].map((i) => ({
    candidateId: `cand_${i + 1}`,
    displayName: AG[i]!.displayName,
    modelFamily: i ? 'openai' : 'anthropic',
    status: 'completed',
    durationMs: 1200,
    additions: 10,
    deletions: 0,
    netLines: 10,
    filesChanged: 1,
    verifyExitCode: i,
    diffSummary: 'src/a.ts',
    unifiedDiff: '+a',
    highRiskFuseTriggered: i === 1,
  })),
} as unknown as C.PrototypeTournament;

afterEach(() => setSharedApiClient(null));

describe('PrototypeTournamentPanel', () => {
  it('renders comparison, fuse warning, and promoted state without auto-fetch', () => {
    const api = createTestDaemonClient({
      listTournaments: async () => ({ workspaceId: 'ws_1', tournaments: [] }),
    });
    setSharedApiClient(api);
    const base = { workspaceId: 'ws_1', channelId: 'ch_1', rosterAgents: AG, autoFetch: false };
    const s = render(h(PrototypeTournamentPanel, { ...base, initialTournaments: [TRN] }));
    assert.equal(api.calls.filter((c) => c.operation === 'listTournaments').length, 0);
    assert.match(
      s,
      /Auth Refactor.*全部丢弃.*\+10.*通过 \(0\).*失败 \(1\).*触发高风险熔断.*查看 Diff.*胜出并合入/s,
    );
    const p = {
      ...base,
      initialTournaments: [{ ...TRN, status: 'promoted' as const, winnerCandidateId: 'cand_1' }],
    };
    assert.match(render(h(PrototypeTournamentPanel, p)), /已合入胜出.*胜出/s);
  });
});
