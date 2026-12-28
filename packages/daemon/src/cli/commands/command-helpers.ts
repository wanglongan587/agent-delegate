import { readDaemonInfo } from '../../config/daemon-info.js';
import { readDaemonToken } from '../../config/daemon-token.js';
import { resolveStatePaths, type StatePaths } from '../../config/state-paths.js';
import type { DaemonHttpError } from '../../config/daemon-http-client.js';
import { writeErrorLine } from '../io.js';
import type { CliExecutionContext } from '../registry.js';

export interface DaemonTarget {
  readonly paths: StatePaths;
  readonly host: string;
  readonly port: number;
  readonly daemonToken: string;
}

/**
 * Resolves the running daemon's host/port/token from `<stateDir>/daemon.json` + `daemon_token`.
 * Returns `null` after writing a diagnostic to stderr (exit 1 expected by the caller).
 */
export function resolveDaemonTarget(ctx: CliExecutionContext): DaemonTarget | null {
  try {
    const paths = resolveStatePaths(ctx.global.stateDir, ctx.env);
    const info = readDaemonInfo(paths);
    if (info === null) {
      writeErrorLine(ctx.stderr, `Daemon is not running (missing ${paths.daemonInfoPath}).`);
      return null;
    }
    const token = readDaemonToken(paths);
    if (token === null) {
      writeErrorLine(ctx.stderr, `Missing daemon authentication token at ${paths.tokenPath}.`);
      return null;
    }
    return { paths, host: info.host, port: info.port, daemonToken: token };
  } catch (err) {
    writeErrorLine(ctx.stderr, err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** Maps a `DaemonHttpError` to a one-line user-facing message (exit 1), e.g. `HTTP 409: ... (ALREADY_RESOLVED)`. */
export function describeDaemonHttpError(err: DaemonHttpError): string {
  return err.apiCode !== undefined ? `${err.message} (${err.apiCode})` : err.message;
}

/** Strips the daemon token from any text written to stdout/stderr. */
export function redactToken(text: string, token: string | null | undefined): string {
  if (typeof token === 'string' && token.length > 0) {
    return text.split(token).join('[REDACTED]');
  }
  return text;
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
