import type { Writable } from 'node:stream';

export interface CliOutputStreams {
  readonly stdout: Writable;
  readonly stderr: Writable;
}

const BEARER_SECRET_REGEX = /Bearer\s+[^\s"'`,;]+/gi;

/**
 * Redacts `daemonToken` and any `Bearer <token>` substring before writing diagnostic messages.
 */
export function sanitizeSecretText(text: string, secret?: string | null): string {
  let sanitized = text;
  if (typeof secret === 'string' && secret.length > 0) {
    sanitized = sanitized.split(secret).join('[REDACTED]');
  }
  sanitized = sanitized.replace(BEARER_SECRET_REGEX, 'Bearer [REDACTED]');
  return sanitized;
}

/**
 * Writes text to a stream while tolerating broken pipes (`EPIPE`) cleanly.
 */
export function writeStreamSafe(
  stream: Writable,
  text: string,
  onComplete?: (err?: Error | null) => void,
): boolean {
  let completed = false;
  const done = (err?: Error | null) => {
    if (completed) {
      return;
    }
    completed = true;
    onComplete?.(err);
  };

  if (stream.destroyed || stream.writableEnded) {
    done();
    return false;
  }
  try {
    stream.write(text, done);
    return true;
  } catch (err) {
    done(err as Error);
    if ((err as NodeJS.ErrnoException | null)?.code === 'EPIPE') {
      return false;
    }
    throw err;
  }
}

/**
 * Installs a removable `EPIPE` error suppressor on a writable output stream (useful for piped NDJSON).
 */
export function attachEpipeGuard(
  stream: Writable,
  onBrokenPipe?: () => void,
): () => void {
  const onError = (err: NodeJS.ErrnoException) => {
    if (err?.code === 'EPIPE') {
      onBrokenPipe?.();
      return;
    }
    throw err;
  };
  stream.on('error', onError);
  return () => {
    stream.off('error', onError);
  };
}

export function writeJsonLine(
  stdout: Writable,
  value: unknown,
  onComplete?: (err?: Error | null) => void,
): boolean {
  return writeStreamSafe(stdout, `${JSON.stringify(value)}\n`, onComplete);
}

export function writeErrorLine(
  stderr: Writable,
  message: string,
  secret?: string | null,
): void {
  const safe = sanitizeSecretText(message, secret);
  writeStreamSafe(stderr, `Error: ${safe}\n`);
}
