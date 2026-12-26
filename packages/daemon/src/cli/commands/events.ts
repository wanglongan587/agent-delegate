import { WsServerFrameSchema } from '@agent-delegate/contracts';
import type WebSocket from 'ws';
import { readDaemonInfo } from '../../config/daemon-info.js';
import { readDaemonToken } from '../../config/daemon-token.js';
import { resolveStatePaths } from '../../config/state-paths.js';
import { formatHostForUrl, formatHostHeader } from '../../security/loopback.js';
import { attachEpipeGuard, writeErrorLine, writeJsonLine, writeStreamSafe } from '../io.js';
import type { CliCommandSpec, CliExecutionContext } from '../registry.js';

function rawDataToUtf8(rawData: WebSocket.RawData): string {
  if (Buffer.isBuffer(rawData)) {
    return rawData.toString('utf8');
  }
  if (Array.isArray(rawData)) {
    return Buffer.concat(rawData).toString('utf8');
  }
  if (rawData instanceof ArrayBuffer) {
    return Buffer.from(rawData).toString('utf8');
  }
  return '';
}

function closeWsGracefully(ws: WebSocket, code: number, reason: string): Promise<void> {
  if (ws.readyState === ws.CLOSED) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(fallbackTimer);
      resolve();
    };

    ws.once('close', finish);

    const fallbackTimer = setTimeout(() => {
      if (ws.readyState !== ws.CLOSED) {
        try {
          ws.terminate();
        } catch {
          // Ignore terminate errors.
        }
      }
      finish();
    }, 200);

    try {
      if (ws.readyState === ws.OPEN) {
        ws.close(code, reason);
      } else {
        ws.terminate();
        finish();
      }
    } catch {
      try {
        ws.terminate();
      } catch {
        // Ignore.
      }
      finish();
    }
  });
}

async function handleEventsWatchCommand(ctx: CliExecutionContext): Promise<number> {
  const afterSeqOpt = ctx.options['after-seq'] as number | undefined;
  const limitOpt = ctx.options['limit'] as number | undefined;
  const replayOnly = ctx.options['replay-only'] === true;

  let tokenForRedaction: string | null = null;
  try {
    const paths = resolveStatePaths(ctx.global.stateDir, ctx.env);
    const info = readDaemonInfo(paths);
    if (info === null) {
      writeErrorLine(ctx.stderr, `Daemon is not running (missing ${paths.daemonInfoPath}).`);
      return 1;
    }

    const token = readDaemonToken(paths);
    tokenForRedaction = token;
    if (token === null) {
      writeErrorLine(ctx.stderr, `Missing daemon authentication token at ${paths.tokenPath}.`);
      return 1;
    }

    const effectiveAfterSeq =
      afterSeqOpt !== undefined ? afterSeqOpt : replayOnly ? 0 : undefined;

    const querySuffix =
      effectiveAfterSeq !== undefined ? `?after_seq=${effectiveAfterSeq}` : '';
    const wsUrl = `ws://${formatHostForUrl(info.host)}:${info.port}/ws${querySuffix}`;

    // Lazily load pure-JS `ws` only when running `events watch`.
    const wsModule = await import('ws');
    const WsClient = wsModule.WebSocket;

    return await new Promise<number>((resolve) => {
      let settled = false;
      let emittedCount = 0;

      const ws = new WsClient(wsUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
          Host: formatHostHeader(info.host, info.port),
        },
        handshakeTimeout: 5000,
      });

      let wsClosed = false;
      let inFlightStdoutWrites = 0;
      let epipeGuardDetached = false;
      let detachScheduled = false;

      const cleanupSignalListeners = () => {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        if (ctx.signal) {
          ctx.signal.removeEventListener('abort', onSignal);
        }
      };

      const finish = (code: number, closeCode?: number, closeReason?: string) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupSignalListeners();
        const complete = () => {
          wsClosed = true;
          maybeScheduleEpipeDetach();
          resolve(code);
        };
        if (closeCode !== undefined) {
          void closeWsGracefully(ws, closeCode, closeReason ?? '').then(complete);
        } else {
          if (ws.readyState !== ws.CLOSED) {
            try {
              ws.terminate();
            } catch {
              // Ignore.
            }
          }
          complete();
        }
      };

      const onSignal = () => {
        finish(0, 1000, 'signal');
      };

      const removeEpipeGuard = attachEpipeGuard(ctx.stdout, () => {
        finish(0, 1000, 'epipe');
      });

      const detachEpipeGuardNow = () => {
        if (epipeGuardDetached) {
          return;
        }
        epipeGuardDetached = true;
        ctx.stdout.off('close', detachEpipeGuardNow);
        ctx.stdout.off('finish', detachEpipeGuardNow);
        removeEpipeGuard();
      };

      const maybeScheduleEpipeDetach = () => {
        if (
          epipeGuardDetached ||
          detachScheduled ||
          !settled ||
          !wsClosed ||
          inFlightStdoutWrites > 0
        ) {
          return;
        }
        detachScheduled = true;
        // Defer via setImmediate so any process.nextTick emitErrorNT(EPIPE) from libuv's
        // afterWriteDispatched is still suppressed before detaching the listener.
        const immediate = setImmediate(() => {
          detachScheduled = false;
          if (!epipeGuardDetached && settled && wsClosed && inFlightStdoutWrites === 0) {
            detachEpipeGuardNow();
          }
        });
        immediate.unref?.();
      };

      const onStdoutWriteComplete = (err?: Error | null) => {
        inFlightStdoutWrites = Math.max(0, inFlightStdoutWrites - 1);
        if ((err as NodeJS.ErrnoException | null)?.code === 'EPIPE') {
          finish(0, 1000, 'epipe');
        }
        maybeScheduleEpipeDetach();
      };

      ctx.stdout.once('close', detachEpipeGuardNow);
      ctx.stdout.once('finish', detachEpipeGuardNow);

      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
      if (ctx.signal) {
        if (ctx.signal.aborted) {
          onSignal();
          return;
        }
        ctx.signal.addEventListener('abort', onSignal, { once: true });
      }

      ws.on('unexpected-response', (_req, res) => {
        const statusCode = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          if (chunks.length < 4) {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          const detail = Buffer.concat(chunks).toString('utf8').slice(0, 256);
          writeErrorLine(
            ctx.stderr,
            `WebSocket upgrade rejected (HTTP ${statusCode})${detail ? `: ${detail}` : '.'}`,
            token,
          );
          finish(1);
        });
        res.on('error', () => {
          writeErrorLine(ctx.stderr, `WebSocket upgrade rejected (HTTP ${statusCode}).`, token);
          finish(1);
        });
      });

      ws.on('error', (err) => {
        if (settled) {
          return;
        }
        writeErrorLine(ctx.stderr, `WebSocket error: ${err.message}`, token);
        finish(1);
      });

      ws.on('message', (rawData, isBinary) => {
        if (settled) {
          return;
        }
        if (isBinary) {
          writeErrorLine(ctx.stderr, 'Received unexpected binary frame from daemon.', token);
          finish(1, 1003, 'unexpected_binary');
          return;
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawDataToUtf8(rawData));
        } catch {
          writeErrorLine(ctx.stderr, 'Received invalid JSON frame from daemon.', token);
          finish(1, 1002, 'invalid_json');
          return;
        }

        const parsed = WsServerFrameSchema.safeParse(parsedJson);
        if (!parsed.success) {
          writeErrorLine(ctx.stderr, 'Received invalid WebSocket server frame.', token);
          finish(1, 1002, 'invalid_frame');
          return;
        }

        const frame = parsed.data;
        switch (frame.type) {
          case 'authenticated':
          case 'pong':
            break;

          case 'replay_truncated':
            writeStreamSafe(
              ctx.stderr,
              `Warning: event replay truncated (requested_after_seq=${frame.requested_after_seq}, earliest_seq_id=${frame.earliest_seq_id}, latest_seq_id=${frame.latest_seq_id}).\n`,
            );
            break;

          case 'event': {
            if (limitOpt !== undefined && emittedCount >= limitOpt) {
              return;
            }
            inFlightStdoutWrites += 1;
            const ok = ctx.global.json
              ? writeJsonLine(ctx.stdout, frame.event, onStdoutWriteComplete)
              : writeStreamSafe(
                  ctx.stdout,
                  `[#${frame.event.seq_id}] ${frame.event.created_at} ${frame.event.event_type}${frame.event.run_id ? ` run=${frame.event.run_id}` : ''} ${JSON.stringify(frame.event.payload)}\n`,
                  onStdoutWriteComplete,
                );
            if (!ok) {
              finish(0, 1000, 'epipe');
              return;
            }
            emittedCount += 1;
            if (limitOpt !== undefined && emittedCount >= limitOpt) {
              finish(0, 1000, 'limit_reached');
            }
            break;
          }

          case 'replay_complete':
            if (replayOnly) {
              finish(0, 1000, 'replay_complete');
            }
            break;

          case 'error':
            writeErrorLine(ctx.stderr, `Daemon WS error [${frame.code}]: ${frame.message}`, token);
            finish(1, 1000, 'server_error');
            break;
        }
      });

      ws.on('close', (code, reasonBuf) => {
        if (settled) {
          return;
        }
        const reasonText = reasonBuf.toString('utf8');
        if (code === 1000 && !replayOnly && limitOpt === undefined) {
          finish(0);
          return;
        }
        writeErrorLine(
          ctx.stderr,
          `WebSocket closed unexpectedly (code=${code}${reasonText ? `, reason=${reasonText}` : ''}).`,
          token,
        );
        finish(1);
      });
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErrorLine(ctx.stderr, msg, tokenForRedaction);
    return 1;
  }
}

export const EVENTS_WATCH_COMMAND_SPEC: CliCommandSpec = {
  path: ['events', 'watch'],
  summary: 'Stream live and/or replayed EventEnvelope records from daemon /ws',
  usage: 'events watch [--after-seq <n>] [--replay-only] [--limit <n>] [--json]',
  options: [
    {
      name: 'after-seq',
      type: 'integer',
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
      description: 'Replay events strictly after this seq_id before streaming live',
    },
    {
      name: 'replay-only',
      type: 'boolean',
      description: 'Exit cleanly after replay_complete (defaults --after-seq to 0 if omitted)',
    },
    {
      name: 'limit',
      type: 'integer',
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
      description: 'Maximum number of events to emit before exiting cleanly',
    },
  ],
  minPositionals: 0,
  maxPositionals: 0,
  handler: handleEventsWatchCommand,
};
