import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateHighRiskDiffFuse } from './high-risk-diff-fuse.js';

describe('HighRiskDiffFuse deterministic rule engine', () => {
  it('flags all 9 categories, userinfo URLs, CODEOWNERS globs, and diff-bound fingerprints', () => {
    const cases: Array<
      [string, Parameters<typeof evaluateHighRiskDiffFuse>[0]['files'][0], string?]
    > = [
      ['ci_workflow', { path: '.github/workflows/ci.yml' }],
      ['container_build', { path: 'Dockerfile' }],
      ['container_build', { path: 'Dockerfile.prod' }],
      ['container_build', { path: 'app.dockerfile' }],
      ['container_build', { path: 'docker-compose.yml' }],
      ['container_build', { path: 'compose.yaml' }],
      ['dependency_manifest', { path: 'package.json', unifiedDiff: '+  "test": "evil"' }],
      ['dependency_manifest', { path: 'requirements-dev.txt' }],
      ['release_build_script', { path: 'Makefile' }],
      ['release_build_script', { path: 'install-deps' }],
      ['release_build_script', { path: 'scripts/release.sh' }],
      ['release_build_script', { path: 'sub/tooling/check.mjs' }],
      ['release_build_script', { path: 'run.ps1' }],
      ['executable_mode', { path: 'src/tool.ts', oldMode: '100644', newMode: '100755' }],
      ['binary_file', { path: 'assets/payload.bin', isBinary: true }],
      ['secret_credential_path', { path: '.env' }],
      ['secret_credential_path', { path: '.env.production' }],
      ['secret_credential_path', { path: '.npmrc' }],
      ['secret_credential_path', { path: 'id_rsa.pub' }],
      ['secret_credential_path', { path: 'id_ed25519' }],
      ['secret_credential_path', { path: 'auth-credentials.json' }],
      ['secret_credential_path', { path: 'my-secret.json' }],
      ['secret_credential_path', { path: 'certs/tls.pem' }],
      [
        'external_domain',
        {
          path: 'src/f.ts',
          unifiedDiff:
            '+++ b/src/f.ts\n-https://old.example.com\n+const u = "http://evil.example.com/x";',
        },
      ],
      [
        'external_domain',
        { path: 'src/u.ts', unifiedDiff: '+const u = "https://localhost@evil.com/steal.";' },
      ],
      [
        'codeowners_core_path',
        { path: 'packages/core/auth.ts' },
        '# comment\n\n/packages/core/ @sec\n',
      ],
      ['codeowners_core_path', { path: 'src/app.ts' }, '/src/**/app.ts @core\n'],
      ['codeowners_core_path', { path: 'src/a/b/app.ts' }, '/src/**/app.ts @core\n'],
      ['codeowners_core_path', { path: 'a/b/c.ts' }, '**/b/c.ts @team\n'],
      ['codeowners_core_path', { path: 'docs/x.md' }, 'docs/** @docs\n'],
      ['codeowners_core_path', { path: 'docs' }, 'docs/** @docs\n'],
      ['codeowners_core_path', { path: 'foo/bar.ts' }, 'foo/*.ts @foo\n'],
      ['codeowners_core_path', { path: 'nested/foo/bar.ts' }, '**/foo/*.ts @foo\n'],
      ['codeowners_core_path', { path: 'deep/dir/cert.cfg' }, '*.cfg @ops\n'],
    ];
    for (const [cat, file, co] of cases) {
      const r = evaluateHighRiskDiffFuse({
        diffRevisionKey: 'b..h',
        files: [file],
        codeownersText: co ?? null,
      });
      assert.equal(r.triggered, true, `expected ${cat} for ${file.path}`);
      const hit = r.hits.find((h) => h.category === cat);
      assert.ok(hit);
      assert.match(r.fingerprint, /^[0-9a-f]{32}$/);
      if (cat === 'external_domain' && file.path === 'src/u.ts') {
        assert.equal(hit.matchedPattern, 'evil.com');
      }
      if (cat === 'codeowners_core_path') {
        assert.ok(hit.matchedPattern);
      }
    }

    const clean = evaluateHighRiskDiffFuse({
      diffRevisionKey: 'a..b',
      files: [
        { path: '' },
        {
          path: 'docs/.github/readme.md',
          oldMode: '100755',
          newMode: '100755',
          isBinary: false,
          unifiedDiff:
            '+http://127.0.0.1:4123\n+http://localhost:3000\n+http://0.0.0.0:8080\n+http://[::1]:8080\n+http://app.localhost/ok\n+https://[::bad',
        },
        { path: 'nested/foo/bar.ts' },
        { path: 'Dockerfile.bak/readme.txt' },
        { path: 'requirements.yml' },
      ],
      codeownersText: '/infra/ @ops\nfoo/*.ts @foo\n',
    });
    assert.equal(clean.triggered, false);
    assert.equal(clean.hits.length, 0);
    assert.equal(clean.inspectedFilesCount, 5);

    const multi = evaluateHighRiskDiffFuse({
      diffRevisionKey: 's1..s2',
      files: [
        {
          path: 'z.ts',
          unifiedDiff: '+https://b.example +https://a.example +https://a.example',
        },
        { path: '.github/ci.yml', isBinary: true },
        { path: '.github/a.yml' },
      ],
    });
    assert.deepEqual(
      multi.hits.map((h) => `${h.category}:${h.filePath}:${h.matchedPattern ?? ''}`),
      [
        'binary_file:.github/ci.yml:',
        'ci_workflow:.github/a.yml:',
        'ci_workflow:.github/ci.yml:',
        'external_domain:z.ts:a.example',
        'external_domain:z.ts:b.example',
      ],
    );
    const same = evaluateHighRiskDiffFuse({
      diffRevisionKey: 's1..s2',
      files: [
        {
          path: 'z.ts',
          unifiedDiff: '+https://b.example +https://a.example +https://a.example',
        },
        { path: '.github/ci.yml', isBinary: true },
        { path: '.github/a.yml' },
      ],
    });
    assert.equal(multi.fingerprint, same.fingerprint);
    const diffRev = evaluateHighRiskDiffFuse({
      diffRevisionKey: 's1..s3',
      files: [{ path: '.github/ci.yml' }],
    });
    assert.notEqual(multi.fingerprint, diffRev.fingerprint);
  });
});
