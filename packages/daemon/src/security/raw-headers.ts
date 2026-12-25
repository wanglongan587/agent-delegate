import type { IncomingHttpHeaders } from 'node:http';

export interface HeaderCarrier {
  readonly headers: IncomingHttpHeaders;
  readonly rawHeaders?: readonly string[];
}

/**
 * Extracts ALL occurrences of `headerNameLower` from `req.rawHeaders` when present.
 * Critical on Node.js 22 where `req.headers.host` and `req.headers.authorization` silently drop
 * duplicate headers instead of preserving them.
 */
export function extractAllHeaderValues(req: HeaderCarrier, headerNameLower: string): string[] {
  const target = headerNameLower.toLowerCase();
  if (Array.isArray(req.rawHeaders)) {
    const values: string[] = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]!.toLowerCase() === target) {
        values.push(req.rawHeaders[i + 1]!);
      }
    }
    return values;
  }

  const raw = req.headers[target];
  if (raw === undefined) {
    return [];
  }
  if (Array.isArray(raw)) {
    return [...raw];
  }
  return [raw];
}
