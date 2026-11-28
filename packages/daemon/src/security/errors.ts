export type LoopbackSecurityErrorCode =
  | 'INVALID_BIND_HOST'
  | 'NON_LOOPBACK_BOUND_ADDRESS'
  | 'INVALID_LISTEN_PORT'
  | 'INVALID_ALLOWED_ORIGIN'
  | 'INVALID_DAEMON_TOKEN_CONFIG';

export class LoopbackSecurityError extends Error {
  readonly code: LoopbackSecurityErrorCode;

  constructor(
    code: LoopbackSecurityErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = 'LoopbackSecurityError';
    this.code = code;
  }
}
