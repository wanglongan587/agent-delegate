import type {
  DaemonHttpMethod,
  DaemonRouteAuthMode,
  DaemonRouteDefinition,
  DaemonRouteHandler,
} from './types.js';

interface CompiledSegment {
  readonly isParam: boolean;
  readonly literal: string;
  readonly paramName: string;
}

interface CompiledRoute {
  readonly method: DaemonHttpMethod;
  readonly path: string;
  readonly canonicalKey: string;
  readonly segments: readonly CompiledSegment[];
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
    return { segments: [], canonicalKey: '/' };
  }

  const rawSegments = pattern.slice(1).split('/');
  const seenParams = new Set<string>();
  const segments: CompiledSegment[] = [];
  const canonicalParts: string[] = [];

  for (const part of rawSegments) {
    if (part.length === 0) {
      throw new Error(`Route path contains empty segment: ${JSON.stringify(pattern)}`);
    }
    if (part.startsWith(':')) {
      const paramName = part.slice(1);
      if (!PARAM_NAME_REGEX.test(paramName)) {
        throw new Error(`Invalid route parameter name in ${JSON.stringify(pattern)}: ${part}`);
      }
      if (seenParams.has(paramName)) {
        throw new Error(`Duplicate route parameter ":${paramName}" in ${JSON.stringify(pattern)}`);
      }
      seenParams.add(paramName);
      segments.push({ isParam: true, literal: '', paramName });
      canonicalParts.push(':');
    } else {
      segments.push({ isParam: false, literal: part, paramName: '' });
      canonicalParts.push(part);
    }
  }

  return {
    segments,
    canonicalKey: `/${canonicalParts.join('/')}`,
  };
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
  pathSegments: readonly string[],
): Record<string, string> | null {
  if (routeSegments.length !== pathSegments.length) {
    return null;
  }

  const params: Record<string, string> = {};
  for (let i = 0; i < routeSegments.length; i += 1) {
    const expected = routeSegments[i]!;
    const actual = pathSegments[i]!;
    if (expected.isParam) {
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
    if (!seg.isParam) {
      count += 1;
    }
  }
  return count;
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

    const { segments, canonicalKey } = compilePathPattern(definition.path);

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
        auth: definition.auth,
        handler: definition.handler,
      });
    }

    this.authModeByCanonicalKey.set(canonicalKey, definition.auth);

    // Sort static-heavier routes before parameterized routes for deterministic precedence.
    this.routes.sort((a, b) => countStaticSegments(b.segments) - countStaticSegments(a.segments));
  }

  match(rawMethod: string | undefined, pathname: string): RouteMatchResult {
    const pathSegments = splitRequestPathname(pathname);
    if (pathSegments === null) {
      return { kind: 'not_found' };
    }

    const method = (rawMethod ?? '').toUpperCase();
    const matchedPathRoutes: Array<{ route: CompiledRoute; params: Record<string, string> }> = [];

    for (const route of this.routes) {
      const params = matchSegments(route.segments, pathSegments);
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
