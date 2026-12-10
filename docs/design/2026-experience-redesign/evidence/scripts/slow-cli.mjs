#!/usr/bin/env node
// Line-delaying proxy around fake-claude so the UI's live-streaming states can be observed.
// NOTE: the daemon unwraps .cmd shims and runs the extracted node script directly, so the
// target path and delay must be hardcoded here (env vars set in the .cmd are lost).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(here, '..', 'packages', 'daemon', 'test-harness', 'fake-claude');
const delay = 160;

const child = spawn(process.execPath, [target, ...process.argv.slice(2)], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: process.env,
});

process.stdin.pipe(child.stdin);

let buf = '';
let pending = 0;
let exited = false;

function flushExit() {
  if (exited && pending === 0) {
    process.exit(child.exitCode ?? 0);
  }
}

child.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx + 1);
    buf = buf.slice(idx + 1);
    pending += 1;
    setTimeout(() => {
      process.stdout.write(line);
      pending -= 1;
      flushExit();
    }, delay);
  }
});

child.on('exit', (code) => {
  if (buf.length > 0) {
    pending += 1;
    const rest = buf;
    buf = '';
    setTimeout(() => {
      process.stdout.write(rest);
      pending -= 1;
      flushExit();
    }, delay);
  }
  exited = true;
  child.exitCode = code;
  flushExit();
});
