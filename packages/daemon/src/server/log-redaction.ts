import type { Writable } from 'node:stream';

/**
 * Secret redaction for operator-facing diagnostic lines (Wave 2 / L3).
 *
 * Secret classes owned by this daemon (every one is covered below):
 *  1. master `daemon_token`            — 64 lowercase hex chars   (`config/daemon-token.ts`) — exact value
 *     (`DaemonServerOptions.secretSource`, default `[daemonToken]`)
 *  2. per-session `sessionMcpToken`    — 64 lowercase hex chars   (`sandbox/mcp-config.ts`) — exact value
 *     (`McpPermissionServer.listActiveSessionTokens()` via `secretSource`) + shape
 *  3. opencode serve password          — 24-char base64url        (`drivers/opencode/opencode-serve-client.ts`) —
 *     exact value (`LiveSecretRegistry` via `secretSource`) + shape. The shape rule is NOT widened to
 *     `/ \ - _` adjacency (paths must stay readable); the exact value closes that gap instead.
 *  4. credentials a client sent in a header / query string and a route echoed into an error
 *     message: `Authorization: Bearer xxx`, `token=xxx`, `"token":"xxx"`, `"mcpToken":"xxx"`.
 *
 * This module never logs headers or query strings itself; it only scrubs text built from
 * `Error` fields. Redaction runs over the whole assembled line, so a secret is removed no
 * matter which field carried it (message, stack frames, `code`, pathname).
 */

export const REDACTED = '[REDACTED]';

/** `Bearer <token>` (case-insensitive scheme; token = run of non-space, non-quote chars). */
const BEARER_REGEX = /Bearer\s+[^\s"'`,;]+/gi;

/**
 * `token=<v>` / `"token":"<v>"` / `"mcpToken":"<v>"` style key/value pairs (explicit key list).
 * Group 1 = key + separator, group 2 = optional opening quote, group 3 = value (quoted values may
 * contain `&`,`,`,`;`; unquoted ones stop there). The closing quote is not part of the match, so
 * `"token":"[REDACTED]"` keeps its quotes.
 */
const SECRET_KEY_VALUE_REGEX =
  /((?:["'](?:mcp[_-]?token|token|daemon[_-]?token|session[_-]?mcp[_-]?token|api[_-]?key|password|secret)["']|(?:mcp[_-]?token|token|daemon[_-]?token|session[_-]?mcp[_-]?token|api[_-]?key|password|secret))\s*[:=]\s*)(["']?)((?:"[^"]*"|'[^']*'|[^\s"',;&}\]]+))/gi;

/**
 * Long opaque hex secrets: the exact shape of `daemon_token` / `sessionMcpToken` (≥ 32 hex chars).
 *
 * No `\b` anchors on purpose (Wave 2 / B1, reviewer note N1): a letter glued to the run
 * (`E<HEX64>`, `ERR_<HEX64>`, `0x<HEX64>`) removed the word boundary and let the token escape.
 * Evaluated against the 14 realistic operator messages of the R1 readability fixture: identical
 * readability to the `\b` version (only the two SHA-256 digest messages are over-redacted, which
 * the `\b` version already did). Real hex generators in this daemon are lowercase only.
 */
const LONG_HEX_REGEX = /[0-9a-f]{32,128}/g;

/**
 * Opaque base64url secrets: the opencode serve password shape — EXACTLY 24 chars of `[A-Za-z0-9_-]`
 * (`randomBytes(18).toString('base64url')`) with at least one digit and one letter. The token must be
 * delimited (not adjacent to `/`, `\`, `-`, `_` or alphanumerics), so hyphen-joined words such as
 * `ad-m6w4-codex-home-DLme5J` and path components stay readable.
 */
const LONG_BASE64URL_REGEX = /(^|[^A-Za-z0-9_/\\-])([A-Za-z0-9_-]{24})(?![A-Za-z0-9_/\\-])/g;

function isOpaqueBase64url(candidate: string): boolean {
  return /[A-Za-z]/.test(candidate) && /[0-9]/.test(candidate);
}

export interface RedactSecretsOptions {
  /** Exact secret values to remove wherever they occur (daemon token, session MCP tokens). */
  readonly secrets?: readonly (string | undefined)[];
  /** Maximum characters kept (defence in depth against pathological error messages). */
  readonly maxLength?: number;
}

/**
 * Replaces every secret-shaped substring in `input` with `[REDACTED]`. Never throws.
 *
 * Order matters: exact secret values first (most specific), then bearer / key=value forms
 * (quotes and separators prevent the generic patterns from matching), then long opaque
 * values as a safety net for secrets embedded without any marker.
 */
export function redactSecrets(input: string, options: RedactSecretsOptions = {}): string {
  let out = input;
  for (const secret of options.secrets ?? []) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join(REDACTED);
    }
  }
  out = out.replace(BEARER_REGEX, () => `Bearer ${REDACTED}`);
  out = out.replace(SECRET_KEY_VALUE_REGEX, (_m, prefix: string, quote: string, value: string) => {
    if (value.includes(REDACTED)) {
      return `${prefix}${quote}${value}`;
    }
    // A quoted value (`"abc"`) was consumed with its closing quote; an unquoted one has none.
    const closing = quote.length > 0 && value.endsWith(quote) ? quote : '';
    return `${prefix}${quote}${REDACTED}${closing}`;
  });
  out = out.replace(LONG_HEX_REGEX, () => REDACTED);
  out = out.replace(LONG_BASE64URL_REGEX, (match, lead: string, candidate: string) =>
    isOpaqueBase64url(candidate) ? `${lead}${REDACTED}` : match,
  );
  const maxLength = options.maxLength ?? 4096;
  return out.length > maxLength ? `${out.slice(0, maxLength)}…` : out;
}

export interface RouteErrorLineInput {
  readonly method: string;
  /** Pathname WITHOUT the query string (the query may carry tokens). */
  readonly pathname: string;
  readonly error: unknown;
  /** Number of stack frames to include (default 3). */
  readonly stackFrames?: number;
  readonly secrets?: readonly (string | undefined)[];
}

function errorCode(error: unknown): string {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return '';
}

/**
 * Collapse CR, LF and CRLF so the record is exactly ONE line. A bare `\r` (old-Mac / hostile
 * input) is flattened too — otherwise it survives and lets a terminal overwrite the line head.
 */
function flatten(text: string): string {
  return text.replace(/\r\n?|\n/g, ' | ');
}

/**
 * Builds the single-line diagnostic record for an unhandled route error (secret-redacted).
 *
 * `agent-delegate-daemon route error: method=<M> path=<P> name=<N> [code=<C>] message=<msg> stack=[<frame> | <frame> | <frame>]`
 */
export function formatRouteErrorLine(input: RouteErrorLineInput): string {
  const err = input.error;
  // `name` / `code` are flattened like `message`: an Error subclass (or a hostile throw) can put
  // CR/LF into either, and the record must stay ONE line regardless of which field carried it.
  const name = flatten(err instanceof Error ? err.name : typeof err);
  const message = flatten(err instanceof Error ? err.message : String(err));
  const code = flatten(errorCode(err));
  const frames: string[] = [];
  if (err instanceof Error && typeof err.stack === 'string') {
    for (const rawFrame of err.stack.split('\n').slice(1)) {
      const frame = rawFrame.trim();
      if (frame.length > 0) {
        frames.push(frame);
        if (frames.length >= (input.stackFrames ?? 3)) {
          break;
        }
      }
    }
  }
  const head = `agent-delegate-daemon route error: method=${input.method} path=${input.pathname} name=${name}${code ? ` code=${code}` : ''} message=${message}`;
  const line = frames.length > 0 ? `${head} stack=[${frames.join(' | ')}]` : head;
  return redactSecrets(line, { secrets: input.secrets });
}

/**
 * Writes one line + `\n` to `stderr`. Best-effort: a destroyed/ended stream or a write
 * error must never turn a 500 into a crash, so failures are swallowed (documented, intentional).
 */
export function writeStderrLine(stderr: Writable, line: string): boolean {
  if (stderr.destroyed || stderr.writableEnded) {
    return false;
  }
  try {
    stderr.write(`${line}\n`);
    return true;
  } catch {
    // Intentional: logging failures must not propagate into the HTTP error path.
    return false;
  }
}
