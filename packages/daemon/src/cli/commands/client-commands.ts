import type { CliCommandSpec } from '../registry.js';
import { ABORT_COMMAND_SPEC } from './abort.js';
import { APPROVE_COMMAND_SPEC } from './approve.js';
import { DOCTOR_COMMAND_SPEC } from './doctor.js';
import { RUN_COMMAND_SPEC } from './run.js';
import { UI_COMMAND_SPEC } from './ui.js';

/**
 * M5/M6 thin-CLI command set (`doctor`, `run`, `abort`, `approve`, `ui`). All commands are sqlite-free and
 * talk to the daemon over loopback HTTP; `bin/agent-delegate.js` registers them via `extraCommands`.
 */
export const M5_CLI_COMMANDS: readonly CliCommandSpec[] = [
  DOCTOR_COMMAND_SPEC,
  RUN_COMMAND_SPEC,
  ABORT_COMMAND_SPEC,
  APPROVE_COMMAND_SPEC,
  UI_COMMAND_SPEC,
];

export * from './abort.js';
export * from './approve.js';
export * from './doctor.js';
export * from './command-helpers.js';
export * from './run.js';
export * from './ui.js';
