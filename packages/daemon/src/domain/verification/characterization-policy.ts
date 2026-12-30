export interface CharacterizationSnapshot {
  readonly id: string;
  readonly kind: 'json' | 'text' | 'http';
  readonly statusCode?: number;
  readonly body: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function diffValues(prefix: string, exp: unknown, act: unknown, out: string[]): void {
  if (Object.is(exp, act)) return;
  if (Array.isArray(exp) && Array.isArray(act)) {
    if (exp.length !== act.length) {
      out.push(`${prefix}: array length expected ${exp.length} got ${act.length}`);
      return;
    }
    for (let i = 0; i < exp.length; i += 1) diffValues(`${prefix}[${i}]`, exp[i], act[i], out);
    return;
  }
  if (isObj(exp) && isObj(act)) {
    for (const k of [...new Set([...Object.keys(exp), ...Object.keys(act)])].sort()) {
      if (!(k in exp)) out.push(`${prefix}.${k}: unexpected key`);
      else if (!(k in act)) out.push(`${prefix}.${k}: missing key`);
      else diffValues(`${prefix}.${k}`, exp[k], act[k], out);
    }
    return;
  }
  out.push(`${prefix}: expected ${JSON.stringify(exp)} got ${JSON.stringify(act)}`);
}

export function compareCharacterizationSnapshots(
  baseline: readonly CharacterizationSnapshot[],
  candidate: readonly CharacterizationSnapshot[],
) {
  const mismatches: string[] = [];
  const byId = new Map(candidate.map((s) => [s.id, s]));
  for (const base of baseline) {
    const cand = byId.get(base.id);
    if (!cand) {
      mismatches.push(`${base.id}: missing candidate snapshot`);
      continue;
    }
    if (base.kind !== cand.kind) {
      mismatches.push(`${base.id}: kind expected ${base.kind} got ${cand.kind}`);
      continue;
    }
    if (base.statusCode !== undefined && base.statusCode !== cand.statusCode)
      mismatches.push(`${base.id}: statusCode expected ${base.statusCode} got ${cand.statusCode}`);
    diffValues(`${base.id}.body`, base.body, cand.body, mismatches);
  }
  return { matched: mismatches.length === 0, mismatches };
}
