#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function formatCapturedStderr(text) {
  if (text.length === 0) {
    return '(empty)\n';
  }
  return `${text}${text.endsWith('\n') ? '' : '\n'}`;
}

export function runWithCleanStderr(command, args = [], options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = {
    ...process.env,
    ...(options.env ?? {}),
    CI: process.env.CI && process.env.CI !== '' ? process.env.CI : '1',
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) {
      delete env[k];
    }
  }
  const forwardStderr = options.forwardStderr ?? true;

  const isWinCmd =
    process.platform === 'win32' &&
    (/\.(?:cmd|bat)$/i.test(command) || command === 'pnpm' || command === 'npx');
  const resolvedCmd =
    process.platform === 'win32' && (command === 'pnpm' || command === 'npx')
      ? `${command}.cmd`
      : command;

  return new Promise((resolve) => {
    const child = spawn(resolvedCmd, args, {
      cwd,
      env,
      shell: isWinCmd,
      windowsHide: true,
      stdio: ['inherit', options.captureStdout ? 'pipe' : 'inherit', 'pipe'],
    });

    let wroteToStderr = false;
    let stderrText = '';
    let stdoutText = '';

    if (options.captureStdout && child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdoutText += chunk.toString('utf8');
      });
    }

    child.stderr.on('data', (chunk) => {
      if (chunk.length > 0) {
        wroteToStderr = true;
        stderrText += chunk.toString('utf8');
        if (forwardStderr) {
          process.stderr.write(chunk);
        }
      }
    });

    child.on('error', (err) => {
      const msg = `[run-with-clean-stderr] Failed to start command "${command}": ${err.message}\n`;
      if (forwardStderr) process.stderr.write(msg);
      resolve({
        ok: false,
        exitCode: 1,
        wroteToStderr: true,
        stderrText: stderrText + msg,
        stdoutText,
      });
    });

    child.on('close', (code, signal) => {
      if (signal !== null) {
        const msg = `[run-with-clean-stderr] Command terminated by signal ${signal}\n`;
        if (forwardStderr) process.stderr.write(msg);
        resolve({
          ok: false,
          exitCode: 1,
          wroteToStderr: true,
          stderrText: stderrText + msg,
          stdoutText,
        });
        return;
      }

      const rawExit = code ?? 1;
      if (rawExit !== 0) {
        resolve({
          ok: false,
          exitCode: rawExit,
          wroteToStderr,
          stderrText,
          stdoutText,
        });
        return;
      }

      if (wroteToStderr) {
        resolve({
          ok: false,
          exitCode: 1,
          wroteToStderr: true,
          stderrText,
          stdoutText,
        });
        return;
      }

      resolve({
        ok: true,
        exitCode: 0,
        wroteToStderr: false,
        stderrText: '',
        stdoutText,
      });
    });
  });
}

export function formatCleanStderrFailure(stderrText) {
  return [
    '[run-with-clean-stderr] FAILED: Command exited 0 but wrote unexpected output to stderr.',
    'How to fix: Eliminate the React (missing key / act(...)) or Node runtime warning at its source; never swallow or ignore test stderr warnings.',
    '----- captured stderr begin -----',
    formatCapturedStderr(stderrText).trimEnd(),
    '----- captured stderr end -----',
    '',
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rawArgs = process.argv.slice(2);
  const sepIdx = rawArgs.indexOf('--');
  const cmdParts = sepIdx === 0 ? rawArgs.slice(1) : rawArgs;

  if (cmdParts.length === 0) {
    process.stderr.write(
      '[run-with-clean-stderr] Usage: node tooling/checks/run-with-clean-stderr.mjs -- <command> [args...]\n' +
        'How to fix: Pass the test command after "--", e.g. `node tooling/checks/run-with-clean-stderr.mjs -- node scripts/run-tests.mjs`.\n',
    );
    process.exit(2);
  }

  const [cmd, ...cmdArgs] = cmdParts;
  const res = await runWithCleanStderr(cmd, cmdArgs);
  if (!res.ok && res.wroteToStderr && res.exitCode === 1) {
    process.stderr.write(formatCleanStderrFailure(res.stderrText));
  }
  process.exit(res.exitCode);
}
