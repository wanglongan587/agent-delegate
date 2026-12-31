const SENSITIVE_FILE_PATH_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.npmrc|\.netrc|auth\.json|credentials?(?:\.[^/]+)?|id_rsa(?:\.[^/]+)?|id_ed25519(?:\.[^/]+)?|id_ecdsa(?:\.[^/]+)?|id_dsa(?:\.[^/]+)?|[^/]+\.(?:pem|pfx|p12|key|keystore))$/i;

const PROTECTED_READONLY_ASSET_RE =
  /(?:^|[^A-Za-z0-9_-])(?:holdout-suites|holdout-sandboxes|characterization)(?:[^A-Za-z0-9_-]|$)/i;

export const READONLY_SEARCH_SKIP_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-test',
  'target',
  'staging',
  '.cache',
]);

export function isSensitiveFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  return SENSITIVE_FILE_PATH_RE.test(normalized);
}

export function isProtectedReadonlyAsset(filePath: string): boolean {
  return (
    filePath.includes('daemon_token') ||
    filePath.includes('AGENT_DELEGATE_STATE_DIR') ||
    PROTECTED_READONLY_ASSET_RE.test(filePath)
  );
}

export function isForbiddenReadonlyPath(filePath: string): boolean {
  return isSensitiveFilePath(filePath) || isProtectedReadonlyAsset(filePath);
}

export function normalizeRelativeReadonlyPath(
  rawPath: string,
  options?: { readonly allowDot?: boolean },
): string | null {
  if (rawPath.length === 0 || rawPath.includes('\0') || rawPath.trim() !== rawPath) {
    return null;
  }
  if (rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return null;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawPath)) {
    return null;
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    return null;
  }
  const slashNormalized = rawPath.replace(/\\/g, '/');
  const rawSegments = slashNormalized.split('/');
  const kept: string[] = [];
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..' || seg.toLowerCase() === '.git') {
      return null;
    }
    kept.push(seg);
  }
  if (kept.length === 0) {
    return options?.allowDot === true ? '.' : null;
  }
  return kept.join('/');
}
