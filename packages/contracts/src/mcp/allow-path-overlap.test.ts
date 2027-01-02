// M5 ① 契约测试（红→绿）：计划期 allowPaths 重叠检测（07 §7「propose_plan 校验 allowPaths 两两求交，
// 命中则拒绝并返回冲突对」/ §6「st_a 与 st_b 都会碰 X」）。
// 语义必须与执行期一致：`isPathAllowedByAllowPaths` 是**段边界前缀**匹配（无 glob），
// 因此「重叠」= 两个 allowPath 互为段边界前缀（含相等）。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  allowPathsOverlap,
  findAllowPathOverlaps,
  findSerializationGuidance,
  formatAllowPathOverlap,
  formatSerializationGuidance,
} from './allow-path-overlap.js';
import { validateSubtaskDag } from './dag-validation.js';

describe('M5 ① allowPaths 重叠检测 · 纯函数', () => {
  it('完全相同的路径算重叠', () => {
    assert.equal(allowPathsOverlap('src/a.ts', 'src/a.ts'), true);
  });

  it('目录包含文件算重叠（段边界前缀）', () => {
    assert.equal(allowPathsOverlap('src', 'src/a.ts'), true);
    assert.equal(allowPathsOverlap('src/a.ts', 'src'), true);
    assert.equal(allowPathsOverlap('src/engine', 'src/engine/parser.ts'), true);
  });

  it('段边界：src 与 src-other/a.ts 不重叠（与执行期一致）', () => {
    assert.equal(allowPathsOverlap('src', 'src-other/a.ts'), false);
    assert.equal(allowPathsOverlap('src/a.ts', 'src/ab.ts'), false);
    assert.equal(allowPathsOverlap('src/a', 'src/a.ts'), false);
  });

  it('尾部斜杠与 /** 目录通配后缀归一化后判定', () => {
    assert.equal(allowPathsOverlap('src/', 'src'), true);
    assert.equal(allowPathsOverlap('src/', 'src/a.ts'), true);
    assert.equal(allowPathsOverlap('packages/daemon/**', 'packages/daemon/src/index.ts'), true);
    assert.equal(allowPathsOverlap('packages/daemon/**/', 'packages/daemon'), true);
    assert.equal(allowPathsOverlap('packages/daemon/**', 'packages/web/**'), false);
  });

  it('大小写敏感（与执行期 isPathAllowedByAllowPaths 一致，不在此处发明新语义）', () => {
    assert.equal(allowPathsOverlap('src/A.ts', 'src/a.ts'), false);
  });

  it('非法路径不参与判定（由 schema 拒绝），且不抛错', () => {
    assert.equal(allowPathsOverlap('../etc/passwd', 'src/a.ts'), false);
    assert.equal(allowPathsOverlap('/abs/path', '/abs/path'), false);
  });

  it('空 allowPaths（可写全集）并行冲突：两个都为空 → 报整个工作区重叠', () => {
    const overlaps = findAllowPathOverlaps([
      { id: 'st_a', allowPaths: [] },
      { id: 'st_b', allowPaths: [] },
    ]);
    assert.deepEqual(overlaps, [{ subtaskIds: ['st_a', 'st_b'], paths: [['.', '.']] }]);
    assert.equal(formatAllowPathOverlap(overlaps[0]!), 'st_a 与 st_b 都会碰 整个工作区');
  });

  it('空 allowPaths（可写全集）与限定路径并行冲突（对称）', () => {
    const left = findAllowPathOverlaps([
      { id: 'st_a', allowPaths: [] },
      { id: 'st_b', allowPaths: ['src/b.ts', 'src/a.ts'] },
    ]);
    assert.deepEqual(left, [
      {
        subtaskIds: ['st_a', 'st_b'],
        paths: [
          ['.', 'src/a.ts'],
          ['.', 'src/b.ts'],
        ],
      },
    ]);
    assert.equal(
      formatAllowPathOverlap(left[0]!),
      'st_a 与 st_b 都会碰 整个工作区（含 src/a.ts）、整个工作区（含 src/b.ts）',
    );

    const right = findAllowPathOverlaps([
      { id: 'st_a', allowPaths: ['src/b.ts', 'src/a.ts'] },
      { id: 'st_b', allowPaths: [] },
    ]);
    assert.deepEqual(right, left);
  });

  it('空 allowPaths 串行（dependsOn）不算重叠', () => {
    assert.deepEqual(
      findAllowPathOverlaps([
        { id: 'st_a', allowPaths: [], dependsOn: [] },
        { id: 'st_b', allowPaths: [], dependsOn: ['st_a'] },
      ]),
      [],
    );
  });

  it('只读子任务（readOnly: true）即使 allowPaths 为空也不与可写子任务重叠', () => {
    assert.deepEqual(
      findAllowPathOverlaps([
        { id: 'st_ro', allowPaths: [], readOnly: true },
        { id: 'st_rw_all', allowPaths: [] },
        { id: 'st_rw_scoped', allowPaths: ['src/a.ts'], dependsOn: ['st_rw_all'] },
      ]),
      [],
    );
    assert.deepEqual(
      findAllowPathOverlaps([
        { id: 'st_ro', allowPaths: [], readOnly: true },
        { id: 'st_rw', allowPaths: ['src/a.ts'] },
      ]),
      [],
    );
  });

  it('防御性格式化：第二个元素为 "." 时同样输出「整个工作区（含 X）」', () => {
    assert.equal(
      formatAllowPathOverlap({ subtaskIds: ['st_a', 'st_b'], paths: [['-root.ts', '.']] }),
      'st_a 与 st_b 都会碰 整个工作区（含 -root.ts）',
    );
  });

  it('两两求交：返回冲突对与冲突路径（稳定顺序、字典序路径对）', () => {
    const overlaps = findAllowPathOverlaps([
      { id: 'st_a', allowPaths: ['src/engine/parser.ts', 'src/b.ts'] },
      { id: 'st_b', allowPaths: ['src/engine/parser.ts', 'src/c.ts'] },
    ]);
    assert.equal(overlaps.length, 1);
    assert.deepEqual(overlaps[0]?.subtaskIds, ['st_a', 'st_b']);
    assert.deepEqual(overlaps[0]?.paths, [['src/engine/parser.ts', 'src/engine/parser.ts']]);
  });

  it('目录 vs 文件：冲突路径对按字典序且去重', () => {
    const overlaps = findAllowPathOverlaps([
      { id: 'st_a', allowPaths: ['src/engine', 'src/engine'] },
      { id: 'st_b', allowPaths: ['src/engine/parser.ts', 'src/engine/parser.ts'] },
    ]);
    assert.equal(overlaps.length, 1);
    assert.deepEqual(overlaps[0]?.paths, [['src/engine', 'src/engine/parser.ts']]);
  });

  it('三个子任务：返回所有冲突对，顺序稳定（按输入顺序两两）', () => {
    const overlaps = findAllowPathOverlaps([
      { id: 'st_a', allowPaths: ['src/a.ts'] },
      { id: 'st_b', allowPaths: ['src/a.ts'] },
      { id: 'st_c', allowPaths: ['src/a.ts'] },
    ]);
    assert.deepEqual(
      overlaps.map((o) => o.subtaskIds),
      [
        ['st_a', 'st_b'],
        ['st_a', 'st_c'],
        ['st_b', 'st_c'],
      ],
    );
  });

  it('不重叠时返回空数组', () => {
    assert.deepEqual(
      findAllowPathOverlaps([
        { id: 'st_a', allowPaths: ['src/a.ts'] },
        { id: 'st_b', allowPaths: ['src/b.ts'] },
      ]),
      [],
    );
  });

  it('串行（有依赖关系）不算重叠——否则 07 §6 的「串行化」补救自相矛盾', () => {
    assert.deepEqual(
      findAllowPathOverlaps([
        { id: 'st_a', allowPaths: ['src/index.ts'], dependsOn: [] },
        { id: 'st_b', allowPaths: ['src/index.ts'], dependsOn: ['st_a'] },
      ]),
      [],
    );
  });

  it('传递依赖（A → B → C）也不算重叠', () => {
    assert.deepEqual(
      findAllowPathOverlaps([
        { id: 'st_a', allowPaths: ['src/x.ts'], dependsOn: [] },
        { id: 'st_b', allowPaths: ['src/x.ts'], dependsOn: ['st_a'] },
        { id: 'st_c', allowPaths: ['src/x.ts'], dependsOn: ['st_b'] },
      ]),
      [],
    );
  });

  it('并行且无依赖关系 → 仍然报重叠（与串行区分）', () => {
    const overlaps = findAllowPathOverlaps([
      { id: 'st_a', allowPaths: ['src/x.ts'], dependsOn: [] },
      { id: 'st_b', allowPaths: ['src/x.ts'], dependsOn: [] },
      { id: 'st_c', allowPaths: ['src/x.ts'], dependsOn: ['st_a'] },
    ]);
    // st_a ∥ st_b 报；st_a–st_c 串行不报；st_b 与 st_c 无依赖关系 → 仍可能并行，必须报
    assert.deepEqual(
      overlaps.map((o) => o.subtaskIds),
      [
        ['st_a', 'st_b'],
        ['st_b', 'st_c'],
      ],
    );
  });

  it('未知依赖 id 不产生边（不抛错、不误判为串行）', () => {
    const overlaps = findAllowPathOverlaps([
      { id: 'st_a', allowPaths: ['src/x.ts'], dependsOn: ['st_missing'] },
      { id: 'st_b', allowPaths: ['src/x.ts'], dependsOn: [] },
    ]);
    assert.deepEqual(
      overlaps.map((o) => o.subtaskIds),
      [['st_a', 'st_b']],
    );
  });

  it('纯函数：不修改输入', () => {
    const input = [
      { id: 'st_a', allowPaths: ['src/'] },
      { id: 'st_b', allowPaths: ['src/a.ts'] },
    ];
    const snapshot = JSON.stringify(input);
    findAllowPathOverlaps(input);
    assert.equal(JSON.stringify(input), snapshot);
  });

  it('文案：st_a 与 st_b 都会碰 X（07 §6 失败态原文）', () => {
    const [pair] = findAllowPathOverlaps([
      { id: 'st_a', allowPaths: ['src/engine/parser.ts'] },
      { id: 'st_b', allowPaths: ['src/engine/parser.ts'] },
    ]);
    assert.ok(pair !== undefined);
    assert.equal(formatAllowPathOverlap(pair), 'st_a 与 st_b 都会碰 src/engine/parser.ts');
  });

  it('文案：多条冲突路径用顿号连接，目录与文件分别写明', () => {
    const [pair] = findAllowPathOverlaps([
      { id: 'st_a', allowPaths: ['src/engine', 'src/b.ts'] },
      { id: 'st_b', allowPaths: ['src/engine/parser.ts', 'src/b.ts'] },
    ]);
    assert.ok(pair !== undefined);
    assert.equal(
      formatAllowPathOverlap(pair),
      'st_a 与 st_b 都会碰 src/b.ts、src/engine（含 src/engine/parser.ts）',
    );
  });

  it('PR-1C: emits structured serialization guidance for parallel lockfiles, DB migrations, and barrel index.ts', () => {
    for (const lockfile of [
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      'Cargo.lock',
      'go.sum',
    ]) {
      const subtasks = [
        { id: 'st_a', allowPaths: [lockfile] },
        { id: 'st_b', allowPaths: [lockfile] },
      ];
      const guidance = findSerializationGuidance(subtasks);
      assert.equal(guidance.length, 1, `expected lockfile guidance for ${lockfile}`);
      assert.equal(guidance[0]?.kind, 'lockfile');
      assert.deepEqual(guidance[0]?.subtaskIds, ['st_a', 'st_b']);
      assert.deepEqual(guidance[0]?.suggestedDependsOn, { subtaskId: 'st_b', dependsOn: 'st_a' });
      const overlaps = findAllowPathOverlaps(subtasks);
      assert.match(formatAllowPathOverlap(overlaps[0]!), /串行化/);
      assert.match(formatSerializationGuidance(guidance), /dependsOn/);
    }

    const migrationGuidance = findSerializationGuidance([
      { id: 'st_m1', allowPaths: ['packages/daemon/src/db/migrations/001_init.sql'] },
      { id: 'st_m2', allowPaths: ['packages/daemon/src/db/migrations/002_next.sql'] },
    ]);
    assert.equal(migrationGuidance.length, 1);
    assert.equal(migrationGuidance[0]?.kind, 'db_migration');

    const barrelGuidance = findSerializationGuidance([
      { id: 'st_i1', allowPaths: ['packages/contracts/src/index.ts'] },
      { id: 'st_i2', allowPaths: ['packages/contracts/src/index.ts'] },
    ]);
    assert.equal(barrelGuidance.length, 1);
    assert.equal(barrelGuidance[0]?.kind, 'barrel_index');

    const jsBarrelGuidance = findSerializationGuidance([
      { id: 'st_j1', allowPaths: ['src/index.js'] },
      { id: 'st_j2', allowPaths: ['src/index.js'] },
    ]);
    assert.equal(jsBarrelGuidance.length, 1);
    assert.equal(jsBarrelGuidance[0]?.kind, 'barrel_index');
    assert.match(jsBarrelGuidance[0]?.guidance ?? '', /dependsOn/);

    const pkgJsonGuidance = findSerializationGuidance([
      { id: 'st_p1', allowPaths: ['package.json'] },
      { id: 'st_p2', allowPaths: ['package.json'] },
    ]);
    assert.equal(pkgJsonGuidance.length, 1);
    assert.equal(pkgJsonGuidance[0]?.kind, 'manifest');
    assert.match(pkgJsonGuidance[0]?.guidance ?? '', /dependsOn/);

    // validateSubtaskDag directly rejects parallel empty allowPaths: [] and chokepoint collisions
    const emptyParallel = validateSubtaskDag([
      { id: 'st_a', dependsOn: [], allowPaths: [] },
      { id: 'st_b', dependsOn: [], allowPaths: [] },
    ]);
    assert.equal(emptyParallel.ok, false);
    if (!emptyParallel.ok) {
      assert.equal(emptyParallel.reason, 'allow_paths_overlap');
      assert.match(emptyParallel.message, /allowPaths: \[\]/);
    }

    const pkgParallel = validateSubtaskDag([
      { id: 'st_c1', dependsOn: [], allowPaths: ['package.json'] },
      { id: 'st_c2', dependsOn: [], allowPaths: ['package.json'] },
    ]);
    assert.equal(pkgParallel.ok, false);
    if (!pkgParallel.ok) {
      assert.equal(pkgParallel.reason, 'allow_paths_overlap');
      assert.equal(pkgParallel.serializationGuidance?.length, 1);
      assert.equal(pkgParallel.serializationGuidance?.[0]?.kind, 'manifest');
    }

    // Serialized subtasks (dependsOn) emit zero serialization guidance
    assert.deepEqual(
      findSerializationGuidance([
        { id: 'st_a', allowPaths: ['pnpm-lock.yaml'] },
        { id: 'st_b', allowPaths: ['pnpm-lock.yaml'], dependsOn: ['st_a'] },
      ]),
      [],
    );
  });
});
