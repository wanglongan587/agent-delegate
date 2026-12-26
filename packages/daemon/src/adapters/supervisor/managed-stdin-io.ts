import type { Writable } from 'node:stream';

export function createManagedStdinControls(
  stdin: Writable,
  runId: string,
): {
  readonly writeStdin: (chunk: string | Uint8Array) => Promise<void>;
  readonly closeStdin: () => Promise<void>;
} {
  let stdinClosed = false;
  let lastStdinError: Error | null = null;
  stdin.on('error', (err) => {
    lastStdinError = err;
    stdinClosed = true;
  });
  stdin.on('close', () => {
    stdinClosed = true;
  });

  const writeStdin = async (chunk: string | Uint8Array): Promise<void> => {
    if (stdinClosed || stdin.destroyed || stdin.writableEnded) {
      throw lastStdinError ?? new Error(`Cannot write to closed stdin for run "${runId}".`);
    }

    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.byteLength === 0) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let waitingForDrain = false;
      let writeCallbackDone = false;

      const cleanup = (): void => {
        stdin.off('drain', onDrain);
        stdin.off('finish', onFinish);
        stdin.off('error', onError);
        stdin.off('close', onClose);
      };

      const finishOk = (): void => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve();
        }
      };

      const finishErr = (err: Error): void => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      };

      const onDrain = (): void => {
        waitingForDrain = false;
        if (writeCallbackDone) {
          finishOk();
        }
      };

      const onFinish = (): void => {
        waitingForDrain = false;
        if (writeCallbackDone) {
          finishOk();
        }
      };

      const onError = (err: Error): void => {
        finishErr(err);
      };

      const onClose = (): void => {
        if (writeCallbackDone && stdin.writableFinished && lastStdinError === null) {
          finishOk();
          return;
        }
        finishErr(
          lastStdinError ?? new Error(`Child stdin closed during write for run "${runId}".`),
        );
      };

      stdin.once('error', onError);
      stdin.once('close', onClose);
      stdin.once('finish', onFinish);

      let canContinue: boolean;
      try {
        canContinue = stdin.write(buf, (err) => {
          if (err) {
            finishErr(err);
            return;
          }
          writeCallbackDone = true;
          if (!waitingForDrain || stdin.writableFinished) {
            finishOk();
          }
        });
      } catch (err) {
        finishErr(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      if (!canContinue && !settled) {
        if (writeCallbackDone && stdin.writableFinished) {
          finishOk();
        } else {
          waitingForDrain = true;
          stdin.once('drain', onDrain);
        }
      }
    });
  };

  const closeStdin = async (): Promise<void> => {
    if (stdinClosed || stdin.destroyed || stdin.writableEnded) {
      stdinClosed = true;
      return;
    }
    stdinClosed = true;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (!settled) {
          settled = true;
          stdin.off('finish', done);
          stdin.off('close', done);
          stdin.off('error', done);
          resolve();
        }
      };
      stdin.once('finish', done);
      stdin.once('close', done);
      stdin.once('error', done);
      try {
        stdin.end();
      } catch {
        done();
      }
    });
  };

  return { writeStdin, closeStdin };
}
