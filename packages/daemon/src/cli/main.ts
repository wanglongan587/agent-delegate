import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DAEMON_VERSION } from '../transport/http/metadata.js';
import {
  CliRuntimeError,
  CliUsageError,
  hasHelpFlagBeforeSeparator,
  parseCommandArgs,
  resolveCommandPath,
} from './args.js';
import {
  DAEMON_SERVE_COMMAND_SPEC,
  DAEMON_START_COMMAND_SPEC,
  DAEMON_STATUS_COMMAND_SPEC,
  DAEMON_STOP_COMMAND_SPEC,
} from './commands/daemon.js';
import { EVENTS_WATCH_COMMAND_SPEC } from './commands/events.js';
import { HEALTH_COMMAND_SPEC } from './commands/health.js';
import { writeErrorLine, writeJsonLine, writeStreamSafe } from './io.js';
import { CliCommandRegistry, type CliCommandSpec } from './registry.js';

export interface RunCliOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  readonly binPath?: string;
  readonly signal?: AbortSignal;
  readonly registry?: CliCommandRegistry;
  readonly extraCommands?: readonly CliCommandSpec[];
}

export function resolveDefaultBinPath(): string {
  return fileURLToPath(new URL('../../bin/agent-delegate.js', import.meta.url));
}

/**
 * Creates the default M3 CLI command registry (`daemon serve|start|status|stop`, `health`,
 * `events watch`) and accepts optional `extraCommands` so M5 can plug in `doctor`, `run`,
 * `abort`, and `approve` cleanly without modifying M3 core files.
 */
export function createDefaultCliRegistry(
  extraCommands: readonly CliCommandSpec[] = [],
): CliCommandRegistry {
  const registry = new CliCommandRegistry();
  registry.register(DAEMON_SERVE_COMMAND_SPEC);
  registry.register(DAEMON_START_COMMAND_SPEC);
  registry.register(DAEMON_STATUS_COMMAND_SPEC);
  registry.register(DAEMON_STOP_COMMAND_SPEC);
  registry.register(HEALTH_COMMAND_SPEC);
  registry.register(EVENTS_WATCH_COMMAND_SPEC);

  for (const cmd of extraCommands) {
    registry.register(cmd);
  }
  return registry;
}

/**
 * Entry point invoked by `packages/daemon/bin/agent-delegate.js`.
 * Strictly zero `node:sqlite` static imports — only `daemon serve` dynamically loads SQLite.
 */
export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const binPath = options.binPath ?? resolveDefaultBinPath();
  const registry = options.registry ?? createDefaultCliRegistry(options.extraCommands);

  try {
    const phase1 = resolveCommandPath(argv, registry);
    const { commandPath, remainingTokens, preGlobal } = phase1;
    const requestedHelp = preGlobal.help || hasHelpFlagBeforeSeparator(remainingTokens);

    if (commandPath.length === 0) {
      if (requestedHelp) {
        writeStreamSafe(stdout, registry.formatGlobalHelp(DAEMON_VERSION));
        return 0;
      }
      if (preGlobal.version && remainingTokens.length === 0) {
        if (preGlobal.json) {
          writeJsonLine(stdout, { version: DAEMON_VERSION });
        } else {
          writeStreamSafe(stdout, `${DAEMON_VERSION}\n`);
        }
        return 0;
      }
      if (remainingTokens.length === 0) {
        throw new CliUsageError('Missing command. Run with --help for usage.');
      }
      const first = remainingTokens[0]!;
      if (first.startsWith('-')) {
        throw new CliUsageError(`Unknown option: ${first}. Run with --help for usage.`);
      }
      throw new CliUsageError(`Unknown command: ${first}. Run with --help for usage.`);
    }

    const command = registry.getCommand(commandPath);
    if (!command) {
      // Matched a command group prefix (e.g., `daemon` or `events`).
      if (requestedHelp) {
        writeStreamSafe(stdout, registry.formatGroupHelp(commandPath));
        return 0;
      }
      const subcommands = registry
        .listGroupCommands(commandPath)
        .map((c) => c.path.slice(commandPath.length).join(' '))
        .join(', ');
      if (remainingTokens.length === 0) {
        throw new CliUsageError(
          `Missing subcommand for "${commandPath.join(' ')}". Available subcommands: ${subcommands}.`,
        );
      }
      throw new CliUsageError(
        `Unknown subcommand "${remainingTokens[0]!}" for "${commandPath.join(' ')}". Available subcommands: ${subcommands}.`,
      );
    }

    if (requestedHelp) {
      writeStreamSafe(stdout, registry.formatCommandHelp(command));
      return 0;
    }

    const parsed = parseCommandArgs(remainingTokens, preGlobal, command.options ?? [], {
      minPositionals: command.minPositionals,
      maxPositionals: command.maxPositionals,
    });

    return await command.handler({
      global: parsed.global,
      options: parsed.options,
      positionals: parsed.positionals,
      env,
      stdout,
      stderr,
      binPath,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof CliUsageError) {
      writeErrorLine(stderr, err.message);
      return err.exitCode;
    }
    if (err instanceof CliRuntimeError) {
      writeErrorLine(stderr, err.message);
      return err.exitCode;
    }
    const msg = err instanceof Error ? err.message : String(err);
    writeErrorLine(stderr, msg);
    return 1;
  }
}
