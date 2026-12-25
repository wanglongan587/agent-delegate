import {
  type DaemonListeningBanner,
  DaemonListeningBannerSchema,
  type HealthResponse,
  HealthResponseSchema,
  type ProcessBackend,
} from '@agent-delegate/contracts';

export const DAEMON_VERSION = '0.1.0';

export interface CreateHealthSnapshotInput {
  pid: number;
  uptimeMs: number;
  sqliteWal: boolean;
  supervisorBackend: ProcessBackend;
  latestSeqId: number;
  version?: string;
}

export function createHealthSnapshot(input: CreateHealthSnapshotInput): HealthResponse {
  return HealthResponseSchema.parse({
    ok: true,
    pid: input.pid,
    version: input.version ?? DAEMON_VERSION,
    uptimeMs: input.uptimeMs,
    sqliteWal: input.sqliteWal,
    supervisorBackend: input.supervisorBackend,
    latestSeqId: input.latestSeqId,
  });
}

export function createListeningBanner(input: {
  host: string;
  port: number;
  pid: number;
  stateDir: string;
}): DaemonListeningBanner {
  return DaemonListeningBannerSchema.parse({
    status: 'listening',
    host: input.host,
    port: input.port,
    pid: input.pid,
    stateDir: input.stateDir,
  });
}
