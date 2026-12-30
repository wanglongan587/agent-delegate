#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');
const DEFAULT_BASELINE_PATH = path.join(SCRIPT_DIR, 'hygiene-baseline.json');

export const ALLOWED_ROOT_FILES = new Set([
  '.depcruise-baseline.json',
  '.depcruise.cjs',
  '.editorconfig',
  '.git-blame-ignore-revs',
  '.gitattributes',
  '.gitignore',
  '.prettierignore',
  '.prettierrc',
  '.prettierrc.json',
  '.stylelintrc.json',
  'AGENTS.md',
  'ARCHITECTURE.md',
  'CLAUDE.md',
  'GLOSSARY.md',
  'LESSONS.md',
  'README.md',
  'commitlint.config.mjs',
  'eslint.config.mjs',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'stryker.config.mjs',
  'tsconfig.base.json',
]);

export const ALLOWED_ROOT_DIRS = new Set([
  '.agents',
  '.cache',
  '.claude',
  '.git',
  '.github',
  '.simple-git-hooks',
  'coverage',
  'docs',
  'node_modules',
  'packages',
  'scripts',
  'tests',
  'tooling',
]);

export const LEGACY_V1_FILES = [
  'agent-delegate',
  'delegate.py',
  'adapters.py',
  'quota.py',
  'runner.py',
  'smoke_test.py',
  'test_pi.py',
  'config.example.json',
  'install.sh',
  'install.ps1',
];

export const REMOVED_PROCESS_FILES = [
  'docs/handoff/teamwork-state.tar.gz',
  'scripts/restore-teamwork-state.sh',
  'HANDOFF.md',
  'PROJECT.md',
  'TEST_INFRA.md',
  'TEST_READY.md',
];

export const FORBIDDEN_PACKAGES = [
  'better-sqlite3',
  'prisma',
  '@prisma/client',
  'node-pty',
  'sqlite3',
  'libsql',
  '@libsql/client',
  'sql.js',
  'bufferutil',
  'utf-8-validate',
  'hono',
  '@hono/node-server',
  'knip',
  'eslint-plugin-import-x',
  'lefthook',
  'vitest',
  'vite',
  'jest',
  'mocha',
];

export const MILESTONE_NAMING_REGEX =
  /(^|[\/\-_])(m\d+|v\d+|wave\d*|step\d+[a-z0-9]*|phase\d+|tier\d+|track\d+|round\d+|fix-?b?\d+|p[0-3])([\/\-_.]|$)/i;

export const PATCH_CSS_NAMING_REGEX = /(^|\/)fix-[^/]+\.css$/i;

const PROCESS_DOC_PATTERNS = [
  /(^|\/)[^/]*-REPORT\.md$/i,
  /(^|\/)[^/]*-ACCEPTANCE\.md$/i,
  /(^|\/)[^/]*-CHECKLIST\.md$/i,
  /(^|\/)ICON-COUNCIL\.md$/i,
  /(^|\/)CODEX-[^/]*-MIGRATION\.md$/i,
  /(^|\/)evidence\//i,
  /(^|\/)prototype\/dist\//i,
];

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.icns',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.node',
]);

const MAX_TRACKED_FILE_BYTES = 200 * 1024;

const BARE_NODE_CORE_REGEX =
  /(?:from|import|require)\s*\(?\s*['"](?:fs|path|os|child_process|crypto|http|https|net|tls|sqlite|stream|url|util|events|worker_threads|zlib)(?:\/[^'"]*)?['"]/m;

const FORBIDDEN_GLOSSARY_TERMS = [
  '项目文件夹',
  '会话组',
  '机器人模板',
  '预设提示词',
  '子进程',
  '匿名智能体',
  '自由工人',
  '插件脚本',
  '宏命令',
  '讨论串',
  '多开终端',
  '聊天主题',
  '群标签',
  '系统公告',
  '隐藏提示词',
  '聊天记录转发',
  '会议纪要',
  '主线程',
  '管理员节点',
  '主聊天框',
  '命令控制台',
  '待办列表',
  '批处理脚本',
  '步骤',
  '工单',
  '临时备份目录',
  '开发主干',
  '工人目录',
  '子分支副本',
  '报错弹窗',
  '警告日志',
  '知识库索引',
  '历史缓存',
  '长期上下文向量',
  '隐式画像',
  '仓库标识位',
  '文件夹模式',
  '仓库内配置注入',
  '项目目录配置',
  '非受管外部脚本',
  '浏览器爬虫桥接',
  '技能拷贝挂载',
  '破坏性卸载',
  '伪造Git提交',
  '隐藏仓库',
  '硬编码场景',
  '杂项预设',
  '估算回执',
  '虚假Token统计',
  '自由派工文本',
  '无约束并发',
  '自由聊天室',
  '无结构讨论串',
];

function walkRealTree(rootDir, onEntry) {
  if (!fs.existsSync(rootDir)) return;
  const visitedRealDirs = new Set();

  function visit(dir) {
    let realDir;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visitedRealDirs.has(realDir)) return;
    visitedRealDirs.add(realDir);

    let entries;
    try {
      entries = fs.readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(realDir, entry.name);
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(fullPath).isDirectory();
        } catch {
          continue;
        }
      }
      onEntry(fullPath, entry.name, isDir);
      if (isDir) visit(fullPath);
    }
  }

  visit(rootDir);
}

const REPO_BINDING_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
];

function gitEnvForRepo(repoRoot) {
  if (path.resolve(repoRoot) === DEFAULT_REPO_ROOT) {
    return process.env;
  }
  const env = { ...process.env };
  for (const key of REPO_BINDING_GIT_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

function listRepoFiles(repoRoot, explicitTrackedFiles) {
  if (Array.isArray(explicitTrackedFiles)) {
    return explicitTrackedFiles.map((f) => f.replace(/\\/g, '/')).sort();
  }
  const out = execFileSync('git', ['ls-files'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: gitEnvForRepo(repoRoot),
  });
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

function matchExemption(relPath, exemptionList, usedSet) {
  for (const entry of exemptionList) {
    if (entry.endsWith('/')) {
      if (relPath.startsWith(entry)) {
        usedSet.add(entry);
        return true;
      }
    } else if (relPath === entry) {
      usedSet.add(entry);
      return true;
    }
  }
  return false;
}

export function checkRepoHygiene(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const baselinePath = options.baselinePath ?? DEFAULT_BASELINE_PATH;
  const checkRuntime = options.checkRuntime ?? true;
  const checkGitIgnore = options.checkGitIgnore ?? true;

  let baseline = {
    docAndArtifactExemptions: [],
    legacyNamingExemptions: [],
    distPollutionExemptPackages: [],
  };
  if (baselinePath && fs.existsSync(baselinePath)) {
    const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    baseline = {
      docAndArtifactExemptions: Array.isArray(parsed.docAndArtifactExemptions)
        ? parsed.docAndArtifactExemptions
        : [],
      legacyNamingExemptions: Array.isArray(parsed.legacyNamingExemptions)
        ? parsed.legacyNamingExemptions
        : [],
      distPollutionExemptPackages: Array.isArray(parsed.distPollutionExemptPackages)
        ? parsed.distPollutionExemptPackages
        : [],
    };
  }

  const usedDocExemptions = new Set();
  const usedNamingExemptions = new Set();
  const usedDistExemptions = new Set();
  const violations = [];

  const pushViolation = (rule, relPath, message, fix) => {
    violations.push({ rule, path: relPath, message, fix });
  };

  // 1. Runtime: Node >= 22.19.0 & built-in node:sqlite WAL + foreign_keys
  if (checkRuntime) {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (!(major > 22 || (major === 22 && minor >= 19))) {
      pushViolation(
        'node-sqlite-runtime',
        'package.json',
        `Expected Node >= 22.19.0, got ${process.versions.node}`,
        'Switch to Node.js >= 22.19.0 so built-in node:sqlite WAL support is available.',
      );
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-hygiene-sqlite-'));
    try {
      const db = new DatabaseSync(path.join(tmpDir, 'probe.sqlite'));
      try {
        const wal = db.prepare('PRAGMA journal_mode = WAL').get();
        if (String(wal?.journal_mode ?? '').toLowerCase() !== 'wal') {
          pushViolation(
            'node-sqlite-runtime',
            'node:sqlite',
            'node:sqlite failed to enter WAL journal_mode',
            'Verify Node >= 22.19.0 built-in SQLite supports WAL on a writable local filesystem.',
          );
        }
        db.exec('PRAGMA foreign_keys = ON');
        const fk = db.prepare('PRAGMA foreign_keys').get();
        if (Number(fk?.foreign_keys) !== 1) {
          pushViolation(
            'node-sqlite-runtime',
            'node:sqlite',
            'node:sqlite failed to enable PRAGMA foreign_keys = ON',
            'Ensure SQLite foreign_keys pragma is supported by the active Node runtime.',
          );
        }
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 2. pnpm-workspace.yaml supply-chain & zero-native build policy
  const wsYamlPath = path.join(repoRoot, 'pnpm-workspace.yaml');
  if (!fs.existsSync(wsYamlPath)) {
    pushViolation(
      'workspace-yaml-policy',
      'pnpm-workspace.yaml',
      'Missing pnpm-workspace.yaml',
      'Restore pnpm-workspace.yaml with onlyBuiltDependencies: [], allowBuilds: {}, dangerouslyAllowAllBuilds: false.',
    );
  } else {
    const wsYaml = fs.readFileSync(wsYamlPath, 'utf8');
    const checks = [
      [/^\s*onlyBuiltDependencies\s*:\s*\[\s*\]/m, 'onlyBuiltDependencies: []'],
      [/^\s*allowBuilds\s*:/m, 'allowBuilds policy (all entries must be false or {})'],
      [/^\s*dangerouslyAllowAllBuilds\s*:\s*false\b/m, 'dangerouslyAllowAllBuilds: false'],
      [/bufferutil/, 'ignoredOptionalDependencies entry "bufferutil"'],
      [/utf-8-validate/, 'ignoredOptionalDependencies entry "utf-8-validate"'],
    ];
    for (const [re, label] of checks) {
      if (!re.test(wsYaml)) {
        pushViolation(
          'workspace-yaml-policy',
          'pnpm-workspace.yaml',
          `pnpm-workspace.yaml is missing required zero-native policy: ${label}`,
          `Add "${label}" to pnpm-workspace.yaml to enforce ADR 0001 zero native build scripts.`,
        );
      }
    }
    const allowBuildsMatch = /^allowBuilds\s*:([\s\S]*?)(?=^[A-Za-z0-9_-]+\s*:|\Z)/m.exec(wsYaml);
    if (allowBuildsMatch && /:\s*true\b/.test(allowBuildsMatch[1])) {
      pushViolation(
        'workspace-yaml-policy',
        'pnpm-workspace.yaml',
        'pnpm-workspace.yaml allowBuilds must never set any dependency to true',
        'Set every entry under allowBuilds in pnpm-workspace.yaml to false (or {}).',
      );
    }
  }

  // 3. Manifest checks across root and packages/*
  const packagesDir = path.join(repoRoot, 'packages');
  const pkgSubdirs = fs.existsSync(packagesDir)
    ? fs
        .readdirSync(packagesDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => `packages/${e.name}`)
        .sort()
    : [];

  const manifests = ['package.json', ...pkgSubdirs.map((d) => `${d}/package.json`)];
  for (const relManifest of manifests) {
    const absManifest = path.join(repoRoot, relManifest);
    if (!fs.existsSync(absManifest)) continue;
    const pkg = JSON.parse(fs.readFileSync(absManifest, 'utf8'));
    if (pkg.pnpm !== undefined) {
      pushViolation(
        'forbidden-package-dep',
        relManifest,
        `${relManifest} defines deprecated "pnpm" field`,
        `Move pnpm workspace build/override settings from ${relManifest} into pnpm-workspace.yaml.`,
      );
    }
    if (
      relManifest !== 'packages/test-kit/package.json' &&
      Object.prototype.hasOwnProperty.call(pkg.dependencies ?? {}, '@agent-delegate/test-kit')
    ) {
      pushViolation(
        'testkit-in-prod-deps',
        relManifest,
        `${relManifest} declares "@agent-delegate/test-kit" under production "dependencies"`,
        `Move "@agent-delegate/test-kit" to "devDependencies" in ${relManifest} so test tooling never enters production runtime bundles.`,
      );
    }
    const allDeps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
      ...(pkg.optionalDependencies ?? {}),
    };
    for (const forbidden of FORBIDDEN_PACKAGES) {
      if (Object.prototype.hasOwnProperty.call(allDeps, forbidden)) {
        pushViolation(
          'forbidden-package-dep',
          relManifest,
          `Forbidden native or banned dependency "${forbidden}" declared in ${relManifest}`,
          `Remove "${forbidden}" from ${relManifest} and use the pure-JS alternative documented in ARCHITECTURE.md / ADR 0001.`,
        );
      }
    }
  }

  // 4. Zero *.node, binding.gyp, bufferutil, utf-8-validate in packages/ and node_modules/
  const nmRoots = [
    path.join(repoRoot, 'packages'),
    path.join(repoRoot, 'node_modules'),
    ...pkgSubdirs.map((d) => path.join(repoRoot, d, 'node_modules')),
  ];
  const seenNative = new Set();
  for (const scanRoot of nmRoots) {
    walkRealTree(scanRoot, (fullPath, name, isDir) => {
      if (!isDir && (name.endsWith('.node') || name === 'binding.gyp')) {
        if (!seenNative.has(fullPath)) {
          seenNative.add(fullPath);
          const rel = path.relative(repoRoot, fullPath).replace(/\\/g, '/');
          pushViolation(
            'zero-native-addons',
            rel,
            `Detected forbidden native binary or gyp file: ${rel}`,
            'Uninstall the package introducing native .node / binding.gyp artifacts and replace it with a 100% pure-JS tool.',
          );
        }
      }
      if (isDir && (name === 'bufferutil' || name === 'utf-8-validate')) {
        if (!seenNative.has(fullPath)) {
          seenNative.add(fullPath);
          const rel = path.relative(repoRoot, fullPath).replace(/\\/g, '/');
          pushViolation(
            'zero-native-addons',
            rel,
            `Detected forbidden native optional ws addon directory: ${rel}`,
            'Ensure pnpm-workspace.yaml ignoredOptionalDependencies lists bufferutil and utf-8-validate, then re-run pnpm install.',
          );
        }
      }
    });
  }

  // 5. Isomorphic contract package purity (packages/contracts or packages/contracts)
  const contractPkgRel = fs.existsSync(path.join(repoRoot, 'packages/contracts/package.json'))
    ? 'packages/contracts'
    : fs.existsSync(path.join(repoRoot, 'packages/contracts/package.json'))
      ? 'packages/contracts'
      : null;

  if (contractPkgRel) {
    const contractPkg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, contractPkgRel, 'package.json'), 'utf8'),
    );
    const prodDeps = Object.keys(contractPkg.dependencies ?? {});
    if (prodDeps.length !== 1 || prodDeps[0] !== 'zod') {
      pushViolation(
        'contract-isomorphic-purity',
        `${contractPkgRel}/package.json`,
        `${contractPkgRel} runtime dependencies must be strictly ["zod"], got [${prodDeps.join(', ')}]`,
        `Keep ${contractPkgRel} 100% isomorphic by depending only on "zod".`,
      );
    }
    const buildTsconfigName = fs.existsSync(
      path.join(repoRoot, contractPkgRel, 'tsconfig.build.json'),
    )
      ? 'tsconfig.build.json'
      : 'tsconfig.json';
    const contractTsconfigPath = path.join(repoRoot, contractPkgRel, buildTsconfigName);
    if (fs.existsSync(contractTsconfigPath)) {
      const contractTsconfig = JSON.parse(fs.readFileSync(contractTsconfigPath, 'utf8'));
      const libs = contractTsconfig.compilerOptions?.lib ?? [];
      const types = contractTsconfig.compilerOptions?.types ?? [];
      if (JSON.stringify(libs) !== JSON.stringify(['ES2023']) || types.length !== 0) {
        pushViolation(
          'contract-isomorphic-purity',
          `${contractPkgRel}/${buildTsconfigName}`,
          `${contractPkgRel}/${buildTsconfigName} must set compilerOptions.lib=["ES2023"] and types=[]`,
          `Update ${contractPkgRel}/${buildTsconfigName} so neither Node types nor DOM libs leak into pure contracts.`,
        );
      }
    }

    for (const sub of ['src', 'dist']) {
      walkRealTree(path.join(repoRoot, contractPkgRel, sub), (fullPath, name, isDir) => {
        if (
          isDir ||
          name.includes('.test.') ||
          name.endsWith('.map') ||
          name.endsWith('.tsbuildinfo')
        ) {
          return;
        }
        const rel = path.relative(repoRoot, fullPath).replace(/\\/g, '/');
        const content = fs.readFileSync(fullPath, 'utf8');
        const checks = [
          [/['"]node:[a-z0-9_/]+['"]/i, 'node:* built-in import'],
          [BARE_NODE_CORE_REGEX, 'Node core module import'],
          [/\bprocess\./, 'process.* global access'],
          [/\bBuffer\./, 'Buffer.* global access'],
          [/\bwindow\./, 'window.* DOM access'],
          [/\bdocument\./, 'document.* DOM access'],
        ];
        for (const [re, desc] of checks) {
          if (re.test(content)) {
            pushViolation(
              'contract-isomorphic-purity',
              rel,
              `Forbidden ${desc} in isomorphic contract file ${rel}`,
              `Remove ${desc} from ${rel}; move platform/runtime I/O logic to packages/daemon or packages/web.`,
            );
          }
        }
        if (name.endsWith('.ts') && !name.endsWith('.d.ts') && /\benum\s+[A-Za-z_]/.test(content)) {
          pushViolation(
            'contract-isomorphic-purity',
            rel,
            `Forbidden TypeScript enum keyword in ${rel}`,
            `Replace TypeScript "enum" in ${rel} with z.enum([...]) and z.infer<typeof Schema>.`,
          );
        }
        for (const avoidTerm of FORBIDDEN_GLOSSARY_TERMS) {
          if (content.includes(avoidTerm)) {
            pushViolation(
              'contract-isomorphic-purity',
              rel,
              `Forbidden GLOSSARY.md Avoid term "${avoidTerm}" found in ${rel}`,
              `Replace "${avoidTerm}" in ${rel} with the canonical ubiquitous-language term from GLOSSARY.md.`,
            );
          }
        }
      });
    }
  }

  // 6. Legacy v1 files, removed process files, and .gitignore / CI cleanliness
  for (const rel of [...LEGACY_V1_FILES, ...REMOVED_PROCESS_FILES]) {
    if (fs.existsSync(path.join(repoRoot, rel))) {
      pushViolation(
        'gitignore-and-legacy-v1',
        rel,
        `Forbidden legacy or removed process file exists on disk: ${rel}`,
        `Delete ${rel}; legacy v1 artifacts remain archived at git tag v1.0.0 and process handoffs belong in GitHub Issues.`,
      );
    }
  }

  if (checkGitIgnore && fs.existsSync(path.join(repoRoot, '.git'))) {
    for (const mustIgnore of ['.agents/teamwork/ORIGINAL_REQUEST.md', '.nyc_output/probe.json']) {
      try {
        const out = execFileSync('git', ['check-ignore', mustIgnore], {
          cwd: repoRoot,
          encoding: 'utf8',
          env: gitEnvForRepo(repoRoot),
        }).trim();
        if (out !== mustIgnore) {
          pushViolation(
            'gitignore-and-legacy-v1',
            '.gitignore',
            `Expected ${mustIgnore} to be ignored by .gitignore`,
            `Add ${path.dirname(mustIgnore)}/ to .gitignore so ephemeral local state is never committed.`,
          );
        }
      } catch {
        pushViolation(
          'gitignore-and-legacy-v1',
          '.gitignore',
          `Path ${mustIgnore} is not ignored by .gitignore`,
          `Add ${path.dirname(mustIgnore)}/ to .gitignore so ephemeral local state is never committed.`,
        );
      }
    }
    if (fs.existsSync(path.join(repoRoot, '.agents/environment.json'))) {
      let ignored;
      try {
        execFileSync('git', ['check-ignore', '-q', '.agents/environment.json'], {
          cwd: repoRoot,
          env: gitEnvForRepo(repoRoot),
        });
        ignored = true;
      } catch {
        ignored = false;
      }
      if (ignored) {
        pushViolation(
          'gitignore-and-legacy-v1',
          '.gitignore',
          '.agents/environment.json must not be ignored by .gitignore',
          'Adjust .gitignore so .agents/teamwork/ is ignored without ignoring .agents/environment.json.',
        );
      }
    }
  }

  // 7. Root directory strict allowlist
  for (const entry of fs.readdirSync(repoRoot, { withFileTypes: true })) {
    const name = entry.name;
    const isDir = entry.isDirectory();
    if (isDir || name === '.git') {
      if (!ALLOWED_ROOT_DIRS.has(name)) {
        pushViolation(
          'root-allowlist',
          name,
          `Disallowed root directory "${name}/"`,
          `Move "${name}/" under docs/, packages/, tooling/, scripts/, or tests/, or remove it from the repository root.`,
        );
      }
    } else if (!ALLOWED_ROOT_FILES.has(name)) {
      if (!matchExemption(name, baseline.docAndArtifactExemptions, usedDocExemptions)) {
        pushViolation(
          'root-allowlist',
          name,
          `Disallowed root file "${name}" outside root file allowlist`,
          `Delete "${name}" if it is a process report/legacy spec, or move permanent documentation under docs/.`,
        );
      }
    }
  }

  // 8. Tracked files scan: process reports, evidence, binaries, >200KB, and milestone/batch naming
  const trackedFiles = listRepoFiles(repoRoot, options.trackedFiles);
  for (const rel of trackedFiles) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;

    const isProcessArtifact = PROCESS_DOC_PATTERNS.some((re) => re.test(rel));
    let isOversizedOrBinary = false;
    let sizeBytes = 0;
    const ext = path.extname(rel).toLowerCase();
    const isAllowedIcon = rel.startsWith('packages/desktop/src-tauri/icons/');
    const isLockfile = rel === 'pnpm-lock.yaml';
    const isContractSnapshot = rel === 'packages/contracts/openapi.snapshot.json';

    if (!isAllowedIcon && !isLockfile && !isContractSnapshot) {
      const st = fs.statSync(abs);
      sizeBytes = st.size;
      if (BINARY_EXTENSIONS.has(ext) || sizeBytes > MAX_TRACKED_FILE_BYTES) {
        isOversizedOrBinary = true;
      }
    }

    if (isProcessArtifact || isOversizedOrBinary) {
      if (!matchExemption(rel, baseline.docAndArtifactExemptions, usedDocExemptions)) {
        const reason = isProcessArtifact
          ? 'matches forbidden process report / acceptance / evidence / prototype-dist pattern'
          : `is a non-icon binary or exceeds 200KB (${sizeBytes} bytes)`;
        pushViolation(
          'forbidden-process-or-binary',
          rel,
          `Tracked file "${rel}" ${reason}`,
          `Remove "${rel}" from git tracking; store screenshots, acceptance reports, and build outputs in GitHub Issues/PRs or CI Artifacts.`,
        );
      }
    }

    if (rel.startsWith('packages/daemon/src/sandbox/')) {
      pushViolation(
        'retired-sandbox-dir',
        rel,
        `Legacy compatibility directory file "${rel}" is forbidden (retired in favor of SessionOverlay)`,
        `Move or rewrite "${rel}" under packages/daemon/src/overlay/ (or adapters/git-overlay/) and remove packages/daemon/src/sandbox/.`,
      );
    }

    if (
      /^packages\/(?!test-kit\/)[^/]+\/src\/.*(?:test-fixture|test-harness)/i.test(rel) &&
      !/\.(?:test|spec)\.[^/]+$/i.test(rel)
    ) {
      pushViolation(
        'prod-src-test-fixture',
        rel,
        `Test fixture or harness "${rel}" resides inside a production package src/ directory`,
        `Move "${rel}" into packages/test-kit/ so production src/ never mixes test support code.`,
      );
    }

    if (
      /^tests\/e2e\/browser\/[^/]+\.mjs$/i.test(rel) &&
      !['browser-smoke.mjs', 'executor-recovery.mjs'].includes(path.posix.basename(rel))
    ) {
      pushViolation(
        'orphan-e2e-script',
        rel,
        `Unscheduled standalone E2E script "${rel}" outside automated test suites`,
        `Migrate unique assertions into an automated node:test suite and delete "${rel}".`,
      );
    }

    if (rel.startsWith('packages/') || rel.startsWith('tests/')) {
      const isMilestoneNamed = MILESTONE_NAMING_REGEX.test(rel);
      const isPatchCss = rel.startsWith('packages/') && PATCH_CSS_NAMING_REGEX.test(rel);
      if (isMilestoneNamed || isPatchCss) {
        if (!matchExemption(rel, baseline.legacyNamingExemptions, usedNamingExemptions)) {
          pushViolation(
            'forbidden-milestone-naming',
            rel,
            isPatchCss
              ? `Patch stylesheet "${rel}" uses forbidden fix-*.css naming`
              : `Path "${rel}" uses forbidden milestone/batch/ticket naming`,
            isPatchCss
              ? `Merge rules from "${rel}" into the owning feature stylesheet inside @layer features and delete the fix-*.css file.`
              : `Rename "${rel}" after its domain capability or user journey rather than a milestone/batch/ticket identifier (e.g. m5-*, v4-*, fix-b*, step*, tier*, wave*).`,
          );
        }
      }
    }
  }

  // 9. Production packages/*/dist zero test / fixture / harness pollution
  for (const pkgRel of pkgSubdirs) {
    const distDir = path.join(repoRoot, pkgRel, 'dist');
    if (!fs.existsSync(distDir)) continue;
    const pollutedFiles = [];
    walkRealTree(distDir, (fullPath, name, isDir) => {
      if (isDir) return;
      if (
        /\.test\.(?:[cm]?js|d\.ts)(?:\.map)?$/i.test(name) ||
        /test-fixture/i.test(name) ||
        /test-harness/i.test(name)
      ) {
        pollutedFiles.push(path.relative(repoRoot, fullPath).replace(/\\/g, '/'));
      }
    });
    if (pollutedFiles.length > 0) {
      if (!matchExemption(pkgRel, baseline.distPollutionExemptPackages, usedDistExemptions)) {
        pushViolation(
          'dist-test-pollution',
          `${pkgRel}/dist`,
          `Production build output ${pkgRel}/dist contains ${pollutedFiles.length} test/fixture file(s) (e.g. ${pollutedFiles[0]})`,
          `Configure ${pkgRel}/tsconfig.build.json (outDir: "./dist") to exclude "**/*.test.*", "*test-fixture*", and "*test-harness*", and emit tests to "./dist-test" via tsconfig.test.json.`,
        );
      }
    } else if (baseline.distPollutionExemptPackages.includes(pkgRel)) {
      const testTsconfigPath = path.join(repoRoot, pkgRel, 'tsconfig.test.json');
      const usesIsolatedDistTest =
        fs.existsSync(testTsconfigPath) &&
        fs.readFileSync(testTsconfigPath, 'utf8').includes('dist-test');
      if (usesIsolatedDistTest) {
        pushViolation(
          'stale-hygiene-exemption',
          'tooling/checks/hygiene-baseline.json',
          `Stale distPollutionExemptPackages entry "${pkgRel}" (${pkgRel} already isolates tests into dist-test/)`,
          `Remove "${pkgRel}" from "distPollutionExemptPackages" in tooling/checks/hygiene-baseline.json to lock the ratchet.`,
        );
      }
    }
  }

  // 10. Ratchet check: ensure no stale exemptions remain in hygiene-baseline.json
  for (const entry of baseline.docAndArtifactExemptions) {
    if (!usedDocExemptions.has(entry)) {
      pushViolation(
        'stale-hygiene-exemption',
        'tooling/checks/hygiene-baseline.json',
        `Stale docAndArtifactExemptions entry "${entry}" no longer matches any violation`,
        `Remove "${entry}" from "docAndArtifactExemptions" in tooling/checks/hygiene-baseline.json to lock the ratchet.`,
      );
    }
  }
  for (const entry of baseline.legacyNamingExemptions) {
    if (!usedNamingExemptions.has(entry)) {
      pushViolation(
        'stale-hygiene-exemption',
        'tooling/checks/hygiene-baseline.json',
        `Stale legacyNamingExemptions entry "${entry}" no longer matches any violation`,
        `Remove "${entry}" from "legacyNamingExemptions" in tooling/checks/hygiene-baseline.json to lock the ratchet.`,
      );
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

export function formatHygieneReport(result) {
  if (result.ok) {
    return '[check-repo-hygiene] OK: Repository hygiene, zero-native policy, and contract purity verified.\n';
  }
  const lines = [`[check-repo-hygiene] FAILED with ${result.violations.length} violation(s):`, ''];
  for (const [idx, v] of result.violations.entries()) {
    lines.push(`  ${idx + 1}. [${v.rule}] ${v.path}`);
    lines.push(`     Problem: ${v.message}`);
    lines.push(`     How to fix: ${v.fix}`);
  }
  lines.push('');
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkRepoHygiene();
  const output = formatHygieneReport(result);
  if (result.ok) {
    process.stdout.write(output);
    process.exit(0);
  } else {
    process.stderr.write(output);
    process.exit(1);
  }
}
