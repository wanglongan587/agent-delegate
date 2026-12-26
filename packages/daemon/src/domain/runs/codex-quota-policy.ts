import path from 'node:path';

/** Heuristic: values below 1e12 are treated as epoch seconds (ms epoch is ~1.7e12 today). */
function epochNumberToIso(value: number): string | null {
  const ms = Math.abs(value) < 1e12 ? value * 1000 : value;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Normalizes `resetsAt` (epoch seconds / epoch ms / digit string / ISO string) -> ISO-8601 or `null`. */
export function normalizeQuotaResetsAt(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return epochNumberToIso(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (/^-?\d+$/.test(trimmed)) {
      return epochNumberToIso(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  return null;
}

/**
 * Resolves the codex `auth.json` path the same way the CLI does: `$CODEX_HOME/auth.json` when
 * `CODEX_HOME` is non-empty, otherwise `<userHomeDir>/.codex/auth.json`.
 */
export function resolveCodexAuthJsonPath(
  env: Readonly<Record<string, string | undefined>>,
  userHomeDir: string,
): string {
  const codexHome = env['CODEX_HOME'];
  if (typeof codexHome === 'string' && codexHome.trim().length > 0) {
    return path.join(path.resolve(codexHome.trim()), 'auth.json');
  }
  return path.join(userHomeDir, '.codex', 'auth.json');
}
