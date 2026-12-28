import { ensureDaemonToken } from './daemon-token.js';
import { ensureStateDirectories, resolveStatePaths, type StatePaths } from './state-paths.js';

export * from './fs-security.js';
export * from './jsonc.js';
export * from './state-paths.js';
export * from './daemon-token.js';
export * from './daemon-info.js';
export * from './daemon-http-client.js';
export * from './proc-identity.js';
export * from './win32-spawn.js';
export * from './process-tree-stopper.js';
export * from './probe-runner.js';
export * from './env-sanitizer.js';

export interface InitializedStateRoot {
  readonly paths: StatePaths;
  readonly daemonToken: string;
}

/**
 * Resolves the state root, creates & enforces `0o700` on all 17 managed directories,
 * and ensures a valid `0o600` 256-bit `daemon_token` exists.
 */
export function initializeStateRoot(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): InitializedStateRoot {
  const paths = resolveStatePaths(overrideDir, env);
  ensureStateDirectories(paths);
  const daemonToken = ensureDaemonToken(paths);
  return { paths, daemonToken };
}
