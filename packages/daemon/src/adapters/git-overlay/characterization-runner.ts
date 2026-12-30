import fs from 'node:fs';
import path from 'node:path';
import type { CharacterizationReceipt } from '@agent-delegate/contracts';
import * as cfg from '../../config/index.js';
import {
  type CharacterizationSnapshot,
  compareCharacterizationSnapshots,
} from '../../domain/verification/characterization-policy.js';
import type { RunCharacterizationInput } from '../../ports/verification.js';
import type { WorktreeRuntimeContext } from './worktree-types.js';

type Fixture = CharacterizationSnapshot & { command?: string; outputFile?: string };
const parseJson = (s: string): unknown => {
  try {
    return JSON.parse(s.trim());
  } catch {
    return s.trim();
  }
};
const readJson = (fp: string): unknown => {
  const s = fs.lstatSync(fp);
  if (s.isSymbolicLink() || !s.isFile()) throw new Error(`Invalid file: ${fp}`);
  return JSON.parse(fs.readFileSync(fp, 'utf8'));
};

function loadFixtures(dir: string): Fixture[] {
  const mf = path.join(dir, 'snapshots.json');
  const p = fs.existsSync(mf)
    ? (readJson(mf) as unknown[] | { snapshots?: unknown[] } | null)
    : fs
        .readdirSync(dir)
        .filter((n) => n.endsWith('.json'))
        .sort()
        .map((n) => readJson(path.join(dir, n)));
  const raw = Array.isArray(p) ? p : Array.isArray(p?.snapshots) ? p.snapshots : [];
  return (raw as Fixture[]).map((r) => ({
    ...r,
    id: String(r.id),
    kind: r.kind === 'http' || r.kind === 'text' ? r.kind : 'json',
  }));
}

export async function runCharacterizationImpl(
  ctx: WorktreeRuntimeContext,
  input: RunCharacterizationInput,
): Promise<CharacterizationReceipt> {
  const dir = cfg.resolveCharacterizationDir(ctx.statePaths, input.workspaceId);
  const wt = input.integrationWorktreePath;
  const mk = (
    status: CharacterizationReceipt['status'],
    baselineDir: string | null,
    reason: string,
    totalSnapshots = 0,
    mismatches: string[] = [],
  ): CharacterizationReceipt => ({ status, baselineDir, totalSnapshots, mismatches, reason });

  try {
    const lst = fs.lstatSync(dir);
    if (lst.isSymbolicLink() || !lst.isDirectory())
      return mk('failed', dir, 'Security check failed.', 0, ['Security check failed.']);
  } catch (e) {
    if (cfg.getErrnoCode(e) === 'ENOENT')
      return mk('not_run', null, 'No characterization baseline.');
    throw e;
  }
  let fixtures: Fixture[];
  try {
    fixtures = loadFixtures(dir);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    return mk('failed', dir, m, 0, [m]);
  }
  if (!fixtures.length) return mk('not_run', dir, 'No characterization snapshots.');

  const envOverrides = {
    ...ctx.getWorktreeSlotEnv(wt).env,
    NODE_TEST_CONTEXT: undefined,
    AD_TARGET_DIR: wt,
  };
  const cands: CharacterizationSnapshot[] = [];
  for (const fx of fixtures) {
    let raw: string | null = null;
    let code = 0;
    if (fx.command?.trim()) {
      const res = await ctx.runShellCommandCapture({
        command: fx.command,
        cwd: wt,
        timeoutMs: input.commandTimeoutMs ?? ctx.commandTimeoutMs,
        envOverrides,
      });
      raw = res.outputTail;
      code = res.exitCode ?? 1;
    } else if (fx.outputFile?.trim()) {
      const t = path.resolve(wt, fx.outputFile);
      cfg.assertPathContained(wt, t);
      if (fs.existsSync(t) && !fs.lstatSync(t).isSymbolicLink()) raw = fs.readFileSync(t, 'utf8');
    }
    if (raw === null) continue;
    const parsed = parseJson(raw);
    const o =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { statusCode?: number; body?: unknown })
        : null;
    cands.push(
      fx.kind === 'http'
        ? {
            id: fx.id,
            kind: 'http',
            body: o?.body ?? raw.trim(),
            statusCode: typeof o?.statusCode === 'number' ? o.statusCode : code === 0 ? 200 : 500,
          }
        : { id: fx.id, kind: fx.kind, body: fx.kind === 'json' ? parsed : raw.trim() },
    );
  }
  const cmp = compareCharacterizationSnapshots(fixtures, cands);
  const msg = cmp.matched
    ? 'Characterization snapshots matched.'
    : `Mismatch (${cmp.mismatches.length}).`;
  return mk(cmp.matched ? 'passed' : 'failed', dir, msg, fixtures.length, [...cmp.mismatches]);
}
