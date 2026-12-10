#!/usr/bin/env node
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args.length === 0) {
  process.stderr.write('Usage: node scripts/run-pnpm-command.mjs <pnpm args...>\n');
  process.exit(2);
}

let command;
let commandArgs;
if (process.env.npm_execpath && /\.(?:c?js|mjs)$/i.test(process.env.npm_execpath)) {
  command = process.execPath;
  commandArgs = [process.env.npm_execpath, ...args];
} else if (process.platform === 'win32') {
  command = 'cmd.exe';
  commandArgs = ['/d', '/s', '/c', ['pnpm', ...args].join(' ')];
} else {
  command = 'pnpm';
  commandArgs = args;
}

const result = spawnSync(command, commandArgs, {
  cwd: process.cwd(),
  stdio: 'inherit',
  env: process.env,
});
if (result.error) {
  throw result.error;
}
process.exit(result.status ?? 1);