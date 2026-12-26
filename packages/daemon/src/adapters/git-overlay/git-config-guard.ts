import os from 'node:os';
import path from 'node:path';
import {
  detectBlockingSpecialEntry,
  pathExistsNoFollow,
  type GitBlockingHit,
  GIT_CONFIG_MAX_BYTES,
  GIT_CONFIG_MAX_INCLUDE_DEPTH,
  GIT_CONFIG_MAX_INCLUDE_VISITS,
  readRegularFileSafeFollow,
  safeRealpathOrSelf,
} from './git-fs-primitives.js';

interface ParsedGitConfigPaths {
  readonly includePaths: readonly string[];
  readonly coreFilePaths: ReadonlyArray<{ readonly key: string; readonly value: string }>;
}

function parseGitConfigValueStream(
  content: string,
  startIndex: number,
): { readonly value: string; readonly nextIndex: number } {
  const len = content.length;
  let out = '';
  let inQuotes = false;
  let pendingSpaces = '';
  let i = startIndex;

  const appendChar = (c: string): void => {
    if (!inQuotes && pendingSpaces.length > 0) {
      out += pendingSpaces;
      pendingSpaces = '';
    }
    out += c;
  };

  while (i < len) {
    const ch = content[i]!;

    // Handle CRLF / LF line termination.
    if (ch === '\n') {
      i += 1;
      break;
    }
    if (ch === '\r' && i + 1 < len && content[i + 1] === '\n') {
      i += 2;
      break;
    }

    // Backslash escapes AND line continuations apply BOTH inside AND outside double quotes in git-config(1).
    if (ch === '\\') {
      if (i + 1 >= len) {
        i += 1;
        break;
      }
      const next = content[i + 1]!;
      // Line continuation: `\<LF>` or `\<CRLF>` (preserves `inQuotes` and `pendingSpaces`!).
      if (next === '\n') {
        i += 2;
        continue;
      }
      if (next === '\r' && i + 2 < len && content[i + 2] === '\n') {
        i += 3;
        continue;
      }
      if (next === 'n') appendChar('\n');
      else if (next === 't') appendChar('\t');
      else if (next === 'b') appendChar('\b');
      else appendChar(next); // covers `\"`, `\\`, and any fallback char safely
      i += 2;
      continue;
    }

    if (inQuotes) {
      if (ch === '"') {
        inQuotes = false;
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    // Outside quotes: `#` or `;` starts a comment running strictly to `\n` (NO line continuation).
    if (ch === '#' || ch === ';') {
      while (i < len && content[i] !== '\n') {
        i += 1;
      }
      if (i < len && content[i] === '\n') {
        i += 1;
      }
      break;
    }

    if (ch === '"') {
      if (out.length > 0 && pendingSpaces.length > 0) {
        out += pendingSpaces;
      }
      pendingSpaces = '';
      inQuotes = true;
      i += 1;
      continue;
    }

    // Git `config.c` only trims unquoted space and horizontal tab (NOT `\r`, `\v`, `\f`).
    if (ch === ' ' || ch === '\t') {
      if (out.length > 0) {
        pendingSpaces += ch;
      }
      i += 1;
      continue;
    }

    appendChar(ch);
    i += 1;
  }

  return { value: out, nextIndex: i };
}

function parseGitConfigFile(content: string): ParsedGitConfigPaths {
  const len = content.length;
  const includePaths: string[] = [];
  const coreFilePaths: Array<{ readonly key: string; readonly value: string }> = [];
  let currentSection = '';
  let i = 0;

  while (i < len) {
    // Skip whitespace & line breaks between entries/headers.
    while (i < len) {
      const c = content[i]!;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
        i += 1;
      } else {
        break;
      }
    }
    if (i >= len) {
      break;
    }

    const ch = content[i]!;

    // Comment line: runs strictly to `\n` (NO backslash line continuation!).
    if (ch === '#' || ch === ';') {
      while (i < len && content[i] !== '\n') {
        i += 1;
      }
      if (i < len && content[i] === '\n') {
        i += 1;
      }
      continue;
    }

    // Section header `[section]` or `[section "subsection"]` — loops back immediately so
    // `[core] [include] path = ...` and `[include] path = ...` on the same line both parse!
    if (ch === '[') {
      let inQuotes = false;
      let closeIdx = -1;
      let j = i + 1;
      while (j < len) {
        const hc = content[j]!;
        if (hc === '\n') {
          break;
        }
        if (inQuotes) {
          if (hc === '\\' && j + 1 < len && content[j + 1] !== '\n') {
            j += 2;
            continue;
          }
          if (hc === '"') {
            inQuotes = false;
          }
          j += 1;
          continue;
        }
        if (hc === '"') {
          inQuotes = true;
          j += 1;
          continue;
        }
        if (hc === ']') {
          closeIdx = j;
          break;
        }
        j += 1;
      }
      if (closeIdx > i + 1) {
        const headerBody = content.slice(i + 1, closeIdx).trim();
        const sectionMatch = /^([A-Za-z0-9-]+)/.exec(headerBody);
        currentSection = sectionMatch?.[1]?.toLowerCase() ?? '';
        i = closeIdx + 1;
        continue;
      }
      // Malformed/unclosed `[` header: skip to end of line safely.
      while (i < len && content[i] !== '\n') {
        i += 1;
      }
      if (i < len && content[i] === '\n') {
        i += 1;
      }
      continue;
    }

    // Variable entry: read key up to `=`, `\n`, `#`, `;`, or EOF.
    const keyStart = i;
    while (i < len) {
      const kc = content[i]!;
      if (kc === '=' || kc === '\n' || kc === '#' || kc === ';') {
        break;
      }
      i += 1;
    }

    if (i >= len || content[i] !== '=') {
      // Boolean key without `=` (or inline comment): advance past end of line.
      while (i < len && content[i] !== '\n') {
        i += 1;
      }
      if (i < len && content[i] === '\n') {
        i += 1;
      }
      continue;
    }

    const key = content.slice(keyStart, i).trim().toLowerCase();
    const parsedVal = parseGitConfigValueStream(content, i + 1);
    i = parsedVal.nextIndex;
    const val = parsedVal.value;

    if (key.length === 0 || val.length === 0 || val.includes('\0')) {
      continue;
    }
    if ((currentSection === 'include' || currentSection === 'includeif') && key === 'path') {
      includePaths.push(val);
    } else if (
      currentSection === 'core' &&
      (key === 'excludesfile' || key === 'attributesfile' || key === 'hookspath')
    ) {
      coreFilePaths.push({ key, value: val });
    }
  }

  return { includePaths, coreFilePaths };
}

function resolveGitConfigPathValue(rawVal: string, baseDir: string): string | null {
  if (rawVal.length === 0 || rawVal.includes('\0')) {
    return null;
  }
  let expanded = rawVal;
  if (rawVal === '~') {
    expanded = os.homedir();
  } else if (rawVal.startsWith('~/')) {
    expanded = path.join(os.homedir(), rawVal.slice(2));
  } else if (rawVal.startsWith('~')) {
    const slashIdx = rawVal.indexOf('/');
    if (slashIdx > 1) {
      const requestedUser = rawVal.slice(1, slashIdx);
      try {
        if (os.userInfo().username === requestedUser) {
          expanded = path.join(os.homedir(), rawVal.slice(slashIdx + 1));
        }
      } catch {
        // Ignore unavailable userInfo; fall back to rawVal.
      }
    }
  }
  if (path.isAbsolute(expanded)) {
    return path.resolve(expanded);
  }
  return path.resolve(baseDir, expanded);
}

interface GitConfigScanState {
  readonly activeStack: Set<string>;
  readonly memoMaxSubtreeHeight: Map<string, number>;
  remainingVisits: number;
}

interface GitConfigScanOutcome {
  readonly hit: GitBlockingHit | null;
  readonly maxSubtreeHeight: number;
}

function scanGitConfigReferencedPathsInternal(
  configAbsPath: string,
  configDisplayPath: string,
  gitTopLevel: string | null,
  depth: number,
  state: GitConfigScanState,
): GitConfigScanOutcome {
  const preKind = detectBlockingSpecialEntry(configAbsPath);
  if (preKind !== null) {
    return {
      hit: { path: configDisplayPath, kind: depth === 0 ? preKind : `include_${preKind}` },
      maxSubtreeHeight: 0,
    };
  }

  if (depth > GIT_CONFIG_MAX_INCLUDE_DEPTH) {
    // Matches Git config.c: missing include files are skipped even past depth 10,
    // while any existing target at depth > 10 fails closed immediately.
    if (pathExistsNoFollow(configAbsPath)) {
      return {
        hit: { path: configDisplayPath, kind: 'include_depth_exceeded' },
        maxSubtreeHeight: 0,
      };
    }
    return { hit: null, maxSubtreeHeight: 0 };
  }

  const readRes = readRegularFileSafeFollow(configAbsPath, GIT_CONFIG_MAX_BYTES);
  if (readRes.kind === 'blocking') {
    return {
      hit: {
        path: configDisplayPath,
        kind: depth === 0 ? readRes.blockingKind : `include_${readRes.blockingKind}`,
      },
      maxSubtreeHeight: 0,
    };
  }
  if (readRes.kind === 'too_large') {
    return {
      hit: { path: configDisplayPath, kind: 'config_too_large' },
      maxSubtreeHeight: 0,
    };
  }
  if (readRes.kind !== 'file') {
    return { hit: null, maxSubtreeHeight: 0 };
  }

  // Include cycle (e.g. a -> b -> a): real Git aborts with exceeded maximum include depth (10).
  if (state.activeStack.has(readRes.realPath)) {
    return {
      hit: { path: configDisplayPath, kind: 'include_depth_exceeded' },
      maxSubtreeHeight: 0,
    };
  }

  // O(V+E) DAG memoization keyed by (logicalPath, realPath) so repeated clean diamond includes
  // never explode exponentially AND still detect depth > 10 when re-entered at a deeper level.
  const memoKey = `${configAbsPath}\0${readRes.realPath}`;
  const cachedHeight = state.memoMaxSubtreeHeight.get(memoKey);
  if (cachedHeight !== undefined) {
    if (depth + cachedHeight > GIT_CONFIG_MAX_INCLUDE_DEPTH) {
      return {
        hit: { path: configDisplayPath, kind: 'include_depth_exceeded' },
        maxSubtreeHeight: cachedHeight,
      };
    }
    return { hit: null, maxSubtreeHeight: cachedHeight };
  }

  state.remainingVisits -= 1;
  if (state.remainingVisits < 0) {
    return {
      hit: { path: configDisplayPath, kind: 'include_fanout_exceeded' },
      maxSubtreeHeight: 0,
    };
  }

  state.activeStack.add(readRes.realPath);
  try {
    const parsed = parseGitConfigFile(readRes.content);
    const configDir = path.dirname(configAbsPath);
    const realDir = path.dirname(readRes.realPath);
    const includeBases = realDir !== configDir ? [configDir, realDir] : [configDir];
    let maxSubtreeHeight = 0;

    for (const incRaw of parsed.includePaths) {
      const seenTargets = new Set<string>();
      for (const baseDir of includeBases) {
        const targetAbs = resolveGitConfigPathValue(incRaw, baseDir);
        if (targetAbs === null || seenTargets.has(targetAbs)) {
          continue;
        }
        seenTargets.add(targetAbs);

        const targetKind = detectBlockingSpecialEntry(targetAbs);
        if (targetKind !== null) {
          return {
            hit: { path: configDisplayPath, kind: `include_${targetKind}` },
            maxSubtreeHeight,
          };
        }

        const targetExisted = pathExistsNoFollow(targetAbs);
        const child = scanGitConfigReferencedPathsInternal(
          targetAbs,
          configDisplayPath,
          gitTopLevel,
          depth + 1,
          state,
        );
        if (child.hit !== null) {
          return { hit: child.hit, maxSubtreeHeight };
        }
        if (targetExisted) {
          maxSubtreeHeight = Math.max(maxSubtreeHeight, 1 + child.maxSubtreeHeight);
        }
      }
    }

    const coreBases: string[] = [];
    if (gitTopLevel !== null && gitTopLevel.length > 0) {
      coreBases.push(gitTopLevel);
    }
    if (!coreBases.includes(configDir)) {
      coreBases.push(configDir);
    }
    if (!coreBases.includes(realDir)) {
      coreBases.push(realDir);
    }

    for (const { key, value } of parsed.coreFilePaths) {
      const seenCoreTargets = new Set<string>();
      for (const baseDir of coreBases) {
        const targetAbs = resolveGitConfigPathValue(value, baseDir);
        if (targetAbs === null || seenCoreTargets.has(targetAbs)) {
          continue;
        }
        seenCoreTargets.add(targetAbs);
        const targetKind = detectBlockingSpecialEntry(targetAbs);
        if (targetKind !== null) {
          return {
            hit: { path: configDisplayPath, kind: `${key}_${targetKind}` },
            maxSubtreeHeight,
          };
        }
      }
    }

    state.memoMaxSubtreeHeight.set(memoKey, maxSubtreeHeight);
    return { hit: null, maxSubtreeHeight };
  } finally {
    state.activeStack.delete(readRes.realPath);
  }
}

export function scanGitConfigReferencedPaths(
  configAbsPath: string,
  configDisplayPath: string,
  gitTopLevel: string | null,
): GitBlockingHit | null {
  return scanGitConfigReferencedPathsInternal(configAbsPath, configDisplayPath, gitTopLevel, 0, {
    activeStack: new Set(),
    memoMaxSubtreeHeight: new Map(),
    remainingVisits: GIT_CONFIG_MAX_INCLUDE_VISITS,
  }).hit;
}
