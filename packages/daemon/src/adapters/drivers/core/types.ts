import { InvalidSessionIdError } from '../../../domain/runs/session-and-failure-policy.js';
import {
  type AgentDriver,
  type DriverExecutionMode,
  type DriverImageAttachment,
  DriverNotFoundError,
  type DriverProbeOptions,
  DriverRegistryError,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  type DriverTurnUsage,
  resolveAdapterBinary,
  SteerFallbackError,
} from '../../../ports/agent-driver.js';

export {
  type AgentDriver,
  type DriverExecutionMode,
  type DriverImageAttachment,
  DriverNotFoundError,
  type DriverProbeOptions,
  DriverRegistryError,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  type DriverTurnUsage,
  InvalidSessionIdError,
  resolveAdapterBinary,
  SteerFallbackError,
};

type McpAuthConfigErrorCode =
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
