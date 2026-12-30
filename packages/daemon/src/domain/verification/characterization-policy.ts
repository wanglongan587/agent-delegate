export interface CharacterizationSnapshot {
  readonly id: string;
  readonly kind: 'json' | 'text' | 'http';
  readonly statusCode?: number;
  readonly body: unknown;
}

interface CharacterizationCompareResult {
  readonly matched: boolean;
  readonly mismatches: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function diffValues(
  prefix: string,
  expected: unknown,
  actual: unknown,
  mismatches: string[],
): void {
  if (Object.is(expected, actual)) {
    return;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      mismatches.push(`${prefix}: array length expected ${expected.length} got ${actual.length}`);
      return;
    }
    for (let i = 0; i < expected.length; i += 1) {
      diffValues(`${prefix}[${i}]`, expected[i], actual[i], mismatches);
    }
    return;
  }
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const key of [...keys].sort()) {
      if (!(key in expected)) {
        mismatches.push(`${prefix}.${key}: unexpected key`);
      } else if (!(key in actual)) {
        mismatches.push(`${prefix}.${key}: missing key`);
      } else {
        diffValues(`${prefix}.${key}`, expected[key], actual[key], mismatches);
      }
    }
    return;
  }
  mismatches.push(`${prefix}: expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`);
}

export function compareCharacterizationSnapshots(
  baseline: readonly CharacterizationSnapshot[],
  candidate: readonly CharacterizationSnapshot[],
): CharacterizationCompareResult {
  const mismatches: string[] = [];
  const candidateById = new Map(candidate.map((snap) => [snap.id, snap]));

  for (const base of baseline) {
    const cand = candidateById.get(base.id);
    if (cand === undefined) {
      mismatches.push(`${base.id}: missing candidate snapshot`);
      continue;
    }
    if (base.kind !== cand.kind) {
      mismatches.push(`${base.id}: kind expected ${base.kind} got ${cand.kind}`);
      continue;
    }
    if (base.statusCode !== undefined && base.statusCode !== cand.statusCode) {
      mismatches.push(
        `${base.id}: statusCode expected ${String(base.statusCode)} got ${String(cand.statusCode)}`,
      );
    }
    diffValues(`${base.id}.body`, base.body, cand.body, mismatches);
  }

  return {
    matched: mismatches.length === 0,
    mismatches,
  };
}
