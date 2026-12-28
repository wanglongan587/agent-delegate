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
  const parts = pair.paths.map(([a, b]) => {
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
  return `${pair.subtaskIds[0]} 与 ${pair.subtaskIds[1]} 都会碰 ${parts.join('、')}`;
}

/** 多对冲突的汇总文案（工具错误 / 事件 message 用）。 */
export function formatAllowPathOverlaps(pairs: readonly AllowPathOverlapPair[]): string {
  return pairs.map(formatAllowPathOverlap).join('；');
}
