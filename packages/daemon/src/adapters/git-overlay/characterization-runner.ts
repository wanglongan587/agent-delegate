import fs from 'node:fs';
import path from 'node:path';
import type { CharacterizationReceipt } from '@agent-delegate/contracts';
import {
  assertPathContained,
  getErrnoCode,
  resolveCharacterizationDir,
} from '../../config/index.js';
import {
  type CharacterizationSnapshot,
  compareCharacterizationSnapshots,
} from '../../domain/verification/characterization-policy.js';
import type { RunCharacterizationInput } from '../../ports/verification.js';
import type { WorktreeRuntimeContext } from './worktree-types.js';

interface CharacterizationFixture extends CharacterizationSnapshot {
  readonly command?: string;
  readonly outputFile?: string;
}

function readCharacterizationFixtures(baselineDir: string): CharacterizationFixture[] {
  const manifestPath = path.join(baselineDir, 'snapshots.json');
  const parseCase = (raw: unknown): CharacterizationFixture => {
    const rec = raw as Record<string, unknown>;
    return {
      id: String(rec['id']),
      kind: (rec['kind'] === 'http' || rec['kind'] === 'text' ? rec['kind'] : 'json') as
        'json' | 'text' | 'http',
      ...(typeof rec['statusCode'] === 'number' ? { statusCode: rec['statusCode'] } : {}),
      body: rec['body'],
      ...(typeof rec['command'] === 'string' ? { command: rec['command'] } : {}),
      ...(typeof rec['outputFile'] === 'string' ? { outputFile: rec['outputFile'] } : {}),
    };
  };

  if (fs.existsSync(manifestPath)) {
    const lst = fs.lstatSync(manifestPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error('Symlink or invalid file rejected at snapshots.json.');
    }
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { snapshots?: unknown[] } | null)?.snapshots)
        ? (parsed as { snapshots: unknown[] }).snapshots
        : [];
    return list.map(parseCase);
  }

  const files = fs
    .readdirSync(baselineDir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  return files.map((name) => {
    const fp = path.join(baselineDir, name);
    const lst = fs.lstatSync(fp);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Symlink or invalid file rejected in characterization: ${name}`);
    }
    return parseCase(JSON.parse(fs.readFileSync(fp, 'utf8')));
  });
}

function parseCandidateBody(kind: CharacterizationSnapshot['kind'], raw: string): unknown {
  const trimmed = raw.trim();
  if (kind === 'json') {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export async function runCharacterizationImpl(
  ctx: WorktreeRuntimeContext,
  input: RunCharacterizationInput,
): Promise<CharacterizationReceipt> {
  const baselineDir = resolveCharacterizationDir(ctx.statePaths, input.workspaceId);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(baselineDir);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return {
        status: 'not_run',
        baselineDir: null,
        totalSnapshots: 0,
        mismatches: [],
        reason: 'No characterization baseline configured for workspace.',
      };
    }
    throw err;
  }

  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return {
      status: 'failed',
      baselineDir,
      totalSnapshots: 0,
      mismatches: ['Characterization baseline directory failed security check.'],
      reason: 'Characterization baseline directory failed security check.',
    };
  }

  let fixtures: CharacterizationFixture[];
  try {
    fixtures = readCharacterizationFixtures(baselineDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: 'failed',
      baselineDir,
      totalSnapshots: 0,
      mismatches: [msg],
      reason: msg,
    };
  }

  if (fixtures.length === 0) {
    return {
      status: 'not_run',
      baselineDir,
      totalSnapshots: 0,
      mismatches: [],
      reason: 'Characterization baseline directory has no snapshots.',
    };
  }

  const slotEnv = ctx.getWorktreeSlotEnv(input.integrationWorktreePath);
  const candidates: CharacterizationSnapshot[] = [];

  for (const fx of fixtures) {
    if (fx.command !== undefined && fx.command.trim().length > 0) {
      const res = await ctx.runShellCommandCapture({
        command: fx.command,
        cwd: input.integrationWorktreePath,
        timeoutMs: input.commandTimeoutMs ?? ctx.commandTimeoutMs,
        envOverrides: {
          ...slotEnv.env,
          NODE_TEST_CONTEXT: undefined,
          AD_TARGET_DIR: input.integrationWorktreePath,
        },
      });
      if (fx.kind === 'http') {
        try {
          const parsed = JSON.parse(res.outputTail.trim()) as {
            statusCode?: number;
            body?: unknown;
          };
          candidates.push({
            id: fx.id,
            kind: 'http',
            statusCode:
              typeof parsed.statusCode === 'number'
                ? parsed.statusCode
                : res.exitCode === 0
                  ? 200
                  : 500,
            body: parsed.body ?? res.outputTail.trim(),
          });
        } catch {
          candidates.push({
            id: fx.id,
            kind: 'http',
            statusCode: res.exitCode === 0 ? 200 : 500,
            body: res.outputTail.trim(),
          });
        }
      } else {
        candidates.push({
          id: fx.id,
          kind: fx.kind,
          body: parseCandidateBody(fx.kind, res.outputTail),
        });
      }
    } else if (fx.outputFile !== undefined && fx.outputFile.trim().length > 0) {
      const targetFile = path.resolve(input.integrationWorktreePath, fx.outputFile);
      assertPathContained(input.integrationWorktreePath, targetFile);
      if (fs.existsSync(targetFile) && !fs.lstatSync(targetFile).isSymbolicLink()) {
        const raw = fs.readFileSync(targetFile, 'utf8');
        candidates.push({
          id: fx.id,
          kind: fx.kind,
          body: parseCandidateBody(fx.kind, raw),
        });
      }
    }
  }

  const cmp = compareCharacterizationSnapshots(fixtures, candidates);
  return {
    status: cmp.matched ? 'passed' : 'failed',
    baselineDir,
    totalSnapshots: fixtures.length,
    mismatches: [...cmp.mismatches],
    reason: cmp.matched
      ? 'Characterization snapshots matched.'
      : `Characterization mismatch: ${cmp.mismatches.length} difference(s).`,
  };
}
