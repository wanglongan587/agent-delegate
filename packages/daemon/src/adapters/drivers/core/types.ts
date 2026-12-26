import { InvalidSessionIdError } from '../../../domain/runs/session-and-failure-policy.js';
import {
  ADAPTER_BIN_ENV_VARS,
  type AgentDriver,
  DEFAULT_ADAPTER_BINARIES,
  type DriverExecutionMode,
  type DriverImageAttachment,
  DriverNotFoundError,
  type DriverProbeOptions,
  DriverRegistryError,
  type DriverRegistryErrorCode,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  type DriverTurnUsage,
  resolveAdapterBinary,
  type ResolvedAdapterBinary,
  SteerFallbackError,
} from '../../../ports/agent-driver.js';

export {
  ADAPTER_BIN_ENV_VARS,
  type AgentDriver,
  DEFAULT_ADAPTER_BINARIES,
  type DriverExecutionMode,
  type DriverImageAttachment,
  DriverNotFoundError,
  type DriverProbeOptions,
  DriverRegistryError,
  type DriverRegistryErrorCode,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  type DriverTurnUsage,
  InvalidSessionIdError,
  resolveAdapterBinary,
  type ResolvedAdapterBinary,
  SteerFallbackError,
};

export type McpAuthConfigErrorCode =
  | 'MASTER_TOKEN_FORBIDDEN'
  | 'DUPLICATE_SESSION_TOKEN'
  | 'INVALID_SESSION_TOKEN'
  | 'INVALID_SESSION_CONFIG';

export class McpAuthConfigError extends Error {
  readonly code: McpAuthConfigErrorCode;

  constructor(code: McpAuthConfigErrorCode, message: string) {
    super(message);
    this.name = 'McpAuthConfigError';
    this.code = code;
  }
}
