export class DaemonServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    options?: { readonly details?: unknown; readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DaemonServiceError';
    this.statusCode = statusCode;
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

function getSqliteErrcode(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null || !('errcode' in err)) {
    return undefined;
  }
  const value: unknown = err.errcode;
  return typeof value === 'number' ? value : undefined;
}

function getErrorMessage(err: unknown): string | undefined {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const value: unknown = err.message;
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

/**
 * Returns true when `err` represents a SQLite `FOREIGN KEY constraint failed` error
 * (`SQLITE_CONSTRAINT_FOREIGNKEY` = `787`, or matching error message).
 */
export function isSqliteForeignKeyError(err: unknown): boolean {
  const errcode = getSqliteErrcode(err);
  if (errcode === 787) {
    return true;
  }
  const message = getErrorMessage(err);
  return message !== undefined && /FOREIGN KEY constraint failed/i.test(message);
}

/**
 * Returns true when `err` represents a SQLite `UNIQUE constraint failed` error
 * (`SQLITE_CONSTRAINT_UNIQUE` = `2067`, `SQLITE_CONSTRAINT_PRIMARYKEY` = `1555`,
 * or matching error message).
 */
export function isSqliteUniqueError(err: unknown): boolean {
  const errcode = getSqliteErrcode(err);
  if (errcode === 2067 || errcode === 1555) {
    return true;
  }
  const message = getErrorMessage(err);
  return message !== undefined && /UNIQUE constraint failed/i.test(message);
}
