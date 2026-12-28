import fs from 'node:fs';
import path from 'node:path';

/** Wire constants shared by the production hook, the self-test and the daemon's RPC client. */
export const PI_PERMISSION_TITLE = 'agent-delegate:permission:v1';
export const PI_READY_MESSAGE = 'agent-delegate:ready:v1';
export const PI_ENVELOPE_MAX_BYTES = 16 * 1024;
export const PI_RPC_PROTOCOL_VERSION = 1;

/**
 * The ONLY commands the daemon ever writes to Pi (besides `extension_ui_response`). Anything else
 * (notably RPC `bash`, which bypasses `tool_call`) is rejected synchronously before it can be written.
 */
export const PI_RPC_ALLOWED_COMMANDS = ['get_state', 'prompt', 'clear_queue', 'abort'] as const;
type PiRpcCommandType = (typeof PI_RPC_ALLOWED_COMMANDS)[number];

export function isAllowedPiRpcCommand(type: string): type is PiRpcCommandType {
  return (PI_RPC_ALLOWED_COMMANDS as readonly string[]).includes(type);
}

const DIALOG_METHODS: ReadonlySet<string> = new Set(['select', 'confirm', 'input', 'editor']);

type PiPermissionClassification =
  /** Valid, version-1 envelope from our own hook. */
  | {
      readonly kind: 'ok';
      readonly uiId: string;
      readonly toolCallId: string;
      readonly toolName: string;
    }
  /** A dialog that is not ours (other title/method): answer `cancelled:true` once. */
  | { readonly kind: 'foreign'; readonly uiId: string }
  /** Fire-and-forget request (notify/setStatus/...): never answered. */
  | { readonly kind: 'notify'; readonly message: string | null }
  /** Our dialog but unusable (unknown version, empty id, ...): cancel once, no broker row. */
  | { readonly kind: 'reject'; readonly uiId: string; readonly reason: string }
  /** Our dialog and corrupt/oversized: protocol error. `uiId` is null when unrecoverable. */
  | { readonly kind: 'fatal'; readonly uiId: string | null; readonly reason: string };

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/** Pure classification of an `extension_ui_request` record (R1/R3 of the contract revision). */
export function classifyUiRequest(req: Record<string, unknown>): PiPermissionClassification {
  const method = typeof req['method'] === 'string' ? req['method'] : '';
  const rawId = req['id'];
  const uiId = typeof rawId === 'string' && rawId.length > 0 ? rawId : null;
  const title = req['title'];
  const isOurs = title === PI_PERMISSION_TITLE && method === 'confirm';

  if (!DIALOG_METHODS.has(method)) {
    return { kind: 'notify', message: typeof req['message'] === 'string' ? req['message'] : null };
  }
  if (uiId === null) {
    // A dialog we cannot even answer: the agent would wait forever.
    return { kind: 'fatal', uiId: null, reason: 'UI dialog request without a usable id' };
  }
  if (!isOurs) {
    return { kind: 'foreign', uiId };
  }
  const message = req['message'];
  if (typeof message !== 'string') {
    return { kind: 'fatal', uiId, reason: 'permission envelope message is not a string' };
  }
  if (Buffer.byteLength(message, 'utf8') > PI_ENVELOPE_MAX_BYTES) {
    return { kind: 'fatal', uiId, reason: 'permission envelope exceeds 16 KiB' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return { kind: 'fatal', uiId, reason: 'permission envelope is not valid JSON' };
  }
  const env = asRecord(parsed);
  if (env === null) {
    return { kind: 'fatal', uiId, reason: 'permission envelope is not a JSON object' };
  }
  if (env['v'] !== 1) {
    return { kind: 'reject', uiId, reason: 'unsupported permission envelope version' };
  }
  const toolCallId = env['toolCallId'];
  const toolName = env['toolName'];
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) {
    return { kind: 'reject', uiId, reason: 'empty or missing toolCallId' };
  }
  if (typeof toolName !== 'string' || toolName.length === 0) {
    return { kind: 'reject', uiId, reason: 'empty or missing toolName' };
  }
  return { kind: 'ok', uiId, toolCallId, toolName };
}

function normalizeForPlatform(p: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return path.win32.resolve(p).replace(/\//g, '\\').toLowerCase();
  }
  return path.posix.resolve(p);
}

/**
 * R5: compares `get_state.sessionFile` with the planned session path. Both sides are
 * `path.resolve`d; on win32 separators and drive-letter case are normalized. When both exist on
 * this platform's disk, their `realpath` is compared as well (either match is accepted).
 */
export function samePiSessionPath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  if (normalizeForPlatform(a, platform) === normalizeForPlatform(b, platform)) {
    return true;
  }
  if (platform === process.platform) {
    try {
      const ra = fs.realpathSync.native(path.resolve(a));
      const rb = fs.realpathSync.native(path.resolve(b));
      return normalizeForPlatform(ra, platform) === normalizeForPlatform(rb, platform);
    } catch {
      return false;
    }
  }
  return false;
}

/** Canonical serialization key for per-session serialization (R4). */
export function canonicalPiSessionKey(
  sessionPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  let resolved = path.resolve(sessionPath);
  try {
    // The directory usually exists even when session.jsonl does not yet.
    const dir = fs.realpathSync.native(path.dirname(resolved));
    resolved = path.join(dir, path.basename(resolved));
  } catch {
    // keep resolved
  }
  return normalizeForPlatform(resolved, platform);
}
