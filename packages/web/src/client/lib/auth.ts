export const SESSION_STORAGE_TOKEN_KEY = 'agent_delegate_daemon_token';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface LocationLike {
  readonly hash: string;
  readonly pathname: string;
  readonly search: string;
}

export interface HistoryLike {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof globalThis.sessionStorage !== 'undefined' ? globalThis.sessionStorage : null;
  } catch {
    return null;
  }
}

function getDefaultLocation(): LocationLike | null {
  try {
    return typeof globalThis.location !== 'undefined' ? globalThis.location : null;
  } catch {
    return null;
  }
}

function getDefaultHistory(): HistoryLike | null {
  try {
    return typeof globalThis.history !== 'undefined' ? globalThis.history : null;
  } catch {
    return null;
  }
}

/**
 * Extracts `#token=<value>` from a URL hash string without throwing on malformed input.
 */
export function extractTokenFromHash(hash: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (raw.trim().length === 0) {
    return null;
  }
  const params = new URLSearchParams(raw);
  const token = params.get('token');
  if (token === null) {
    return null;
  }
  const trimmed = token.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildScrubbedHashUrl(loc: LocationLike): string {
  const raw = loc.hash.startsWith('#') ? loc.hash.slice(1) : loc.hash;
  const params = new URLSearchParams(raw);
  params.delete('token');
  const remaining = params.toString();
  const base = `${loc.pathname}${loc.search}`;
  return remaining.length > 0 ? `${base}#${remaining}` : base;
}

export function getStoredToken(storage: StorageLike | null = getDefaultStorage()): string | null {
  if (storage === null) {
    return null;
  }
  try {
    const raw = storage.getItem(SESSION_STORAGE_TOKEN_KEY);
    if (raw === null) {
      return null;
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function setStoredToken(
  token: string,
  storage: StorageLike | null = getDefaultStorage(),
): string {
  const trimmed = token.trim();
  if (trimmed.length === 0) {
    throw new Error('Daemon token cannot be empty.');
  }
  if (storage !== null) {
    storage.setItem(SESSION_STORAGE_TOKEN_KEY, trimmed);
  }
  return trimmed;
}

export function clearStoredToken(storage: StorageLike | null = getDefaultStorage()): void {
  if (storage === null) {
    return;
  }
  try {
    storage.removeItem(SESSION_STORAGE_TOKEN_KEY);
  } catch {
    // Storage may be unavailable in restricted contexts; callers clear in-memory state too.
  }
}

/**
 * Reads `#token=<token>` from the current URL fragment, persists it into `sessionStorage`,
 * scrubs the fragment from the address bar via `history.replaceState`, and falls back to
 * `sessionStorage` when no fragment token is present.
 */
export function bootstrapTokenFromLocation(
  storage: StorageLike | null = getDefaultStorage(),
  loc: LocationLike | null = getDefaultLocation(),
  hist: HistoryLike | null = getDefaultHistory(),
): string | null {
  if (loc !== null) {
    const raw = loc.hash.startsWith('#') ? loc.hash.slice(1) : loc.hash;
    const hasTokenParam = raw.trim().length > 0 && new URLSearchParams(raw).has('token');
    const hashToken = extractTokenFromHash(loc.hash);
    if (hashToken !== null) {
      setStoredToken(hashToken, storage);
      if (hist !== null) {
        hist.replaceState(null, '', buildScrubbedHashUrl(loc));
      }
      return hashToken;
    }
    if (hasTokenParam && hist !== null) {
      hist.replaceState(null, '', buildScrubbedHashUrl(loc));
    }
  }
  return getStoredToken(storage);
}
