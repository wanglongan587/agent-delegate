import { ApiClient, type DaemonApiOperations } from './api-client.js';

type DaemonApiOperationName = keyof DaemonApiOperations;

type TestDaemonClientHandlers = {
  readonly [K in DaemonApiOperationName]?: DaemonApiOperations[K];
};

interface RecordedDaemonClientCall {
  readonly operation: DaemonApiOperationName;
  readonly args: readonly unknown[];
}

interface TestDaemonClientOptions {
  readonly baseUrl?: string;
}

type TestDaemonClient = ApiClient & {
  readonly calls: readonly RecordedDaemonClientCall[];
  clearCalls(): void;
};

const KNOWN_OPERATIONS: ReadonlySet<string> = new Set<DaemonApiOperationName>([
  'abortChannel',
  'abortDriverRun',
  'addChannelMember',
  'applyCompiledRouting',
  'applyRecommendedTeam',
  'applyWorkspace',
  'approvePlan',
  'cancelPlan',
  'compileNaturalLanguageRouting',
  'continueSubtask',
  'createChannel',
  'createDriverRun',
  'createPlanPr',
  'createRequirementCard',
  'createRosterAgent',
  'createSkill',
  'createTournament',
  'createWorkspace',
  'deleteChannel',
  'deleteRosterAgent',
  'deleteSkill',
  'deleteWorkspace',
  'discardChannelWorktree',
  'discardTournament',
  'dryRunRouting',
  'getAutomaticMemory',
  'updateAutomaticMemory',
  'saveRoutingTeam',
  'changeRoutingSelection',
  'listChannelTasks',
  'changeChannelTask',
  'getActiveRoutingGroup',
  'getAgentMemo',
  'getChannel',
  'getChannelAttachmentBlob',
  'getDoctor',
  'getDriverRun',
  'getDriversModels',
  'getEvents',
  'getHealth',
  'getPlan',
  'getPlanDiff',
  'getPlanReviewState',
  'getPlanTrace',
  'getRosterAgent',
  'getRuntimeStatus',
  'getSkill',
  'getSubtaskDiff',
  'getSubtaskLogs',
  'getToolCallFullOutput',
  'getWorkspace',
  'getWorkspaceDiff',
  'getWorkspaceFileBlob',
  'getWorkspaceFileContent',
  'getWorkspaceFileTree',
  'getWorkspaceMemory',
  'handoffRequirementCard',
  'importSkills',
  'initPresets',
  'listChannelMembers',
  'listChannels',
  'listDeliberateDecisions',
  'listMessages',
  'listPermissions',
  'listPlans',
  'listRequirementCards',
  'listRosterAgents',
  'listRoutingGroupRevisions',
  'listSkills',
  'listTournaments',
  'listWorkspaceLessons',
  'listWorkspaceWorktrees',
  'listWorkspaces',
  'mergePlan',
  'pausePlan',
  'pauseSubtask',
  'postMessage',
  'promoteTournamentCandidate',
  'queueChannelMessage',
  'reassignSubtask',
  'removeChannelMember',
  'resolvePermission',
  'restoreWorktreeSnapshot',
  'resumePlan',
  'revertDiff',
  'rollbackRoutingGroup',
  'saveActiveRoutingGroup',
  'scanDoctor',
  'scanSkills',
  'searchWorkspaceFiles',
  'setHunkDecision',
  'shutdownDaemon',
  'steerChannel',
  'syncWorkspaceMemory',
  'undoDiff',
  'updateAgentMemo',
  'updateChannel',
  'updateChannelMember',
  'updateRosterAgent',
  'updateSkill',
  'updateWorkspace',
  'updateWorkspaceMemory',
  'uploadChannelAttachment',
  'upsertDeliberateDecision',
]);

/**
 * Creates a strictly typed in-memory `ApiClient` test double derived from `@agent-delegate/contracts`.
 * - Rejects unknown handler keys at construction time (preventing typoed or stale mock stubs).
 * - Fails loudly when production UI invokes any operation without an explicit handler.
 */
export function createTestDaemonClient(
  handlers: TestDaemonClientHandlers = {},
  options: TestDaemonClientOptions = {},
): TestDaemonClient {
  for (const key of Object.keys(handlers)) {
    if (!KNOWN_OPERATIONS.has(key)) {
      throw new Error(
        `[TestDaemonClient] Unknown operation "${key}" passed to createTestDaemonClient().`,
      );
    }
  }

  let currentBaseUrl = (options.baseUrl ?? 'http://127.0.0.1:43123').replace(/\/+$/, '');
  const recordedCalls: RecordedDaemonClientCall[] = [];

  const target: Record<string, unknown> = {
    calls: recordedCalls,
    clearCalls(): void {
      recordedCalls.length = 0;
    },
    getBaseUrl(): string {
      return currentBaseUrl;
    },
    setBaseUrl(nextUrl: string): void {
      currentBaseUrl = nextUrl.replace(/\/+$/, '');
    },
  };

  for (const opName of KNOWN_OPERATIONS) {
    const operation = opName as DaemonApiOperationName;
    target[operation] = (...args: unknown[]) => {
      recordedCalls.push({ operation, args });
      const handler = handlers[operation] as ((...a: unknown[]) => unknown) | undefined;
      if (handler === undefined) {
        return Promise.reject(
          new Error(
            `[TestDaemonClient] Unhandled operation "${operation}". Register an explicit handler in createTestDaemonClient({ ${operation}: ... }).`,
          ),
        );
      }
      return handler(...args);
    };
  }

  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop === 'string' && !(prop in obj) && prop !== 'then') {
        throw new Error(`[TestDaemonClient] Accessed unknown ApiClient property "${prop}".`);
      }
      return Reflect.get(obj, prop, receiver);
    },
  }) as unknown as TestDaemonClient;
}
