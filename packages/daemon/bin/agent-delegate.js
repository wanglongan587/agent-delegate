#!/usr/bin/env node
import { runCli } from '../dist/cli/main.js';
import { M5_CLI_COMMANDS } from '../dist/cli/commands/client-commands.js';

process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') {
    process.exitCode = process.exitCode ?? 0;
    return;
  }
  throw err;
});

try {
  const exitCode = await runCli(process.argv.slice(2), { extraCommands: M5_CLI_COMMANDS });
  if (typeof exitCode === 'number' && exitCode !== 0) {
    process.exitCode = exitCode;
  }
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
}
