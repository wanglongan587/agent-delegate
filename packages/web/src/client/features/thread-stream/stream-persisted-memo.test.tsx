import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { Channel, Message, RosterAgent, Workspace } from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, type ComponentProps, createElement, Fragment, memo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useAppStore } from '../../shared/state/app-store.js';
import type { RunStreamBuffer } from '../../shared/state/types.js';
import { useWorkbenchStore } from '../file-workbench/model.js';
import { usePlanStore } from '../plan-dag/model.js';
import { useRoomCardsStore } from '../rfc-room/model.js';
import { useChatStore } from './model/chat-store.js';
import { StreamLiveStreams } from './components/StreamLiveStreams.js';
import { StreamPersistedMessages } from './components/StreamPersistedMessages.js';
import { useCenterStreamActions } from './components/useCenterStreamActions.js';
import { useCenterStreamDerived } from './components/useCenterStreamDerived.js';

const NOW = '2027-01-02T00:00:00.000Z';
const WS: Workspace = {
  id: 'ws_memo_1',
  name: 'memo-repo',
  kind: 'git',
  repoPath: '/repo/memo-repo',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: null,
  linkedRepoDocPaths: [],
  createdAt: NOW,
  updatedAt: NOW,
};
const CHANNEL: Channel = {
  id: 'ch_memo_1',
  workspaceId: WS.id,
  type: 'planner',
  title: 'Memo Regression Thread',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: 'role_coder',
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'role_coder',
  activePlanId: null,
  createdAt: NOW,
  updatedAt: NOW,
};
const ROLE: RosterAgent = {
  id: 'role_coder',
  displayName: 'Codex Coder',
  avatar: null,
  monogram: 'CC',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Coding',
  adapterId: 'codex',
  model: 'gpt-5.4',
  reasoningEffort: 'medium',
  personaPrompt: 'Ship clean code.',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: null,
  isBuiltinPreset: true,
  enabled: true,
  createdAt: NOW,
  updatedAt: NOW,
};
const PERSISTED_MESSAGES: readonly Message[] = [
  {
    id: 101,
    channelId: CHANNEL.id,
    senderType: 'user',
    senderAgentId: null,
    content: 'Inspect `src/app.ts`.',
    metadata: {},
    createdAt: NOW,
  },
  {
    id: 102,
    channelId: CHANNEL.id,
    senderType: 'agent',
    senderAgentId: ROLE.id,
    content: 'Reviewed `src/app.ts`.',
    metadata: { inspectedFiles: ['src/app.ts'], adapterId: 'codex' },
    createdAt: '2027-01-02T00:00:01.000Z',
  },
  {
    id: 103,
    channelId: CHANNEL.id,
    senderType: 'user',
    senderAgentId: null,
    content: 'Keep streaming details.',
    metadata: { steered: true },
    createdAt: '2027-01-02T00:00:02.000Z',
  },
];

function makeLiveStream(): RunStreamBuffer {
  return {
    runId: 'run_memo_1',
    sessionId: 'sess_memo_1',
    channelId: CHANNEL.id,
    workspaceId: WS.id,
    status: 'running',
    adapterId: 'codex',
    text: 'chunk-0',
    thinking: 'think-0',
    toolCalls: [
      {
        toolCallId: 'tc_read_1',
        toolName: 'Read',
        category: 'read',
        status: 'finished',
        input: { path: 'src/live.ts' },
        outputDelta: '',
        isError: false,
      },
    ],
    inspectedFiles: ['src/live.ts'],
    editedFiles: ['src/live.ts'],
    markers: [{ kind: 'steer', atTextOffset: 0, messageId: 103 }],
    usage: null,
    errorMessage: null,
    failureReason: null,
    startedAt: '2027-01-02T00:00:02.000Z',
    finishedAt: null,
  };
}

function resetStores(): void {
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useWorkbenchStore.getState().reset();
  useRoomCardsStore.getState().reset();
}

afterEach(resetStores);

describe('useCenterStreamDerived Set reference stability during live streaming', () => {
  it('keeps knownFiles, knownTopLevelDirs, and steeredInlineMessageIds referentially stable so StreamPersistedMessages does not re-render across live text_delta / thinking_delta updates', async () => {
    resetStores();
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      rosterAgents: [ROLE],
    });
    useChatStore.setState({
      channelsByWorkspace: { [WS.id]: [CHANNEL] },
      selectedChannelId: CHANNEL.id,
      messagesByChannel: { [CHANNEL.id]: [...PERSISTED_MESSAGES] },
      liveStreamsByRunId: { run_memo_1: makeLiveStream() },
    });
    useWorkbenchStore.getState().setRootEntries(`${WS.id}:${CHANNEL.id}`, {
      files: ['README.md', 'src/app.ts'],
      dirs: ['src', 'docs'],
    });

    const win = new Window({ url: 'http://127.0.0.1:4123/' });
    const keys = [
      'window',
      'document',
      'HTMLElement',
      'Element',
      'Node',
      'IS_REACT_ACT_ENVIRONMENT',
    ] as const;
    const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    const vals: Record<(typeof keys)[number], unknown> = {
      window: win,
      document: win.document,
      HTMLElement: win.HTMLElement,
      Element: win.Element,
      Node: win.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    for (const k of keys)
      Object.defineProperty(globalThis, k, { value: vals[k], configurable: true, writable: true });

    const container = win.document.createElement('div') as unknown as HTMLElement;
    win.document.body.appendChild(
      container as unknown as Parameters<typeof win.document.body.appendChild>[0],
    );
    const root = createRoot(container);

    let parentRenderCount = 0;
    let persistedRenderCount = 0;
    const snaps: Array<{
      readonly knownFiles: ReadonlySet<string>;
      readonly knownTopLevelDirs: ReadonlySet<string>;
      readonly steeredInlineMessageIds: ReadonlySet<number>;
    }> = [];

    const PersistedMessagesProbe = memo(function PersistedMessagesProbe(
      props: ComponentProps<typeof StreamPersistedMessages>,
    ) {
      persistedRenderCount += 1;
      return createElement(StreamPersistedMessages, props);
    });

    function StreamHarness() {
      parentRenderCount += 1;
      const driversModels = useAppStore((s) => s.driversModels);
      const focusedDiffFilePath = useAppStore((s) => s.focusedDiffFilePath);
      const latestRoutingReceiptByChannelId = useAppStore((s) => s.latestRoutingReceiptByChannelId);
      const routingStatusByChannel = useChatStore((s) => s.routingStatusByChannel);
      const sendMessage = useChatStore((s) => s.sendMessage);
      const isNearBottomRef = useRef(true);
      const inFlightPermIdsRef = useRef(new Set<string>());
      const inFlightPlanActionRef = useRef(new Set<string>());
      const [creatingStarterChannel, setCreatingStarterChannel] = useState(false);
      const [permStateById, setPermStateById] = useState<
        Readonly<Record<string, { readonly message: string; readonly expired: boolean }>>
      >({});
      const [, setResolvingPermIds] = useState<ReadonlySet<string>>(new Set());

      const derived = useCenterStreamDerived({
        activeChannel: CHANNEL,
        channelWorkspace: WS,
        workspaceId: WS.id,
        activeChannelDraft: '',
      });
      snaps.push({
        knownFiles: derived.knownFiles,
        knownTopLevelDirs: derived.knownTopLevelDirs,
        steeredInlineMessageIds: derived.steeredInlineMessageIds,
      });

      const actions = useCenterStreamActions({
        activeChannel: CHANNEL,
        channelWorkspace: WS,
        workspaceId: WS.id,
        activeRole: derived.activeRole,
        channelEffectiveRoot: derived.channelEffectiveRoot,
        creatingStarterChannel,
        setCreatingStarterChannel,
        isNearBottomRef,
        inFlightPermIdsRef,
        inFlightPlanActionRef,
        permStateById,
        setPermStateById,
        setResolvingPermIds,
      });

      return createElement(
        Fragment,
        null,
        createElement(PersistedMessagesProbe, {
          messages: derived.messages,
          activeChannel: CHANNEL,
          isGroupChannel: false,
          workspaceId: WS.id,
          channelEffectiveRoot: derived.channelEffectiveRoot,
          rosterMap: derived.rosterMap,
          driversModels,
          knownFiles: derived.knownFiles,
          knownTopLevelDirs: derived.knownTopLevelDirs,
          focusedDiffFilePath,
          steeredInlineMessageIds: derived.steeredInlineMessageIds,
          supersededProposalCardIds: derived.supersededProposalCardIds,
          suppressedThinkingMsgIds: derived.suppressedThinkingMsgIds,
          unansweredByMessageId: derived.unansweredByMessageId,
          activeComposerSubmitting: false,
          hasActiveChannelRun: derived.hasActiveChannelRun,
          sendMessage,
          handleOpenContentFile: actions.handleOpenContentFile,
          handleFocusDiffFile: actions.handleFocusDiffFile,
          handleRetryWithEngine: actions.handleRetryWithEngine,
          handleSendRegular: actions.handleSendRegular,
        }),
        createElement(StreamLiveStreams, {
          channelLiveStreams: derived.channelLiveStreams,
          activeChannel: CHANNEL,
          isGroupChannel: false,
          workspaceId: WS.id,
          channelEffectiveRoot: derived.channelEffectiveRoot,
          activeRole: derived.activeRole,
          rosterMap: derived.rosterMap,
          driversModels,
          messages: derived.messages,
          messageById: derived.messageById,
          knownFiles: derived.knownFiles,
          knownTopLevelDirs: derived.knownTopLevelDirs,
          unansweredByMessageId: derived.unansweredByMessageId,
          routingStatusByChannel,
          latestRoutingReceiptByChannelId,
          channelPendingPermissions: derived.channelPendingPermissions,
          internalStreamRunIds: derived.internalStreamRunIds,
          internalStreamThinkingRunIds: derived.internalStreamThinkingRunIds,
          activeComposerSubmitting: false,
          hasActiveChannelRun: derived.hasActiveChannelRun,
          openSystemLogDockFromStream: () => {},
          handleOpenContentFile: actions.handleOpenContentFile,
          handleRetryWithEngine: actions.handleRetryWithEngine,
          handleSendRegular: actions.handleSendRegular,
        }),
      );
    }

    try {
      await act(async () => {
        root.render(createElement(StreamHarness));
      });
      assert.equal(parentRenderCount, 1);
      assert.equal(persistedRenderCount, 1);
      const initialSnap = snaps[snaps.length - 1]!;
      assert.equal(initialSnap.knownFiles.has('src/live.ts'), true);
      assert.equal(initialSnap.knownTopLevelDirs.has('src'), true);
      assert.equal(initialSnap.steeredInlineMessageIds.has(103), true);

      for (let tick = 1; tick <= 5; tick += 1) {
        await act(async () => {
          const cur = useChatStore.getState().liveStreamsByRunId.run_memo_1!;
          useChatStore.setState({
            liveStreamsByRunId: {
              run_memo_1: {
                ...cur,
                text: `${cur.text} delta-${tick}`,
                thinking: `${cur.thinking} t-${tick}`,
              },
            },
          });
        });
      }

      assert.equal(parentRenderCount, 6);
      assert.equal(persistedRenderCount, 1);
      const afterDeltas = snaps[snaps.length - 1]!;
      assert.equal(afterDeltas.knownFiles, initialSnap.knownFiles);
      assert.equal(afterDeltas.knownTopLevelDirs, initialSnap.knownTopLevelDirs);
      assert.equal(afterDeltas.steeredInlineMessageIds, initialSnap.steeredInlineMessageIds);
      assert.match(container.textContent ?? '', /delta-5/);

      await act(async () => {
        const cur = useChatStore.getState().liveStreamsByRunId.run_memo_1!;
        useChatStore.setState({
          liveStreamsByRunId: {
            run_memo_1: {
              ...cur,
              inspectedFiles: [...cur.inspectedFiles, 'src/newly-discovered.ts'],
            },
          },
        });
      });
      assert.equal(persistedRenderCount, 2);
      const afterNewFile = snaps[snaps.length - 1]!;
      assert.notEqual(afterNewFile.knownFiles, initialSnap.knownFiles);
      assert.equal(afterNewFile.knownFiles.has('src/newly-discovered.ts'), true);
      assert.equal(afterNewFile.knownTopLevelDirs, initialSnap.knownTopLevelDirs);
      assert.equal(afterNewFile.steeredInlineMessageIds, initialSnap.steeredInlineMessageIds);

      await act(async () => {
        const cur = useChatStore.getState().liveStreamsByRunId.run_memo_1!;
        useChatStore.setState({
          liveStreamsByRunId: { run_memo_1: { ...cur, text: `${cur.text} delta-6` } },
        });
      });
      assert.equal(persistedRenderCount, 2);
      assert.equal(snaps[snaps.length - 1]!.knownFiles, afterNewFile.knownFiles);

      await act(async () => {
        const cur = useChatStore.getState().liveStreamsByRunId.run_memo_1!;
        useChatStore.setState({ liveStreamsByRunId: { run_memo_1: { ...cur, markers: [] } } });
      });
      assert.equal(persistedRenderCount, 3);
      const afterSteerChange = snaps[snaps.length - 1]!;
      assert.notEqual(
        afterSteerChange.steeredInlineMessageIds,
        afterNewFile.steeredInlineMessageIds,
      );
      assert.equal(afterSteerChange.steeredInlineMessageIds.size, 0);
    } finally {
      await act(async () => {
        root.unmount();
      });
      await win.happyDOM.close();
      for (const k of keys) {
        const desc = prev.get(k);
        if (desc !== undefined) Object.defineProperty(globalThis, k, desc);
        else Reflect.deleteProperty(globalThis, k);
      }
    }
  });
});
