import fs from 'node:fs';
import path from 'node:path';

export interface ResolvedSpawnTarget {
  readonly command: string;
  readonly args: readonly string[];
}

const DEFAULT_WIN32_PATHEXT = ['.EXE', '.CMD', '.BAT', '.COM'];
const MAX_CMD_SHIM_BYTES = 16 * 1024;

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (typeof env[key] === 'string') {
    return env[key];
  }
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

function getPathExtensions(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = getEnvCaseInsensitive(env, 'PATHEXT');
  if (!raw || raw.trim().length === 0) {
    return DEFAULT_WIN32_PATHEXT;
  }
  const exts = raw
    .split(';')
    .map((ext) => ext.trim().toUpperCase())
    .filter((ext) => ext.startsWith('.') && ext.length > 1);
  // Prefer .EXE / .CMD / .BAT before .PS1 or unknown shims.
  const ordered: string[] = [];
  for (const preferred of DEFAULT_WIN32_PATHEXT) {
    if (exts.includes(preferred)) {
      ordered.push(preferred);
    }
  }
  for (const ext of exts) {
    if (!ordered.includes(ext) && ext !== '.PS1') {
      ordered.push(ext);
    }
  }
  return ordered.length > 0 ? ordered : DEFAULT_WIN32_PATHEXT;
}

function resolveWithExtensions(basePath: string, exts: readonly string[]): string | null {
  if (isExistingFile(basePath)) {
    const ext = path.extname(basePath).toUpperCase();
    // On Windows npm installs both extensionless bash shim `codex` and `codex.cmd`.
    // Prefer a runnable Windows extension (.exe / .cmd / .bat) over an extensionless POSIX shell script.
    if (ext.length > 0) {
      return basePath;
    }
    for (const candidateExt of exts) {
      const withExt = `${basePath}${candidateExt}`;
      if (isExistingFile(withExt)) {
        return withExt;
      }
    }
    return basePath;
  }
  for (const candidateExt of exts) {
    const withExt = `${basePath}${candidateExt}`;
    if (isExistingFile(withExt)) {
      return withExt;
    }
  }
  return null;
}

/**
 * Resolves a command name on Windows `PATH` using `PATHEXT` (preferring `.exe`/`.cmd`/`.bat`
 * over extensionless POSIX shims).
 */
export function resolveWin32CommandPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const exts = getPathExtensions(env);
  if (command.includes('\\') || command.includes('/') || /^[A-Za-z]:/.test(command)) {
    return resolveWithExtensions(command, exts) ?? command;
  }

  const rawPath = getEnvCaseInsensitive(env, 'PATH') ?? '';
  const dirs = rawPath
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter((dir) => dir.length > 0);

  for (const dir of dirs) {
    const candidate = resolveWithExtensions(path.join(dir, command), exts);
    if (candidate !== null) {
      return candidate;
    }
  }

  return command;
}

/**
 * Unwraps standard npm `.cmd` / `.bat` shims on Windows into a direct `shell: false` executable
 * (`node <script.js>` or `<binary.exe>`) so `child_process.spawn` / `execFile` can pass arbitrary
 * multiline UTF-8 arguments cleanly without `cmd.exe` quoting corruption or `EINVAL`.
 */
export function unwrapWin32CmdShim(
  cmdPath: string,
  args: readonly string[],
  nodeExecPath: string = process.execPath,
): ResolvedSpawnTarget | null {
  const ext = path.extname(cmdPath).toLowerCase();
  if (ext !== '.cmd' && ext !== '.bat') {
    return null;
  }

  let content: string;
  try {
    const st = fs.statSync(cmdPath);
    if (!st.isFile() || st.size > MAX_CMD_SHIM_BYTES) {
      return null;
    }
    content = fs.readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }

  const cmdDir = path.dirname(cmdPath);

  // Pattern 1: npm Node.js shim -> "%_prog%"  "%dp0%\node_modules\...\cli.js" %*
  const nodeShimMatch = content.match(/"%_prog%"\s+"%dp0%\\([^"]+)"\s+%\*/i);
  if (nodeShimMatch?.[1]) {
    const scriptPath = path.resolve(cmdDir, nodeShimMatch[1]);
    if (isExistingFile(scriptPath)) {
      const localNode = path.join(cmdDir, 'node.exe');
      const nodeBin = isExistingFile(localNode) ? localNode : nodeExecPath;
      return {
        command: nodeBin,
        args: [scriptPath, ...args],
      };
    }
  }

  // Pattern 2: npm native binary shim -> "%dp0%\node_modules\...\opencode.exe" %*
  const exeShimMatch = content.match(/"%dp0%\\([^"]+\.exe)"\s+%\*/i);
  if (exeShimMatch?.[1]) {
    const exePath = path.resolve(cmdDir, exeShimMatch[1]);
    if (isExistingFile(exePath)) {
      return {
        command: exePath,
        args: [...args],
      };
    }
  }

  return null;
}

/**
 * Resolves a command + argv pair for `shell: false` execution.
 * No-op on POSIX platforms; on `win32`, resolves `PATH` + `PATHEXT` and unwraps npm `.cmd` shims.
 */
export function resolveSpawnTarget(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedSpawnTarget {
  if (platform !== 'win32') {
    return { command, args };
  }
  const resolvedPath = resolveWin32CommandPath(command, env);
  const unwrapped = unwrapWin32CmdShim(resolvedPath, args);
  if (unwrapped !== null) {
    return unwrapped;
  }
  return { command: resolvedPath, args };
}
