import { LoopbackSecurityError } from './errors.js';

export const ENV_DAEMON_HOST = 'AGENT_DELEGATE_HOST';
export const ENV_DAEMON_PORT = 'AGENT_DELEGATE_PORT';
export const DEFAULT_DAEMON_HOST = '127.0.0.1';
export const DEFAULT_DAEMON_PORT = 0;

export const ALLOWED_BIND_HOSTS = ['127.0.0.1', '::1', 'localhost'] as const;
export type LoopbackBindHost = (typeof ALLOWED_BIND_HOSTS)[number];

const ALLOWED_BIND_HOST_SET: ReadonlySet<string> = new Set(ALLOWED_BIND_HOSTS);
const UNSIGNED_DIGITS_REGEX = /^\d+$/;

export interface ResolveListenConfigOptions {
  readonly host?: string;
  readonly port?: number | string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ResolvedListenConfig {
  readonly host: LoopbackBindHost;
  readonly port: number;
}

/**
 * Strictly validates a bind host against the loopback-only allowlist (`127.0.0.1`, `::1`, `localhost`).
 * Rejects wildcard hosts (`0.0.0.0`, `::`), LAN/public IPs, non-canonical representations,
 * surrounding whitespace, case variations, and arbitrary hostnames.
 */
export function validateBindHost(rawHost: string): LoopbackBindHost {
  if (typeof rawHost !== 'string' || !ALLOWED_BIND_HOST_SET.has(rawHost)) {
    throw new LoopbackSecurityError(
      'INVALID_BIND_HOST',
      `Disallowed bind host ${JSON.stringify(rawHost)}: daemon may only bind to loopback (${ALLOWED_BIND_HOSTS.join(', ')}).`,
    );
  }
  return rawHost as LoopbackBindHost;
}

/**
 * Alias for `validateBindHost` shared between server bind validation and CLI argument validation.
 */
export function normalizeLoopbackBindHost(rawHost: string): LoopbackBindHost {
  return validateBindHost(rawHost);
}

/**
 * Validates a listening TCP port (`0..65535`, where `0` requests an ephemeral OS-assigned port).
 */
export function parseListenPort(rawPort: number | string): number {
  if (typeof rawPort === 'number') {
    if (!Number.isSafeInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
      throw new LoopbackSecurityError(
        'INVALID_LISTEN_PORT',
        `Invalid listen port ${String(rawPort)}: expected an integer between 0 and 65535.`,
      );
    }
    return rawPort;
  }

  if (typeof rawPort === 'string' && UNSIGNED_DIGITS_REGEX.test(rawPort)) {
    const parsed = Number(rawPort);
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 65535) {
      return parsed;
    }
  }

  throw new LoopbackSecurityError(
    'INVALID_LISTEN_PORT',
    `Invalid listen port ${JSON.stringify(rawPort)}: expected an integer between 0 and 65535.`,
  );
}

/**
 * Resolves loopback listen host & port with precedence:
 * explicit option > `AGENT_DELEGATE_HOST` / `AGENT_DELEGATE_PORT` > defaults (`127.0.0.1`, `0`).
 */
export function resolveListenConfig(
  options: ResolveListenConfigOptions = {},
): ResolvedListenConfig {
  const env = options.env ?? process.env;

  let host: LoopbackBindHost;
  if (options.host !== undefined) {
    host = validateBindHost(options.host);
  } else {
    const envHost = env[ENV_DAEMON_HOST];
    if (envHost !== undefined && envHost !== '') {
      host = validateBindHost(envHost);
    } else {
      host = DEFAULT_DAEMON_HOST;
    }
  }

  let port: number;
  if (options.port !== undefined) {
    port = parseListenPort(options.port);
  } else {
    const envPort = env[ENV_DAEMON_PORT];
    if (envPort !== undefined && envPort !== '') {
      port = parseListenPort(envPort);
    } else {
      port = DEFAULT_DAEMON_PORT;
    }
  }

  return { host, port };
}

/**
 * Verifies the actual bound socket address returned by `server.address()` is strictly loopback
 * (guards against `/etc/hosts` poisoning when binding `'localhost'`).
 */
export function isBoundLoopbackAddress(address: string): boolean {
  return address === '127.0.0.1' || address === '::1';
}

/**
 * Formats an IPv4, IPv6, or hostname for inclusion in an HTTP/WS URL authority (`::1` -> `[::1]`).
 */
export function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/**
 * Formats an HTTP `Host` header value matching the loopback server allowlist (`<host>:<port>`).
 */
export function formatHostHeader(host: string, port: number): string {
  return `${formatHostForUrl(host)}:${port}`;
}
