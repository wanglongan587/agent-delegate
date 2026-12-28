import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RawLogPointerSchema } from '@agent-delegate/contracts';
import {
  initializeStateRoot,
  isPosixPlatform,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  StateRootSecurityError,
} from '../../config/index.js';
import { SqliteStore } from '../sqlite/index.js';
import {
  ByteOffsetLineFramer,
  LogPointerMismatchError,
  type OversizedLineInfo,
  prepareRunLogFiles,
  PrivateLogFileWriter,
  ProcessSupervisor,
  readRawLogPointer,
  readRawLogPointerUtf8,
  type StdoutLineFrame,
} from './index.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('F7: Bidirectional Stdio & Raw Buffer (0x0a) Byte-Offset Streamer', () => {
  it('maintains 100% exact payload-only byteOffset/byteLength across 1, 2, 3, 5, 7, and 64KiB chunk splits of multi-byte UTF-8, CRLF, empty lines, invalid UTF-8, and EOF', () => {
    const tmp = makeTempDir('ad-f7-framer-');
    try {
      const linesSpec: Array<{
        raw: Buffer;
        expectedTerminator: 'lf' | 'crlf' | 'eof';
        termBytes: Buffer;
      }> = [
        {
          raw: Buffer.from('{"type":"text","msg":"hello ascii"}', 'utf8'),
          expectedTerminator: 'lf',
          termBytes: Buffer.from('\n'),
        },
        {
          raw: Buffer.from('{"emoji":"🚀🔥👨‍👩‍👧‍👦","cjk":"中文测试🎉","latin":"café"}', 'utf8'),
          expectedTerminator: 'crlf',
          termBytes: Buffer.from('\r\n'),
        },
        { raw: Buffer.alloc(0), expectedTerminator: 'lf', termBytes: Buffer.from('\n') },
        { raw: Buffer.alloc(0), expectedTerminator: 'crlf', termBytes: Buffer.from('\r\n') },
        {
          raw: Buffer.from('mid\rcarriage\r', 'utf8'),
          expectedTerminator: 'crlf',
          termBytes: Buffer.from('\r\n'),
        }, // \r\r\n strips AT MOST one \r
        {
          raw: Buffer.from([0x61, 0xff, 0xfe, 0x62]),
          expectedTerminator: 'lf',
          termBytes: Buffer.from('\n'),
        }, // invalid UTF-8 bytes
        {
          raw: Buffer.from('final-eof-with-trailing-cr\r', 'utf8'),
          expectedTerminator: 'eof',
          termBytes: Buffer.alloc(0),
        },
      ];

      const fullPayload = Buffer.concat(linesSpec.flatMap((s) => [s.raw, s.termBytes]));

      for (const chunkSize of [1, 2, 3, 5, 7, 65536]) {
        const logPath = path.join(tmp, `chunk-${chunkSize}.jsonl`);
        const writer = new PrivateLogFileWriter(logPath);
        const frames: StdoutLineFrame[] = [];
        const framer = new ByteOffsetLineFramer({
          filePath: logPath,
          onLine: (frame) => {
            // Live disk round-trip invariant INSIDE callback
            RawLogPointerSchema.parse({
              filePath: frame.filePath,
              byteOffset: frame.byteOffset,
              byteLength: frame.byteLength,
            });
            const diskBuf = readRawLogPointer(frame);
            assert.equal(diskBuf.byteLength, frame.byteLength);
            assert.equal(diskBuf.toString('utf8'), frame.line);
            frames.push(frame);
          },
        });

        try {
          // Reuse a single scratch buffer to verify ByteOffsetLineFramer never aliases mutable caller buffers
          const scratch = Buffer.allocUnsafe(chunkSize);
          for (let offset = 0; offset < fullPayload.length; offset += chunkSize) {
            const len = Math.min(chunkSize, fullPayload.length - offset);
            fullPayload.copy(scratch, 0, offset, offset + len);
            const slice = scratch.subarray(0, len);
            writer.write(slice);
            framer.push(slice);
            // Overwrite scratch immediately after push to prove caller mutation cannot corrupt pending chunks
            scratch.fill(0x58);
          }
          framer.flush();
          // Idempotent flush must not emit duplicate EOF line
          framer.flush();
        } finally {
          writer.syncAndClose();
          // Idempotent close
          writer.syncAndClose();
        }

        assert.equal(framer.totalBytes, fullPayload.byteLength);
        assert.equal(frames.length, linesSpec.length, `chunkSize=${chunkSize}`);

        let expectedOffset = 0;
        for (let i = 0; i < linesSpec.length; i += 1) {
          const spec = linesSpec[i]!;
          const frame = frames[i]!;
          assert.equal(
            frame.byteOffset,
            expectedOffset,
            `line ${i} offset (chunkSize=${chunkSize})`,
          );
          assert.equal(
            frame.byteLength,
            spec.raw.byteLength,
            `line ${i} byteLength (chunkSize=${chunkSize})`,
          );
          assert.equal(frame.terminatedBy, spec.expectedTerminator, `line ${i} terminator`);
          assert.equal(frame.line, spec.raw.toString('utf8'), `line ${i} utf8 text`);
          assert.deepEqual(readRawLogPointer(frame), spec.raw, `line ${i} exact raw bytes on disk`);
          expectedOffset += spec.raw.byteLength + spec.termBytes.byteLength;
        }
      }

      // Clean EOF immediately after \n must emit ZERO phantom trailing empty lines
      const cleanPath = path.join(tmp, 'clean.jsonl');
      const cleanFrames: StdoutLineFrame[] = [];
      const cleanFramer = new ByteOffsetLineFramer({
        filePath: cleanPath,
        onLine: (f) => cleanFrames.push(f),
      });
      cleanFramer.push(Buffer.from('one\ntwo\n', 'utf8'));
      cleanFramer.flush();
      assert.deepEqual(
        cleanFrames.map((f) => f.line),
        ['one', 'two'],
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles maxLineBytes exact CRLF split boundaries and recovers exact offsets after oversized lines', () => {
    const tmp = makeTempDir('ad-f7-oversize-');
    try {
      // 1. Exact maxLineBytes=10 + split "\r" + "\n" -> normal CRLF line (NOT oversized!)
      const crlfPath = path.join(tmp, 'exact-crlf.jsonl');
      const writer1 = new PrivateLogFileWriter(crlfPath);
      const frames1: StdoutLineFrame[] = [];
      const oversized1: OversizedLineInfo[] = [];
      const framer1 = new ByteOffsetLineFramer({
        filePath: crlfPath,
        maxLineBytes: 10,
        onLine: (f) => frames1.push(f),
        onOversizedLine: (o) => oversized1.push(o),
      });

      const chunks1 = [
        Buffer.from('0123456789', 'utf8'), // 10 bytes
        Buffer.from('\r', 'utf8'), // 11th byte is trailing CR
        Buffer.from('\n', 'utf8'), // LF completes exact 10-byte payload!
        Buffer.from('after\n', 'utf8'),
      ];
      for (const c of chunks1) {
        writer1.write(c);
        framer1.push(c);
      }
      framer1.flush();
      writer1.syncAndClose();

      assert.equal(oversized1.length, 0);
      assert.equal(frames1.length, 2);
      assert.equal(frames1[0]?.line, '0123456789');
      assert.equal(frames1[0]?.byteOffset, 0);
      assert.equal(frames1[0]?.byteLength, 10);
      assert.equal(frames1[0]?.terminatedBy, 'crlf');
      assert.equal(frames1[1]?.line, 'after');
      assert.equal(frames1[1]?.byteOffset, 12);
      assert.equal(readRawLogPointerUtf8(frames1[0]!), '0123456789');
      assert.equal(readRawLogPointerUtf8(frames1[1]!), 'after');

      // 2. Exact maxLineBytes=10 + "\r" + EOF (no "\n") -> oversized (11 payload bytes!)
      const eofPath = path.join(tmp, 'cr-eof.jsonl');
      const frames2: StdoutLineFrame[] = [];
      const oversized2: OversizedLineInfo[] = [];
      const framer2 = new ByteOffsetLineFramer({
        filePath: eofPath,
        maxLineBytes: 10,
        onLine: (f) => frames2.push(f),
        onOversizedLine: (o) => oversized2.push(o),
      });
      framer2.push(Buffer.from('0123456789\r', 'utf8'));
      framer2.flush();
      assert.equal(frames2.length, 0);
      assert.equal(oversized2.length, 1);
      assert.equal(oversized2[0]?.byteOffset, 0);
      assert.equal(oversized2[0]?.byteLength, 11);
      assert.equal(oversized2[0]?.terminatedBy, 'eof');

      // 3. Exact maxLineBytes=10 + "\r" + "x\n" -> oversized (12 payload bytes!)
      const crxFrames: StdoutLineFrame[] = [];
      const crxOversized: OversizedLineInfo[] = [];
      const framer3 = new ByteOffsetLineFramer({
        filePath: path.join(tmp, 'cr-x.jsonl'),
        maxLineBytes: 10,
        onLine: (f) => crxFrames.push(f),
        onOversizedLine: (o) => crxOversized.push(o),
      });
      framer3.push(Buffer.from('0123456789\r', 'utf8'));
      framer3.push(Buffer.from('x\n', 'utf8'));
      framer3.flush();
      assert.equal(crxFrames.length, 0);
      assert.equal(crxOversized.length, 1);
      assert.equal(crxOversized[0]?.byteLength, 12);
      assert.equal(crxOversized[0]?.terminatedBy, 'lf');

      // 4. Giant 128KiB line followed by normal JSONL line: disk keeps all bytes verbatim and next offset is exact
      const giantPath = path.join(tmp, 'giant.jsonl');
      const writer4 = new PrivateLogFileWriter(giantPath);
      const frames4: StdoutLineFrame[] = [];
      const oversized4: OversizedLineInfo[] = [];
      const framer4 = new ByteOffsetLineFramer({
        filePath: giantPath,
        maxLineBytes: 1024,
        onLine: (f) => frames4.push(f),
        onOversizedLine: (o) => oversized4.push(o),
      });

      const giantLine = Buffer.alloc(128 * 1024, 0x61); // 128 KiB of 'a'
      const afterLine = Buffer.from('{"ok":true,"emoji":"🎯"}\n', 'utf8');
      const fullGiant = Buffer.concat([
        Buffer.from('before\n', 'utf8'),
        giantLine,
        Buffer.from('\r\n', 'utf8'),
        afterLine,
      ]);

      for (let off = 0; off < fullGiant.length; off += 4096) {
        const piece = fullGiant.subarray(off, Math.min(off + 4096, fullGiant.length));
        writer4.write(piece);
        framer4.push(piece);
      }
      framer4.flush();
      writer4.syncAndClose();

      assert.equal(oversized4.length, 1);
      assert.equal(oversized4[0]?.byteOffset, 7);
      assert.equal(oversized4[0]?.byteLength, 128 * 1024);
      assert.equal(oversized4[0]?.terminatedBy, 'crlf');
      assert.equal(frames4.length, 2);
      assert.equal(frames4[0]?.line, 'before');
      assert.equal(frames4[1]?.line, '{"ok":true,"emoji":"🎯"}');
      assert.equal(frames4[1]?.byteOffset, 7 + 128 * 1024 + 2);
      assert.equal(readRawLogPointerUtf8(frames4[1]!), '{"ok":true,"emoji":"🎯"}');
      assert.equal(readRawLogPointer(oversized4[0]!).byteLength, 128 * 1024);

      // Out-of-bounds RawLogPointer checks (both non-zero length and zero-length past EOF)
      assert.throws(
        () =>
          readRawLogPointer({
            filePath: giantPath,
            byteOffset: fullGiant.length + 1,
            byteLength: 0,
          }),
        RangeError,
      );
      assert.throws(
        () =>
          readRawLogPointer({
            filePath: giantPath,
            byteOffset: fullGiant.length - 2,
            byteLength: 10,
          }),
        RangeError,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('streams bidirectional child stdin/stdout/stderr with live RawLogPointer reads, backpressure, EPIPE safety, and 0700/0600 permissions', async () => {
    const tmp = makeTempDir('ad-f7-child-');
    let store: SqliteStore | undefined;
    try {
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      store = new SqliteStore({ dbPath: paths.dbPath });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        eventsRepo: store.repos.eventsLog,
        backend: 'process_group',
      });

      // 1. Bidirectional child echoing lines + stderr + live RawLogPointer disk read INSIDE onStdoutLine
      const echoScript = [
        'let buf = "";',
        'process.stderr.write("boot-stderr\\n");',
        'process.stdin.on("data", (chunk) => {',
        '  buf += chunk.toString("utf8");',
        '  let idx;',
        '  while ((idx = buf.indexOf("\\n")) !== -1) {',
        '    const line = buf.slice(0, idx);',
        '    buf = buf.slice(idx + 1);',
        '    process.stdout.write(JSON.stringify({ echo: line }) + "\\n");',
        '  }',
        '});',
        'process.stdin.on("end", () => {',
        '  process.stderr.write("done-stderr\\n");',
        '  process.stdout.write("{\\"eof\\":true}");',
        '});',
      ].join('\n');

      const seenFrames: StdoutLineFrame[] = [];
      let asyncCallbacksCompleted = 0;

      const handle = await supervisor.spawnManaged({
        runId: 'run_f7_bidi',
        command: process.execPath,
        args: ['-e', echoScript],
        cwd: tmp,
        onStdoutLine: async (frame) => {
          // Verify synchronous log write happened BEFORE callback fired (live read while child is running!)
          const liveFromDisk = readRawLogPointerUtf8(frame);
          assert.equal(liveFromDisk, frame.line);
          await new Promise((r) => setTimeout(r, 2));
          seenFrames.push(frame);
          asyncCallbacksCompleted += 1;
        },
      });

      // Send multi-byte UTF-8 and large >256 KiB payload to exercise backpressure
      const payloadLines = [
        'hello 🚀 世界',
        'A'.repeat(128 * 1024),
        'B'.repeat(128 * 1024),
        'final line',
      ];
      for (const line of payloadLines) {
        await handle.writeStdin(`${line}\n`);
      }
      await handle.closeStdin();
      // Idempotent second closeStdin
      await handle.closeStdin();

      const exitRes = await handle.wait();
      assert.equal(exitRes.status, 'completed');
      assert.equal(exitRes.exitCode, 0);
      assert.equal(asyncCallbacksCompleted, payloadLines.length + 1);
      assert.equal(seenFrames.length, payloadLines.length + 1);

      for (let i = 0; i < payloadLines.length; i += 1) {
        const parsed = JSON.parse(seenFrames[i]!.line) as { echo: string };
        assert.equal(parsed.echo, payloadLines[i]);
      }
      assert.equal(seenFrames[payloadLines.length]?.line, '{"eof":true}');
      assert.equal(seenFrames[payloadLines.length]?.terminatedBy, 'eof');

      // Verify strict 0700 dir and 0600 log permissions + stderr contents
      const runLogDir = path.dirname(exitRes.logPath);
      if (isPosixPlatform()) {
        assert.equal(fs.lstatSync(runLogDir).mode & 0o777, PRIVATE_DIR_MODE);
        assert.equal(fs.lstatSync(exitRes.logPath).mode & 0o777, PRIVATE_FILE_MODE);
        assert.equal(fs.lstatSync(exitRes.stderrPath).mode & 0o777, PRIVATE_FILE_MODE);
      }
      assert.equal(fs.readFileSync(exitRes.stderrPath, 'utf8'), 'boot-stderr\ndone-stderr\n');

      // 2. Early-exit EPIPE safety: writing to stdin after child exits must reject cleanly without crashing
      const fastHandle = await supervisor.spawnManaged({
        runId: 'run_f7_epipe',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        cwd: tmp,
      });
      const fastRes = await fastHandle.wait();
      assert.equal(fastRes.status, 'completed');

      await assert.rejects(
        () => fastHandle.writeStdin('x'.repeat(65536)),
        /closed|EPIPE|ERR_STREAM|destroyed/i,
      );
      await fastHandle.closeStdin();
    } finally {
      store?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F7 regressions: rejects pre-planted FIFO immediately without deadlocking, guards readRawLogPointer against OOM & symlinks, and keeps ByteOffsetLineFramer state consistent after callback throws', () => {
    const tmp = makeTempDir('ad-f7-sec-');
    try {
      // 1. Pre-planted FIFO at agent.jsonl must reject immediately (< 500ms) with NOT_A_REGULAR_FILE
      if (isPosixPlatform()) {
        const logsDir = path.join(tmp, 'logs');
        const fifoRunDir = path.join(logsDir, 'run_fifo');
        fs.mkdirSync(fifoRunDir, { recursive: true, mode: 0o700 });
        const fifoPath = path.join(fifoRunDir, 'agent.jsonl');
        execFileSync('mkfifo', ['-m', '0600', fifoPath]);

        const t0 = Date.now();
        assert.throws(
          () => new PrivateLogFileWriter(fifoPath),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
        );
        assert.throws(
          () => prepareRunLogFiles(logsDir, 'run_fifo'),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
        );
        const elapsedMs = Date.now() - t0;
        assert.ok(elapsedMs < 500, `FIFO rejection must be immediate (took ${elapsedMs}ms)`);
      }

      // 2. readRawLogPointer pre-allocation OOM guard & symlink SYMLINK_REJECTED consistency
      const realLog = path.join(tmp, 'small.jsonl');
      fs.writeFileSync(realLog, '{"ok":1}\n', { mode: 0o600 });

      assert.throws(
        () =>
          readRawLogPointer({
            filePath: realLog,
            byteOffset: 0,
            byteLength: Number.MAX_SAFE_INTEGER,
          }),
        RangeError,
      );

      if (isPosixPlatform()) {
        const symLog = path.join(tmp, 'sym.jsonl');
        fs.symlinkSync(realLog, symLog);
        assert.throws(
          () => readRawLogPointer({ filePath: symLog, byteOffset: 0, byteLength: 4 }),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );

        const danglingSym = path.join(tmp, 'dangling.jsonl');
        fs.symlinkSync(path.join(tmp, 'nonexistent.jsonl'), danglingSym);
        assert.throws(
          () => readRawLogPointer({ filePath: danglingSym, byteOffset: 0, byteLength: 0 }),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
      }

      // 3. Direct ByteOffsetLineFramer callback throw leaves offsets/buffers consistent for subsequent pushes
      const received: StdoutLineFrame[] = [];
      let shouldThrow = true;
      const framer = new ByteOffsetLineFramer({
        filePath: realLog,
        onLine: (frame) => {
          if (shouldThrow) {
            shouldThrow = false;
            throw new Error('direct-caller-boom');
          }
          received.push(frame);
        },
      });
      assert.throws(() => framer.push(Buffer.from('first\n', 'utf8')), /direct-caller-boom/);
      framer.push(Buffer.from('second\n', 'utf8'));
      framer.flush();
      assert.equal(received.length, 1);
      assert.equal(received[0]?.line, 'second');
      assert.equal(received[0]?.byteOffset, 6);
      assert.equal(received[0]?.byteLength, 6);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Blocker-1 / Bug 2 & writeStdin+closeStdin regressions: throwing/rejecting stdio callbacks emit ZERO unhandledRejection events and concurrent unawaited writeStdin + closeStdin delivers 100% of bytes', async () => {
    const tmp = makeTempDir('ad-f7-cb-');
    let store: SqliteStore | undefined;
    const unhandledErrors: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledErrors.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      store = new SqliteStore({ dbPath: paths.dbPath });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        backend: 'process_group',
      });

      // 1. Both sync-throwing and async-rejecting onStdoutLine, onOversizedStdoutLine, and onStderrChunk
      const streamScript = `
        process.stdout.write('line1\\n');
        process.stderr.write('err1\\n');
        setTimeout(() => {
          process.stdout.write('line2\\n');
          process.stdout.write('${'X'.repeat(64)}\\n');
          process.stderr.write('err2\\n');
          setTimeout(() => {
            process.stdout.write('line3\\n');
            process.exit(0);
          }, 50);
        }, 100);
      `;

      const seenLines: string[] = [];
      let oversizedSeen = 0;
      let stderrSeen = 0;

      const handle = await supervisor.spawnManaged({
        runId: 'run_cb_resilience',
        command: process.execPath,
        args: ['-e', streamScript],
        cwd: tmp,
        maxLineBytes: 32,
        onStdoutLine: (frame) => {
          seenLines.push(frame.line);
          if (frame.line === 'line1') {
            throw new Error('sync-stdout-boom');
          }
          if (frame.line === 'line2') {
            return Promise.reject(new Error('async-stdout-boom'));
          }
          return undefined;
        },
        onOversizedStdoutLine: async () => {
          oversizedSeen += 1;
          throw new Error('async-oversized-boom');
        },
        onStderrChunk: () => {
          stderrSeen += 1;
          if (stderrSeen === 1) {
            throw new Error('sync-stderr-boom');
          }
          return Promise.reject(new Error('async-stderr-boom'));
        },
      });

      const res = await handle.wait();
      // Yield a tick to guarantee any stray unhandledRejection would have fired
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(unhandledErrors.length, 0, 'Must emit ZERO unhandledRejection events');
      assert.equal(res.status, 'completed');
      assert.equal(res.exitCode, 0);
      assert.deepEqual(seenLines, ['line1', 'line2', 'line3']);
      assert.equal(oversizedSeen, 1);
      assert.ok(stderrSeen >= 1);
      assert.equal(store.repos.processRuns.findById('run_cb_resilience')?.status, 'completed');
      assert.equal(fs.readFileSync(res.stderrPath, 'utf8'), 'err1\nerr2\n');

      // 2. Concurrent unawaited large writeStdin + immediate closeStdin delivers 100% of bytes cleanly
      const counterScript = `
        let total = 0;
        process.stdin.on('data', (chunk) => {
          total += chunk.length;
        });
        process.stdin.on('end', () => {
          process.stdout.write(String(total) + '\\n');
        });
      `;
      const outLines: string[] = [];
      const hWrite = await supervisor.spawnManaged({
        runId: 'run_unawaited_write_close',
        command: process.execPath,
        args: ['-e', counterScript],
        cwd: tmp,
        onStdoutLine: (frame) => {
          outLines.push(frame.line);
        },
      });
      const bigPayload = Buffer.alloc(512 * 1024, 0x61);
      const writePromise = hWrite.writeStdin(bigPayload);
      const closePromise = hWrite.closeStdin();
      await Promise.all([writePromise, closePromise]);
      const writeExit = await hWrite.wait();
      assert.equal(writeExit.status, 'completed');
      assert.deepEqual(outLines, [String(bigPayload.byteLength)]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      store?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F7-A regression: classifies 0o000 FIFOs (reader-less & active reader), 0o000 Unix domain sockets, and 0o000 dirs as NOT_A_REGULAR_FILE fast across PrivateLogFileWriter, prepareRunLogFiles, spawnManaged, and readRawLogPointer', async () => {
    const tmp = makeTempDir('ad-f7a-0000-');
    let store: SqliteStore | undefined;
    const openFds: number[] = [];
    const openServers: net.Server[] = [];
    const chmodRestorePaths: Array<{ target: string; mode: number }> = [];

    const assertNotRegularFileFast = (fn: () => unknown, label: string): void => {
      const t0 = Date.now();
      assert.throws(
        fn,
        (err: unknown) =>
          err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
        `Expected NOT_A_REGULAR_FILE for ${label}`,
      );
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 500, `${label} must reject fast (took ${elapsedMs}ms)`);
    };

    const assertNotRegularFileFastAsync = async (
      fn: () => Promise<unknown>,
      label: string,
    ): Promise<void> => {
      const t0 = Date.now();
      await assert.rejects(
        fn,
        (err: unknown) =>
          err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
        `Expected NOT_A_REGULAR_FILE for ${label}`,
      );
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 500, `${label} must reject fast (took ${elapsedMs}ms)`);
    };

    try {
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      store = new SqliteStore({ dbPath: paths.dbPath });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        backend: 'process_group',
      });

      const fileNames = ['agent.jsonl', 'stderr.log'] as const;

      if (isPosixPlatform()) {
        // 1. Reader-less 0o000 FIFO at agent.jsonl and stderr.log
        for (const fileName of fileNames) {
          const runId = `run_f7a_fifo_nr_${fileName.replace('.', '_')}`;
          const runDir = path.join(paths.logsDir, runId);
          fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
          const target = path.join(runDir, fileName);
          execFileSync('mkfifo', ['-m', '0000', target]);

          assertNotRegularFileFast(() => new PrivateLogFileWriter(target), `writer:${runId}`);
          assertNotRegularFileFast(
            () => prepareRunLogFiles(paths.logsDir, runId),
            `prepare:${runId}`,
          );
          await assertNotRegularFileFastAsync(
            () =>
              supervisor.spawnManaged({
                runId,
                command: process.execPath,
                args: ['-e', 'process.exit(0)'],
                cwd: tmp,
              }),
            `spawn:${runId}`,
          );
          assertNotRegularFileFast(
            () => readRawLogPointer({ filePath: target, byteOffset: 0, byteLength: 0 }),
            `readPointer:${runId}`,
          );
        }

        // 2. Active-reader 0o000 FIFO at agent.jsonl and stderr.log
        for (const fileName of fileNames) {
          const runId = `run_f7a_fifo_ar_${fileName.replace('.', '_')}`;
          const runDir = path.join(paths.logsDir, runId);
          fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
          const target = path.join(runDir, fileName);
          execFileSync('mkfifo', ['-m', '0600', target]);
          const readerFd = fs.openSync(
            target,
            fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
          );
          openFds.push(readerFd);
          fs.chmodSync(target, 0o000);

          assertNotRegularFileFast(() => new PrivateLogFileWriter(target), `writer:${runId}`);
          assertNotRegularFileFast(
            () => prepareRunLogFiles(paths.logsDir, runId),
            `prepare:${runId}`,
          );
          await assertNotRegularFileFastAsync(
            () =>
              supervisor.spawnManaged({
                runId,
                command: process.execPath,
                args: ['-e', 'process.exit(0)'],
                cwd: tmp,
              }),
            `spawn:${runId}`,
          );
          assertNotRegularFileFast(
            () => readRawLogPointer({ filePath: target, byteOffset: 0, byteLength: 0 }),
            `readPointer:${runId}`,
          );
        }

        // 3. 0o000 Unix domain socket at agent.jsonl and stderr.log
        for (const fileName of fileNames) {
          const runId = `run_f7a_sock_${fileName.replace('.', '_')}`;
          const runDir = path.join(paths.logsDir, runId);
          fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
          const target = path.join(runDir, fileName);
          const srv = net.createServer();
          await new Promise<void>((resolve, reject) => {
            srv.once('listening', () => resolve());
            srv.once('error', reject);
            srv.listen(target);
          });
          openServers.push(srv);
          fs.chmodSync(target, 0o000);

          assertNotRegularFileFast(() => new PrivateLogFileWriter(target), `writer:${runId}`);
          assertNotRegularFileFast(
            () => prepareRunLogFiles(paths.logsDir, runId),
            `prepare:${runId}`,
          );
          await assertNotRegularFileFastAsync(
            () =>
              supervisor.spawnManaged({
                runId,
                command: process.execPath,
                args: ['-e', 'process.exit(0)'],
                cwd: tmp,
              }),
            `spawn:${runId}`,
          );
          assertNotRegularFileFast(
            () => readRawLogPointer({ filePath: target, byteOffset: 0, byteLength: 0 }),
            `readPointer:${runId}`,
          );
        }
      }

      // 4. 0o000 directory at agent.jsonl and stderr.log
      for (const fileName of fileNames) {
        const runId = `run_f7a_dir_${fileName.replace('.', '_')}`;
        const runDir = path.join(paths.logsDir, runId);
        fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
        const target = path.join(runDir, fileName);
        fs.mkdirSync(target, { mode: 0o000 });
        chmodRestorePaths.push({ target, mode: 0o700 });

        assertNotRegularFileFast(() => new PrivateLogFileWriter(target), `writer:${runId}`);
        assertNotRegularFileFast(
          () => prepareRunLogFiles(paths.logsDir, runId),
          `prepare:${runId}`,
        );
        await assertNotRegularFileFastAsync(
          () =>
            supervisor.spawnManaged({
              runId,
              command: process.execPath,
              args: ['-e', 'process.exit(0)'],
              cwd: tmp,
            }),
          `spawn:${runId}`,
        );
        assertNotRegularFileFast(
          () => readRawLogPointer({ filePath: target, byteOffset: 0, byteLength: 0 }),
          `readPointer:${runId}`,
        );
      }

      if (isPosixPlatform()) {
        // 5. Actual user-owned 0o000 regular file still throws raw EACCES (not misclassified)
        const lockedRegular = path.join(tmp, 'locked.jsonl');
        fs.writeFileSync(lockedRegular, '{"ok":true}\n', { mode: 0o000 });
        chmodRestorePaths.push({ target: lockedRegular, mode: 0o600 });
        assert.throws(
          () => new PrivateLogFileWriter(lockedRegular),
          (err: unknown) =>
            !(err instanceof StateRootSecurityError) &&
            typeof err === 'object' &&
            err !== null &&
            (err as NodeJS.ErrnoException).code === 'EACCES',
        );
        assert.throws(
          () => readRawLogPointer({ filePath: lockedRegular, byteOffset: 0, byteLength: 4 }),
          (err: unknown) =>
            !(err instanceof StateRootSecurityError) &&
            typeof err === 'object' &&
            err !== null &&
            (err as NodeJS.ErrnoException).code === 'EACCES',
        );
      }
    } finally {
      for (const fd of openFds) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore cleanup errors.
        }
      }
      for (const srv of openServers) {
        await new Promise<void>((resolve) => {
          srv.close(() => resolve());
        });
      }
      for (const { target, mode } of chmodRestorePaths) {
        try {
          fs.chmodSync(target, mode);
        } catch {
          // Ignore cleanup errors.
        }
      }
      store?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('AD-26: detects log rotation/replacement (>= size) and shrinkage via fileIno/fileSize/headerSha256 while allowing append-only growth and legacy pointers', () => {
    const tmp = makeTempDir('ad-26-rotation-');
    try {
      const logPath = path.join(tmp, 'agent.jsonl');
      const rotatedBackupPath = path.join(tmp, 'agent.jsonl.1');
      const writer = new PrivateLogFileWriter(logPath);
      const frames: StdoutLineFrame[] = [];
      const framer = new ByteOffsetLineFramer({
        filePath: logPath,
        onLine: (f) => frames.push(f),
      });

      const line1 = Buffer.from('甲🪴第一行\n', 'utf8'); // 17 bytes
      writer.write(line1);
      framer.push(line1);
      assert.equal(frames.length, 1);
      const line1Pointer = frames[0]!;
      assert.ok(typeof line1Pointer.fileIno === 'string' && line1Pointer.fileIno.length > 0);
      assert.equal(line1Pointer.fileSize, line1.byteLength);
      assert.equal(line1Pointer.headerByteLength, line1.byteLength);
      assert.ok(
        typeof line1Pointer.headerSha256 === 'string' && line1Pointer.headerSha256.length === 64,
      );

      // 1. Append-only growth succeeds cleanly
      const line2 = Buffer.from('第二行中文\n', 'utf8');
      const line3 = Buffer.from('第三行末尾\n', 'utf8');
      writer.write(line2);
      framer.push(line2);
      writer.write(line3);
      framer.push(line3);
      framer.flush();
      writer.syncAndClose();

      assert.equal(readRawLogPointerUtf8(line1Pointer), '甲🪴第一行');
      assert.equal(readRawLogPointerUtf8(frames[1]!), '第二行中文');
      assert.equal(readRawLogPointerUtf8(frames[2]!), '第三行末尾');

      // 2. Legacy pointer without metadata remains backward-compatible
      assert.equal(
        readRawLogPointerUtf8({
          filePath: logPath,
          byteOffset: frames[1]!.byteOffset,
          byteLength: frames[1]!.byteLength,
        }),
        '第二行中文',
      );

      // 3. Truncation below captured fileSize throws LogPointerMismatchError (RangeError)
      const truncatedPointer = frames[2]!;
      fs.truncateSync(logPath, 5);
      assert.throws(
        () => readRawLogPointer(truncatedPointer),
        (err: unknown) => err instanceof LogPointerMismatchError && err instanceof RangeError,
      );

      // 4. Rotation & replacement with >= byte length throws LogPointerMismatchError (RangeError)
      fs.writeFileSync(logPath, Buffer.concat([line1, line2, line3]));
      const freshFrames: StdoutLineFrame[] = [];
      const freshFramer = new ByteOffsetLineFramer({
        filePath: logPath,
        onLine: (f) => freshFrames.push(f),
      });
      freshFramer.push(line1);
      const capturedBeforeRotate = freshFrames[0]!;
      assert.equal(readRawLogPointerUtf8(capturedBeforeRotate), '甲🪴第一行');

      fs.renameSync(logPath, rotatedBackupPath);
      const equalSizeReplacement = Buffer.alloc(
        line1.byteLength + line2.byteLength + line3.byteLength,
        0x41,
      ); // 'A'
      fs.writeFileSync(logPath, equalSizeReplacement);
      assert.throws(
        () => readRawLogPointer(capturedBeforeRotate),
        (err: unknown) => err instanceof LogPointerMismatchError && err instanceof RangeError,
      );

      const largerReplacement = Buffer.alloc(512, 0x42); // 'B'
      fs.writeFileSync(logPath, largerReplacement);
      assert.throws(
        () => readRawLogPointer(capturedBeforeRotate),
        (err: unknown) => err instanceof LogPointerMismatchError && err instanceof RangeError,
      );

      // 5. Same-inode overwrite (in-place truncate + rewrite >= size) still caught by headerSha256
      const bigStat = fs.lstatSync(logPath, { bigint: true });
      const sameInoPointer = {
        filePath: logPath,
        byteOffset: 0,
        byteLength: 16,
        fileIno: bigStat.ino.toString(),
        fileSize: 512,
        headerByteLength: 256,
        headerSha256: '0'.repeat(64),
      };
      assert.throws(
        () => readRawLogPointer(sameInoPointer),
        (err: unknown) => err instanceof LogPointerMismatchError && err instanceof RangeError,
      );

      // 6. 64-bit NTFS BigInt inode > Number.MAX_SAFE_INTEGER parses cleanly and rejects mismatch
      const hugeInoPointer = RawLogPointerSchema.parse({
        filePath: logPath,
        byteOffset: 0,
        byteLength: 4,
        fileIno: '18446744073709551615',
      });
      assert.throws(
        () => readRawLogPointer(hugeInoPointer),
        (err: unknown) => err instanceof LogPointerMismatchError && err instanceof RangeError,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
