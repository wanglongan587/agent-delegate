import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_DAEMON_MCP_SERVER_NAME = 'agent-delegate';
export const DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME = 'delegate_mcp_hub';
export type DaemonMcpTransport = 'streamable_http' | 'stdio';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Resolves the pure-Node `<100`-line stdio->HTTP MCP forwarder script path. */
export function resolveMcpStdioBridgePath(): string {
  return path.resolve(THIS_DIR, '../adapters/drivers/core/mcp-stdio-bridge.mjs');
}

export function resolveDaemonMcpTransport(
  explicit: DaemonMcpTransport | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DaemonMcpTransport {
  if (explicit === 'stdio' || explicit === 'streamable_http') {
    return explicit;
  }
  const fromEnv = env['AGENT_DELEGATE_MCP_TRANSPORT']?.trim().toLowerCase();
  if (fromEnv === 'stdio') {
    return 'stdio';
  }
  return 'streamable_http';
}
