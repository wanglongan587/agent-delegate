import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { getErrnoCode } from '../../config/fs-security.js';
import type { DaemonRequestContext, DaemonRouteHandler, StaticSpaServerLike } from './types.js';

export const SPA_ROUTE_EXCLUDE_PREFIXES = ['/api', '/ws', '/mcp'] as const;
export const MAX_SPA_FILE_BYTES = 64 * 1024 * 1024; // 64 MiB

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

const registeredSpaServers = new WeakSet<StaticSpaServerLike>();

export interface StaticSpaOptions {
  readonly webDistDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Resolves the built SPA static directory (`packages/web/dist/client`) with strict precedence:
 * 1. Explicit `options.webDistDir`
 * 2. `env.AGENT_DELEGATE_WEB_DIST_DIR`
 * 3. Monorepo-relative `packages/web/dist/client` (via `import.meta.dirname`)
 * 4. `createRequire(import.meta.url).resolve('@agent-delegate/web/package.json')` fallback
 *    (without declaring `@agent-delegate/web` in `packages/daemon/package.json`).
 */
export function resolveWebDistDir(options?: StaticSpaOptions): string | undefined {
  const explicitDir = options?.webDistDir?.trim();
  if (explicitDir !== undefined && explicitDir.length > 0) {
    return path.resolve(explicitDir);
  }

  const env = options?.env ?? process.env;
  const envDir = env['AGENT_DELEGATE_WEB_DIST_DIR']?.trim();
  if (envDir !== undefined && envDir.length > 0) {
    return path.resolve(envDir);
  }

  const moduleDir = import.meta.dirname;
  if (typeof moduleDir === 'string' && moduleDir.length > 0) {
    const monorepoCandidate = path.resolve(
      moduleDir,
      '..',
      '..',
      '..',
      '..',
      'web',
      'dist',
      'client',
    );
    if (fs.existsSync(monorepoCandidate)) {
      return monorepoCandidate;
    }
  }

  try {
    const req = createRequire(import.meta.url);
    const webPkgJsonPath = req.resolve('@agent-delegate/web/package.json');
    const pkgCandidate = path.join(path.dirname(webPkgJsonPath), 'dist', 'client');
    if (fs.existsSync(pkgCandidate)) {
      return pkgCandidate;
    }
  } catch {
    // `@agent-delegate/web` is deliberately absent from `packages/daemon/package.json`.
  }

  return undefined;
}

function isContainedInRoot(realRoot: string, targetPath: string): boolean {
  const rel = path.relative(realRoot, targetPath);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

type ContainedCandidateResult =
  | { readonly kind: 'escape' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'directory' }
  | { readonly kind: 'file'; readonly realPath: string; readonly size: number };

function resolveContainedCandidate(
  realRoot: string,
  segments: readonly string[],
): ContainedCandidateResult {
  if (segments.length === 0) {
    return { kind: 'directory' };
  }

  let currentPath = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    currentPath = path.resolve(currentPath, seg);
    if (!isContainedInRoot(realRoot, currentPath)) {
      return { kind: 'escape' };
    }

    let st: fs.Stats;
    try {
      st = fs.lstatSync(currentPath);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { kind: 'missing' };
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(currentPath);
      } catch (err) {
        const code = getErrnoCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return { kind: 'escape' };
        }
        throw err;
      }
      if (!isContainedInRoot(realRoot, realTarget)) {
        return { kind: 'escape' };
      }
    }

    if (i === segments.length - 1) {
      let finalReal: string;
      try {
        finalReal = fs.realpathSync(currentPath);
      } catch (err) {
        const code = getErrnoCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return { kind: 'missing' };
        }
        throw err;
      }
      if (!isContainedInRoot(realRoot, finalReal)) {
        return { kind: 'escape' };
      }
      let finalStat: fs.Stats;
      try {
        finalStat = fs.statSync(finalReal);
      } catch (err) {
        const code = getErrnoCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return { kind: 'missing' };
        }
        throw err;
      }
      if (finalStat.isDirectory()) {
        return { kind: 'directory' };
      }
      if (!finalStat.isFile()) {
        return { kind: 'missing' };
      }
      return { kind: 'file', realPath: finalReal, size: finalStat.size };
    }
  }

  return { kind: 'missing' };
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

function decodePathnameSegments(
  pathname: string,
):
  | { readonly ok: true; readonly segments: string[]; readonly trailingSlash: boolean }
  | { readonly ok: false } {
  if (pathname === '/') {
    return { ok: true, segments: [], trailingSlash: true };
  }
  if (!pathname.startsWith('/')) {
    return { ok: false };
  }

  const rawParts = pathname.slice(1).split('/');
  const trailingSlash = rawParts[rawParts.length - 1] === '';
  const nonEmptyParts = trailingSlash ? rawParts.slice(0, -1) : rawParts;
  const decodedSegments: string[] = [];

  for (const part of nonEmptyParts) {
    if (part.length === 0) {
      return { ok: false };
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return { ok: false };
    }
    if (
      decoded.length === 0 ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return { ok: false };
    }
    decodedSegments.push(decoded);
  }

  return { ok: true, segments: decodedSegments, trailingSlash };
}

async function sendStaticFile(
  ctx: DaemonRequestContext,
  filePath: string,
  fileSize: number,
  cacheControl: string,
): Promise<void> {
  if (fileSize > MAX_SPA_FILE_BYTES) {
    ctx.sendError(413, 'ASSET_TOO_LARGE', 'Requested static file exceeds maximum supported size.');
    return;
  }

  const headers: Record<string, string | number> = {
    'Content-Type': getMimeType(filePath),
    'Content-Length': fileSize,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  };

  if (ctx.method === 'HEAD') {
    if (!ctx.res.writableEnded && !ctx.res.destroyed) {
      ctx.res.writeHead(200, headers);
      ctx.res.end();
    }
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    stream.once('open', () => {
      if (ctx.res.writableEnded || ctx.res.destroyed) {
        stream.destroy();
        done();
        return;
      }
      ctx.res.writeHead(200, headers);
      stream.pipe(ctx.res);
    });

    stream.once('error', (err) => {
      if (settled) {
        return;
      }
      if (!ctx.res.headersSent) {
        settled = true;
        reject(err);
      } else {
        ctx.res.destroy(err);
        done();
      }
    });

    ctx.res.once('close', () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
      done();
    });

    ctx.res.once('finish', () => {
      done();
    });
  });
}

function createStaticSpaHandler(options?: StaticSpaOptions): DaemonRouteHandler {
  return async (ctx) => {
    const configuredDistDir = resolveWebDistDir(options);
    if (configuredDistDir === undefined) {
      ctx.sendError(404, 'SPA_NOT_BUILT', 'Web UI assets are not built or configured.');
      return;
    }

    let rootStat: fs.Stats;
    let realRoot: string;
    try {
      rootStat = fs.statSync(configuredDistDir);
      if (!rootStat.isDirectory()) {
        ctx.sendError(404, 'SPA_NOT_BUILT', 'Web UI dist directory is not a directory.');
        return;
      }
      realRoot = fs.realpathSync(configuredDistDir);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        ctx.sendError(404, 'SPA_NOT_BUILT', 'Web UI assets are not built or configured.');
        return;
      }
      throw err;
    }

    const indexResolution = resolveContainedCandidate(realRoot, ['index.html']);
    if (indexResolution.kind === 'escape') {
      ctx.sendError(403, 'SPA_PATH_ESCAPE', 'Requested SPA index escapes static web root.');
      return;
    }
    if (indexResolution.kind !== 'file') {
      ctx.sendError(404, 'SPA_NOT_BUILT', 'Web UI index.html is missing.');
      return;
    }

    if (ctx.pathname === '/' || ctx.pathname === '/index.html') {
      await sendStaticFile(ctx, indexResolution.realPath, indexResolution.size, 'no-store');
      return;
    }

    const decoded = decodePathnameSegments(ctx.pathname);
    if (!decoded.ok) {
      ctx.sendError(400, 'INVALID_REQUEST_URL', 'Malformed static request path.');
      return;
    }

    const candidate = decoded.trailingSlash
      ? resolveContainedCandidate(realRoot, decoded.segments)
      : resolveContainedCandidate(realRoot, decoded.segments);

    if (candidate.kind === 'escape') {
      ctx.sendError(403, 'SPA_PATH_ESCAPE', 'Requested path escapes static web root.');
      return;
    }

    if (candidate.kind === 'file' && !decoded.trailingSlash) {
      const cacheControl = ctx.pathname.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=3600';
      await sendStaticFile(ctx, candidate.realPath, candidate.size, cacheControl);
      return;
    }

    const isAssetPath =
      ctx.pathname === '/assets' ||
      ctx.pathname.startsWith('/assets/') ||
      path.extname(ctx.pathname) !== '';
    if (isAssetPath) {
      ctx.sendError(404, 'NOT_FOUND', `Static asset not found: ${ctx.pathname}`);
      return;
    }

    await sendStaticFile(ctx, indexResolution.realPath, indexResolution.size, 'no-store');
  };
}

/**
 * Registers single-port `GET`/`HEAD` `/` and `/*` routes on `DaemonServer` (`auth: 'custom'`,
 * excluding `/api`, `/ws`, `/mcp` at segment boundaries) so `Host`/`Origin`/`parseSafeRequestUrl`
 * and `/api/*` `401` perimeters remain fully intact.
 */
export function registerStaticSpaRoutes(
  server: StaticSpaServerLike,
  options?: StaticSpaOptions,
): void {
  if (registeredSpaServers.has(server)) {
    return;
  }
  registeredSpaServers.add(server);

  const effectiveOptions: StaticSpaOptions = {
    ...(options?.webDistDir !== undefined
      ? { webDistDir: options.webDistDir }
      : server.webDistDir !== undefined
        ? { webDistDir: server.webDistDir }
        : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
  };

  const handler = createStaticSpaHandler(effectiveOptions);
  const routeOpts = { excludePrefixes: SPA_ROUTE_EXCLUDE_PREFIXES };
  server.registerCustomAuthRoute(['GET', 'HEAD'], '/', handler, routeOpts);
  server.registerCustomAuthRoute(['GET', 'HEAD'], '/*', handler, routeOpts);
}
