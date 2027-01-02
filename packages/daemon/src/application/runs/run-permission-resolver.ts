import type { PermissionDecision } from '@agent-delegate/contracts';
import type {
  AgentDriverRegistryPort,
  BrokerResolveResult,
  PermissionBrokerPort,
} from '../../ports/agent-driver.js';
import { DriverRunServiceError, type RunRecord } from './run-types.js';

interface ResolveDriverPermissionInput {
  readonly requestId: string;
  readonly decision: PermissionDecision;
  readonly reason: string | undefined;
  readonly permissionBroker: PermissionBrokerPort;
  readonly registry: AgentDriverRegistryPort;
  readonly runs: ReadonlyMap<string, RunRecord>;
}

/**
 * Resolves a pending permission request against the broker while enforcing live-driver
 * validation and per-occurrence sign-off rules for high-risk diff fuse requests.
 */
export function resolveDriverPermission(input: ResolveDriverPermissionInput): BrokerResolveResult {
  const { requestId, decision, reason, permissionBroker, registry, runs } = input;
  if (decision === 'allow_session') {
    try {
      const row = permissionBroker.get(requestId);
      if (row !== null && row.toolName === 'high_risk_diff_fuse') {
        throw new DriverRunServiceError(
          'DECISION_NOT_ALLOWED',
          'High-risk diff fuse requires explicit per-occurrence sign-off or denial (allow_session is not permitted).',
        );
      }
      const driver = row !== null ? registry.get(row.adapterId) : undefined;
      if (
        row !== null &&
        driver?.isPermissionRequestLive !== undefined &&
        !(permissionBroker.hasPending(requestId) && driver.isPermissionRequestLive(requestId))
      ) {
        const expired = permissionBroker.expire(requestId, 'Permission request is no longer live.');
        if (expired.request !== null) {
          return {
            status: 'already_resolved',
            outcome: 'already_resolved',
            request: expired.request,
          };
        }
        return { status: 'not_found', outcome: 'not_found', request: null };
      }
    } catch (err) {
      if (err instanceof DriverRunServiceError) {
        throw err;
      }
      try {
        permissionBroker.expire(requestId, 'Permission request is no longer live.');
      } catch {
        // Ignore closed-DB secondary failure.
      }
      return { status: 'not_found', outcome: 'not_found', request: null };
    }
  }
  let result: BrokerResolveResult;
  try {
    result = permissionBroker.resolve(requestId, decision, reason);
  } catch {
    return { status: 'not_found', outcome: 'not_found', request: null };
  }
  if (result.status === 'resolved' && decision === 'deny') {
    const record = runs.get(result.request.runId);
    if (record !== undefined) {
      record.permissionDenied = true;
    }
  }
  return result;
}
