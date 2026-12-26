import type {
  DaemonHttpMethod,
  DaemonRouteAuthMode,
  DaemonRouteDefinition,
  DaemonRouteHandler,
} from './types.js';

interface CompiledSegment {
  readonly kind: 'static' | 'param' | 'wildcard';
  readonly literal: string;
  readonly paramName: string;
}

interface CompiledRoute {
  readonly method: DaemonHttpMethod;
  readonly path: string;
  readonly canonicalKey: string;
  readonly segments: readonly CompiledSegment[];
  readonly isWildcard: boolean;
  readonly excludePrefixes: readonly string[];
  readonly auth: DaemonRouteAuthMode;
  readonly handler: DaemonRouteHandler;
}

export type RouteMatchResult =
  | {
      readonly kind: 'matched';
      readonly route: {
        readonly method: DaemonHttpMethod;
        readonly path: string;
        readonly auth: DaemonRouteAuthMode;
        readonly handler: DaemonRouteHandler;
      };
      readonly params: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'method_not_allowed';
      readonly authMode: DaemonRouteAuthMode;
      readonly allowedMethods: readonly DaemonHttpMethod[];
    }
  | {
      readonly kind: 'not_found';
    };

const PARAM_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

function compilePathPattern(pattern: string): {
  segments: CompiledSegment[];
  canonicalKey: string;
  isWildcard: boolean;
} {
  if (typeof pattern !== 'string' || !pattern.startsWith('/')) {
    throw new Error(`Route path must start with '/': ${JSON.stringify(pattern)}`);
  }
  if (pattern.length > 1 && pattern.endsWith('/')) {
    throw new Error(`Route path must not have a trailing slash: ${JSON.stringify(pattern)}`);
  }
  if (pattern.includes('?') || pattern.includes('#') || /\s/.test(pattern)) {
    throw new Error(`Route path contains invalid characters: ${JSON.stringify(pattern)}`);
  }

  if (pattern === '/') {
    return { segments: [], canonicalKey: '/', isWildcard: false };
  }

  const rawSegments = pattern.slice(1).split('/');
  const seenParams = new Set<string>();
  const segments: CompiledSegment[] = [];
  const canonicalParts: string[] = [];
  let isWildcard = false;

  for (let idx = 0; idx < rawSegments.length; idx += 1) {
    const part = rawSegments[idx]!;
    if (part.length === 0) {
      throw new Error(`Route path contains empty segment: ${JSON.stringify(pattern)}`);
    }
    if (part === '*') {
      if (idx !== rawSegments.length - 1) {
        throw new Error(
          `Wildcard "*" is only allowed as a single trailing segment: ${JSON.stringify(pattern)}`,
        );
      }
      isWildcard = true;
      segments.push({ kind: 'wildcard', literal: '*', paramName: '' });
      canonicalParts.push('*');
    } else if (part.includes('*')) {
      throw new Error(`Invalid wildcard segment in ${JSON.stringify(pattern)}: ${part}`);
    } else if (part.startsWith(':')) {
      const paramName = part.slice(1);
      if (!PARAM_NAME_REGEX.test(paramName)) {
        throw new Error(`Invalid route parameter name in ${JSON.stringify(pattern)}: ${part}`);
      }
      if (seenParams.has(paramName)) {
        throw new Error(`Duplicate route parameter ":${paramName}" in ${JSON.stringify(pattern)}`);
      }
      seenParams.add(paramName);
      segments.push({ kind: 'param', literal: '', paramName });
      canonicalParts.push(':');
    } else {
      segments.push({ kind: 'static', literal: part, paramName: '' });
      canonicalParts.push(part);
    }
  }

  return {
    segments,
    canonicalKey: `/${canonicalParts.join('/')}`,
    isWildcard,
  };
}

function normalizeExcludePrefixes(prefixes: readonly string[] | undefined): readonly string[] {
  if (!prefixes || prefixes.length === 0) {
    return [];
  }
  const normalized: string[] = [];
  for (const raw of prefixes) {
    if (typeof raw !== 'string' || !raw.startsWith('/')) {
      throw new Error(`excludePrefixes entries must start with '/': ${JSON.stringify(raw)}`);
    }
    const clean = raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw;
    normalized.push(clean);
  }
  return normalized;
}

function isExcludedByPrefix(pathname: string, excludePrefixes: readonly string[]): boolean {
  for (const prefix of excludePrefixes) {
    if (prefix === '/') {
      return true;
    }
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function splitRequestPathname(pathname: string): string[] | null {
  if (pathname === '/') {
    return [];
  }
  if (!pathname.startsWith('/')) {
    return null;
  }
  return pathname.slice(1).split('/');
}

function matchSegments(
  routeSegments: readonly CompiledSegment[],
  isWildcard: boolean,
  pathSegments: readonly string[],
): Record<string, string> | null {
  if (isWildcard) {
    if (pathSegments.length < routeSegments.length) {
      return null;
    }
  } else if (routeSegments.length !== pathSegments.length) {
    return null;
  }

  const params: Record<string, string> = {};
  const checkCount = isWildcard ? routeSegments.length - 1 : routeSegments.length;
  for (let i = 0; i < checkCount; i += 1) {
    const expected = routeSegments[i]!;
    const actual = pathSegments[i]!;
    if (expected.kind === 'param') {
      if (actual.length === 0) {
        return null;
      }
      let decoded: string;
      try {
        decoded = decodeURIComponent(actual);
      } catch {
        return null;
      }
      if (decoded.length === 0) {
        return null;
      }
      params[expected.paramName] = decoded;
    } else if (actual !== expected.literal) {
      return null;
    }
  }

  return params;
}

function countStaticSegments(segments: readonly CompiledSegment[]): number {
  let count = 0;
  for (const seg of segments) {
    if (seg.kind === 'static') {
      count += 1;
    }
  }
  return count;
}

function compareCompiledRoutes(a: CompiledRoute, b: CompiledRoute): number {
  if (a.isWildcard !== b.isWildcard) {
    return a.isWildcard ? 1 : -1;
  }
  const staticDiff = countStaticSegments(b.segments) - countStaticSegments(a.segments);
  if (staticDiff !== 0) {
    return staticDiff;
  }
  if (a.isWildcard && b.isWildcard) {
    return b.segments.length - a.segments.length;
  }
  return 0;
}

/**
 * Deterministic HTTP router supporting static paths, `:param` segments, automatic `405 Allow`
 * method tracking, duplicate `(method, path)` guards, and strict single-`authMode`-per-path
 * enforcement so authentication mode is never ambiguous.
 */
export class DaemonRouter {
  private readonly routes: CompiledRoute[] = [];
  private readonly authModeByCanonicalKey = new Map<string, DaemonRouteAuthMode>();

  register(definition: DaemonRouteDefinition): void {
    const methods = Array.isArray(definition.method) ? definition.method : [definition.method];
    if (methods.length === 0) {
      throw new Error(`Route ${definition.path} must declare at least one HTTP method.`);
    }

    const { segments, canonicalKey, isWildcard } = compilePathPattern(definition.path);
    const excludePrefixes = normalizeExcludePrefixes(definition.excludePrefixes);

    const existingAuth = this.authModeByCanonicalKey.get(canonicalKey);
    if (existingAuth !== undefined && existingAuth !== definition.auth) {
      throw new Error(
        `Conflicting auth modes on route "${definition.path}": existing="${existingAuth}", attempted="${definition.auth}".`,
      );
    }

    for (const rawMethod of methods) {
      const method = rawMethod.toUpperCase() as DaemonHttpMethod;
      const duplicate = this.routes.some(
        (existing) => existing.canonicalKey === canonicalKey && existing.method === method,
      );
      if (duplicate) {
        throw new Error(`Duplicate route registration for ${method} ${definition.path}.`);
      }

      this.routes.push({
        method,
        path: definition.path,
        canonicalKey,
        segments,
        isWildcard,
        excludePrefixes,
        auth: definition.auth,
        handler: definition.handler,
      });
    }

    this.authModeByCanonicalKey.set(canonicalKey, definition.auth);

    // Sort static-heavier routes before parameterized routes, and all non-wildcard routes strictly
    // before wildcard routes for deterministic precedence.
    this.routes.sort(compareCompiledRoutes);
  }

  match(rawMethod: string | undefined, pathname: string): RouteMatchResult {
    const pathSegments = splitRequestPathname(pathname);
    if (pathSegments === null) {
      return { kind: 'not_found' };
    }

    const method = (rawMethod ?? '').toUpperCase();
    const matchedPathRoutes: Array<{ route: CompiledRoute; params: Record<string, string> }> = [];

    for (const route of this.routes) {
      if (route.excludePrefixes.length > 0 && isExcludedByPrefix(pathname, route.excludePrefixes)) {
        continue;
      }
      const params = matchSegments(route.segments, route.isWildcard, pathSegments);
      if (params !== null) {
        if (route.method === method) {
          return {
            kind: 'matched',
            route: {
              method: route.method,
              path: route.path,
              auth: route.auth,
              handler: route.handler,
            },
            params,
          };
        }
        matchedPathRoutes.push({ route, params });
      }
    }

    if (matchedPathRoutes.length > 0) {
      const allowedSet = new Set<DaemonHttpMethod>();
      let authMode: DaemonRouteAuthMode = 'custom';
      for (const entry of matchedPathRoutes) {
        allowedSet.add(entry.route.method);
        if (entry.route.auth === 'daemon_bearer') {
          authMode = 'daemon_bearer';
        }
      }
      return {
        kind: 'method_not_allowed',
        authMode,
        allowedMethods: Array.from(allowedSet).sort(),
      };
    }

    return { kind: 'not_found' };
  }
}
