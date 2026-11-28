import type { Writable } from 'node:stream';
import {
  type CliOptionSpec,
  type CommandPathResolver,
  GLOBAL_OPTION_SPECS,
  type GlobalCliOptions,
  type ParsedOptionValue,
} from './args.js';

export interface CliExecutionContext {
  readonly global: GlobalCliOptions;
  readonly options: Readonly<Record<string, ParsedOptionValue>>;
  readonly positionals: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: Writable;
  readonly stderr: Writable;
  readonly binPath: string;
  readonly signal?: AbortSignal;
}

export interface CliCommandSpec {
  readonly path: readonly string[];
  readonly summary: string;
  readonly usage: string;
  readonly options?: readonly CliOptionSpec[];
  readonly minPositionals?: number;
  readonly maxPositionals?: number;
  readonly positionalNames?: readonly string[];
  readonly handler: (ctx: CliExecutionContext) => Promise<number> | number;
}

function pathKey(path: readonly string[]): string {
  return path.join(' ');
}

/**
 * Extensible CLI command registry. M3 registers `daemon serve|start|status|stop`, `health`,
 * and `events watch`; M5 plugs in `doctor`, `run`, `abort`, and `approve` without modifying core CLI code.
 */
export class CliCommandRegistry implements CommandPathResolver {
  private readonly commands = new Map<string, CliCommandSpec>();
  private readonly groupPrefixes = new Set<string>();

  register(spec: CliCommandSpec): void {
    if (spec.path.length === 0) {
      throw new Error('CLI command path must contain at least one segment.');
    }
    const key = pathKey(spec.path);
    if (this.commands.has(key)) {
      throw new Error(`Duplicate CLI command registration: "${key}".`);
    }
    this.commands.set(key, spec);
    for (let len = 1; len < spec.path.length; len += 1) {
      this.groupPrefixes.add(pathKey(spec.path.slice(0, len)));
    }
  }

  hasCommand(path: readonly string[]): boolean {
    return this.commands.has(pathKey(path));
  }

  isKnownGroup(path: readonly string[]): boolean {
    return this.groupPrefixes.has(pathKey(path));
  }

  getCommand(path: readonly string[]): CliCommandSpec | undefined {
    return this.commands.get(pathKey(path));
  }

  listAllCommands(): readonly CliCommandSpec[] {
    return Array.from(this.commands.values());
  }

  listGroupCommands(prefix: readonly string[]): readonly CliCommandSpec[] {
    const out: CliCommandSpec[] = [];
    for (const cmd of this.commands.values()) {
      if (
        cmd.path.length > prefix.length &&
        prefix.every((seg, idx) => cmd.path[idx] === seg)
      ) {
        out.push(cmd);
      }
    }
    return out;
  }

  formatGlobalHelp(version: string): string {
    const lines: string[] = [
      `agent-delegate v${version} — Local-First Multi-Agent Collaborative Workbench CLI`,
      '',
      'Usage:',
      '  agent-delegate <command> [options]',
      '',
      'Commands:',
    ];
    for (const cmd of this.commands.values()) {
      lines.push(`  ${cmd.usage.padEnd(54)} ${cmd.summary}`);
    }
    lines.push('', 'Global Options:');
    for (const opt of GLOBAL_OPTION_SPECS) {
      const label = opt.type === 'boolean' && opt.alias ? `-${opt.alias}, --${opt.name}` : `--${opt.name}`;
      lines.push(`  ${label.padEnd(24)} ${opt.description}`);
    }
    lines.push('');
    return lines.join('\n');
  }

  formatGroupHelp(prefix: readonly string[]): string {
    const groupName = prefix.join(' ');
    const cmds = this.listGroupCommands(prefix);
    const lines: string[] = [
      `Usage: agent-delegate ${groupName} <subcommand> [options]`,
      '',
      'Subcommands:',
    ];
    for (const cmd of cmds) {
      lines.push(`  ${cmd.usage.padEnd(54)} ${cmd.summary}`);
    }
    lines.push('');
    return lines.join('\n');
  }

  formatCommandHelp(cmd: CliCommandSpec): string {
    const lines: string[] = [
      `${cmd.summary}`,
      '',
      'Usage:',
      `  agent-delegate ${cmd.usage}`,
    ];
    if (cmd.options && cmd.options.length > 0) {
      lines.push('', 'Options:');
      for (const opt of cmd.options) {
        const suffix =
          opt.type === 'boolean'
            ? ''
            : opt.type === 'integer'
              ? ' <n>'
              : opt.type === 'string[]'
                ? ' <value>...'
                : ' <value>';
        lines.push(`  ${(`--${opt.name}${suffix}`).padEnd(28)} ${opt.description}`);
      }
    }
    lines.push('', 'Global Options:');
    for (const opt of GLOBAL_OPTION_SPECS) {
      const label = opt.type === 'boolean' && opt.alias ? `-${opt.alias}, --${opt.name}` : `--${opt.name}`;
      lines.push(`  ${label.padEnd(28)} ${opt.description}`);
    }
    lines.push('');
    return lines.join('\n');
  }
}
