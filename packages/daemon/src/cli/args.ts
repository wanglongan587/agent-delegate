export class CliUsageError extends Error {
  readonly exitCode = 2;

  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export class CliRuntimeError extends Error {
  readonly exitCode = 1;

  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'CliRuntimeError';
  }
}

export type CliOptionSpec =
  | {
      readonly name: string;
      readonly alias?: string;
      readonly type: 'boolean';
      readonly description: string;
    }
  | {
      readonly name: string;
      readonly type: 'string';
      readonly required?: boolean;
      readonly allowEmpty?: boolean;
      readonly choices?: readonly string[];
      readonly description: string;
    }
  | {
      readonly name: string;
      readonly type: 'string[]';
      readonly allowEmpty?: boolean;
      readonly description: string;
    }
  | {
      readonly name: string;
      readonly type: 'integer';
      readonly min?: number;
      readonly max?: number;
      readonly required?: boolean;
      readonly description: string;
    };

export interface GlobalCliOptions {
  readonly stateDir?: string;
  readonly json: boolean;
  readonly help: boolean;
  readonly version: boolean;
}

export type ParsedOptionValue = boolean | string | string[] | number;

export interface ParsedCliCommandArgs {
  readonly global: GlobalCliOptions;
  readonly options: Readonly<Record<string, ParsedOptionValue>>;
  readonly positionals: readonly string[];
}

export const GLOBAL_OPTION_SPECS: readonly CliOptionSpec[] = [
  {
    name: 'state-dir',
    type: 'string',
    description: 'Override state root directory (default: AGENT_DELEGATE_STATE_DIR or ~/.local/state/agent-delegate-v2)',
  },
  {
    name: 'json',
    type: 'boolean',
    description: 'Emit machine-readable JSON output',
  },
  {
    name: 'help',
    alias: 'h',
    type: 'boolean',
    description: 'Show help information',
  },
  {
    name: 'version',
    alias: 'v',
    type: 'boolean',
    description: 'Print CLI version',
  },
] as const;

const SIGNED_INTEGER_REGEX = /^-?\d+$/;

function buildGlobalOptionMaps(): {
  readonly byLongName: Map<string, CliOptionSpec>;
  readonly byAlias: Map<string, CliOptionSpec>;
} {
  const byLongName = new Map<string, CliOptionSpec>();
  const byAlias = new Map<string, CliOptionSpec>();
  for (const spec of GLOBAL_OPTION_SPECS) {
    byLongName.set(spec.name, spec);
    if (spec.type === 'boolean' && spec.alias) {
      byAlias.set(spec.alias, spec);
    }
  }
  return { byLongName, byAlias };
}

const GLOBAL_OPTION_MAPS = buildGlobalOptionMaps();

function isKnownOptionToken(
  token: string,
  byLongName: ReadonlyMap<string, CliOptionSpec>,
  byAlias: ReadonlyMap<string, CliOptionSpec>,
): boolean {
  if (token === '--') {
    return true;
  }
  if (token.startsWith('--')) {
    const eqIdx = token.indexOf('=');
    const longName = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    return byLongName.has(longName);
  }
  if (token.startsWith('-') && token.length > 1) {
    const shortName = token.slice(1);
    return byAlias.has(shortName);
  }
  return false;
}

function assertValidStateDirValue(raw: string): string {
  if (raw.includes('\0') || raw.trim().length === 0) {
    throw new CliUsageError('--state-dir must be a non-empty path without NUL bytes.');
  }
  return raw;
}

function parseStrictIntegerOption(raw: string, spec: Extract<CliOptionSpec, { type: 'integer' }>): number {
  if (!SIGNED_INTEGER_REGEX.test(raw)) {
    throw new CliUsageError(`Invalid integer value for --${spec.name}: ${JSON.stringify(raw)}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new CliUsageError(
      `Integer value out of safe range for --${spec.name}: ${JSON.stringify(raw)}.`,
    );
  }
  if (spec.min !== undefined && value < spec.min) {
    throw new CliUsageError(
      `Invalid value for --${spec.name}: ${value} must be >= ${spec.min}.`,
    );
  }
  if (spec.max !== undefined && value > spec.max) {
    throw new CliUsageError(
      `Invalid value for --${spec.name}: ${value} must be <= ${spec.max}.`,
    );
  }
  return value;
}

export interface CommandPathResolver {
  isKnownGroup(path: readonly string[]): boolean;
  hasCommand(path: readonly string[]): boolean;
}

export interface Phase1Resolution {
  readonly commandPath: readonly string[];
  readonly remainingTokens: readonly string[];
  readonly preGlobal: {
    stateDir?: string;
    json: boolean;
    help: boolean;
    version: boolean;
  };
}

/**
 * Phase 1: Extracts leading/interleaved global flags (`--state-dir`, `--json`, `-h`/`--help`,
 * `-v`/`--version`) while greedily resolving the longest registered command path.
 */
export function resolveCommandPath(
  argv: readonly string[],
  resolver: CommandPathResolver,
): Phase1Resolution {
  const commandPath: string[] = [];
  const remainingTokens: string[] = [];
  const preGlobal: Phase1Resolution['preGlobal'] = {
    json: false,
    help: false,
    version: false,
  };

  let collectingCommand = true;
  let i = 0;

  while (i < argv.length) {
    const token = argv[i]!;

    if (!collectingCommand) {
      remainingTokens.push(token);
      i += 1;
      continue;
    }

    if (token === '--') {
      collectingCommand = false;
      remainingTokens.push(token);
      i += 1;
      continue;
    }

    if (token === '--json') {
      preGlobal.json = true;
      i += 1;
      continue;
    }
    if (token.startsWith('--json=')) {
      throw new CliUsageError('Boolean flag --json does not accept a value.');
    }

    if (token === '--help' || token === '-h') {
      preGlobal.help = true;
      i += 1;
      continue;
    }
    if (token.startsWith('--help=')) {
      throw new CliUsageError('Boolean flag --help does not accept a value.');
    }

    if (token === '--version' || token === '-v') {
      preGlobal.version = true;
      i += 1;
      continue;
    }
    if (token.startsWith('--version=')) {
      throw new CliUsageError('Boolean flag --version does not accept a value.');
    }

    if (token === '--state-dir') {
      if (preGlobal.stateDir !== undefined) {
        throw new CliUsageError('Duplicate option --state-dir.');
      }
      const next = argv[i + 1];
      if (
        next === undefined ||
        isKnownOptionToken(next, GLOBAL_OPTION_MAPS.byLongName, GLOBAL_OPTION_MAPS.byAlias)
      ) {
        throw new CliUsageError('Option --state-dir requires a directory path value.');
      }
      preGlobal.stateDir = assertValidStateDirValue(next);
      i += 2;
      continue;
    }
    if (token.startsWith('--state-dir=')) {
      if (preGlobal.stateDir !== undefined) {
        throw new CliUsageError('Duplicate option --state-dir.');
      }
      preGlobal.stateDir = assertValidStateDirValue(token.slice('--state-dir='.length));
      i += 1;
      continue;
    }

    if (token.startsWith('-')) {
      collectingCommand = false;
      remainingTokens.push(token);
      i += 1;
      continue;
    }

    const candidatePath = [...commandPath, token];
    if (resolver.hasCommand(candidatePath) || resolver.isKnownGroup(candidatePath)) {
      commandPath.push(token);
      i += 1;
      // Stop extending commandPath if this is a leaf command and not also a group prefix.
      if (resolver.hasCommand(commandPath) && !resolver.isKnownGroup(commandPath)) {
        collectingCommand = false;
      }
      continue;
    }

    collectingCommand = false;
    remainingTokens.push(token);
    i += 1;
  }

  return {
    commandPath,
    remainingTokens,
    preGlobal,
  };
}

/**
 * Checks whether `--help` or `-h` appears in `tokens` before any `--` end-of-options sentinel.
 */
export function hasHelpFlagBeforeSeparator(tokens: readonly string[]): boolean {
  for (const token of tokens) {
    if (token === '--') {
      return false;
    }
    if (token === '--help' || token === '-h') {
      return true;
    }
  }
  return false;
}

/**
 * Phase 2: Parses command-specific options, trailing global flags, and positionals strictly
 * against `GLOBAL_OPTION_SPECS ∪ commandOptionSpecs`.
 */
export function parseCommandArgs(
  remainingTokens: readonly string[],
  preGlobal: Phase1Resolution['preGlobal'],
  commandOptionSpecs: readonly CliOptionSpec[],
  bounds: { readonly minPositionals?: number; readonly maxPositionals?: number } = {},
): ParsedCliCommandArgs {
  const byLongName = new Map<string, CliOptionSpec>();
  const byAlias = new Map<string, CliOptionSpec>();

  for (const spec of GLOBAL_OPTION_SPECS) {
    byLongName.set(spec.name, spec);
    if (spec.type === 'boolean' && spec.alias) {
      byAlias.set(spec.alias, spec);
    }
  }
  for (const spec of commandOptionSpecs) {
    byLongName.set(spec.name, spec);
    if (spec.type === 'boolean' && spec.alias) {
      byAlias.set(spec.alias, spec);
    }
  }

  let stateDir: string | undefined = preGlobal.stateDir;
  let json = preGlobal.json;
  let help = preGlobal.help;
  let version = preGlobal.version;

  const options: Record<string, ParsedOptionValue> = {};
  const seenSingleOptions = new Set<string>();
  const positionals: string[] = [];

  let afterSeparator = false;
  let i = 0;

  while (i < remainingTokens.length) {
    const token = remainingTokens[i]!;

    if (afterSeparator) {
      positionals.push(token);
      i += 1;
      continue;
    }

    if (token === '--') {
      afterSeparator = true;
      i += 1;
      continue;
    }

    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      i += 1;
      continue;
    }

    let spec: CliOptionSpec | undefined;
    let inlineValue: string | undefined;

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const longName = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
      if (eqIdx !== -1) {
        inlineValue = token.slice(eqIdx + 1);
      }
      spec = byLongName.get(longName);
      if (!spec) {
        throw new CliUsageError(`Unknown option: --${longName}`);
      }
    } else {
      const shortName = token.slice(1);
      spec = byAlias.get(shortName);
      if (!spec) {
        throw new CliUsageError(`Unknown option: -${shortName}`);
      }
    }

    if (spec.type === 'boolean') {
      if (inlineValue !== undefined) {
        throw new CliUsageError(`Boolean flag --${spec.name} does not accept a value.`);
      }
      if (spec.name === 'json') {
        json = true;
      } else if (spec.name === 'help') {
        help = true;
      } else if (spec.name === 'version') {
        version = true;
      } else {
        options[spec.name] = true;
      }
      i += 1;
      continue;
    }

    let rawValue: string;
    if (inlineValue !== undefined) {
      rawValue = inlineValue;
      i += 1;
    } else {
      const next = remainingTokens[i + 1];
      if (next === undefined) {
        throw new CliUsageError(`Option --${spec.name} requires a value.`);
      }
      // Reject omitted values when followed by a registered option or `--` end-of-options sentinel,
      // while allowing valid dash-prefixed values (e.g. negative integers `-1`, prompts `"--flag ..."`,
      // or session IDs `"-evil"` destined for downstream command validation).
      if (isKnownOptionToken(next, byLongName, byAlias)) {
        throw new CliUsageError(`Option --${spec.name} requires a value.`);
      }
      rawValue = next;
      i += 2;
    }

    if (spec.name === 'state-dir') {
      if (stateDir !== undefined) {
        throw new CliUsageError('Duplicate option --state-dir.');
      }
      stateDir = assertValidStateDirValue(rawValue);
      continue;
    }

    if (spec.type === 'string[]') {
      if (!spec.allowEmpty && rawValue.trim().length === 0) {
        throw new CliUsageError(`Option --${spec.name} must not be empty.`);
      }
      const existing = options[spec.name];
      if (Array.isArray(existing)) {
        existing.push(rawValue);
      } else {
        options[spec.name] = [rawValue];
      }
      continue;
    }

    if (seenSingleOptions.has(spec.name)) {
      throw new CliUsageError(`Duplicate option --${spec.name}.`);
    }
    seenSingleOptions.add(spec.name);

    if (spec.type === 'string') {
      if (!spec.allowEmpty && rawValue.trim().length === 0) {
        throw new CliUsageError(`Option --${spec.name} must not be empty.`);
      }
      if (spec.choices && !spec.choices.includes(rawValue)) {
        throw new CliUsageError(
          `Invalid value for --${spec.name}: ${JSON.stringify(rawValue)}. Expected one of: ${spec.choices.join(', ')}.`,
        );
      }
      options[spec.name] = rawValue;
      continue;
    }

    if (spec.type === 'integer') {
      options[spec.name] = parseStrictIntegerOption(rawValue, spec);
      continue;
    }
  }

  // Validate required options.
  for (const spec of commandOptionSpecs) {
    if ((spec.type === 'string' || spec.type === 'integer') && spec.required) {
      if (options[spec.name] === undefined) {
        throw new CliUsageError(`Missing required option: --${spec.name}.`);
      }
    }
  }

  const minPos = bounds.minPositionals ?? 0;
  const maxPos = bounds.maxPositionals ?? 0;
  if (positionals.length < minPos) {
    throw new CliUsageError(
      `Expected at least ${minPos} positional argument(s), received ${positionals.length}.`,
    );
  }
  if (positionals.length > maxPos) {
    throw new CliUsageError(
      `Unexpected positional argument(s): ${positionals.slice(maxPos).join(', ')}.`,
    );
  }

  return {
    global: {
      stateDir,
      json,
      help,
      version,
    },
    options,
    positionals,
  };
}
