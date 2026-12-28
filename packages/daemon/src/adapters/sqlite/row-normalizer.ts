import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';

export interface RunResult {
  readonly changes: number;
  readonly lastInsertRowid: number;
}

export interface SqliteStoreLike {
  readonly dbPath: string;
  readonly isOpen: boolean;
  withTransaction<T>(fn: () => T): T;
  queryOne<T extends Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T | null;
  queryAll<T extends Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T[];
  run(sql: string, ...params: SQLInputValue[]): RunResult;
  exec(sql: string): void;
}

/**
 * Converts a `node:sqlite` null-prototype row (`Object.create(null)`) into a standard plain
 * JavaScript object inheriting from `Object.prototype` so `hasOwnProperty`, `deepStrictEqual`,
 * Zod validation, and JSON serialization behave predictably.
 */
export function normalizeRow<T extends Record<string, unknown>>(
  row: Record<string, SQLOutputValue>,
): T {
  return Object.assign({}, row) as T;
}

export function normalizeRows<T extends Record<string, unknown>>(
  rows: readonly Record<string, SQLOutputValue>[],
): T[] {
  return rows.map((row) => normalizeRow<T>(row));
}

export function toSqliteBool(value: boolean): 0 | 1 {
  return value ? 1 : 0;
}

export function fromSqliteBool(value: unknown, fieldName: string): boolean {
  if (value === 0 || value === 0n) {
    return false;
  }
  if (value === 1 || value === 1n) {
    return true;
  }
  throw new TypeError(`Invalid SQLite boolean value for "${fieldName}": ${String(value)}`);
}

export function toSafeInt(value: number | bigint, fieldName = 'integer'): number {
  const num = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(num)) {
    throw new RangeError(`Value for "${fieldName}" is not a safe integer: ${String(value)}`);
  }
  return num;
}

export function parseJsonColumn<T>(raw: unknown, fieldName: string): T {
  if (typeof raw !== 'string') {
    throw new TypeError(`Expected JSON string in column "${fieldName}", got ${typeof raw}.`);
  }
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new SyntaxError(
      `Failed to parse JSON in column "${fieldName}": ${(err as Error).message}`,
      {
        cause: err,
      },
    );
  }
}

export function expectString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`Expected string in column "${fieldName}", got ${typeof value}.`);
  }
  return value;
}

export function expectNullableString(value: unknown, fieldName: string): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new TypeError(`Expected string | null in column "${fieldName}", got ${typeof value}.`);
  }
  return value;
}

export function expectInt(value: unknown, fieldName: string): number {
  if (typeof value === 'number' || typeof value === 'bigint') {
    return toSafeInt(value, fieldName);
  }
  throw new TypeError(`Expected integer in column "${fieldName}", got ${typeof value}.`);
}

export function expectNullableInt(value: unknown, fieldName: string): number | null {
  if (value === null) {
    return null;
  }
  return expectInt(value, fieldName);
}
