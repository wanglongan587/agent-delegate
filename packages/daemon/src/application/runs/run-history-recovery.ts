import {
  type DriverRunDetailResponse,
  EntityIdSchema,
  type ProcessRunRecord,
} from '@agent-delegate/contracts';
import { buildProcessRunCandidateIds } from '../../domain/runs/run-policy.js';
import {
  reconstructRecoveredRunDetailFromHistory,
  selectMostRecentProcessRun,
} from '../../domain/runs/run-recovery.js';
import type {
  EventsLogRepositoryPort,
  ListEventsByRunIdResultPort,
  ProcessRunsRepositoryPort,
} from '../../ports/repositories.js';

interface ReconstructRecoveredRunInput {
  readonly runId: string;
  readonly eventsLogRepo: EventsLogRepositoryPort | undefined;
  readonly processRunsRepo: ProcessRunsRepositoryPort | undefined;
  readonly nowIso: string;
}

function findLinkedProcessRun(
  processRunsRepo: ProcessRunsRepositoryPort | undefined,
  runId: string,
): ProcessRunRecord | null {
  if (processRunsRepo === undefined) {
    return null;
  }
  const candidates: Array<ProcessRunRecord | null> = [];
  for (const candidateId of buildProcessRunCandidateIds(runId)) {
    if (!EntityIdSchema.safeParse(candidateId).success) {
      continue;
    }
    try {
      candidates.push(processRunsRepo.findById(candidateId));
    } catch {
      // Ignore invalid candidate IDs.
    }
  }
  return selectMostRecentProcessRun(candidates);
}

/**
 * Reconstructs historical run details from persisted event logs and linked process records
 * when a queried run is no longer held in live memory.
 */
export function reconstructRecoveredRunDetailFromRepos(
  input: ReconstructRecoveredRunInput,
): DriverRunDetailResponse | null {
  if (input.eventsLogRepo === undefined) {
    return null;
  }
  let logged: ListEventsByRunIdResultPort;
  try {
    logged = input.eventsLogRepo.listByRunId(input.runId);
  } catch {
    return null;
  }
  return reconstructRecoveredRunDetailFromHistory({
    runId: input.runId,
    envelopes: logged.events,
    linkedProcess: findLinkedProcessRun(input.processRunsRepo, input.runId),
    nowIso: input.nowIso,
  });
}
