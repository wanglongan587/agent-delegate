import { DoctorReportSchema, type DoctorReport } from '@agent-delegate/contracts';
import { DaemonHttpError, requestDaemonJson } from '../../config/daemon-http-client.js';
import { writeErrorLine, writeJsonLine, writeStreamSafe } from '../io.js';
import type { CliCommandSpec, CliExecutionContext } from '../registry.js';
import { describeDaemonHttpError, resolveDaemonTarget } from './command-helpers.js';

export const DOCTOR_HTTP_TIMEOUT_MS = 130_000;

function formatDoctorReport(report: DoctorReport): string {
  const readySuffix =
    report.readyAdapterCount !== undefined && report.totalAdapterCount !== undefined
      ? ` adapters=${report.readyAdapterCount}/${report.totalAdapterCount}`
      : '';
  const lines: string[] = [
    `doctor ok=${report.ok}${readySuffix} scannedAt=${report.scannedAt} host=${report.host.platform}/${report.host.arch}${report.host.isWsl ? ' (wsl)' : ''} node=${report.host.nodeVersion}`,
    `supervisorBackend=${report.supervisorBackend} sqliteWal=${report.sqliteWal} stateDir=${report.stateDir}`,
    `git: ${report.git.installed ? `installed (${report.git.version ?? 'unknown version'})` : `MISSING${report.git.error ? ` - ${report.git.error}` : ''}`}`,
  ];
  for (const a of report.adapters) {
    let line = `${a.adapterId}: ${a.installed ? `installed (${a.version ?? '?'})` : 'MISSING'} auth=${a.authStatus}`;
    if (a.quota !== undefined) {
      line += ` quota=${a.quota.primary?.usedPercent ?? '-'}%/${a.quota.secondary?.usedPercent ?? '-'}%${a.quota.blocked ? ' BLOCKED' : ''}`;
    }
    if (a.error !== undefined) {
      line += ` - ${a.error}`;
    }
    lines.push(line);
  }
  return `${lines.join('\n')}\n`;
}

async function handleDoctorCommand(ctx: CliExecutionContext): Promise<number> {
  const target = resolveDaemonTarget(ctx);
  if (target === null) {
    return 1;
  }
  try {
    const refresh = ctx.options['refresh'] === true;
    const response = await requestDaemonJson<unknown>({
      host: target.host,
      port: target.port,
      method: refresh ? 'POST' : 'GET',
      path: refresh ? '/api/doctor/scan' : '/api/doctor',
      daemonToken: target.daemonToken,
      ...(refresh ? { body: {} } : {}),
      timeoutMs: DOCTOR_HTTP_TIMEOUT_MS,
    });
    const report = DoctorReportSchema.parse(response.body);
    if (ctx.global.json) {
      writeJsonLine(ctx.stdout, report);
    } else {
      writeStreamSafe(ctx.stdout, formatDoctorReport(report));
    }
    // `doctor` is a REPORTING command (PROJECT.md § Interface Contracts, Thin CLI):
    // `ok: false` (e.g. all four adapter CLIs absent from PATH) is a successfully produced
    // report of a degraded environment, not a command failure. Exit 0 whenever the report
    // was produced and printed; genuine failures (unreachable daemon, invalid flags,
    // malformed report) still exit non-zero via the catch paths above/below.
    return 0;
  } catch (err) {
    if (err instanceof DaemonHttpError) {
      writeErrorLine(ctx.stderr, describeDaemonHttpError(err), target.daemonToken);
      return 1;
    }
    const msg = err instanceof Error ? err.message : String(err);
    writeErrorLine(ctx.stderr, msg, target.daemonToken);
    return 1;
  }
}

export const DOCTOR_COMMAND_SPEC: CliCommandSpec = {
  path: ['doctor'],
  summary: 'Scan the environment (git + 4 CLI adapters) via the daemon doctor service',
  usage: 'doctor [--refresh] [--json]',
  options: [
    {
      name: 'refresh',
      type: 'boolean',
      description:
        'Force a fresh scan (POST /api/doctor/scan) instead of returning the cached report',
    },
  ],
  minPositionals: 0,
  maxPositionals: 0,
  handler: handleDoctorCommand,
};
