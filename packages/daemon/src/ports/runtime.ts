interface TextLineSink {
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
  write(chunk: string): unknown;
}

/**
 * Writes one line + `\n` to a text stream sink (`process.stderr`). Best-effort: a destroyed/ended
 * stream or a write error must never turn an error handler into a secondary crash.
 */
export function writeStderrLine(stderr: TextLineSink, line: string): boolean {
  if (stderr.destroyed === true || stderr.writableEnded === true) {
    return false;
  }
  try {
    stderr.write(`${line}\n`);
    return true;
  } catch {
    return false;
  }
}
