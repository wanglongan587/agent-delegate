// M5 ① 计划期 allowPaths 重叠检测（07 §7「propose_plan 校验 allowPaths 两两求交，命中则拒绝并返回冲突对」
// / §6 失败态「st_a 与 st_b 都会碰 X」）。
//
// 语义**必须与执行期一致**：`isPathAllowedByAllowPaths` 是段边界前缀匹配（无 glob），
// 所以「重叠」= 两个 allowPath 互为段边界前缀（含相等）。不在此处发明新语义（不做大小写折叠、不做 glob）。
// 非法路径由 `RelativeAllowPathSchema` 在入口拒绝，这里跳过不抛错。
import { isValidRelativeAllowPath, normalizeAllowPath } from '../domain/primitives.js';

const WHOLE_WORKSPACE_ALLOW_PATH = '.';

export interface AllowPathOverlapSubtask {
  readonly id: string;
  readonly allowPaths: readonly string[];
  /** 依赖的子任务 id（串行化）。有依赖关系的两个子任务不会并行，不算重叠。 */
  readonly dependsOn?: readonly string[];
  /** 只读子任务不会修改工作区文件，不与并行子任务产生写重叠。 */
  readonly readOnly?: boolean;
}

export interface AllowPathOverlapPair {
  /** 冲突的两个子任务 id（保持输入顺序）。 */
  readonly subtaskIds: readonly [string, string];
  /** 冲突的路径对（已归一化；每对内按字典序，整体按字典序稳定排序）。 */
  readonly paths: readonly (readonly [string, string])[];
}

export type SerializationArtifactKind = 'lockfile' | 'manifest' | 'db_migration' | 'barrel_index';

export interface SerializationGuidanceItem {
  readonly kind: SerializationArtifactKind;
  readonly subtaskIds: readonly [string, string];
  readonly paths: readonly string[];
  readonly suggestedDependsOn: { readonly subtaskId: string; readonly dependsOn: string };
  readonly guidance: string;
}

const LOCKFILE_BASENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'cargo.lock',
  'go.sum',
]);

const MANIFEST_BASENAMES = new Set([
  'package.json',
  'cargo.toml',
  'go.mod',
  'pyproject.toml',
  'pnpm-workspace.yaml',
]);

const BARREL_INDEX_BASENAMES = new Set([
  'index.ts',
  'index.tsx',
  'index.js',
  'index.jsx',
  'index.mjs',
  'index.cjs',
  'mod.rs',
  '__init__.py',
]);

const SERIALIZATION_KIND_ORDER: readonly SerializationArtifactKind[] = [
  'lockfile',
  'manifest',
  'db_migration',
  'barrel_index',
];

function classifySerializationArtifact(rawPath: string): SerializationArtifactKind | null {
  const norm = normalizeAllowPath(rawPath).toLowerCase();
  if (!isValidRelativeAllowPath(norm) || norm === WHOLE_WORKSPACE_ALLOW_PATH) {
    return null;
  }
  const slashIdx = norm.lastIndexOf('/');
  const base = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;
  if (LOCKFILE_BASENAMES.has(base)) {
    return 'lockfile';
  }
  if (MANIFEST_BASENAMES.has(base)) {
    return 'manifest';
  }
  if (
    /(?:^|\/)(?:migrations?|db\/migrations?|prisma\/migrations|drizzle)(?:\/|$)/.test(norm) ||
    /(?:^|[_-])migrations?(?:\.[a-z0-9]+)?$/.test(base) ||
    /^schema-.*-migrations\./.test(base)
  ) {
    return 'db_migration';
  }
  if (BARREL_INDEX_BASENAMES.has(base)) {
    return 'barrel_index';
  }
  return null;
}

function serializationKindLabel(kind: SerializationArtifactKind): string {
  switch (kind) {
    case 'lockfile':
      return 'lockfile 依赖锁文件';
    case 'manifest':
      return '包清单/项目配置文件';
    case 'db_migration':
      return '数据库迁移脚本';
    case 'barrel_index':
      return 'barrel index 入口文件';
  }
}

/** 两个 allowPath 在执行语义上是否重叠（段边界前缀，含相等）。 */
export function allowPathsOverlap(a: string, b: string): boolean {
  const na = normalizeAllowPath(a);
  const nb = normalizeAllowPath(b);
  if (!isValidRelativeAllowPath(na) || !isValidRelativeAllowPath(nb)) {
    return false;
  }
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/** 传递闭包：某子任务（直接或间接）依赖的所有子任务 id。 */
function collectAncestors(subtasks: readonly AllowPathOverlapSubtask[]): Map<string, Set<string>> {
  const byId = new Map(subtasks.map((s) => [s.id, s] as const));
  const ancestors = new Map<string, Set<string>>();

  const visit = (id: string, stack: Set<string>): Set<string> => {
    const cached = ancestors.get(id);
    if (cached !== undefined) return cached;
    if (stack.has(id)) return new Set<string>(); // 环由 validateSubtaskDag 在入口拒绝，这里不无限递归
    stack.add(id);
    const out = new Set<string>();
    const node = byId.get(id);
    for (const dep of node?.dependsOn ?? []) {
      out.add(dep);
      for (const transitive of visit(dep, stack)) out.add(transitive);
    }
    stack.delete(id);
    ancestors.set(id, out);
    return out;
  };

  for (const s of subtasks) visit(s.id, new Set<string>());
  return ancestors;
}

/**
 * 两两求交：返回所有**可能并行**的冲突对（按输入顺序两两，稳定）。
 *
 * 串行（存在依赖关系，直接或传递）的两个子任务不会同时改文件，**不算重叠**——
 * 否则 07 §6 给出的补救动作「串行化」会自相矛盾（串行化之后仍然被拒）。
 */
export function findAllowPathOverlaps(
  subtasks: readonly AllowPathOverlapSubtask[],
): AllowPathOverlapPair[] {
  const pairs: AllowPathOverlapPair[] = [];
  const ancestors = collectAncestors(subtasks);

  for (let i = 0; i < subtasks.length; i += 1) {
    const a = subtasks[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < subtasks.length; j += 1) {
      const b = subtasks[j];
      if (b === undefined) continue;

      // 有依赖关系（任一方向，含传递）→ 串行，不判重叠
      if (ancestors.get(a.id)?.has(b.id) === true || ancestors.get(b.id)?.has(a.id) === true) {
        continue;
      }
      if (a.readOnly === true || b.readOnly === true) {
        continue;
      }

      const aWhole = a.allowPaths.length === 0;
      const bWhole = b.allowPaths.length === 0;
      if (aWhole && bWhole) {
        pairs.push({
          subtaskIds: [a.id, b.id],
          paths: [[WHOLE_WORKSPACE_ALLOW_PATH, WHOLE_WORKSPACE_ALLOW_PATH]],
        });
        continue;
      }
      if (aWhole || bWhole) {
        const scopedPaths = aWhole ? b.allowPaths : a.allowPaths;
        const seen = new Set<string>();
        const paths: Array<readonly [string, string]> = [];
        for (const raw of scopedPaths) {
          const normalized = normalizeAllowPath(raw);
          if (!isValidRelativeAllowPath(normalized)) continue;
          if (seen.has(normalized)) continue;
          seen.add(normalized);
          paths.push([WHOLE_WORKSPACE_ALLOW_PATH, normalized]);
        }
        if (paths.length > 0) {
          paths.sort((x, y) => x[1].localeCompare(y[1]));
          pairs.push({ subtaskIds: [a.id, b.id], paths });
        }
        continue;
      }

      const seen = new Set<string>();
      const paths: Array<readonly [string, string]> = [];
      for (const rawA of a.allowPaths) {
        for (const rawB of b.allowPaths) {
          if (!allowPathsOverlap(rawA, rawB)) continue;
          const na = normalizeAllowPath(rawA);
          const nb = normalizeAllowPath(rawB);
          const ordered = na <= nb ? ([na, nb] as const) : ([nb, na] as const);
          const key = `${ordered[0]}\u0000${ordered[1]}`;
          if (seen.has(key)) continue;
          seen.add(key);
          paths.push(ordered);
        }
      }

      if (paths.length > 0) {
        paths.sort((x, y) => (x[0] === y[0] ? x[1].localeCompare(y[1]) : x[0].localeCompare(y[0])));
        pairs.push({ subtaskIds: [a.id, b.id], paths });
      }
    }
  }

  return pairs;
}

/** 07 §6 失败态文案：「st_a 与 st_b 都会碰 X」。 */
export function formatAllowPathOverlap(pair: AllowPathOverlapPair): string {
  const kinds = new Set<SerializationArtifactKind>();
  const parts = pair.paths.map(([a, b]) => {
    const ka = classifySerializationArtifact(a);
    const kb = classifySerializationArtifact(b);
    if (ka !== null) kinds.add(ka);
    if (kb !== null) kinds.add(kb);
    if (a === WHOLE_WORKSPACE_ALLOW_PATH && b === WHOLE_WORKSPACE_ALLOW_PATH) {
      return '整个工作区';
    }
    if (a === WHOLE_WORKSPACE_ALLOW_PATH) {
      return `整个工作区（含 ${b}）`;
    }
    if (b === WHOLE_WORKSPACE_ALLOW_PATH) {
      return `整个工作区（含 ${a}）`;
    }
    if (a === b) return a;
    const [prefix, longer] = a.length <= b.length ? [a, b] : [b, a];
    return `${prefix}（含 ${longer}）`;
  });
  const base = `${pair.subtaskIds[0]} 与 ${pair.subtaskIds[1]} 都会碰 ${parts.join('、')}`;
  if (kinds.size === 0) {
    return base;
  }
  const labels = SERIALIZATION_KIND_ORDER.filter((k) => kinds.has(k)).map(serializationKindLabel);
  return `${base}（建议串行化：让 ${pair.subtaskIds[1]} 的 dependsOn 包含 ${pair.subtaskIds[0]}，避免并行修改 ${labels.join('、')}）`;
}

/** 多对冲突的汇总文案（工具错误 / 事件 message 用）。 */
export function formatAllowPathOverlaps(pairs: readonly AllowPathOverlapPair[]): string {
  return pairs.map(formatAllowPathOverlap).join('；');
}

export function findSerializationGuidance(
  subtasks: readonly AllowPathOverlapSubtask[],
  overlaps?: readonly AllowPathOverlapPair[],
): SerializationGuidanceItem[] {
  const ancestors = collectAncestors(subtasks);
  const overlapByPair = new Map<string, AllowPathOverlapPair>();
  for (const pair of overlaps ?? []) {
    overlapByPair.set(`${pair.subtaskIds[0]}\u0000${pair.subtaskIds[1]}`, pair);
  }
  const items: SerializationGuidanceItem[] = [];

  for (let i = 0; i < subtasks.length; i += 1) {
    const a = subtasks[i];
    if (a === undefined || a.readOnly === true) continue;
    for (let j = i + 1; j < subtasks.length; j += 1) {
      const b = subtasks[j];
      if (b === undefined || b.readOnly === true) continue;
      if (ancestors.get(a.id)?.has(b.id) === true || ancestors.get(b.id)?.has(a.id) === true) {
        continue;
      }

      const byKindA = new Map<SerializationArtifactKind, Set<string>>();
      const byKindB = new Map<SerializationArtifactKind, Set<string>>();
      const addClassified = (
        map: Map<SerializationArtifactKind, Set<string>>,
        raw: string,
      ): void => {
        const kind = classifySerializationArtifact(raw);
        if (kind === null) return;
        const norm = normalizeAllowPath(raw);
        let set = map.get(kind);
        if (set === undefined) {
          set = new Set<string>();
          map.set(kind, set);
        }
        set.add(norm);
      };
      for (const p of a.allowPaths) addClassified(byKindA, p);
      for (const p of b.allowPaths) addClassified(byKindB, p);

      const pairOverlap = overlapByPair.get(`${a.id}\u0000${b.id}`);
      const overlapByKind = new Map<SerializationArtifactKind, Set<string>>();
      if (pairOverlap !== undefined) {
        for (const [pa, pb] of pairOverlap.paths) {
          addClassified(overlapByKind, pa);
          addClassified(overlapByKind, pb);
        }
      }

      for (const kind of SERIALIZATION_KIND_ORDER) {
        const pathsA = byKindA.get(kind);
        const pathsB = byKindB.get(kind);
        const overlapPaths = overlapByKind.get(kind);
        const hasConcurrentTouch =
          (pathsA !== undefined && pathsB !== undefined) || overlapPaths !== undefined;
        if (!hasConcurrentTouch) continue;
        const combined = new Set<string>([
          ...(pathsA ?? []),
          ...(pathsB ?? []),
          ...(overlapPaths ?? []),
        ]);
        const sortedPaths = [...combined].sort();
        items.push({
          kind,
          subtaskIds: [a.id, b.id],
          paths: sortedPaths,
          suggestedDependsOn: { subtaskId: b.id, dependsOn: a.id },
          guidance: `建议串行化：让 ${b.id} 的 dependsOn 包含 ${a.id}，避免并行修改 ${serializationKindLabel(kind)}（${sortedPaths.join('、')}）`,
        });
      }
    }
  }

  return items;
}

export function formatSerializationGuidance(items: readonly SerializationGuidanceItem[]): string {
  return items.map((item) => item.guidance).join('；');
}
