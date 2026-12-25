import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AdapterId,
  EntityIdSchema,
  type PermissionDecision,
  PermissionDecisionSchema,
  type PermissionRequest,
  type PermissionRequestedEvent,
  type PermissionResolvedEvent,
  type ToolCategory,
} from '@agent-delegate/contracts';
import { getErrnoCode } from '../../config/index.js';
import type {
  ListPermissionRequestsFilter,
  PermissionRequestsRepository,
} from '../../db/repositories/permission-requests.js';
import { createCanonicalEvent, sanitizePlainJson } from './event-stream.js';
import { assertSafeSessionId } from '../../domain/runs/session-and-failure-policy.js';
import { extractCwdPathsFromRawInput, extractToolTargets } from '../../domain/tools/tool-categorizer.js';

export type PermissionBrokerEvent = PermissionRequestedEvent | PermissionResolvedEvent;
export type PermissionEventListener = (event: PermissionBrokerEvent) => void | Promise<void>;

export interface PermissionBrokerOptions {
  readonly repository: PermissionRequestsRepository;
  readonly onEvent?: PermissionEventListener;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
}

export interface RequestApprovalInput {
  readonly requestId?: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly description: string;
  readonly targetPaths?: readonly string[];
  readonly cwdPaths?: readonly string[];
  readonly command?: string | null;
  readonly rawInput?: unknown;
  readonly processRunId?: string | null;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  readonly grantKey?: string;
  readonly bypassSessionCache?: boolean;
  readonly onEvent?: PermissionEventListener;
  readonly signal?: AbortSignal;
}

export interface ApprovalOutcome {
  readonly requestId: string | null;
  readonly decision: PermissionDecision;
  readonly expired: boolean;
  readonly fromSessionCache: boolean;
  readonly reason?: string;
  readonly request?: PermissionRequest;
  /** Grant key this request was evaluated under (cache hit or `allow_session` creation). */
  readonly grantKey?: string;
  /**
   * `true` only when THIS request's `allow_session` decision created a brand-new grant (cache
   * miss). Drivers use it to revoke exactly that key if delivering the decision fails.
   */
  readonly grantCreated?: boolean;
}

export type BrokerResolveResult =
  | {
      readonly status: 'resolved';
      readonly outcome: 'resolved';
      readonly request: PermissionRequest;
    }
  | {
      readonly status: 'already_resolved';
      readonly outcome: 'already_resolved';
      readonly request: PermissionRequest;
    }
  | {
      readonly status: 'not_found';
      readonly outcome: 'not_found';
      readonly request: null;
    };

export type BrokerExpireResult =
  | {
      readonly status: 'expired';
      readonly outcome: 'expired';
      readonly request: PermissionRequest | null;
    }
  | {
      readonly status: 'already_resolved';
      readonly outcome: 'already_resolved';
      readonly request: PermissionRequest;
    }
  | {
      readonly status: 'not_found';
      readonly outcome: 'not_found';
      readonly request: null;
    };

interface PendingWaiterEntry {
  readonly request: PermissionRequest;
  readonly grantKey: string;
  readonly resolvePromise: (outcome: ApprovalOutcome) => void;
  readonly cleanupAbort: () => void;
  readonly perRequestOnEvent?: PermissionEventListener;
}

function canonicalSerializePlainJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerializePlainJson(item)).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const sortedKeys = Object.keys(rec).sort();
  const pairs = sortedKeys.map(
    (key) => `${JSON.stringify(key)}:${canonicalSerializePlainJson(rec[key])}`,
  );
  return `{${pairs.join(',')}}`;
}

function hashCanonicalRawInput(rawInput: unknown): string {
  const sanitized = sanitizePlainJson(rawInput);
  if (sanitized === undefined) {
    return 'none';
  }
  const canonical = canonicalSerializePlainJson(sanitized);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

const MAX_GRANT_SYMLINK_HOPS = 40;

function canonicalizeAbsolutePathForGrant(rawAbsPath: string): string {
  const fallbackLexical = path.resolve(rawAbsPath);
  try {
    return fs.realpathSync(rawAbsPath);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return fallbackLexical;
    }
  }

  const root = path.parse(fallbackLexical).root;
  const rawRoot = path.parse(rawAbsPath).root;
  const queue = rawAbsPath
    .slice(rawRoot.length)
    .split(/[\\/]+/)
    .filter((seg) => seg.length > 0);

  let resolved = root;
  let existingPrefix = true;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '.') {
      continue;
    }
    if (seg === '..') {
      if (existingPrefix) {
        resolved = path.dirname(resolved);
      } else {
        resolved = resolved.endsWith(path.sep) ? `${resolved}..` : `${resolved}${path.sep}..`;
      }
      continue;
    }

    if (!existingPrefix) {
      resolved = resolved.endsWith(path.sep) ? `${resolved}${seg}` : `${resolved}${path.sep}${seg}`;
      continue;
    }

    const candidate = path.join(resolved, seg);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(candidate);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        existingPrefix = false;
        resolved = candidate;
        continue;
      }
      return fallbackLexical;
    }

    if (lst.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_GRANT_SYMLINK_HOPS) {
        return fallbackLexical;
      }
      let target: string;
      try {
        target = fs.readlinkSync(candidate);
      } catch {
        return fallbackLexical;
      }
      const cleanTarget =
        process.platform === 'win32' && target.startsWith('\\\\?\\')
          ? target.startsWith('\\\\?\\UNC\\')
            ? `\\\\${target.slice(8)}`
            : target.slice(4)
          : target;
      let targetParts: string[];
      if (path.isAbsolute(cleanTarget)) {
        const targetRoot = path.parse(cleanTarget).root;
        resolved =
          process.platform === 'win32' && (targetRoot === '\\' || targetRoot === '/')
            ? root
            : targetRoot;
        targetParts = cleanTarget
          .slice(targetRoot.length)
          .split(/[\\/]+/)
          .filter((part) => part.length > 0);
      } else {
        targetParts = cleanTarget.split(/[\\/]+/).filter((part) => part.length > 0);
      }
      // `resolved` is already the physical realpath of `path.dirname(candidate)`.
      queue.unshift(...targetParts);
      continue;
    }

    resolved = candidate;
    if (!lst.isDirectory()) {
      existingPrefix = false;
    }
  }

  return resolved;
}

/**
 * Canonicalizes a filesystem path (`cwd` or `targetPath`) for session grant caching using
 * kernel-exact `fs.realpathSync` with a bounded left-to-right POSIX symlink walker on
 * `ENOENT`/`ENOTDIR` (resolving dangling-symlink relative targets against the physical parent
 * realpath and preserving POSIX symlink-before-`..` semantics without ever throwing).
 */
export function canonicalizeCwdPathForGrant(rawCwd: string, baseDir?: string): string {
  const trimmed = rawCwd.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (trimmed.startsWith('~')) {
    return trimmed;
  }

  if (path.isAbsolute(trimmed)) {
    return canonicalizeAbsolutePathForGrant(trimmed);
  }

  if (
    typeof baseDir === 'string' &&
    baseDir.trim().length > 0 &&
    !baseDir.trim().startsWith('~')
  ) {
    const trimmedBase = baseDir.trim();
    const canonicalBase = canonicalizeAbsolutePathForGrant(
      path.isAbsolute(trimmedBase) ? trimmedBase : path.resolve(trimmedBase),
    );
    const rawCombined = canonicalBase.endsWith(path.sep)
      ? `${canonicalBase}${trimmed}`
      : `${canonicalBase}${path.sep}${trimmed}`;
    return canonicalizeAbsolutePathForGrant(rawCombined);
  }

  return trimmed;
}

function canonicalizeTargetPathsForGrant(
  category: ToolCategory,
  targetPaths: readonly string[],
  absNormCwds: readonly string[],
): string[] {
  const trimmedPaths = targetPaths.map((p) => p.trim()).filter((p) => p.length > 0);
  if (trimmedPaths.length === 0) {
    return [];
  }
  // Never filesystem-canonicalize non-filesystem API/URL paths (e.g. `/v1/users`) for mcp/other.
  if (category === 'mcp' || category === 'other') {
    return [...new Set(trimmedPaths)];
  }

  const out = new Set<string>();
  for (const tp of trimmedPaths) {
    if (tp.startsWith('~')) {
      out.add(tp);
      continue;
    }
    if (path.isAbsolute(tp)) {
      const canonical = canonicalizeCwdPathForGrant(tp);
      if (canonical.length > 0) {
        out.add(canonical);
      }
      continue;
    }
    if (absNormCwds.length > 0) {
      for (const baseCwd of absNormCwds) {
        const canonical = canonicalizeCwdPathForGrant(tp, baseCwd);
        if (canonical.length > 0) {
          out.add(canonical);
        }
      }
      continue;
    }
    // No absolute base cwd known: keep relative path as-is (NEVER bake daemon process.cwd()).
    out.add(tp);
  }
  return [...out];
}

interface ComputedGrantSnapshot {
  readonly grantKey: string;
  readonly persistedTargetPaths: string[];
  readonly normCwds: string[];
}

function computeGrantSnapshot(input: {
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly targetPaths?: readonly string[];
  readonly cwdPaths?: readonly string[];
  readonly command?: string | null;
  readonly rawInput?: unknown;
}): ComputedGrantSnapshot {
  const normTool = input.toolName.trim().toLowerCase();
  const normCwds = [
    ...new Set(
      [...(input.cwdPaths ?? []), ...extractCwdPathsFromRawInput(input.rawInput)]
        .map((p) => canonicalizeCwdPathForGrant(p))
        .filter((p) => p.length > 0),
    ),
  ].sort();
  const absNormCwds = normCwds.filter((p) => path.isAbsolute(p));

  const explicitTargetPaths = (input.targetPaths ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const persistedTargetPaths = canonicalizeTargetPathsForGrant(
    input.category,
    explicitTargetPaths,
    absNormCwds,
  );

  // When a direct caller omits `targetPaths` for a filesystem category but supplies path-bearing
  // `rawInput` (e.g. `{ file_path: linkFile }`), extract & canonicalize those paths so mid-session
  // symlink retargeting still busts the cache while preserving `mustBindRawInput = true`.
  const normPaths =
    explicitTargetPaths.length > 0 || input.category === 'mcp' || input.category === 'other'
      ? [...persistedTargetPaths].sort()
      : canonicalizeTargetPathsForGrant(
          input.category,
          extractToolTargets(input.toolName, input.rawInput).targetPaths,
          absNormCwds,
        ).sort();

  const normCommand =
    typeof input.command === 'string' ? input.command.trim().replace(/\s+/g, ' ') : '';

  const mustBindRawInput =
    input.category === 'mcp' ||
    input.category === 'other' ||
    (explicitTargetPaths.length === 0 && normCommand.length === 0);

  let grantKey: string;
  if (!mustBindRawInput && normCwds.length === 0) {
    grantKey = JSON.stringify([input.category, normTool, normPaths, normCommand]);
  } else if (mustBindRawInput && normCwds.length === 0) {
    const inputDigest =
      input.rawInput !== undefined ? hashCanonicalRawInput(input.rawInput) : 'none';
    grantKey = JSON.stringify([input.category, normTool, normPaths, normCommand, inputDigest]);
  } else {
    const inputDigest = mustBindRawInput
      ? input.rawInput !== undefined
        ? hashCanonicalRawInput(input.rawInput)
        : 'none'
      : null;
    grantKey = JSON.stringify([
      input.category,
      normTool,
      normPaths,
      normCommand,
      inputDigest,
      normCwds,
    ]);
  }

  return { grantKey, persistedTargetPaths, normCwds };
}

/**
 * Computes a narrow session-approval cache key scoped by `(category, normTool, sortedTargetPaths, normCommand)`
 * plus:
 * - ALWAYS canonicalizing ALL filesystem paths (BOTH `targetPaths` and `cwdPaths`, including
 *   paths extracted from `rawInput` when `targetPaths` is omitted for filesystem categories) so
 *   mid-session symlink retargeting strictly busts `allow_session` across both MCP and direct callers.
 * - ALWAYS binding a canonical sorted-key SHA-256 digest of sanitized `rawInput` whenever
 *   `category === 'mcp' || category === 'other'` OR `(explicitTargetPaths.length === 0 && normCommand.length === 0)`,
 *   so `WebFetch({ url, cwd })` or `mcp__api__request({ path, method: 'GET' -> 'DELETE' })`
 *   NEVER collide on `allow_session` grants.
 * - ALWAYS binding sorted canonicalized `normCwds` (merged from `cwdPaths` and `rawInput`'s `cwd`/`workdir` keys)
 *   whenever non-empty, using strictly distinct tuple arities (4 vs 5 vs 6) to eliminate cross-branch collisions.
 */
export function computeSessionGrantKey(input: {
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly targetPaths?: readonly string[];
  readonly cwdPaths?: readonly string[];
  readonly command?: string | null;
  readonly rawInput?: unknown;
}): string {
  return computeGrantSnapshot(input).grantKey;
}

const GRANT_SNAPSHOT_MARKER_KEY = '__agentDelegateGrantSnapshotV1' as const;

interface PersistedGrantSnapshotEnvelope {
  readonly [GRANT_SNAPSHOT_MARKER_KEY]: 1;
  readonly grantKey: string;
  readonly customGrantKey: boolean;
  readonly hasRawInput: boolean;
  readonly rawInput?: unknown;
}

interface UnwrappedPermissionRequest {
  readonly request: PermissionRequest;
  readonly frozenGrantKey: string | null;
  readonly corruptedEnvelope: boolean;
}

function wrapPersistedRawInput(
  grantKey: string,
  customGrantKey: boolean,
  sanitizedRawInput: unknown,
): PersistedGrantSnapshotEnvelope {
  if (sanitizedRawInput === undefined) {
    return {
      [GRANT_SNAPSHOT_MARKER_KEY]: 1,
      grantKey,
      customGrantKey,
      hasRawInput: false,
    };
  }
  return {
    [GRANT_SNAPSHOT_MARKER_KEY]: 1,
    grantKey,
    customGrantKey,
    hasRawInput: true,
    rawInput: sanitizedRawInput,
  };
}

function isPersistedGrantSnapshotEnvelope(
  value: unknown,
): value is PersistedGrantSnapshotEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (
    !Object.prototype.hasOwnProperty.call(rec, GRANT_SNAPSHOT_MARKER_KEY) ||
    !Object.prototype.hasOwnProperty.call(rec, 'grantKey') ||
    !Object.prototype.hasOwnProperty.call(rec, 'customGrantKey') ||
    !Object.prototype.hasOwnProperty.call(rec, 'hasRawInput')
  ) {
    return false;
  }
  if (rec[GRANT_SNAPSHOT_MARKER_KEY] !== 1) {
    return false;
  }
  if (typeof rec['grantKey'] !== 'string' || rec['grantKey'].trim().length === 0) {
    return false;
  }
  if (typeof rec['customGrantKey'] !== 'boolean' || typeof rec['hasRawInput'] !== 'boolean') {
    return false;
  }
  const keys = Object.keys(rec);
  if (rec['hasRawInput'] === false) {
    return keys.length === 4 && !Object.prototype.hasOwnProperty.call(rec, 'rawInput');
  }
  return keys.length === 5 && Object.prototype.hasOwnProperty.call(rec, 'rawInput');
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function isSortedUniqueNonEmptyStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string' || item.trim().length === 0) {
      return false;
    }
    if (i > 0 && !(value[i - 1] < item)) {
      return false;
    }
  }
  return true;
}

function isValidFrozenGrantKeyForRequest(
  envelope: PersistedGrantSnapshotEnvelope,
  request: PermissionRequest,
): boolean {
  if (envelope.grantKey.trim().length === 0) {
    return false;
  }
  if (envelope.customGrantKey) {
    return true;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(envelope.grantKey);
  } catch {
    return false;
  }
  if (
    !Array.isArray(parsed) ||
    (parsed.length !== 4 && parsed.length !== 5 && parsed.length !== 6)
  ) {
    return false;
  }

  const normTool = request.toolName.trim().toLowerCase();
  const normCommand =
    typeof request.command === 'string' ? request.command.trim().replace(/\s+/g, ' ') : '';

  if (parsed[0] !== request.category || parsed[1] !== normTool || parsed[3] !== normCommand) {
    return false;
  }

  if (!isSortedUniqueNonEmptyStringArray(parsed[2])) {
    return false;
  }
  const frozenPaths = parsed[2];

  if (request.targetPaths.length > 0) {
    const expectedExplicitPaths = [...new Set(request.targetPaths)].sort();
    if (!arraysEqual(frozenPaths, expectedExplicitPaths)) {
      return false;
    }
  } else if (request.category === 'mcp' || request.category === 'other') {
    if (frozenPaths.length !== 0) {
      return false;
    }
  } else {
    const rawExtractedTargets = extractToolTargets(request.toolName, request.rawInput).targetPaths;
    if (rawExtractedTargets.length === 0 && frozenPaths.length !== 0) {
      return false;
    }
  }

  const expectedMustBindRawInput =
    request.category === 'mcp' ||
    request.category === 'other' ||
    (request.targetPaths.length === 0 && normCommand.length === 0);

  const expectedDigest = expectedMustBindRawInput
    ? request.rawInput !== undefined
      ? hashCanonicalRawInput(request.rawInput)
      : 'none'
    : null;

  if (parsed.length === 4) {
    return !expectedMustBindRawInput && extractCwdPathsFromRawInput(request.rawInput).length === 0;
  }
  if (parsed.length === 5) {
    return (
      expectedMustBindRawInput &&
      parsed[4] === expectedDigest &&
      extractCwdPathsFromRawInput(request.rawInput).length === 0
    );
  }

  // parsed.length === 6: [category, normTool, normPaths, normCommand, inputDigest, normCwds]
  if (parsed[4] !== expectedDigest) {
    return false;
  }
  return isSortedUniqueNonEmptyStringArray(parsed[5]) && parsed[5].length > 0;
}

function unwrapPersistedPermissionRequest(
  persisted: PermissionRequest,
): UnwrappedPermissionRequest {
  if (!isPersistedGrantSnapshotEnvelope(persisted.rawInput)) {
    return { request: persisted, frozenGrantKey: null, corruptedEnvelope: false };
  }

  const envelope = persisted.rawInput;
  const { rawInput: _wrapped, ...rest } = persisted;
  const cleanRequest: PermissionRequest = envelope.hasRawInput
    ? ({ ...rest, rawInput: envelope.rawInput } as PermissionRequest)
    : (rest as PermissionRequest);

  if (!isValidFrozenGrantKeyForRequest(envelope, cleanRequest)) {
    return { request: persisted, frozenGrantKey: null, corruptedEnvelope: true };
  }

  return { request: cleanRequest, frozenGrantKey: envelope.grantKey, corruptedEnvelope: false };
}

function defaultRequestIdGenerator(): string {
  return `perm_${crypto.randomBytes(12).toString('hex')}`;
}

function extractAbortReason(signal: AbortSignal): string {
  const reason = signal.reason;
  if (reason instanceof Error && reason.message.trim().length > 0) {
    return reason.message.trim();
  }
  if (typeof reason === 'string' && reason.trim().length > 0) {
    return reason.trim();
  }
  return 'Permission request aborted before resolution.';
}

function invokeListenerSafely(
  listener: PermissionEventListener | undefined,
  event: PermissionBrokerEvent,
): void {
  if (listener === undefined) {
    return;
  }
  try {
    const maybePromise = listener(event);
    if (maybePromise !== undefined && typeof (maybePromise as Promise<void>).catch === 'function') {
      (maybePromise as Promise<void>).catch(() => {});
    }
  } catch {
    // Isolate listener errors so broker state & waiters always stay consistent.
  }
}

/**
 * SQLite-backed runtime permission broker:
 * - Persists pending requests via `PermissionRequestsRepository`
 * - Emits `EventEnvelopeSchema`-valid `permission_requested` and `permission_resolved` events (zero `undefined` keys)
 * - Suspends caller Promises until atomically resolved, aborted, or expired
 * - Supports narrow per-session `allow_session` caching cleared by `clearSession` / `disposeSession`
 * - Guarantees closed-DB-safe settlement of all pending waiters with zero unhandled rejections
 */
export class PermissionBroker {
  private readonly repository: PermissionRequestsRepository;
  private readonly onEvent?: PermissionEventListener;
  private readonly idGenerator: () => string;
  private readonly now: () => string;

  private readonly pending = new Map<string, PendingWaiterEntry>();
  private readonly sessionGrants = new Map<string, Set<string>>();

  constructor(options: PermissionBrokerOptions) {
    this.repository = options.repository;
    if (options.onEvent !== undefined) {
      this.onEvent = options.onEvent;
    }
    this.idGenerator = options.idGenerator ?? defaultRequestIdGenerator;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  pendingCount(): number {
    return this.pending.size;
  }

  hasSessionGrant(sessionId: string, grantKey: string): boolean {
    const grants = this.sessionGrants.get(sessionId);
    return grants !== undefined && grants.has(grantKey);
  }

  /** Read-only: is there an in-memory waiter for `requestId` (works with a closed DB). */
  hasPending(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  /**
   * Targeted rollback of ONE `allow_session` grant. Never touches other keys or sessions.
   * Returns whether a grant was actually removed.
   */
  revokeSessionGrant(sessionId: string, grantKey: string): boolean {
    const grants = this.sessionGrants.get(sessionId);
    if (grants === undefined) {
      return false;
    }
    const removed = grants.delete(grantKey);
    if (grants.size === 0) {
      this.sessionGrants.delete(sessionId);
    }
    return removed;
  }

  get(requestId: string): PermissionRequest | null {
    if (!EntityIdSchema.safeParse(requestId).success) {
      return null;
    }
    const row = this.repository.findById(requestId);
    return row === null ? null : unwrapPersistedPermissionRequest(row).request;
  }

  list(filter?: ListPermissionRequestsFilter): PermissionRequest[] {
    return this.repository.list(filter).map((row) => unwrapPersistedPermissionRequest(row).request);
  }

  private emitEvent(
    event: PermissionBrokerEvent,
    perRequestOnEvent?: PermissionEventListener,
  ): void {
    invokeListenerSafely(this.onEvent, event);
    if (perRequestOnEvent !== undefined && perRequestOnEvent !== this.onEvent) {
      invokeListenerSafely(perRequestOnEvent, event);
    }
  }

  private buildRequestedEvent(request: PermissionRequest): PermissionRequestedEvent {
    const base: Record<string, unknown> = {
      type: 'permission_requested',
      runId: request.runId,
      sessionId: request.sessionId,
      timestamp: request.createdAt,
      requestId: request.id,
      toolName: request.toolName,
      category: request.category,
      description: request.description,
    };
    if (request.targetPaths.length > 0) {
      base['targetPaths'] = [...request.targetPaths];
    }
    if (request.command !== null && request.command.length > 0) {
      base['command'] = request.command;
    }
    return createCanonicalEvent(base as unknown as PermissionRequestedEvent);
  }

  private buildResolvedEvent(params: {
    readonly runId: string;
    readonly sessionId: string;
    readonly requestId: string;
    readonly decision: PermissionDecision;
    readonly reason?: string | null;
    readonly timestamp: string;
  }): PermissionResolvedEvent {
    const base: Record<string, unknown> = {
      type: 'permission_resolved',
      runId: params.runId,
      sessionId: params.sessionId,
      timestamp: params.timestamp,
      requestId: params.requestId,
      decision: params.decision,
    };
    if (typeof params.reason === 'string' && params.reason.trim().length > 0) {
      base['reason'] = params.reason.trim();
    }
    return createCanonicalEvent(base as unknown as PermissionResolvedEvent);
  }

  private addSessionGrant(sessionId: string, grantKey: string): void {
    let grants = this.sessionGrants.get(sessionId);
    if (grants === undefined) {
      grants = new Set<string>();
      this.sessionGrants.set(sessionId, grants);
    }
    grants.add(grantKey);
  }

  /**
   * Requests runtime approval for a tool invocation:
   * - Checks per-session `allow_session` cache first (no DB row if cached).
   * - Checks pre-aborted `signal` BEFORE writing to SQLite (no orphan row).
   * - Persists `pending` row to SQLite, registers waiter BEFORE emitting `permission_requested`,
   *   and suspends until `resolve()`, `expire()`, `expirePendingForRun()`, or `signal` abort.
   */
  requestApproval(input: RequestApprovalInput): Promise<ApprovalOutcome> {
    const safeSessionId = assertSafeSessionId(input.sessionId);
    const validRunId = EntityIdSchema.parse(input.runId);
    const cleanTargetPaths = (input.targetPaths ?? [])
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    const cleanCommand =
      typeof input.command === 'string' && input.command.trim().length > 0
        ? input.command.trim()
        : null;

    const sanitizedRawInput =
      input.rawInput !== undefined ? sanitizePlainJson(input.rawInput) : undefined;

    const grantSnapshot = computeGrantSnapshot({
      toolName: input.toolName,
      category: input.category,
      targetPaths: cleanTargetPaths,
      ...(input.cwdPaths !== undefined ? { cwdPaths: input.cwdPaths } : {}),
      command: cleanCommand,
      ...(sanitizedRawInput !== undefined ? { rawInput: sanitizedRawInput } : {}),
    });

    const hasCustomGrantKey = typeof input.grantKey === 'string' && input.grantKey.trim().length > 0;
    const grantKey = hasCustomGrantKey ? input.grantKey! : grantSnapshot.grantKey;
    const persistedTargetPaths = grantSnapshot.persistedTargetPaths;

    // 1. Check narrow session-scoped allow_session cache.
    if (input.bypassSessionCache !== true && this.hasSessionGrant(safeSessionId, grantKey)) {
      return Promise.resolve({
        requestId: null,
        decision: 'allow_session',
        expired: false,
        fromSessionCache: true,
        reason: 'Matched active session allow_session grant.',
        grantKey,
        grantCreated: false,
      });
    }

    // 2. Check pre-aborted AbortSignal BEFORE writing to SQLite.
    if (input.signal?.aborted) {
      return Promise.resolve({
        requestId: null,
        decision: 'deny',
        expired: true,
        fromSessionCache: false,
        reason: extractAbortReason(input.signal),
      });
    }

    const requestId = EntityIdSchema.parse(input.requestId ?? this.idGenerator());
    const createdAt = this.now();

    const persistedRow = this.repository.create({
      id: requestId,
      runId: validRunId,
      sessionId: safeSessionId,
      processRunId: input.processRunId ?? null,
      workspaceId: input.workspaceId ?? null,
      channelId: input.channelId ?? null,
      subtaskId: input.subtaskId ?? null,
      agentId: input.agentId ?? null,
      adapterId: input.adapterId,
      toolName: input.toolName,
      category: input.category,
      description:
        input.description.trim().length > 0
          ? input.description.trim()
          : `Approve tool "${input.toolName}"`,
      targetPaths: persistedTargetPaths,
      command: cleanCommand,
      rawInput: wrapPersistedRawInput(grantKey, hasCustomGrantKey, sanitizedRawInput),
      status: 'pending',
      createdAt,
    });
    const persisted = unwrapPersistedPermissionRequest(persistedRow).request;

    return new Promise<ApprovalOutcome>((resolvePromise) => {
      let abortListener: (() => void) | undefined;

      const cleanupAbort = (): void => {
        if (input.signal !== undefined && abortListener !== undefined) {
          input.signal.removeEventListener('abort', abortListener);
          abortListener = undefined;
        }
      };

      const entry: PendingWaiterEntry = {
        request: persisted,
        grantKey,
        resolvePromise,
        cleanupAbort,
        ...(input.onEvent !== undefined ? { perRequestOnEvent: input.onEvent } : {}),
      };

      // CRITICAL: Register waiter BEFORE emitting permission_requested so synchronous/re-entrant
      // resolve() calls inside an event listener always find and settle this waiter!
      this.pending.set(requestId, entry);

      if (input.signal !== undefined) {
        abortListener = () => {
          this.expire(requestId, extractAbortReason(input.signal!));
        };
        input.signal.addEventListener('abort', abortListener, { once: true });
      }

      const requestedEvent = this.buildRequestedEvent(persisted);
      this.emitEvent(requestedEvent, input.onEvent);
    });
  }

  /**
   * Atomically resolves a pending permission request with single-winner semantics:
   * - Invalid `requestId` format -> `{ status: 'not_found', outcome: 'not_found', request: null }` (never throws ZodError).
   * - Concurrent/repeated calls -> only the single DB winner receives `'resolved'` and emits `permission_resolved`.
   */
  resolve(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): BrokerResolveResult {
    const validDecision = PermissionDecisionSchema.parse(decision);
    if (!EntityIdSchema.safeParse(requestId).success) {
      return { status: 'not_found', outcome: 'not_found', request: null };
    }

    const resolvedAt = this.now();
    const dbOutcome = this.repository.resolve(requestId, {
      decision: validDecision,
      resolutionReason: reason ?? null,
      resolvedAt,
    });

    if (dbOutcome.outcome === 'not_found') {
      return { status: 'not_found', outcome: 'not_found', request: null };
    }
    if (dbOutcome.outcome === 'already_resolved') {
      return {
        status: 'already_resolved',
        outcome: 'already_resolved',
        request: unwrapPersistedPermissionRequest(dbOutcome.request).request,
      };
    }

    const {
      request: resolvedRequest,
      frozenGrantKey,
      corruptedEnvelope,
    } = unwrapPersistedPermissionRequest(dbOutcome.request);
    const waiter = this.pending.get(requestId);
    if (waiter !== undefined) {
      this.pending.delete(requestId);
      waiter.cleanupAbort();
    }

    let grantCreated = false;
    let resolvedGrantKey: string | undefined;
    if (validDecision === 'allow_session' && (waiter !== undefined || !corruptedEnvelope)) {
      const grantKey =
        waiter?.grantKey ??
        frozenGrantKey ??
        computeSessionGrantKey({
          toolName: resolvedRequest.toolName,
          category: resolvedRequest.category,
          targetPaths: resolvedRequest.targetPaths,
          command: resolvedRequest.command,
          ...(resolvedRequest.rawInput !== undefined ? { rawInput: resolvedRequest.rawInput } : {}),
        });
      grantCreated = !this.hasSessionGrant(resolvedRequest.sessionId, grantKey);
      resolvedGrantKey = grantKey;
      this.addSessionGrant(resolvedRequest.sessionId, grantKey);
    }

    const resolvedEvent = this.buildResolvedEvent({
      runId: resolvedRequest.runId,
      sessionId: resolvedRequest.sessionId,
      requestId: resolvedRequest.id,
      decision: validDecision,
      reason: resolvedRequest.resolutionReason,
      timestamp: resolvedRequest.resolvedAt ?? resolvedAt,
    });
    this.emitEvent(resolvedEvent, waiter?.perRequestOnEvent);

    if (waiter !== undefined) {
      waiter.resolvePromise({
        requestId: resolvedRequest.id,
        decision: validDecision,
        expired: false,
        fromSessionCache: false,
        ...(resolvedRequest.resolutionReason !== null
          ? { reason: resolvedRequest.resolutionReason }
          : {}),
        request: resolvedRequest,
        ...(resolvedGrantKey !== undefined ? { grantKey: resolvedGrantKey, grantCreated } : {}),
      });
    }

    return {
      status: 'resolved',
      outcome: 'resolved',
      request: resolvedRequest,
    };
  }

  /**
   * Atomically expires a single pending permission request (closed-DB safe).
   */
  expire(requestId: string, reason = 'Permission request expired.'): BrokerExpireResult {
    if (!EntityIdSchema.safeParse(requestId).success) {
      return { status: 'not_found', outcome: 'not_found', request: null };
    }

    const resolvedAt = this.now();
    let dbOutcome: ReturnType<PermissionRequestsRepository['expire']> | null = null;
    try {
      dbOutcome = this.repository.expire(requestId, {
        resolutionReason: reason,
        resolvedAt,
      });
    } catch {
      // Closed-DB fallback: still settle in-memory waiter cleanly below.
      dbOutcome = null;
    }

    if (dbOutcome !== null && dbOutcome.outcome === 'already_resolved') {
      const existingRequest = unwrapPersistedPermissionRequest(dbOutcome.request).request;
      const staleWaiter = this.pending.get(requestId);
      if (staleWaiter !== undefined) {
        this.pending.delete(requestId);
        staleWaiter.cleanupAbort();
        staleWaiter.resolvePromise({
          requestId,
          decision: existingRequest.decision ?? 'deny',
          expired: existingRequest.status === 'expired',
          fromSessionCache: false,
          ...(existingRequest.resolutionReason !== null
            ? { reason: existingRequest.resolutionReason }
            : {}),
          request: existingRequest,
        });
      }
      return {
        status: 'already_resolved',
        outcome: 'already_resolved',
        request: existingRequest,
      };
    }

    const waiter = this.pending.get(requestId);
    if (dbOutcome !== null && dbOutcome.outcome === 'not_found' && waiter === undefined) {
      return { status: 'not_found', outcome: 'not_found', request: null };
    }

    if (waiter !== undefined) {
      this.pending.delete(requestId);
      waiter.cleanupAbort();
    }

    const targetReq =
      dbOutcome?.outcome === 'expired'
        ? unwrapPersistedPermissionRequest(dbOutcome.request).request
        : waiter?.request ?? null;
    if (targetReq !== null) {
      const resolvedEvent = this.buildResolvedEvent({
        runId: targetReq.runId,
        sessionId: targetReq.sessionId,
        requestId: targetReq.id,
        decision: 'deny',
        reason,
        timestamp: targetReq.resolvedAt ?? resolvedAt,
      });
      this.emitEvent(resolvedEvent, waiter?.perRequestOnEvent);
    }

    if (waiter !== undefined) {
      waiter.resolvePromise({
        requestId,
        decision: 'deny',
        expired: true,
        fromSessionCache: false,
        reason,
        ...(targetReq !== null ? { request: targetReq } : {}),
      });
    }

    return {
      status: 'expired',
      outcome: 'expired',
      request: targetReq,
    };
  }

  /**
   * Expires all pending requests for `runId` in SQLite (closed-DB safe) and settles every
   * matching in-memory waiter so no Promise ever hangs on run teardown or DB shutdown.
   */
  expirePendingForRun(
    runId: string,
    reason = 'Run terminated before permission was resolved.',
  ): number {
    if (!EntityIdSchema.safeParse(runId).success) {
      return 0;
    }

    const resolvedAt = this.now();
    let dbExpiredCount = 0;
    try {
      dbExpiredCount = this.repository.expirePendingForRun(runId, {
        resolutionReason: reason,
        resolvedAt,
      });
    } catch {
      // Closed-DB safe: still drain in-memory waiters below.
    }

    let inMemoryExpired = 0;
    for (const [reqId, waiter] of [...this.pending.entries()]) {
      if (waiter.request.runId !== runId) {
        continue;
      }
      this.pending.delete(reqId);
      waiter.cleanupAbort();
      inMemoryExpired += 1;

      const resolvedEvent = this.buildResolvedEvent({
        runId: waiter.request.runId,
        sessionId: waiter.request.sessionId,
        requestId: waiter.request.id,
        decision: 'deny',
        reason,
        timestamp: resolvedAt,
      });
      this.emitEvent(resolvedEvent, waiter.perRequestOnEvent);

      waiter.resolvePromise({
        requestId: waiter.request.id,
        decision: 'deny',
        expired: true,
        fromSessionCache: false,
        reason,
      });
    }

    return Math.max(dbExpiredCount, inMemoryExpired);
  }

  /**
   * Expires all currently pending requests across all runs/sessions (closed-DB safe).
   */
  expireAllPending(reason = 'Daemon shutting down; expiring pending permission requests.'): number {
    const resolvedAt = this.now();
    const runIds = new Set<string>();
    for (const waiter of this.pending.values()) {
      runIds.add(waiter.request.runId);
    }

    let dbTotal = 0;
    try {
      const dbPending = this.repository.list({ status: 'pending' });
      for (const req of dbPending) {
        runIds.add(req.runId);
      }
      for (const runId of runIds) {
        dbTotal += this.repository.expirePendingForRun(runId, {
          resolutionReason: reason,
          resolvedAt,
        });
      }
    } catch {
      // Closed-DB safe.
    }

    let inMemoryTotal = 0;
    for (const [reqId, waiter] of [...this.pending.entries()]) {
      this.pending.delete(reqId);
      waiter.cleanupAbort();
      inMemoryTotal += 1;

      const resolvedEvent = this.buildResolvedEvent({
        runId: waiter.request.runId,
        sessionId: waiter.request.sessionId,
        requestId: waiter.request.id,
        decision: 'deny',
        reason,
        timestamp: resolvedAt,
      });
      this.emitEvent(resolvedEvent, waiter.perRequestOnEvent);

      waiter.resolvePromise({
        requestId: waiter.request.id,
        decision: 'deny',
        expired: true,
        fromSessionCache: false,
        reason,
      });
    }

    return Math.max(dbTotal, inMemoryTotal);
  }

  /**
   * Clears cached `allow_session` grants for a session without touching other sessions.
   */
  clearSession(sessionId: string): void {
    this.sessionGrants.delete(sessionId);
  }

  /**
   * Clears cached `allow_session` grants AND expires all pending requests for `sessionId`.
   */
  disposeSession(
    sessionId: string,
    reason = 'Session disposed before permission was resolved.',
  ): number {
    this.sessionGrants.delete(sessionId);

    let expiredCount = 0;
    const targetIds = new Set<string>();
    for (const [reqId, waiter] of this.pending.entries()) {
      if (waiter.request.sessionId === sessionId) {
        targetIds.add(reqId);
      }
    }
    try {
      const dbPending = this.repository.list({ status: 'pending', sessionId });
      for (const req of dbPending) {
        targetIds.add(req.id);
      }
    } catch {
      // Closed-DB safe.
    }

    for (const reqId of targetIds) {
      const res = this.expire(reqId, reason);
      if (res.status === 'expired') {
        expiredCount += 1;
      }
    }

    return expiredCount;
  }

  /**
   * Disposes all session caches and settles all pending waiters cleanly on daemon shutdown.
   */
  disposeAll(reason = 'PermissionBroker disposed.'): number {
    this.sessionGrants.clear();
    return this.expireAllPending(reason);
  }
}
