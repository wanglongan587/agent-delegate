import {
  type EvaluateHighRiskDiffInput,
  type HighRiskDiffFuseReport,
  HighRiskDiffFuseReportSchema,
  type HighRiskDiffHit,
  normalizeAllowPath,
} from '@agent-delegate/contracts';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);
const URL_RE = /\bhttps?:\/\/[^\s"'`<>()]+/gi;
const GLOB: Record<string, string> = {
  '**/': '(?:.*/)?',
  '/**/': '(?:/|/.+/)',
  '/**': '(?:/.*)?',
  '**': '.*',
  '*': '[^/]*',
};
const MANIFEST_NAMES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.toml',
  'cargo.lock',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'poetry.lock',
  'uv.lock',
  'gemfile',
  'gemfile.lock',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
]);
const BUILD_NAMES = new Set(['makefile', 'gnumakefile', 'justfile', 'procfile', 'build.rs']);
const SCRIPT_EXTS = ['.sh', '.ps1', '.bat', '.cmd'] as const;
const SECRET_NAMES = new Set(['.npmrc', '.pypirc', '.netrc']);
const SECRET_EXTS = ['.pem', '.key', '.p12', '.pfx'] as const;

const HASH_SEEDS: readonly number[] = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];

function digestHex(text: string): string {
  const lanes = [...HASH_SEEDS];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    for (let k = 0; k < lanes.length; k += 1) {
      let h = (lanes[k]! ^ (code + i * (k + 1))) >>> 0;
      h = Math.imul(h, 0x01000193) >>> 0;
      lanes[k] = h;
    }
  }
  return lanes
    .map((v) => {
      let h = v ^ (v >>> 16);
      h = Math.imul(h, 0x85ebca6b) >>> 0;
      h = (h ^ (h >>> 13)) >>> 0;
      return h.toString(16).padStart(8, '0');
    })
    .join('');
}

function matchPathCategories(
  fp: string,
): ReadonlyArray<readonly [HighRiskDiffHit['category'], string]> {
  const low = fp.toLowerCase();
  const base = low.slice(low.lastIndexOf('/') + 1);
  const out: Array<readonly [HighRiskDiffHit['category'], string]> = [];
  if (low.startsWith('.github/')) out.push(['ci_workflow', 'Modified .github path']);
  if (
    base === 'dockerfile' ||
    base.startsWith('dockerfile.') ||
    base.endsWith('.dockerfile') ||
    ((base.startsWith('compose') || base.startsWith('docker-compose')) &&
      (base.endsWith('.yml') || base.endsWith('.yaml')))
  ) {
    out.push(['container_build', 'Modified container/compose']);
  }
  if (MANIFEST_NAMES.has(base) || (base.startsWith('requirements') && base.endsWith('.txt'))) {
    out.push(['dependency_manifest', 'Modified dependency manifest']);
  }
  if (
    BUILD_NAMES.has(base) ||
    base.startsWith('install') ||
    /(?:^|\/)(?:scripts|tooling)\//.test(low) ||
    SCRIPT_EXTS.some((ext) => base.endsWith(ext))
  ) {
    out.push(['release_build_script', 'Modified build/release script']);
  }
  if (
    base === '.env' ||
    base.startsWith('.env.') ||
    SECRET_NAMES.has(base) ||
    base.startsWith('id_rsa') ||
    base.startsWith('id_ed25519') ||
    base.includes('credential') ||
    base.includes('secret') ||
    SECRET_EXTS.some((ext) => base.endsWith(ext))
  ) {
    out.push(['secret_credential_path', 'Touched secret/key path']);
  }
  return out;
}

function compileCodeowners(text: string | null | undefined) {
  if (!text?.trim()) return [];
  const rules: Array<{ readonly pattern: string; readonly regex: RegExp }> = [];
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const pat = trimmed.split(/\s+/)[0]!;
    const anchored = pat.startsWith('/'),
      cleaned = pat.replace(/^\/+/, ''),
      isDir = cleaned.endsWith('/');
    const body = isDir ? cleaned.slice(0, -1) : cleaned;
    const glob = body.replace(
      /\*\*\/|\/\*\*\/|\/\*\*|\*\*|\*|[.+^${}()|[\]\\]/g,
      (t) => GLOB[t] ?? `\\${t}`,
    );
    rules.push({
      pattern: pat,
      regex: new RegExp(
        `${anchored || body.includes('/') ? '^' : '(?:^|.*\\/)'}${glob}${isDir ? '\\/.*$' : '(?:\\/.*|$)'}`,
      ),
    });
  }
  return rules;
}

function addedDomains(diff: string | undefined): string[] {
  if (!diff) return [];
  const out = new Set<string>();
  for (const line of diff.split(/\r?\n/)) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    URL_RE.lastIndex = 0;
    for (let m: RegExpExecArray | null; (m = URL_RE.exec(line)) !== null;) {
      try {
        const host = new URL(m[0].replace(/[.,;:!?\]]+$/, '')).hostname.toLowerCase();
        if (host && !LOOPBACK.has(host) && !host.endsWith('.localhost')) out.add(host);
      } catch {
        /* ignore */
      }
    }
  }
  return [...out].sort();
}

export function evaluateHighRiskDiffFuse(input: EvaluateHighRiskDiffInput): HighRiskDiffFuseReport {
  const hits: HighRiskDiffHit[] = [];
  const coRules = compileCodeowners(input.codeownersText);
  const addHit = (
    category: HighRiskDiffHit['category'],
    filePath: string,
    detail: string,
    pat?: string,
  ) => hits.push({ category, filePath, detail, ...(pat ? { matchedPattern: pat } : {}) });
  for (const f of input.files) {
    const fp = normalizeAllowPath(f.path);
    if (!fp) continue;
    for (const [cat, detail] of matchPathCategories(fp)) addHit(cat, fp, detail);
    if (f.newMode === '100755' && f.oldMode !== '100755')
      addHit('executable_mode', fp, 'Added 100755 mode');
    if (f.isBinary) addHit('binary_file', fp, 'Binary file');
    for (const d of addedDomains(f.unifiedDiff))
      addHit('external_domain', fp, `External domain "${d}"`, d);
    const co = coRules.find((r) => r.regex.test(fp));
    if (co) addHit('codeowners_core_path', fp, `Matched CODEOWNERS "${co.pattern}"`, co.pattern);
  }
  hits.sort(
    (a, b) =>
      a.category.localeCompare(b.category) ||
      a.filePath.localeCompare(b.filePath) ||
      a.detail.localeCompare(b.detail),
  );
  const fingerprint = digestHex(
    JSON.stringify({ v: 1, diffRevisionKey: input.diffRevisionKey, hits }),
  );
  return HighRiskDiffFuseReportSchema.parse({
    triggered: hits.length > 0,
    fingerprint,
    hits,
    inspectedFilesCount: input.files.length,
  });
}
