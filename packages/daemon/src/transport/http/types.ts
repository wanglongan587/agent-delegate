import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DaemonInfo, EventsPageResponse, ProcessBackend } from '@agent-delegate/contracts';
import type {
  AttachSubscriberPortOptions as AttachSubscriberOptions,
  BusSubscriberTransportPort as BusSubscriberTransport,
  EventBusSubscriberSessionPort as EventBusSubscriberSession,
} from '../../ports/runtime.js';
import type { StatePaths } from '../../config/state-paths.js';
import type { ListEventsAfterSeqOptionsPort as ListEventsAfterSeqOptions } from '../../ports/repositories.js';
import type { LoopbackSecurityPolicy } from '../../security/headers.js';

export type DaemonHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export type DaemonRouteAuthMode = 'daemon_bearer' | 'custom';

export interface ReadJsonBodyOptions {
  /** Maximum accepted request body size in bytes. Defaults to 1 MiB (1_048_576). */
  readonly maxBytes?: number;
  /** When `true`, an empty body resolves to `undefined` instead of throwing `400`. */
  readonly allowEmpty?: boolean;
}

export interface DaemonRequestContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly params: Readonly<Record<string, string>>;
  readonly securityPolicy: LoopbackSecurityPolicy;
  readJsonBody<T = unknown>(options?: ReadJsonBodyOptions): Promise<T>;
  sendJson(
    statusCode: number,
    payload: unknown,
    extraHeaders?: Readonly<Record<string, string>>,
  ): void;
  sendError(
    statusCode: number,
    code: string,
    message: string,
    extraHeaders?: Readonly<Record<string, string>>,
    details?: unknown,
  ): void;
}

export type DaemonRouteHandler = (ctx: DaemonRequestContext) => void | Promise<void>;

export interface DaemonRouteDefinition {
  readonly method: DaemonHttpMethod | readonly DaemonHttpMethod[];
  readonly path: string;
  readonly auth: DaemonRouteAuthMode;
  readonly handler: DaemonRouteHandler;
  readonly excludePrefixes?: readonly string[];
}

export interface StaticSpaServerLike {
  readonly webDistDir?: string;
  registerCustomAuthRoute(
    method: DaemonHttpMethod | readonly DaemonHttpMethod[],
    routePath: string,
    handler: DaemonRouteHandler,
    options?: { readonly excludePrefixes?: readonly string[] },
  ): void;
}

/**
 * Structural subset of `EventBus` required by `DaemonServer` & `WsController`.
 */
export interface DaemonEventBusLike {
  getLatestSeqId(): number;
  listEventsAfter(afterSeq: number, options?: ListEventsAfterSeqOptions): EventsPageResponse;
  attachSubscriber(
    transport: BusSubscriberTransport,
    options?: AttachSubscriberOptions,
  ): EventBusSubscriberSession;
}

export interface DaemonServerAddress {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly daemonInfo: DaemonInfo;
}

export interface McpHttpServerPort {
  handleNodeRequest(req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<void>;
}

export interface DaemonServerOptions {
  readonly daemonToken: string;
  readonly eventBus: DaemonEventBusLike;
  readonly sqliteWal: boolean;
  readonly supervisorBackend: ProcessBackend;
  readonly host?: string;
  readonly port?: number | string;
  readonly env?: NodeJS.ProcessEnv;
  readonly version?: string;
  readonly statePaths?: StatePaths;
  /** Persist `<stateDir>/daemon.json` (`0600`) after socket binds and clean up on `stop()`. Defaults to `true` when `statePaths` is set. */
  readonly writeDaemonInfoOnStart?: boolean;
  /** Optional extra allowed `Origin` values (e.g., local Vite dev server `http://localhost:5173`). */
  readonly allowedOrigins?: readonly string[];
  /** Timeout (ms) for Browser First-Frame WS authentication before closing with `1008`. Defaults to `5000`. */
  readonly wsAuthTimeoutMs?: number;
  /** Max UTF-8 bytes allowed for the first WS auth frame before closing with `1008`. Defaults to `4096`. */
  readonly wsMaxAuthFrameBytes?: number;
  /** Max UTF-8 bytes allowed for post-auth WS client frames. Defaults to `16384`. */
  readonly wsMaxClientFrameBytes?: number;
  /** Hard `ws` `maxPayload` cap in bytes. Defaults to `1048576` (1 MiB). */
  readonly wsMaxPayloadBytes?: number;
  /** Grace period (ms) when closing WS sockets during `stop()`. Defaults to `250`. */
  readonly wsCloseGraceMs?: number;
  /** Optional routes registered upfront (M5 `/api/doctor`, `/api/driver-runs*`, `/api/permissions*`, `/mcp`). */
  readonly routes?: readonly DaemonRouteDefinition[];
  /** Optional built SPA client directory (`dist/client`) for single-port static hosting. */
  readonly webDistDir?: string;
  /** Hook triggered asynchronously after `POST /api/daemon/shutdown` flushes its `200` response. */
  readonly onShutdownRequested?: () => void | Promise<void>;
  /**
   * Exact secret values the unhandled-route-error stderr line must redact (Wave 2 / L3, B1).
   * Evaluated at log time so only LIVE values are passed. Defaults to `() => [daemonToken]`.
   * `daemon-server.ts` must not import `drivers/**`, so the composition root (`cli/m5-serve-config.ts`)
   * supplies the closure that also lists live session MCP tokens and live serve passwords.
   */
  readonly secretSource?: () => readonly (string | undefined)[];
}
