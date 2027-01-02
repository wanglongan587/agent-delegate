import { z } from 'zod/v4';

/** Non-empty string containing at least one non-whitespace character. */
export const NonEmptyStringSchema = z
  .string()
  .min(1, 'Must not be empty.')
  .refine((s) => s.trim().length > 0, { message: 'Must not be whitespace-only.' });
export type NonEmptyString = z.infer<typeof NonEmptyStringSchema>;

/** Finite non-negative number rejecting NaN and Infinity. */
export const NonNegativeFiniteNumberSchema = z
  .number()
  .min(0)
  .refine((n) => Number.isFinite(n), { message: 'Must be a finite non-negative number.' });

/** Safe IEEE-754 integer in [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]. */
export const SafeIntSchema = z.number().int().safe();

/** Safe non-negative integer in [0, Number.MAX_SAFE_INTEGER]. */
export const NonNegativeSafeIntSchema = z.number().int().safe().nonnegative();

/** Safe positive integer in [1, Number.MAX_SAFE_INTEGER]. */
export const PositiveSafeIntSchema = z.number().int().safe().positive();

/** Matches C0 (0x00-0x1f), DEL (0x7f), and C1 (0x80-0x9f) control characters. */
export const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f-\x9f]/;

/**
 * Canonical identifier for domain records (UUIDs, ULIDs, slugs, colon-scoped IDs).
 * Rejects leading '-', '..', path separators, whitespace, and C0/DEL/C1 control characters.
 */
export const EntityIdSchema = z
  .string()
  .min(1, 'ID must not be empty.')
  .max(128, 'ID exceeds max length (128).')
  .regex(
    /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$/,
    'ID must start with an alphanumeric/underscore character and contain only [A-Za-z0-9._:-].',
  )
  .refine((s) => !s.includes('..'), { message: 'ID must not contain "..".' });
export type EntityId = z.infer<typeof EntityIdSchema>;

/**
 * Safe session / native session identifier regex (1..256 chars):
 * - Rejects leading '-' (prevents CLI flag injection on resume flags)
 * - Rejects '.' and '..' substrings (prevents directory / URL path traversal)
 * - Rejects whitespace, '/', '\\', and C0/DEL/C1 control characters (0x00-0x1f, 0x7f, 0x80-0x9f)
 */
export const SAFE_IDENTIFIER_REGEX = /^(?!-)(?!\.$)(?!.*\.\.)[^\s/\\\x00-\x1f\x7f-\x9f]{1,256}$/;

export const SafeNativeSessionIdSchema = z
  .string()
  .min(1, 'Native session ID must not be empty.')
  .max(256, 'Native session ID exceeds max length (256).')
  .regex(
    SAFE_IDENTIFIER_REGEX,
    'Invalid nativeSessionId: must not start with "-", equal ".", contain "..", whitespace, path separators, or control characters.',
  );
export type SafeNativeSessionId = z.infer<typeof SafeNativeSessionIdSchema>;

export const SafeCliSessionIdSchema = SafeNativeSessionIdSchema;
export type SafeCliSessionId = SafeNativeSessionId;

export const SafeSessionIdSchema = z
  .string()
  .min(1, 'Session ID must not be empty.')
  .max(256, 'Session ID exceeds max length (256).')
  .regex(
    SAFE_IDENTIFIER_REGEX,
    'Invalid sessionId: must not start with "-", equal ".", contain "..", whitespace, path separators, or control characters.',
  );
export type SafeSessionId = z.infer<typeof SafeSessionIdSchema>;

export function isSafeNativeSessionId(value: unknown): value is SafeNativeSessionId {
  return SafeNativeSessionIdSchema.safeParse(value).success;
}

export function parseSafeNativeSessionId(value: unknown): SafeNativeSessionId | null {
  const parsed = SafeNativeSessionIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function isSafeSessionId(value: unknown): value is SafeSessionId {
  return SafeSessionIdSchema.safeParse(value).success;
}

const ISO_TIMESTAMP_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Validates that a string is a syntactically and calendar-accurate ISO-8601 timestamp
 * with explicit 'Z' or numeric timezone offset (rejecting month/day rollover such as Feb 30 or hour 24).
 */
export function isValidIsoTimestamp(value: string): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const match = ISO_TIMESTAMP_REGEX.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tzFull = match[7];

  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  if (hour < 0 || hour > 23) return false;
  if (minute < 0 || minute > 59) return false;
  if (second < 0 || second > 59) return false;

  if (tzFull !== 'Z') {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour < 0 || tzHour > 23 || tzMinute < 0 || tzMinute > 59) {
      return false;
    }
  }

  const utcDate = new Date(0);
  utcDate.setUTCFullYear(year, month - 1, day);
  if (
    Number.isNaN(utcDate.getTime()) ||
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    return false;
  }

  return !Number.isNaN(Date.parse(value));
}

/** ISO-8601 timestamp with explicit 'Z' or numeric timezone offset and strict calendar bounds. */
export const IsoTimestampSchema = z
  .string()
  .regex(
    ISO_TIMESTAMP_REGEX,
    'Must be a valid ISO-8601 timestamp with timezone offset (e.g. 2026-11-26T09:00:00.000Z).',
  )
  .refine(isValidIsoTimestamp, {
    message: 'Invalid calendar date or time bounds in ISO-8601 timestamp.',
  });
export type IsoTimestamp = z.infer<typeof IsoTimestampSchema>;

export const IsoDateTimeSchema = IsoTimestampSchema;
export type IsoDateTime = IsoTimestamp;

/**
 * Strips an optional single trailing '/' and an optional single trailing '/**' recursive
 * directory glob suffix from a validated repository-relative path so glob-style directory
 * scopes (e.g. `packages/daemon/**`) share identical segment-boundary semantics with
 * directory prefixes (`packages/daemon`).
 */
export function normalizeAllowPath(rawPath: string): string {
  const withoutSlash = rawPath.length > 1 && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  return withoutSlash.length > 3 && withoutSlash.endsWith('/**')
    ? withoutSlash.slice(0, -3)
    : withoutSlash;
}

/**
 * macOS HFS+ default-ignorable Unicode characters that filesystems may silently drop
 * during path lookup (e.g. CVE-2014-9390 `.gi\u200ct`, `.g\u200bit`, `.git\ufeff`, `.gi\u00adt`, `.\u200b.`).
 */
function stripHfsIgnorableChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x061c ||
      code === 0x115f ||
      code === 0x1160 ||
      code === 0x17b4 ||
      code === 0x17b5 ||
      code === 0x180e ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0x3164 ||
      code === 0xfeff ||
      code === 0xffa0
    ) {
      continue;
    }
    out += value[i];
  }
  return out;
}

/**
 * Validates that a string is a safe POSIX repository-relative file or directory path:
 * - Rejects empty, whitespace-only, > 512 chars, C0/DEL/C1 control characters, and backslashes ('\\')
 * - Rejects leading '/', leading '~', and Windows drive prefixes ('C:')
 * - Rejects '.', '..', empty/blank segments ('a//b', 'allowed//'), HFS+ default-ignorable
 *   obfuscated traversal/'.git' segments, and case-insensitive '.git' metadata segments
 *   (including NTFS trailing-dot/space aliases, Alternate Data Streams like '.git::$DATA',
 *   and 'git~1' shortnames)
 * - Permits an optional single trailing '/' (normalized via normalizeAllowPath)
 * - Permits '.gitignore', '.gitattributes', and '.github/**'
 */
export function isValidRelativeAllowPath(value: string): boolean {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    value.trim().length === 0
  ) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return false;
    }
  }
  if (value.includes('\\')) {
    return false;
  }
  if (value.startsWith('/') || value.startsWith('~') || /^[A-Za-z]:/.test(value)) {
    return false;
  }
  const normalized = normalizeAllowPath(value);
  if (normalized.trim().length === 0) {
    return false;
  }
  const segments = normalized.split('/');
  if (segments.length === 0) {
    return false;
  }
  for (const seg of segments) {
    if (
      seg.length === 0 ||
      seg.trim().length === 0 ||
      seg === '.' ||
      seg === '..' ||
      seg === '**'
    ) {
      return false;
    }
    const segNoIgnorable = stripHfsIgnorableChars(seg);
    if (
      segNoIgnorable.length === 0 ||
      segNoIgnorable.trim().length === 0 ||
      segNoIgnorable === '.' ||
      segNoIgnorable === '..' ||
      segNoIgnorable === '**'
    ) {
      return false;
    }
    const strippedRight = segNoIgnorable.replace(/[. ]+$/, '');
    if (strippedRight.length === 0) {
      return false;
    }
    const lowerStripped = strippedRight.toLowerCase();
    const baseBeforeAds = segNoIgnorable.split(':')[0] ?? '';
    const strippedAdsBase = baseBeforeAds.replace(/[. ]+$/, '');
    const normalizedGitCheck = strippedAdsBase.toLowerCase();
    if (
      segNoIgnorable.includes(':') &&
      (baseBeforeAds.trim().length === 0 ||
        baseBeforeAds === '.' ||
        baseBeforeAds === '..' ||
        strippedAdsBase.length === 0)
    ) {
      return false;
    }
    if (
      segNoIgnorable.toLowerCase() === '.git' ||
      lowerStripped === '.git' ||
      /^git~\d+$/.test(lowerStripped) ||
      normalizedGitCheck === '.git' ||
      /^git~\d+$/.test(normalizedGitCheck)
    ) {
      return false;
    }
  }
  return true;
}

export const RelativeAllowPathSchema = z
  .string()
  .min(1, 'Path must not be empty.')
  .max(512, 'Path exceeds max length (512).')
  .refine(isValidRelativeAllowPath, {
    message:
      'Must be a clean POSIX repository-relative path without ".", "..", ".git", leading "/" or "~", "\\", empty segments, or control characters.',
  })
  .overwrite(normalizeAllowPath);
export type RelativeAllowPath = z.infer<typeof RelativeAllowPathSchema>;

export const RepoRelativeAllowPathSchema = RelativeAllowPathSchema;
export type RepoRelativeAllowPath = RelativeAllowPath;

/** Canonical safe skill directory name regex (matches daemon `skill-mounter.ts`). */
export const SAFE_SKILL_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const SafeSkillNameSchema = z
  .string()
  .min(1, 'Skill name must not be empty.')
  .max(128, 'Skill name exceeds max length (128).')
  .regex(SAFE_SKILL_NAME_REGEX, 'Skill name must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.')
  .refine((s) => !s.includes('..'), { message: 'Skill name must not contain "..".' });
export type SafeSkillName = z.infer<typeof SafeSkillNameSchema>;

/** 1 MiB UTF-8 byte limit for Markdown memory/memo files (matches daemon `prompt-assembler.ts`). */
export const MAX_MEMORY_MARKDOWN_BYTES = 1 * 1024 * 1024;

/** Pure-ES2023 UTF-8 byte counter (no Buffer / TextEncoder dependency). */
export function getUtf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export const MemoryMarkdownSchema = z
  .string()
  .refine((s) => getUtf8ByteLength(s) <= MAX_MEMORY_MARKDOWN_BYTES, {
    message: `Markdown content exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes).`,
  });
export type MemoryMarkdown = z.infer<typeof MemoryMarkdownSchema>;
