import {
  type DoctorReport,
  getEngineAvailability,
  type RosterAgent,
} from '@agent-delegate/contracts';

export interface AgentAvailabilityResolution {
  readonly available: boolean;
  readonly reason?: string;
}

/**
 * Production GroupService availability resolver backed by the cached doctor report.
 * Conservative boundaries:
 * - no cached report, or a report with zero usable engines (cold boot / probe failure / fresh install),
 *   must not pre-emptively silence configured members; let the actual run surface honest failures;
 * - `auth_unknown` means the probe could not determine credential state, not that the engine is unusable;
 * - roles disabled by the user are handled by GroupService itself before calling this resolver.
 */
export function resolveConfiguredAgentAvailability(
  report: DoctorReport | null,
  agent: Pick<RosterAgent, 'adapterId'>,
): AgentAvailabilityResolution {
  if (report === null) {
    return { available: true };
  }
  // Derive global usability from the adapter rows (same canonical rule as countReadyAdapters
  // and the web helper) instead of trusting a possibly stale/missing readyAdapterCount field.
  const anyUsableEngine = report.adapters.some((entry) => getEngineAvailability(entry).usable);
  if (!anyUsableEngine) {
    return { available: true };
  }
  const status = report.adapters.find((entry) => entry.adapterId === agent.adapterId);
  if (status === undefined) {
    return { available: true };
  }
  const availability = getEngineAvailability(status);
  if (availability.usable || availability.reason === 'auth_unknown') {
    return { available: true };
  }
  return { available: false, reason: availability.reason };
}
