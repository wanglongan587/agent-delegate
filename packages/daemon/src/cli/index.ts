export * from './args.js';
export * from './registry.js';
export * from './io.js';
export * from './http-client.js';
export * from './commands/health.js';
export * from './commands/events.js';
export * from './commands/daemon.js';
export * from './commands/client-commands.js';
export * from './main.js';
// NOTE: `daemon-serve-runtime.ts` is intentionally NOT exported from `cli/index.ts` so thin CLI
// consumers importing `cli/index.js` or `cli/main.js` maintain zero static `node:sqlite` imports.
