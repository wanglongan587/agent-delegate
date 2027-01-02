import type {
  AdapterId,
  DelegateSubtaskInput,
  DelegateSubtaskOutput,
  EventEnvelope,
  EventsPageResponse,
  InspectSubtaskInput,
  InspectSubtaskOutput,
  ListRosterAgentsInput,
  ListRosterAgentsOutput,
  MessageChangedFileRef,
  ProposePlanInput,
  ProposePlanOutput,
  ReadReviewFileInput,
  ReadReviewFileOutput,
  ReportSubtaskImpedimentInput,
  ReportSubtaskImpedimentOutput,
  ReviewSubtaskInput,
  ReviewSubtaskOutput,
  SearchWorkspaceReadonlyInput,
  SearchWorkspaceReadonlyOutput,
  SubmitFinalDeliveryInput,
  SubmitFinalDeliveryOutput,
  UpdatePlanDagInput,
  UpdatePlanDagOutput,
  WsClientFrame,
  CanonicalAgentEvent,
  McpSessionRole,
  TrustMode,
} from '@agent-delegate/contracts';

interface TextLineSink {
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
  write(chunk: string): unknown;
}

/**
 * Writes one line + `\n` to a text stream sink (`process.stderr`). Best-effort: a destroyed/ended
 * stream or a write error must never turn an error handler into a secondary crash.
 */
export function writeStderrLine(stderr: TextLineSink, line: string): boolean {
  if (stderr.destroyed === true || stderr.writableEnded === true) {
    return false;
  }
  try {
    stderr.write(`${line}\n`);
    return true;
  } catch {
    return false;
  }
}

export interface PublishEventPortInput {
  readonly event_type: string;
  readonly workspace_id?: string | null;
  readonly channel_id?: string | null;
  readonly run_id?: string | null;
  readonly payload: unknown;
  readonly created_at?: string;
}

export interface EventBusPort {
  publish(input: PublishEventPortInput): unknown;
  publishCanonicalAgentEvent(
    event: CanonicalAgentEvent,
    options?: {
      readonly workspace_id?: string | null;
      readonly channel_id?: string | null;
    },
  ): unknown;
}

export interface McpTrustContextPortInput {
  readonly cwd?: string;
  readonly trustMode?: TrustMode;
  readonly readOnly?: boolean;
  readonly workspaceBound?: boolean;
  readonly disableAllTools?: boolean;
  readonly interactiveApproval?: boolean;
  readonly allowPaths?: readonly string[];
  readonly allowedMcpTools?: readonly string[];
}

export interface McpReviewVerificationContextPort {
  readonly isVerificationTurn: true;
  readonly expectedChangeDigest: string;
  readonly changedFiles: readonly MessageChangedFileRef[];
  readonly reviewedRunId?: string | null;
  readonly taskMessageId?: number | null;
}

export interface McpSessionRegistrationPortInput {
  readonly sessionId: string;
  readonly runId: string;
  readonly adapterId: AdapterId;
  readonly token: string;
  readonly processRunId?: string | null;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  readonly mcpSessionRole?: McpSessionRole;
  readonly trustContext?: McpTrustContextPortInput;
  readonly taskMessageId?: number | null;
  readonly reviewContext?: McpReviewVerificationContextPort | null;
}

export interface McpSessionRunUpdatePortInput {
  readonly runId?: string;
  readonly processRunId?: string | null;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  readonly mcpSessionRole?: McpSessionRole;
  readonly trustContext?: McpTrustContextPortInput;
  readonly taskMessageId?: number | null;
  readonly reviewContext?: McpReviewVerificationContextPort | null;
}

export interface RegisteredMcpSessionPortSummary {
  readonly sessionId: string;
  readonly runId: string;
  readonly adapterId: AdapterId;
  readonly mcpSessionRole: McpSessionRole;
}

export interface McpSessionServerPort {
  getSession(sessionId: string): RegisteredMcpSessionPortSummary | undefined;
  hasSession(sessionId: string): boolean;
  registerSession(config: McpSessionRegistrationPortInput): void;
  updateSessionRun(sessionId: string, update: McpSessionRunUpdatePortInput): boolean;
  revokeSession(sessionId: string, reason?: string): boolean;
}

export const DAEMON_VERSION = '0.1.0';

export interface BusSubscriberTransportPort {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
}

export type SubscriberModePort = 'REPLAYING' | 'LIVE' | 'CLOSED';

export type SubscriberDetachReasonPort =
  | 'client_closed'
  | 'slow_consumer_buffer'
  | 'slow_consumer_queue'
  | 'send_error'
  | 'bus_closed'
  | 'store_closed'
  | 'manual_detach';

export interface AttachSubscriberPortOptions {
  readonly afterSeq?: number;
  readonly daemonInstanceId?: string;
  readonly onDetach?: (reason: SubscriberDetachReasonPort) => void;
}

export interface EventBusSubscriberSessionPort {
  readonly id: string;
  readonly mode: SubscriberModePort;
  readonly closed: boolean;
  readonly lastDeliveredSeqId: number;
  resubscribe(afterSeq: number): void;
  handleClientFrame(frame: WsClientFrame): void;
  handleRawMessage(raw: string | Buffer | ArrayBuffer | Buffer[], isBinary?: boolean): void;
  whenReplayIdle(): Promise<void>;
  detach(reason?: SubscriberDetachReasonPort): void;
}

export interface EventBusFullPort extends EventBusPort {
  readonly subscriberCount: number;
  readonly isClosed: boolean;
  getLatestSeqId(): number;
  listEventsAfter(
    afterSeq: number,
    options?: {
      readonly limit?: number;
      readonly workspaceId?: string;
      readonly channelId?: string;
      readonly runId?: string;
      readonly eventTypes?: readonly string[];
    },
  ): EventsPageResponse;
  publish(input: PublishEventPortInput): EventEnvelope;
  publishCanonicalAgentEvent(
    event: CanonicalAgentEvent,
    options?: {
      readonly workspace_id?: string | null;
      readonly channel_id?: string | null;
      readonly created_at?: string;
    },
  ): EventEnvelope;
  addListener(listener: (event: EventEnvelope) => void): () => void;
  attachSubscriber(
    transport: BusSubscriberTransportPort,
    options?: AttachSubscriberPortOptions,
  ): EventBusSubscriberSessionPort;
  close(options?: { readonly code?: number; readonly reason?: string }): Promise<void>;
}

export interface ActiveMcpSessionPort {
  readonly sessionId: string;
  runId: string;
  readonly adapterId: AdapterId;
  readonly token: string;
  processRunId: string | null;
  workspaceId: string | null;
  channelId: string | null;
  subtaskId: string | null;
  agentId: string | null;
  mcpSessionRole: McpSessionRole;
  trustContext?: McpTrustContextPortInput;
  taskMessageId?: number;
  reviewContext?: McpReviewVerificationContextPort;
  readonly abortController: AbortController;
}

export interface PlannerMcpToolHandlersPort {
  readonly listRosterAgents: (
    input: ListRosterAgentsInput,
    session: ActiveMcpSessionPort,
  ) => Promise<ListRosterAgentsOutput>;
  readonly proposePlan: (
    input: ProposePlanInput,
    session: ActiveMcpSessionPort,
  ) => Promise<ProposePlanOutput>;
  readonly updatePlanDag: (
    input: UpdatePlanDagInput,
    session: ActiveMcpSessionPort,
  ) => Promise<UpdatePlanDagOutput>;
  readonly inspectSubtask: (
    input: InspectSubtaskInput,
    session: ActiveMcpSessionPort,
  ) => Promise<InspectSubtaskOutput>;
  readonly reviewSubtask: (
    input: ReviewSubtaskInput,
    session: ActiveMcpSessionPort,
  ) => Promise<ReviewSubtaskOutput>;
  readonly submitFinalDelivery: (
    input: SubmitFinalDeliveryInput,
    session: ActiveMcpSessionPort,
  ) => Promise<SubmitFinalDeliveryOutput>;
  readonly delegateSubtask?: (
    input: DelegateSubtaskInput,
    session: ActiveMcpSessionPort,
  ) => Promise<DelegateSubtaskOutput>;
  readonly readTaskRecord?: (
    input: import('@agent-delegate/contracts').ReadTaskRecordInput,
    session: ActiveMcpSessionPort,
  ) => Promise<import('@agent-delegate/contracts').ReadTaskRecordOutput>;
  readonly reportSubtaskImpediment?: (
    input: ReportSubtaskImpedimentInput,
    session: ActiveMcpSessionPort,
  ) => Promise<ReportSubtaskImpedimentOutput>;
  readonly readReviewFile?: (
    input: ReadReviewFileInput,
    session: ActiveMcpSessionPort,
  ) => Promise<ReadReviewFileOutput>;
  readonly searchWorkspaceReadonly?: (
    input: SearchWorkspaceReadonlyInput,
    session: ActiveMcpSessionPort,
  ) => Promise<SearchWorkspaceReadonlyOutput>;
}
