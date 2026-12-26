import type { OutgoingHttpHeader, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { PLANNER_MCP_TOOLS } from '@agent-delegate/contracts';

const ANTIGRAVITY_MAX_MCP_TOOL_BYTES = 980;
const ANTIGRAVITY_STRIPPED_SCHEMA_KEYS = new Set([
  '$schema',
  'minLength',
  'maxLength',
  'pattern',
  'default',
  'minItems',
  'maxItems',
  'additionalProperties',
]);

function compactJsonSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(compactJsonSchemaNode);
  }
  if (typeof node !== 'object' || node === null) {
    return node;
  }
  const rec = node as Record<string, unknown>;
  if (Array.isArray(rec['anyOf'])) {
    const nonNull = rec['anyOf'].filter(
      (item) =>
        !(
          typeof item === 'object' &&
          item !== null &&
          (item as Record<string, unknown>)['type'] === 'null'
        ),
    );
    if (nonNull.length === 1) {
      return compactJsonSchemaNode(nonNull[0]);
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (ANTIGRAVITY_STRIPPED_SCHEMA_KEYS.has(k)) {
      continue;
    }
    out[k] = compactJsonSchemaNode(v);
  }
  return out;
}

function collapseNestedObjectSchemas(node: unknown): unknown {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    return node;
  }
  const rec = node as Record<string, unknown>;
  const props = rec['properties'];
  if (typeof props !== 'object' || props === null || Array.isArray(props)) {
    return node;
  }
  const newProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props as Record<string, unknown>)) {
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      const propRec = v as Record<string, unknown>;
      if (
        propRec['type'] === 'array' &&
        typeof propRec['items'] === 'object' &&
        propRec['items'] !== null &&
        !Array.isArray(propRec['items']) &&
        (propRec['items'] as Record<string, unknown>)['type'] === 'object'
      ) {
        newProps[k] = { type: 'array', items: { type: 'object' } };
        continue;
      }
      if (propRec['type'] === 'object' && typeof propRec['properties'] === 'object') {
        newProps[k] = { type: 'object' };
        continue;
      }
    }
    newProps[k] = v;
  }
  return { ...rec, properties: newProps };
}

/**
 * Antigravity CLI (`agy` v1.5.22) silently drops dynamic ACP MCP tools whose serialized
 * `{ name, description, parameters }` schema exceeds 1024 bytes. Compact `tools/list` wire
 * schemas strictly for `antigravity` sessions while keeping full Zod server-side validation
 * on `tools/call` untouched.
 */
export function compactMcpToolsListForAntigravity(payload: unknown): unknown {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return payload;
  }
  const rec = payload as Record<string, unknown>;
  const result = rec['result'];
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return payload;
  }
  const resultRec = result as Record<string, unknown>;
  const tools = resultRec['tools'];
  if (!Array.isArray(tools)) {
    return payload;
  }
  const compactedTools = tools.map((rawTool) => {
    if (typeof rawTool !== 'object' || rawTool === null || Array.isArray(rawTool)) {
      return rawTool;
    }
    const tool = rawTool as Record<string, unknown>;
    const name = typeof tool['name'] === 'string' ? tool['name'] : '';
    let description = typeof tool['description'] === 'string' ? tool['description'] : '';
    let inputSchema = compactJsonSchemaNode(tool['inputSchema']);
    const measure = (desc: string, params: unknown): number =>
      Buffer.byteLength(JSON.stringify({ name, description: desc, parameters: params }), 'utf8');

    if (measure(description, inputSchema) > ANTIGRAVITY_MAX_MCP_TOOL_BYTES) {
      if (name === PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG) {
        description =
          'Mutate active DAG. add:[{id,title,prompt,assigneeRosterId?,ephemeralSpec?,allowPaths?,dependsOn?,verifyCommand?,optional?}], update:[{id,...fields}], cancel:[id].';
      }
      inputSchema = collapseNestedObjectSchemas(inputSchema);
    }

    const nextTool: Record<string, unknown> = {
      ...tool,
      description,
      inputSchema,
    };
    delete nextTool['outputSchema'];
    delete nextTool['title'];
    return nextTool;
  });
  return {
    ...rec,
    result: {
      ...resultRec,
      tools: compactedTools,
    },
  };
}

export function isJsonRpcToolsListRequest(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) {
    return false;
  }
  if (Array.isArray(body)) {
    return body.some(isJsonRpcToolsListRequest);
  }
  return (body as Record<string, unknown>)['method'] === 'tools/list';
}

export function createAntigravityToolsListRewriteResponse(target: ServerResponse): {
  readonly proxy: ServerResponse;
  readonly flush: () => void;
} {
  let capturedStatus = 200;
  let capturedHeaders: OutgoingHttpHeaders = {};
  const chunks: Buffer[] = [];
  let flushed = false;
  let headersIntercepted = false;

  const normalizeHeaderMap = (
    raw: OutgoingHttpHeaders | OutgoingHttpHeader[] | undefined,
  ): OutgoingHttpHeaders => {
    const out: OutgoingHttpHeaders = {};
    if (Array.isArray(raw)) {
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const val = raw[i + 1];
        if (val !== undefined) {
          out[String(raw[i]).toLowerCase()] = val;
        }
      }
    } else if (raw !== undefined) {
      for (const [k, v] of Object.entries(raw)) {
        if (v !== undefined) {
          out[k.toLowerCase()] = v;
        }
      }
    }
    return out;
  };

  const toBuffer = (chunk: unknown, encoding?: BufferEncoding): Buffer => {
    if (Buffer.isBuffer(chunk)) {
      return chunk;
    }
    if (chunk instanceof Uint8Array) {
      return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    return Buffer.from(String(chunk), encoding ?? 'utf8');
  };

  const flush = (): void => {
    if (flushed || target.writableEnded) {
      return;
    }
    flushed = true;
    const rawBuf = Buffer.concat(chunks);
    const contentType = String(capturedHeaders['content-type'] ?? '');
    let outBuf = rawBuf;
    if (
      capturedStatus === 200 &&
      contentType.toLowerCase().includes('application/json') &&
      rawBuf.length > 0
    ) {
      try {
        const parsed: unknown = JSON.parse(rawBuf.toString('utf8'));
        const rewritten = Array.isArray(parsed)
          ? parsed.map(compactMcpToolsListForAntigravity)
          : compactMcpToolsListForAntigravity(parsed);
        outBuf = Buffer.from(JSON.stringify(rewritten), 'utf8');
      } catch {
        outBuf = rawBuf;
      }
    }
    const finalHeaders: OutgoingHttpHeaders = {
      ...capturedHeaders,
      'content-length': outBuf.byteLength,
    };
    if (!target.headersSent) {
      target.writeHead(capturedStatus, finalHeaders);
    }
    target.end(outBuf);
  };

  const proxy = new Proxy(target, {
    get(orig, prop) {
      if (prop === 'writeHead') {
        return (
          statusCode: number,
          statusMessageOrHeaders?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
          maybeHeaders?: OutgoingHttpHeaders | OutgoingHttpHeader[],
        ) => {
          headersIntercepted = true;
          capturedStatus = statusCode;
          const headersArg =
            typeof statusMessageOrHeaders === 'string' ? maybeHeaders : statusMessageOrHeaders;
          capturedHeaders = { ...capturedHeaders, ...normalizeHeaderMap(headersArg) };
          return proxy;
        };
      }
      if (prop === 'setHeader') {
        return (name: string, value: string | number | readonly string[]) => {
          capturedHeaders[name.toLowerCase()] =
            typeof value === 'string' || typeof value === 'number' ? value : [...value];
          return proxy;
        };
      }
      if (prop === 'write') {
        return (chunk: unknown, encodingOrCb?: unknown, cb?: unknown) => {
          const enc =
            typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : undefined;
          chunks.push(toBuffer(chunk, enc));
          const done =
            typeof encodingOrCb === 'function'
              ? encodingOrCb
              : typeof cb === 'function'
                ? cb
                : undefined;
          if (done !== undefined) {
            (done as () => void)();
          }
          return true;
        };
      }
      if (prop === 'end') {
        return (chunk?: unknown, encodingOrCb?: unknown, cb?: unknown) => {
          if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
            const enc =
              typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : undefined;
            chunks.push(toBuffer(chunk, enc));
          }
          if (!headersIntercepted) {
            capturedStatus = orig.statusCode || 200;
          }
          flush();
          const done =
            typeof chunk === 'function'
              ? chunk
              : typeof encodingOrCb === 'function'
                ? encodingOrCb
                : typeof cb === 'function'
                  ? cb
                  : undefined;
          if (done !== undefined) {
            (done as () => void)();
          }
          return proxy;
        };
      }
      const val = Reflect.get(orig, prop, orig);
      return typeof val === 'function' ? val.bind(orig) : val;
    },
  });

  return { proxy, flush };
}
