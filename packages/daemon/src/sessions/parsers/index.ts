import type { NativeAgentSource } from '@agent-delegate/shared';
import { AntigravitySessionParser } from './antigravity-parser.js';
import { ClaudeSessionParser } from './claude-parser.js';
import { CodexSessionParser } from './codex-parser.js';
import { CursorSessionParser } from './cursor-parser.js';
import { OpenCodeSessionParser } from './opencode-parser.js';
import { PiSessionParser } from './pi-parser.js';
import type { NativeSessionParser } from './types.js';

export * from './types.js';
export * from './parser-utils.js';
export * from './claude-parser.js';
export * from './codex-parser.js';
export * from './opencode-parser.js';
export * from './pi-parser.js';
export * from './cursor-parser.js';
export * from './antigravity-parser.js';

export function createDefaultSessionParsers(): ReadonlyMap<NativeAgentSource, NativeSessionParser> {
  const parsers: readonly NativeSessionParser[] = [
    new ClaudeSessionParser(),
    new CodexSessionParser(),
    new OpenCodeSessionParser(),
    new PiSessionParser(),
    new CursorSessionParser(),
    new AntigravitySessionParser(),
  ];
  return new Map(parsers.map((p) => [p.source, p]));
}
