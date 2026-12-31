import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  EXECUTOR_MCP_TOOL_NAMES,
  type McpSessionRole,
  PLANNER_MCP_TOOL_NAMES,
  READONLY_MCP_TOOL_NAMES,
  type ToolCategory,
} from '@agent-delegate/contracts';
import type { ExtractedToolTargets } from '../../../domain/tools/tool-categorizer.js';
import { canonicalizeCwdPathForGrant } from './permission-grant-key.js';

/**
 * Constant-time string equality hiding length differences via SHA-256 + `crypto.timingSafeEqual`.
 */
export function constantTimeEqualStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  const hashMatch = crypto.timingSafeEqual(hashA, hashB);
  return hashMatch && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

const PLANNER_TOOL_NAME_SET = new Set<string>(PLANNER_MCP_TOOL_NAMES);
const EXECUTOR_TOOL_NAME_SET = new Set<string>(EXECUTOR_MCP_TOOL_NAMES);
const READONLY_TOOL_NAME_SET = new Set<string>(READONLY_MCP_TOOL_NAMES);

export function isReadonlyFileToolEligible(
  trustContext:
    | {
        readonly readOnly?: boolean;
        readonly workspaceBound?: boolean;
        readonly disableAllTools?: boolean;
        readonly cwd?: string;
      }
    | undefined,
): boolean {
  return (
    trustContext?.readOnly === true &&
    trustContext.workspaceBound !== false &&
    trustContext.disableAllTools !== true &&
    typeof trustContext.cwd === 'string' &&
    trustContext.cwd.trim().length > 0
  );
}

function getRestrictedToolForRole(
  frame: unknown,
  role: McpSessionRole,
  subtaskId: string | null,
  allowReadonlyFileTools: boolean,
): { readonly name: string; readonly allowedRole: 'planner' | 'executor' | 'read-only' } | null {
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) {
    return null;
  }
  const rec = frame as Record<string, unknown>;
  if (rec['method'] !== 'tools/call') {
    return null;
  }
  const params = rec['params'];
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return null;
  }
  const toolName = (params as Record<string, unknown>)['name'];
  if (typeof toolName !== 'string') {
    return null;
  }
  if (role !== 'planner' && PLANNER_TOOL_NAME_SET.has(toolName)) {
    return { name: toolName, allowedRole: 'planner' };
  }
  if ((role !== 'executor' || subtaskId === null) && EXECUTOR_TOOL_NAME_SET.has(toolName)) {
    return { name: toolName, allowedRole: 'executor' };
  }
  if (!allowReadonlyFileTools && READONLY_TOOL_NAME_SET.has(toolName)) {
    return { name: toolName, allowedRole: 'read-only' };
  }
  return null;
}

export function evaluateRestrictedPlannerToolGuard(
  body: unknown,
  role: McpSessionRole = 'executor',
  subtaskId: string | null = null,
  allowReadonlyFileTools = false,
): { readonly blocked: false } | { readonly blocked: true; readonly responsePayload: unknown } {
  if (Array.isArray(body)) {
    let firstRestricted: { readonly name: string; readonly allowedRole: string } | null = null;
    for (const item of body) {
      const restricted = getRestrictedToolForRole(item, role, subtaskId, allowReadonlyFileTools);
      if (restricted !== null) {
        firstRestricted = restricted;
        break;
      }
    }
    if (firstRestricted === null) {
      return { blocked: false };
    }

    const batchResponses: unknown[] = [];
    for (const item of body) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        continue;
      }
      const itemRec = item as Record<string, unknown>;
      const id = 'id' in itemRec ? itemRec['id'] : undefined;
      if (id === undefined) {
        continue;
      }
      const restricted = getRestrictedToolForRole(item, role, subtaskId, allowReadonlyFileTools);
      const message =
        restricted !== null
          ? `Method not found: tool "${restricted.name}" is restricted to ${restricted.allowedRole} MCP sessions.`
          : `Method not found: batch contains restricted ${firstRestricted.allowedRole} tool "${firstRestricted.name}".`;
      batchResponses.push({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message },
      });
    }
    return {
      blocked: true,
      responsePayload:
        batchResponses.length > 0
          ? batchResponses
          : {
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32601,
                message: `Method not found: tool "${firstRestricted.name}" is restricted to ${firstRestricted.allowedRole} MCP sessions.`,
              },
            },
    };
  }

  const restricted = getRestrictedToolForRole(body, role, subtaskId, allowReadonlyFileTools);
  if (restricted === null) {
    return { blocked: false };
  }
  const rec = body as Record<string, unknown>;
  const id = 'id' in rec && rec['id'] !== undefined ? rec['id'] : null;
  return {
    blocked: true,
    responsePayload: {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: tool "${restricted.name}" is restricted to ${restricted.allowedRole} MCP sessions.`,
      },
    },
  };
}

export class NodeJsonBodyError extends Error {
  readonly status: 400 | 413;
  readonly rpcCode: number;

  constructor(status: 400 | 413, rpcCode: number, message: string) {
    super(message);
    this.status = status;
    this.rpcCode = rpcCode;
  }
}

export async function readNodeJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new NodeJsonBodyError(
        413,
        -32000,
        'Payload Too Large: request body exceeds maxRequestBodySize.',
      );
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const rawChunk of req) {
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), 'utf8');
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new NodeJsonBodyError(
        413,
        -32000,
        'Payload Too Large: request body exceeds maxRequestBodySize.',
      );
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new NodeJsonBodyError(
      400,
      -32700,
      'Bad Request: failed to process MCP JSON-RPC request.',
    );
  }
}

export function resolveApprovalTargetPaths(
  category: ToolCategory,
  extracted: ExtractedToolTargets,
  sessionCwd: string | undefined,
): string[] {
  if (category === 'mcp' || category === 'other') {
    return [...extracted.targetPaths];
  }
  if (extracted.targetPaths.length === 0) {
    return [];
  }

  const normalizedSessionCwd =
    typeof sessionCwd === 'string' &&
    sessionCwd.trim().length > 0 &&
    !sessionCwd.trim().startsWith('~')
      ? canonicalizeCwdPathForGrant(
          path.isAbsolute(sessionCwd.trim()) ? sessionCwd.trim() : path.resolve(sessionCwd.trim()),
        )
      : undefined;

  const resolvedBases: string[] = [];
  for (const rawCwd of extracted.cwdPaths) {
    const trimmedCwd = rawCwd.trim();
    if (trimmedCwd.length === 0) {
      continue;
    }
    if (trimmedCwd.startsWith('~')) {
      resolvedBases.push(trimmedCwd);
    } else if (path.isAbsolute(trimmedCwd)) {
      resolvedBases.push(canonicalizeCwdPathForGrant(trimmedCwd));
    } else if (normalizedSessionCwd !== undefined) {
      resolvedBases.push(canonicalizeCwdPathForGrant(trimmedCwd, normalizedSessionCwd));
    } else {
      resolvedBases.push(trimmedCwd);
    }
  }
  if (resolvedBases.length === 0 && normalizedSessionCwd !== undefined) {
    resolvedBases.push(normalizedSessionCwd);
  }

  const out = new Set<string>();
  for (const rawTp of extracted.targetPaths) {
    const trimmedTp = rawTp.trim();
    if (trimmedTp.length === 0) {
      continue;
    }

    if (trimmedTp.startsWith('~')) {
      out.add(trimmedTp);
      continue;
    }

    if (path.isAbsolute(trimmedTp)) {
      out.add(canonicalizeCwdPathForGrant(trimmedTp));
      continue;
    }

    if (resolvedBases.length === 0) {
      out.add(trimmedTp);
      continue;
    }

    for (const base of resolvedBases) {
      if (base.startsWith('~') || !path.isAbsolute(base)) {
        out.add(`${base.replace(/\/+$/, '')}/${trimmedTp}`);
      } else {
        out.add(canonicalizeCwdPathForGrant(trimmedTp, base));
      }
    }
  }
  return [...out];
}

export function buildApprovalDescription(
  toolName: string,
  extracted: { readonly targetPaths: readonly string[]; readonly command?: string },
): string {
  if (extracted.command !== undefined && extracted.command.length > 0) {
    return `Execute ${toolName}: ${extracted.command}`;
  }
  if (extracted.targetPaths.length > 0) {
    return `Invoke ${toolName} on ${extracted.targetPaths.join(', ')}`;
  }
  return `Invoke tool ${toolName}`;
}

function buildJsonRpcErrorBody(code: number, message: string): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  });
}

export function writeNodeJsonError(
  res: ServerResponse,
  status: number,
  rpcCode: number,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.headersSent) {
    return;
  }
  const body = buildJsonRpcErrorBody(rpcCode, message);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

export function createWebJsonError(
  status: number,
  rpcCode: number,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  return new Response(buildJsonRpcErrorBody(rpcCode, message), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(extraHeaders ?? {}),
    },
  });
}
