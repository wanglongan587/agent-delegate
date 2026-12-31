export const REDACTED = '[REDACTED]';

const BEARER_REGEX = /Bearer\s+[^\s"'`,;]+/gi;

const SECRET_KEYS_PATTERN =
  'mcp[_-]?token|token|daemon[_-]?token|session[_-]?mcp[_-]?token|api[_-]?key|password|secret';

const SECRET_KEY_VALUE_REGEX = new RegExp(
  `((?:["'](?:${SECRET_KEYS_PATTERN})["']|(?:${SECRET_KEYS_PATTERN}))\\s*[:=]\\s*)("[^"]*"|'[^']*'|\\[REDACTED\\]|\\/(?:[^/\\s\\r\\n\\\\]|\\\\.)+\\/[^\\s"',;&}]*|[^\\s"',;&}\\]]+)`,
  'gi',
);

const LONG_HEX_REGEX = /[0-9a-f]{32,128}/g;

const LONG_BASE64URL_REGEX = /(^|[^A-Za-z0-9_/\\-])([A-Za-z0-9_-]{24})(?![A-Za-z0-9_/\\-])/g;

const REGEX_LITERAL_VALUE_RE = /^\/.+\/[a-z]*$/;
const REGEX_META_CHAR_RE = /[()[\]^$*+?|\\]/;

function isOpaqueBase64url(candidate: string): boolean {
  return /[A-Za-z]/.test(candidate) && /[0-9]/.test(candidate);
}

interface RedactSecretsOptions {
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
  out = out.replace(SECRET_KEY_VALUE_REGEX, (_m, prefix: string, value: string) => {
    if (value.includes(REDACTED)) {
      return `${prefix}${value}`;
    }
    if (REGEX_LITERAL_VALUE_RE.test(value) && REGEX_META_CHAR_RE.test(value)) {
      return `${prefix}${value}`;
    }
    const first = value[0];
    const quote = first === '"' || first === "'" ? first : '';
    return `${prefix}${quote}${REDACTED}${quote}`;
  });
  out = out.replace(LONG_HEX_REGEX, () => REDACTED);
  out = out.replace(LONG_BASE64URL_REGEX, (match, lead: string, candidate: string) =>
    isOpaqueBase64url(candidate) ? `${lead}${REDACTED}` : match,
  );
  const maxLength = options.maxLength ?? 4096;
  return out.length > maxLength ? `${out.slice(0, maxLength)}…` : out;
}

interface RouteErrorLineInput {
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

function flatten(text: string): string {
  return text.replace(/\r\n?|\n/g, ' | ');
}

/**
 * Builds the single-line diagnostic record for an unhandled route error (secret-redacted).
 */
export function formatRouteErrorLine(input: RouteErrorLineInput): string {
  const err = input.error;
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
