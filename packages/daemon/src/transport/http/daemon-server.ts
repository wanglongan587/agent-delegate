import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type DaemonInfo,
  DaemonInfoSchema,
  EventsPageResponseSchema,
  EventsQuerySchema,
  HealthResponseSchema,
  type ProcessBackend,
} from '@agent-delegate/contracts';
import { removeDaemonInfoIfMatches, writeDaemonInfo } from '../../config/daemon-info.js';
import type { StatePaths } from '../../config/state-paths.js';
import { LoopbackSecurityError } from '../../security/errors.js';
import {
  createLoopbackSecurityPolicy,
  type LoopbackSecurityPolicy,
  parseSafeRequestUrl,
} from '../../security/headers.js';
import {
  formatHostForUrl,
  isBoundLoopbackAddress,
  resolveListenConfig,
  type ResolvedListenConfig,
} from '../../security/loopback.js';
import {
  HttpRequestError,
  readJsonRequestBody,
  sendApiError,
  sendJsonResponse,
} from './http-utils.js';
import { createHealthSnapshot, DAEMON_VERSION } from './metadata.js';
import { formatRouteErrorLine } from '../../domain/security/log-redaction.js';
import { writeStderrLine } from '../../ports/runtime.js';
import { DaemonRouter } from './router.js';
import { registerStaticSpaRoutes } from './static-spa.js';
import type {
  DaemonEventBusLike,
  DaemonHttpMethod,
  DaemonRequestContext,
  DaemonRouteDefinition,
  DaemonRouteHandler,
  DaemonServerAddress,
  DaemonServerOptions,
} from './types.js';
import { WsController } from '../ws/ws-controller.js';

type ServerLifecycleState = 'idle' | 'starting' | 'listening' | 'stopping' | 'stopped';

/**
 * Single-port loopback HTTP + WebSocket daemon server implementing:
 * - Strict loopback binding (`127.0.0.1`, `::1`, `localhost`) + post-bind address verification
 * - Anti-DNS-rebinding `Host` & anti-CSRF `Origin` / `Sec-WebSocket-Origin` allowlists over `rawHeaders`
 * - Constant-time `Authorization: Bearer <daemon_token>` enforcement
 * - Core M3 routes (`GET /api/health`, `GET /api/events`, `POST /api/daemon/shutdown`)
 * - Pure-JS WebSocket upgrade & browser first-frame auth (`/ws`, `/ws?after_seq=<n>`)
 * - Clean M5 route extension hooks (`registerAuthenticatedRoute`, `registerCustomAuthRoute` for `/mcp`)
 */
export class DaemonServer {
  private readonly listenConfig: ResolvedListenConfig;
  private readonly daemonToken: string;
  private readonly eventBus: DaemonEventBusLike;
  private readonly sqliteWal: boolean;
  private readonly supervisorBackend: ProcessBackend;
  private readonly version: string;
  private readonly statePaths?: StatePaths;
  private readonly writeDaemonInfoOnStart: boolean;
  private readonly allowedOrigins?: readonly string[];
  private readonly wsAuthTimeoutMs?: number;
  private readonly wsMaxAuthFrameBytes?: number;
  private readonly wsMaxClientFrameBytes?: number;
  private readonly wsMaxPayloadBytes?: number;
  private readonly wsCloseGraceMs: number;
  private readonly onShutdownRequested?: () => void | Promise<void>;
  private readonly configuredWebDistDir?: string;
  private readonly daemonInstanceId = crypto.randomUUID();
  private secretSource: () => readonly (string | undefined)[];

  private readonly router = new DaemonRouter();
  private readonly httpServer: http.Server;

  private state: ServerLifecycleState = 'idle';
  private startedPerfMs = 0;
  private securityPolicy: LoopbackSecurityPolicy | null = null;
  private wsController: WsController | null = null;
  private boundAddress: DaemonServerAddress | null = null;
  private writtenDaemonInfo: DaemonInfo | null = null;
  private startPromise: Promise<DaemonServerAddress> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopRequested = false;
  private shutdownTriggered = false;

  constructor(options: DaemonServerOptions) {
    // Validate loopback bind config and token upfront before allocating sockets.
    this.listenConfig = resolveListenConfig({
      host: options.host,
      port: options.port,
      env: options.env,
    });
    // Validate token and optional allowedOrigins upfront by dry-validating with a placeholder port.
    createLoopbackSecurityPolicy({
      boundPort: 1,
      daemonToken: options.daemonToken,
      allowedOrigins: options.allowedOrigins,
    });

    this.daemonToken = options.daemonToken;
    this.eventBus = options.eventBus;
    this.sqliteWal = options.sqliteWal;
    this.supervisorBackend = options.supervisorBackend;
    this.version = options.version ?? DAEMON_VERSION;
    this.statePaths = options.statePaths;
    this.writeDaemonInfoOnStart = options.writeDaemonInfoOnStart ?? true;
    this.allowedOrigins = options.allowedOrigins;
    this.wsAuthTimeoutMs = options.wsAuthTimeoutMs;
    this.wsMaxAuthFrameBytes = options.wsMaxAuthFrameBytes;
    this.wsMaxClientFrameBytes = options.wsMaxClientFrameBytes;
    this.wsMaxPayloadBytes = options.wsMaxPayloadBytes;
    this.wsCloseGraceMs = options.wsCloseGraceMs ?? 250;
    this.onShutdownRequested = options.onShutdownRequested;
    this.configuredWebDistDir = options.webDistDir;
    this.secretSource = options.secretSource ?? (() => [this.daemonToken]);

    this.registerCoreRoutes();
    if (options.routes) {
      for (const route of options.routes) {
        this.registerRoute(route);
      }
    }
    if (options.webDistDir !== undefined) {
      registerStaticSpaRoutes(this, { webDistDir: options.webDistDir, env: options.env });
    }

    this.httpServer = http.createServer({ requireHostHeader: false }, (req, res) => {
      void this.handleHttpRequest(req, res);
    });

    this.httpServer.on('upgrade', (req, socket, head) => {
      if (this.wsController === null || this.state !== 'listening') {
        socket.on('error', () => {});
        socket.destroy();
        return;
      }
      this.wsController.handleUpgrade(req, socket, head);
    });
  }

  get address(): DaemonServerAddress | null {
    return this.boundAddress;
  }

  get isListening(): boolean {
    return this.state === 'listening';
  }

  get policy(): LoopbackSecurityPolicy | null {
    return this.securityPolicy;
  }

  get webDistDir(): string | undefined {
    return this.configuredWebDistDir;
  }

  get instanceId(): string {
    return this.daemonInstanceId;
  }

  getLatestSeqId(): number {
    return this.eventBus.getLatestSeqId();
  }

  /**
   * Registers an arbitrary route definition (`auth: 'daemon_bearer' | 'custom'`).
   */
  registerRoute(route: DaemonRouteDefinition): void {
    this.router.register(route);
  }

  /**
   * Replaces the exact-value secret source used by the unhandled-route-error stderr line
   * (Wave 2 / L3, B1). The server is constructed before the composition root (`cli/m5-serve-config.ts`)
   * builds the objects that own live secrets (session MCP tokens, opencode serve passwords), so the
   * closure is registered here, strictly before `start()`. The daemon token is always included.
   */
  setSecretSource(source: () => readonly (string | undefined)[]): void {
    this.secretSource = source;
  }

  /**
   * Best-effort secret collection for the unhandled-route-error stderr line (Wave 2 / L3).
   *
   * The source is a composition-root closure over live objects (`McpPermissionServer`,
   * `LiveSecretRegistry`), evaluated INSIDE the `catch` of a route fault. A throwing, hostile or
   * mis-typed source must never escape that `catch`: otherwise the client never receives the generic
   * 500 body (the `void`-ed handler promise rejects) and the process may see an `unhandledRejection`.
   * Semantics:
   *  - a source that throws, returns a non-array, or throws mid-iteration → fall back to
   *    `[daemonToken]`, so at least the master token is still redacted (defence in depth: the shape
   *    rules in `redactSecrets` run regardless);
   *  - non-string and empty entries are dropped, so `redactSecrets` receives a dense `string[]`.
   */
  private collectSecretsSafely(): readonly string[] {
    try {
      const collected = this.secretSource();
      if (!Array.isArray(collected)) {
        return [this.daemonToken];
      }
      const secrets: string[] = [];
      for (const entry of collected) {
        if (typeof entry === 'string' && entry.length > 0) {
          secrets.push(entry);
        }
      }
      return secrets;
    } catch {
      // Intentional: a failing secret source must not break the 500 path; redaction continues with
      // the daemon token only, and the stderr line + generic body are still emitted.
      return [this.daemonToken];
    }
  }

  /**
   * Registers an authenticated `/api/*` route enforcing `Host` (`403`), `Origin` (`403`), and
   * `Authorization: Bearer <daemon_token>` (`401`).
   */
  registerAuthenticatedRoute(
    method: DaemonHttpMethod | readonly DaemonHttpMethod[],
    path: string,
    handler: DaemonRouteHandler,
  ): void {
    this.router.register({
      method,
      path,
      auth: 'daemon_bearer',
      handler,
    });
  }

  /**
   * Registers a custom-auth route (such as M5 `/mcp`) that STILL enforces M3 `Host` (`403`) +
   * `Origin` (`403`) loopback guards while skipping master `daemon_token` Bearer auth so the
   * handler can enforce session-scoped tokens directly on native `(IncomingMessage, ServerResponse)`.
   */
  registerCustomAuthRoute(
    method: DaemonHttpMethod | readonly DaemonHttpMethod[],
    path: string,
    handler: DaemonRouteHandler,
    options?: { readonly excludePrefixes?: readonly string[] },
  ): void {
    this.router.register({
      method,
      path,
      auth: 'custom',
      handler,
      ...(options?.excludePrefixes !== undefined
        ? { excludePrefixes: options.excludePrefixes }
        : {}),
    });
  }

  async start(): Promise<DaemonServerAddress> {
    if (this.state !== 'idle' || this.stopRequested) {
      throw new Error(`Cannot start DaemonServer from state "${this.state}".`);
    }
    this.state = 'starting';
    const promise = this.performStart();
    this.startPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    }
  }

  private async performStart(): Promise<DaemonServerAddress> {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          this.httpServer.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          this.httpServer.off('error', onError);
          resolve();
        };
        this.httpServer.once('error', onError);
        this.httpServer.once('listening', onListening);
        this.httpServer.listen(this.listenConfig.port, this.listenConfig.host);
      });

      if (this.state !== 'starting' || this.stopRequested) {
        throw new Error('DaemonServer start aborted by concurrent stop().');
      }

      const rawAddr = this.httpServer.address();
      if (rawAddr === null || typeof rawAddr === 'string') {
        throw new LoopbackSecurityError(
          'NON_LOOPBACK_BOUND_ADDRESS',
          'DaemonServer failed to resolve a TCP loopback address.',
        );
      }

      const addr: AddressInfo = rawAddr;
      if (!isBoundLoopbackAddress(addr.address)) {
        throw new LoopbackSecurityError(
          'NON_LOOPBACK_BOUND_ADDRESS',
          `Bound socket address ${JSON.stringify(addr.address)} is not loopback.`,
        );
      }

      if (this.state !== 'starting' || this.stopRequested) {
        throw new Error('DaemonServer start aborted by concurrent stop().');
      }

      const policy = createLoopbackSecurityPolicy({
        boundPort: addr.port,
        daemonToken: this.daemonToken,
        allowedOrigins: this.allowedOrigins,
      });
      this.securityPolicy = policy;

      this.wsController = new WsController({
        policy,
        daemonToken: this.daemonToken,
        eventBus: this.eventBus,
        daemonInstanceId: this.daemonInstanceId,
        authTimeoutMs: this.wsAuthTimeoutMs,
        maxAuthFrameBytes: this.wsMaxAuthFrameBytes,
        maxClientFrameBytes: this.wsMaxClientFrameBytes,
        maxPayloadBytes: this.wsMaxPayloadBytes,
        closeGraceMs: this.wsCloseGraceMs,
      });

      const startedAt = new Date().toISOString();
      const daemonInfo = DaemonInfoSchema.parse({
        pid: process.pid,
        host: addr.address,
        port: addr.port,
        startedAt,
        version: this.version,
      });

      if (this.statePaths !== undefined && this.writeDaemonInfoOnStart) {
        writeDaemonInfo(this.statePaths, daemonInfo);
        this.writtenDaemonInfo = daemonInfo;
      }

      const authority = `${formatHostForUrl(addr.address)}:${addr.port}`;
      this.startedPerfMs = performance.now();
      this.boundAddress = {
        host: addr.address,
        port: addr.port,
        baseUrl: `http://${authority}`,
        wsUrl: `ws://${authority}/ws`,
        daemonInfo,
      };
      this.state = 'listening';
      return this.boundAddress;
    } catch (err) {
      // Roll back cleanly so failed or aborted starts never leak bound sockets or stale daemon.json.
      await this.rollbackFailedStart();
      throw err;
    }
  }

  async stop(): Promise<void> {
    if (this.state === 'idle' || this.state === 'stopped') {
      return;
    }
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }

    this.stopRequested = true;
    const pendingStart = this.startPromise;
    this.state = 'stopping';
    this.stopPromise = (async () => {
      try {
        if (pendingStart !== null) {
          await pendingStart.catch(() => {
            // Startup abort/failure rollback already handled by performStart().
          });
        }

        const wsCtrl = this.wsController;
        this.wsController = null;
        if (wsCtrl !== null) {
          await wsCtrl.closeAll(this.wsCloseGraceMs);
        }

        if (this.httpServer.listening) {
          this.httpServer.closeIdleConnections?.();
          await new Promise<void>((resolve) => {
            let settled = false;
            const finish = () => {
              if (!settled) {
                settled = true;
                clearTimeout(forceCloseTimer);
                resolve();
              }
            };
            const forceCloseTimer = setTimeout(() => {
              this.httpServer.closeAllConnections?.();
            }, 200);
            forceCloseTimer.unref?.();

            this.httpServer.close(() => finish());
          });
        }
      } finally {
        if (this.writtenDaemonInfo !== null && this.statePaths !== undefined) {
          const expected = this.writtenDaemonInfo;
          this.writtenDaemonInfo = null;
          try {
            removeDaemonInfoIfMatches(this.statePaths, {
              pid: expected.pid,
              port: expected.port,
              startedAt: expected.startedAt,
            });
          } catch {
            // Best-effort cleanup; never fail shutdown if stateDir was externally removed.
          }
        }
        this.boundAddress = null;
        this.state = 'stopped';
      }
    })();

    return this.stopPromise;
  }

  private async rollbackFailedStart(): Promise<void> {
    const wsCtrl = this.wsController;
    this.wsController = null;
    try {
      if (wsCtrl !== null) {
        await wsCtrl.closeAll(50);
      }
    } catch {
      // Ignore rollback errors.
    }

    if (this.httpServer.listening) {
      this.httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        this.httpServer.close(() => resolve());
      });
    }

    if (this.writtenDaemonInfo !== null && this.statePaths !== undefined) {
      const expected = this.writtenDaemonInfo;
      this.writtenDaemonInfo = null;
      try {
        removeDaemonInfoIfMatches(this.statePaths, {
          pid: expected.pid,
          port: expected.port,
          startedAt: expected.startedAt,
        });
      } catch {
        // Ignore rollback errors.
      }
    }

    this.boundAddress = null;
    this.securityPolicy = null;
    this.state = 'stopped';
  }

  private registerCoreRoutes(): void {
    this.registerAuthenticatedRoute('GET', '/api/health', (ctx) => {
      const uptimeMs = Math.max(0, performance.now() - this.startedPerfMs);
      const snapshot = HealthResponseSchema.parse({
        ...createHealthSnapshot({
          pid: process.pid,
          version: this.version,
          uptimeMs,
          sqliteWal: this.sqliteWal,
          supervisorBackend: this.supervisorBackend,
          latestSeqId: this.eventBus.getLatestSeqId(),
        }),
        daemonInstanceId: this.daemonInstanceId,
      });
      ctx.sendJson(200, snapshot);
    });

    this.registerAuthenticatedRoute('GET', '/api/events', (ctx) => {
      const afterSeqValues = ctx.searchParams.getAll('after_seq');
      if (afterSeqValues.length > 1) {
        ctx.sendError(400, 'INVALID_QUERY', 'Duplicate after_seq query parameter.');
        return;
      }

      const limitValues = ctx.searchParams.getAll('limit');
      if (limitValues.length > 1) {
        ctx.sendError(400, 'INVALID_QUERY', 'Duplicate limit query parameter.');
        return;
      }

      const rawQuery = {
        after_seq: afterSeqValues.length === 1 ? afterSeqValues[0] : undefined,
        limit: limitValues.length === 1 ? limitValues[0] : undefined,
      };

      const parsedQuery = EventsQuerySchema.safeParse(rawQuery);
      if (!parsedQuery.success) {
        ctx.sendError(
          400,
          'INVALID_QUERY',
          'Invalid events query parameters: expected non-negative integer after_seq and limit in 1..5000.',
        );
        return;
      }

      const page = this.eventBus.listEventsAfter(parsedQuery.data.after_seq, {
        limit: parsedQuery.data.limit,
      });
      const validated = EventsPageResponseSchema.parse(page);
      ctx.sendJson(200, validated);
    });

    this.registerAuthenticatedRoute('POST', '/api/daemon/shutdown', async (ctx) => {
      const body = await ctx.readJsonBody<unknown>({ allowEmpty: true, maxBytes: 4096 });
      if (
        body !== undefined &&
        (typeof body !== 'object' || body === null || Array.isArray(body))
      ) {
        ctx.sendError(
          400,
          'INVALID_BODY',
          'Shutdown request body must be a JSON object if provided.',
        );
        return;
      }

      let callbackScheduled = false;
      const scheduleShutdown = () => {
        if (callbackScheduled || this.shutdownTriggered) {
          return;
        }
        callbackScheduled = true;
        this.shutdownTriggered = true;
        setImmediate(() => {
          const trigger = this.onShutdownRequested
            ? Promise.resolve().then(() => this.onShutdownRequested?.())
            : this.stop();
          void trigger.catch(() => {
            // Shutdown errors are handled by the runtime owner; prevent unhandled rejections.
          });
        });
      };

      ctx.res.once('finish', scheduleShutdown);
      ctx.res.once('close', scheduleShutdown);

      ctx.sendJson(
        200,
        {
          ok: true,
          shuttingDown: true,
          pid: process.pid,
        },
        { Connection: 'close' },
      );
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.state !== 'listening' || this.securityPolicy === null) {
      sendApiError(res, 503, 'SERVER_STOPPING', 'Daemon server is not accepting requests.');
      return;
    }

    const policy = this.securityPolicy;

    // 1. Anti-DNS-rebinding Host allowlist (over rawHeaders).
    const hostResult = policy.checkHost(req);
    if (!hostResult.ok) {
      sendApiError(res, hostResult.statusCode, hostResult.code, hostResult.message);
      return;
    }

    // 2. Anti-CSRF Origin & legacy Sec-WebSocket-Origin allowlist (over rawHeaders).
    const originResult = policy.checkOrigin(req);
    if (!originResult.ok) {
      sendApiError(res, originResult.statusCode, originResult.code, originResult.message);
      return;
    }

    if (originResult.value !== null) {
      res.setHeader('Access-Control-Allow-Origin', originResult.value);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
    }

    // 3. Safe request URL validation.
    const urlResult = parseSafeRequestUrl(req.url);
    if (!urlResult.ok) {
      sendApiError(res, urlResult.statusCode, urlResult.code, urlResult.message);
      return;
    }

    // 4. Route lookup & trusted-origin CORS preflight for /api/*.
    const method = (req.method ?? 'GET').toUpperCase();
    if (
      method === 'OPTIONS' &&
      originResult.value !== null &&
      urlResult.pathname.startsWith('/api/')
    ) {
      res.writeHead(204, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    const match = this.router.match(method, urlResult.pathname);

    // 5. Enforce Bearer auth BEFORE 404/405 dispatch so unauthenticated callers cannot probe routes,
    //    skipping ONLY for explicit `auth: 'custom'` routes (such as M5 `/mcp`).
    const requiresMasterBearer =
      match.kind === 'not_found' ||
      (match.kind === 'method_not_allowed' && match.authMode === 'daemon_bearer') ||
      (match.kind === 'matched' && match.route.auth === 'daemon_bearer');

    if (requiresMasterBearer) {
      const authResult = policy.checkBearerAuth(req);
      if (!authResult.ok) {
        sendApiError(res, authResult.statusCode, authResult.code, authResult.message, {
          'WWW-Authenticate': 'Bearer',
        });
        return;
      }
    }

    // 6. Dispatch 404 / 405 / matched handler.
    if (match.kind === 'not_found') {
      sendApiError(res, 404, 'NOT_FOUND', `Route not found: ${urlResult.pathname}`);
      return;
    }

    if (match.kind === 'method_not_allowed') {
      sendApiError(
        res,
        405,
        'METHOD_NOT_ALLOWED',
        `Method ${method} is not allowed for ${urlResult.pathname}.`,
        { Allow: match.allowedMethods.join(', ') },
      );
      return;
    }

    const ctx: DaemonRequestContext = {
      req,
      res,
      method,
      pathname: urlResult.pathname,
      searchParams: urlResult.searchParams,
      params: match.params,
      securityPolicy: policy,
      readJsonBody: <T = unknown>(opts?: {
        readonly maxBytes?: number;
        readonly allowEmpty?: boolean;
      }) => readJsonRequestBody<T>(req, opts),
      sendJson: (statusCode, payload, extraHeaders) =>
        sendJsonResponse(res, statusCode, payload, extraHeaders),
      sendError: (statusCode, code, message, extraHeaders, details) =>
        sendApiError(res, statusCode, code, message, extraHeaders, details),
    };

    try {
      await match.route.handler(ctx);
    } catch (err) {
      if (res.headersSent || res.writableEnded) {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        return;
      }

      if (err instanceof HttpRequestError) {
        sendApiError(res, err.statusCode, err.code, err.message, err.extraHeaders, err.details);
        return;
      }

      // Never leak stack traces, internal error details, or secrets in 500 responses.
      // The operator still needs the cause: exactly ONE secret-redacted stderr line (no headers,
      // no query string) right before the generic body goes out (Wave 2 / L3). Secrets are collected
      // through the best-effort guard so a failing source can never break the 500 path.
      writeStderrLine(
        process.stderr,
        formatRouteErrorLine({
          method,
          pathname: ctx.pathname,
          error: err,
          secrets: this.collectSecretsSafely(),
        }),
      );
      sendApiError(res, 500, 'INTERNAL_ERROR', 'An unexpected internal server error occurred.');
    }
  }
}
