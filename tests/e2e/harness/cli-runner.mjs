import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { CLI_BIN, REPO_ROOT } from './paths.mjs';
import { killProcessTree } from './resource-tracker.mjs';

function buildCleanCliEnv(baseEnv = {}, overrides = {}, { preserveNodeOptions = false } = {}) {
  const merged = { ...baseEnv, ...overrides };
  if (!preserveNodeOptions && overrides.NODE_OPTIONS === undefined) {
    delete merged.NODE_OPTIONS;
  }
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined || v === null) {
      delete merged[k];
    }
  }
  return merged;
}

function safeJsonParse(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Invokes the thin `agent-delegate` CLI via plain `node` WITHOUT `--disable-warning`
 * and WITHOUT `NODE_OPTIONS` by default so F12 tests genuinely catch any accidental
 * `node:sqlite` `ExperimentalWarning` leakage onto `stderr`.
 */
export function runCli(
  args,
  {
    stateDir,
    omitStateDirFlag = false,
    cliBin = CLI_BIN,
    directExec = false,
    nodeArgs = [],
    env = {},
    cwd = REPO_ROOT,
    timeoutMs = 15_000,
    input,
    preserveNodeOptions = false,
    tracker,
  } = {},
) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const finalArgs = [...args];
    if (stateDir && !omitStateDirFlag && !finalArgs.includes('--state-dir')) {
      finalArgs.push('--state-dir', stateDir);
    }

    const childEnv = buildCleanCliEnv(process.env, env, { preserveNodeOptions });
    const command = directExec ? cliBin : process.execPath;
    const spawnArgs = directExec ? finalArgs : [...nodeArgs, cliBin, ...finalArgs];

    const child = spawn(command, spawnArgs, {
      cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    if (tracker) {
      tracker.trackProcess(child, { label: `cli:${args.join(' ')}` });
    }

    const outChunks = [];
    const errChunks = [];
    let timedOut = false;
    let settled = false;
    let reapingOnTimeout = false;
    let exitCodeSeen = null;
    let signalSeen = null;

    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});

    child.stdout.on('data', (c) => outChunks.push(Buffer.from(c)));
    child.stderr.on('data', (c) => errChunks.push(Buffer.from(c)));

    const settleOnce = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (tracker && child.pid) {
        tracker.processes.delete(child.pid);
      }
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const ndjson = stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => safeJsonParse(line))
        .filter((item) => item !== null);
      resolve({
        exitCode: code,
        signal,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        json: safeJsonParse(stdout),
        ndjson,
      });
    };

    child.on('exit', (code, signal) => {
      exitCodeSeen = code;
      signalSeen = signal;
    });

    const timer = setTimeout(async () => {
      if (settled) return;
      timedOut = true;
      reapingOnTimeout = true;
      try {
        if (child.pid) {
          if (tracker) {
            await tracker.killProcessTree(child.pid, { graceMs: 100 });
          } else {
            await killProcessTree(child.pid, { graceMs: 100 });
          }
        } else {
          child.kill('SIGKILL');
        }
      } catch {}
      try {
        child.stdin?.destroy();
      } catch {}
      try {
        child.stdout?.destroy();
      } catch {}
      try {
        child.stderr?.destroy();
      } catch {}
      settleOnce(exitCodeSeen, signalSeen ?? 'SIGKILL');
    }, timeoutMs);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (tracker && child.pid) {
        tracker.processes.delete(child.pid);
      }
      reject(err);
    });

    child.on('close', (code, signal) => {
      exitCodeSeen = code;
      signalSeen = signal;
      if (reapingOnTimeout) return;
      settleOnce(code, signal);
    });

    if (input !== undefined && input !== null) {
      try {
        child.stdin.write(input);
      } catch {}
    }
    try {
      child.stdin.end();
    } catch {}
  });
}

/**
 * Spawns a streaming CLI process (e.g., `events watch` or `daemon serve`)
 * with line-by-line stdout monitoring and clean signal termination.
 */
export function spawnCli(
  args,
  {
    stateDir,
    omitStateDirFlag = false,
    cliBin = CLI_BIN,
    nodeArgs = [],
    env = {},
    cwd = REPO_ROOT,
    preserveNodeOptions = false,
    tracker,
  } = {},
) {
  const finalArgs = [...args];
  if (stateDir && !omitStateDirFlag && !finalArgs.includes('--state-dir')) {
    finalArgs.push('--state-dir', stateDir);
  }
  const childEnv = buildCleanCliEnv(process.env, env, { preserveNodeOptions });
  const child = spawn(process.execPath, [...nodeArgs, cliBin, ...finalArgs], {
    cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  if (tracker) {
    tracker.trackProcess(child, { label: `spawn-cli:${args.join(' ')}` });
  }

  let stdout = '';
  let stderr = '';
  let carry = '';
  const stdoutLines = [];
  const lineWaiters = [];
  let exitResult = null;
  let resolveExit;
  const exitPromise = new Promise((r) => {
    resolveExit = r;
  });

  child.stdin.on('error', () => {});

  const dispatchStdoutLine = (line) => {
    stdoutLines.push(line);
    for (let i = 0; i < lineWaiters.length; i += 1) {
      const w = lineWaiters[i];
      if (w.predicate(line)) {
        lineWaiters.splice(i, 1);
        w.resolve(line);
        i -= 1;
      }
    }
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    carry += chunk;
    let idx;
    while ((idx = carry.indexOf('\n')) >= 0) {
      const line = carry.slice(0, idx).replace(/\r$/, '');
      carry = carry.slice(idx + 1);
      dispatchStdoutLine(line);
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  child.on('close', (code, signal) => {
    if (carry.length > 0) {
      const finalLine = carry.replace(/\r$/, '');
      carry = '';
      dispatchStdoutLine(finalLine);
    }
    exitResult = { exitCode: code, signal, stdout, stderr, stdoutLines };
    if (tracker && child.pid) {
      tracker.processes.delete(child.pid);
    }
    while (lineWaiters.length > 0) {
      const w = lineWaiters.shift();
      w.reject(
        new Error(
          `CLI process exited (code=${code}, sig=${signal}) before matching line; stderr=${stderr}`,
        ),
      );
    }
    resolveExit(exitResult);
  });

  return {
    child,
    pid: child.pid,
    stdoutLines,
    getStdout: () => stdout,
    getStderr: () => stderr,
    waitForLine(predicate, timeoutMs = 8_000) {
      for (const existing of stdoutLines) {
        if (predicate(existing)) {
          return Promise.resolve(existing);
        }
      }
      if (exitResult) {
        return Promise.reject(
          new Error(`CLI already exited (code=${exitResult.exitCode}); stderr=${stderr}`),
        );
      }
      return new Promise((resLine, rejLine) => {
        const waiter = {
          predicate,
          resolve: (line) => {
            clearTimeout(timer);
            resLine(line);
          },
          reject: (err) => {
            clearTimeout(timer);
            rejLine(err);
          },
        };
        const timer = setTimeout(() => {
          const idx = lineWaiters.indexOf(waiter);
          if (idx >= 0) lineWaiters.splice(idx, 1);
          rejLine(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for CLI line; stdout=${stdout}; stderr=${stderr}`,
            ),
          );
        }, timeoutMs);
        lineWaiters.push(waiter);
      });
    },
    waitForExit(timeoutMs = 10_000) {
      if (exitResult) return Promise.resolve(exitResult);
      return new Promise((resExit, rejExit) => {
        const timer = setTimeout(() => {
          rejExit(
            new Error(
              `CLI waitForExit timed out after ${timeoutMs}ms; stdout=${stdout}; stderr=${stderr}`,
            ),
          );
        }, timeoutMs);
        exitPromise.then((r) => {
          clearTimeout(timer);
          resExit(r);
        });
      });
    },
    kill(sig = 'SIGTERM') {
      try {
        child.kill(sig);
      } catch {}
    },
  };
}

export function assertCleanCliResult(res, { expectedExit = 0, allowStderrOnError = true } = {}) {
  assert.equal(
    res.stderr.includes('ExperimentalWarning'),
    false,
    `CLI leaked ExperimentalWarning onto stderr:\n${res.stderr}`,
  );
  assert.equal(
    res.exitCode,
    expectedExit,
    `Expected CLI exit code ${expectedExit}, got ${res.exitCode}.\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
  );
  if (expectedExit === 0 || !allowStderrOnError) {
    assert.equal(res.stderr, '', `Expected strictly empty CLI stderr, got:\n${res.stderr}`);
  }
}
