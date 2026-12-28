import {
  type AdapterId,
  AdapterIdSchema,
  CONTROL_CHAR_REGEX,
  type SafeNativeSessionId,
  SafeNativeSessionIdSchema,
  type SafeSessionId,
  SafeSessionIdSchema,
  type TurnFailureReason,
} from '@agent-delegate/contracts';

export class InvalidSessionIdError extends Error {
  readonly code = 'INVALID_SESSION_ID' as const;
  readonly field: 'sessionId' | 'nativeSessionId' | 'cliFlag';

  constructor(field: 'sessionId' | 'nativeSessionId' | 'cliFlag', message: string) {
    super(message);
    this.name = 'InvalidSessionIdError';
    this.field = field;
  }
}

const SAFE_ASCII_SESSION_ID_REGEX = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,255}$/;

function formatSafePreview(value: unknown): string {
  if (typeof value !== 'string') {
    return `<${typeof value}>`;
  }
  const escaped = value
    .slice(0, 32)
    .replace(
      /[\x00-\x1f\x7f-\x9f]/g,
      (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`,
    );
  return JSON.stringify(escaped);
}

function isStrictSafeAsciiSessionId(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (!SAFE_ASCII_SESSION_ID_REGEX.test(value)) {
    return false;
  }
  if (value.includes('..')) {
    return false;
  }
  return SafeNativeSessionIdSchema.safeParse(value).success;
}

export function sanitizeNativeSessionId(value: unknown): SafeNativeSessionId | null {
  if (!isStrictSafeAsciiSessionId(value)) {
    return null;
  }
  return value as SafeNativeSessionId;
}

export function assertSafeNativeSessionId(value: unknown): SafeNativeSessionId {
  const sanitized = sanitizeNativeSessionId(value);
  if (sanitized === null) {
    throw new InvalidSessionIdError(
      'nativeSessionId',
      `Invalid nativeSessionId ${formatSafePreview(value)}: must be 1..256 ASCII chars matching ${SAFE_ASCII_SESSION_ID_REGEX.source} without "..".`,
    );
  }
  return sanitized;
}

export function sanitizeSessionId(value: unknown): SafeSessionId | null {
  if (!isStrictSafeAsciiSessionId(value)) {
    return null;
  }
  const parsed = SafeSessionIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function assertSafeSessionId(value: unknown): SafeSessionId {
  const sanitized = sanitizeSessionId(value);
  if (sanitized === null) {
    throw new InvalidSessionIdError(
      'sessionId',
      `Invalid sessionId ${formatSafePreview(value)}: must be 1..256 ASCII chars matching ${SAFE_ASCII_SESSION_ID_REGEX.source} without "..".`,
    );
  }
  return sanitized;
}

const MULTILINE_FORBIDDEN_CONTROL_CHAR_REGEX = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;

export function assertSafeCliFlagValue(
  value: unknown,
  fieldName: string,
  opts?: { readonly allowLeadingDash?: boolean; readonly allowMultiline?: boolean },
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new InvalidSessionIdError(
      'cliFlag',
      `CLI flag "${fieldName}" must be a non-empty string.`,
    );
  }
  const forbiddenControlRegex = opts?.allowMultiline
    ? MULTILINE_FORBIDDEN_CONTROL_CHAR_REGEX
    : CONTROL_CHAR_REGEX;
  if (forbiddenControlRegex.test(value)) {
    throw new InvalidSessionIdError(
      'cliFlag',
      `CLI flag "${fieldName}" contains forbidden control characters.`,
    );
  }
  if (!opts?.allowLeadingDash && value.startsWith('-')) {
    throw new InvalidSessionIdError(
      'cliFlag',
      `CLI flag "${fieldName}" must not start with "-": ${formatSafePreview(value)}.`,
    );
  }
  return value;
}

const RESUME_ARG_BUILDERS: Readonly<Record<AdapterId, (safeId: string) => string[]>> = {
  'claude-code': (safeId) => ['--resume', safeId],
  codex: (safeId) => ['exec', 'resume', safeId],
  opencode: (safeId) => ['--session', safeId],
  pi: () => [],
  antigravity: (safeId) => ['--conversation', safeId],
};

export function buildSafeResumeArgs(adapterId: AdapterId, nativeSessionId: string): string[] {
  const validAdapter = AdapterIdSchema.parse(adapterId);
  const safeId = assertSafeNativeSessionId(nativeSessionId);
  return RESUME_ARG_BUILDERS[validAdapter](safeId);
}

const ABORT_STOP_REASON_REGEX = /^(?:aborted|cancelled|canceled|interrupted|user_aborted)$/i;
const ABORT_ERROR_CODE_REGEX = /^(?:ABORT_ERR|ERR_ABORTED|CANCELLED|CANCELED)$/i;
const RATE_LIMIT_ERROR_CODE_REGEX =
  /^(?:rate_?limit(?:_?(?:exceeded|reached|error))?|too_?many_?requests|quota_?(?:exceeded|reached|exhausted)|usage_?limit(?:_?(?:reached|exceeded))?|insufficient_?quota|resource_?exhausted|throttl(?:ing|ed)_?exception|overloaded_?error)$/i;

const RATE_LIMIT_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:http(?:\/\d(?:\.\d)?)?\s*429|status(?:\s+code)?\s*[:=]?\s*429|error\s*(?:code\s*)?[:=]?\s*429|429\s+too\s+many\s+requests)\b/i,
  /^\s*429\s*$/,
  /\brate[ _-]?limit(?:ed|s|ing|_?exceeded|_?error)?\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\b(?:usage|spending|subscription|plan|session|5-?hour|weekly|daily|monthly|token|request)\s+limit(?:s)?\s+(?:reached|exceeded|hit)\b/i,
  /\b(?:hit|reached|exceeded)\s+(?:your\s+|the\s+)?(?:(?:5-?hour|hourly|daily|weekly|monthly)\s+)?(?:rate|usage|token|request|spending|subscription|plan|api|codex|claude|openai|anthropic)\s+limit\b/i,
  /\b(?:quota|usage_limit|rate_limit)[ _-]?(?:exceeded|exhausted|reached)\b/i,
  /\binsufficient_quota\b/i,
  /\bresource_exhausted\b/i,
  /\bThrottlingException\b/i,
  /\brequests?\s+(?:was\s+|were\s+)?throttled\b/i,
  /\b(?:requests?|tokens?)\s+per\s+(?:second|minute|hour|day)\s+(?:limit|quota|exceeded)\b/i,
  /\b(?:rpm|tpm|rpd|tpd)\s+limit\b/i,
  /\b(?:overloaded_error|api_overloaded)\b/i,
  /\bcredit\s+balance\s+is\s+too\s+low\b/i,
];

export function isRateLimitMessage(text: string | null | undefined): boolean {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return false;
  }
  return RATE_LIMIT_TEXT_PATTERNS.some((pattern) => pattern.test(text));
}

interface ClassifyTurnFailureInput {
  readonly aborted?: boolean;
  readonly stopRequested?: boolean;
  readonly timedOut?: boolean;
  readonly isRateLimitFlag?: boolean;
  readonly httpStatus?: number | null;
  readonly errorCode?: string | number | null;
  readonly stopReason?: string | null;
  readonly message?: string | null;
  readonly stderr?: string | null;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
}

export function classifyTurnFailure(input: ClassifyTurnFailureInput): TurnFailureReason {
  if (input.aborted === true || input.stopRequested === true) {
    return 'aborted';
  }
  if (
    typeof input.stopReason === 'string' &&
    ABORT_STOP_REASON_REGEX.test(input.stopReason.trim())
  ) {
    return 'aborted';
  }
  if (typeof input.errorCode === 'string' && ABORT_ERROR_CODE_REGEX.test(input.errorCode.trim())) {
    return 'aborted';
  }
  if (input.isRateLimitFlag === true) {
    return 'rate_limited';
  }
  if (
    input.httpStatus === 429 ||
    input.errorCode === 429 ||
    (typeof input.errorCode === 'string' && input.errorCode.trim() === '429')
  ) {
    return 'rate_limited';
  }
  if (
    typeof input.errorCode === 'string' &&
    RATE_LIMIT_ERROR_CODE_REGEX.test(input.errorCode.trim())
  ) {
    return 'rate_limited';
  }

  const combinedDiagnostic = [input.message, input.stderr, input.stopReason]
    .filter((part): part is string => typeof part === 'string')
    .join('\n');
  if (isRateLimitMessage(combinedDiagnostic)) {
    return 'rate_limited';
  }

  return 'error';
}
