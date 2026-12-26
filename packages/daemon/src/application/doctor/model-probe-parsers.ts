import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ReasoningEffort, ReasoningEffortSchema } from '@agent-delegate/contracts';
import { stripJsoncCommentsAndTrailingCommas } from '../../config/jsonc.js';
import { resolveWin32CommandPath } from '../../config/win32-spawn.js';

export interface ProbeResolvedPaths {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly appDataDir: string;
  readonly localAppDataDir: string;
  readonly xdgDataHome: string;
  readonly xdgConfigHome: string;
}

export function readNonEmptyEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveModelProbePaths(
  envInput?: NodeJS.ProcessEnv,
  userHomeDir?: string,
): ProbeResolvedPaths {
  const env = envInput ?? process.env;
  const home = userHomeDir ?? os.homedir();
  const appDataDir = readNonEmptyEnv(env, 'APPDATA') ?? path.join(home, 'AppData', 'Roaming');
  const localAppDataDir =
    readNonEmptyEnv(env, 'LOCALAPPDATA') ?? path.join(home, 'AppData', 'Local');
  const xdgDataHome = readNonEmptyEnv(env, 'XDG_DATA_HOME') ?? path.join(home, '.local', 'share');
  const xdgConfigHome = readNonEmptyEnv(env, 'XDG_CONFIG_HOME') ?? path.join(home, '.config');
  return { env, home, appDataDir, localAppDataDir, xdgDataHome, xdgConfigHome };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isExistingPath(targetPath: string): boolean {
  try {
    const st = fs.statSync(targetPath);
    return st.isFile() || st.isDirectory();
  } catch {
    return false;
  }
}

export function pushUnique(target: string[], value: string | null | undefined): void {
  if (typeof value !== 'string') {
    return;
  }
  const trimmed = value.trim();
  if (trimmed.length > 0 && !target.includes(trimmed)) {
    target.push(trimmed);
  }
}

export function parseReasoningEffortOrNull(value: unknown): ReasoningEffort | null {
  if (typeof value !== 'string') {
    return null;
  }
  const parsed = ReasoningEffortSchema.safeParse(value.trim().toLowerCase());
  return parsed.success ? parsed.data : null;
}

export function readJsonFileSafe(filePath: string, allowJsonc = false): unknown {
  try {
    if (!isExistingFile(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const clean = allowJsonc ? stripJsoncCommentsAndTrailingCommas(raw) : raw;
    return JSON.parse(clean) as unknown;
  } catch {
    return null;
  }
}

function unquoteTomlString(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function stripTomlInlineComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

interface ParsedCodexToml {
  readonly model: string | null;
  readonly modelProvider: string | null;
  readonly openaiBaseUrl: string | null;
  readonly modelCatalogJson: string | null;
  readonly modelReasoningEffort: ReasoningEffort | null;
  readonly profileModels: readonly string[];
  readonly providerBaseUrls: Readonly<Record<string, string>>;
}

export function parseCodexToml(raw: string): ParsedCodexToml {
  let currentSection = '';
  let model: string | null = null;
  let modelProvider: string | null = null;
  let openaiBaseUrl: string | null = null;
  let modelCatalogJson: string | null = null;
  let modelReasoningEffort: ReasoningEffort | null = null;
  const profileModels: string[] = [];
  const providerBaseUrls: Record<string, string> = {};

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripTomlInlineComment(rawLine).trim();
    if (line.length === 0) {
      continue;
    }
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch?.[1] !== undefined) {
      currentSection = sectionMatch[1].trim();
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!kvMatch) {
      continue;
    }
    const key = kvMatch[1]!;
    const value = unquoteTomlString(kvMatch[2]!);
    if (value.length === 0) {
      continue;
    }
    if (currentSection === '') {
      if (key === 'model' && model === null) {
        model = value;
      } else if (key === 'model_provider' && modelProvider === null) {
        modelProvider = value;
      } else if (key === 'openai_base_url' && openaiBaseUrl === null) {
        openaiBaseUrl = value;
      } else if (key === 'model_catalog_json' && modelCatalogJson === null) {
        modelCatalogJson = value;
      } else if (key === 'model_reasoning_effort' && modelReasoningEffort === null) {
        modelReasoningEffort = parseReasoningEffortOrNull(value);
      }
    } else if (currentSection.startsWith('profiles.') && key === 'model') {
      pushUnique(profileModels, value);
    } else if (currentSection.startsWith('model_providers.') && key === 'base_url') {
      const providerKey = currentSection.slice('model_providers.'.length).replace(/^"|"$/g, '');
      if (providerKey.length > 0 && providerBaseUrls[providerKey] === undefined) {
        providerBaseUrls[providerKey] = value;
      }
    }
  }

  return {
    model,
    modelProvider,
    openaiBaseUrl,
    modelCatalogJson,
    modelReasoningEffort,
    profileModels,
    providerBaseUrls,
  };
}

export function resolveExecutableLocation(
  binary: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  if (platform === 'win32') {
    return resolveWin32CommandPath(binary, env);
  }
  if (binary.includes('/')) {
    return binary;
  }
  const rawPath = env['PATH'] ?? '';
  for (const dir of rawPath.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const candidate = path.join(trimmed, binary);
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }
  return binary;
}

export function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return null;
}

export function addModelVariant(
  map: Record<string, string[]>,
  baseModel: string,
  variant: string | undefined,
): void {
  if (typeof variant !== 'string') {
    return;
  }
  const trimmed = variant.trim();
  if (trimmed.length === 0) {
    return;
  }
  const list = (map[baseModel] ??= []);
  if (!list.includes(trimmed)) {
    list.push(trimmed);
  }
}
