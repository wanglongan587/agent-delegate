import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkCodeQuality,
  detectSourceTextReadInTest,
  formatCodeQualityReport,
} from './check-code-quality.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REAL_REPO_ROOT = path.resolve(THIS_DIR, '../..');

function makeTempQualityRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-quality-test-'));
  fs.mkdirSync(path.join(root, 'packages/web/src/styles'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tooling'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  const baselinePath = path.join(root, 'quality-baseline.json');
  fs.writeFileSync(
    baselinePath,
    JSON.stringify({
      eslintExemptions: {},
      stylelintExemptions: {},
      sourceTextTestExemptions: [],
    }),
  );
  return { root, baselinePath };
}

describe('tooling/checks/check-code-quality', () => {
  it('accurately detects readFileSync source/CSS text tests while allowing fixture JSON and temp-dir reads', () => {
    assert.equal(
      detectSourceTextReadInTest(
        'packages/web/src/bad.test.tsx',
        "import { readFileSync } from 'node:fs';\nconst css = readFileSync('styles/tokens.css', 'utf8');",
      ),
      true,
    );
    assert.equal(
      detectSourceTextReadInTest(
        'packages/desktop/scripts/bad.test.mjs',
        "import fs from 'node:fs';\nimport path from 'node:path';\nconst rsPath = path.resolve(__dirname, '../src-tauri/src/commands.rs');\nconst s = fs.readFileSync(rsPath, 'utf8');",
      ),
      true,
    );
    assert.equal(
      detectSourceTextReadInTest(
        'packages/daemon/src/ok.test.ts',
        "import { readFileSync } from 'node:fs';\nconst data = readFileSync('fixtures/sample.json', 'utf8');",
      ),
      false,
    );
    assert.equal(
      detectSourceTextReadInTest(
        'packages/daemon/src/ok-temp.test.ts',
        "import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nconst repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-'));\nconst text = fs.readFileSync(path.join(repoDir, 'src', 'app.ts'), 'utf8');",
      ),
      false,
    );
    assert.equal(
      detectSourceTextReadInTest(
        'packages/daemon/src/ok-log.test.ts',
        "import fs from 'node:fs';\nconst msg = 'src/evil.ts';\nconst text = fs.readFileSync(result.logPath!, 'utf8');",
      ),
      false,
    );
    assert.equal(
      detectSourceTextReadInTest(
        'tests/e2e/journeys/ok-temp-repo.test.mjs',
        "const repo = createTempGitRepo();\nconst text = repo.readFile('src/shared.ts');",
      ),
      false,
    );
    assert.equal(
      detectSourceTextReadInTest(
        'tests/e2e/journeys/bad-read.test.mjs',
        "import fs from 'node:fs';\nconst text = fs.promises.readFile('src/ok.ts', 'utf8');",
      ),
      true,
    );
  });

  it('passes clean TS/CSS files and blocks !important + source-text regex tests with fix guidance', async () => {
    const { root, baselinePath } = makeTempQualityRepo();
    try {
      fs.writeFileSync(path.join(root, 'packages/web/src/ok.ts'), 'export const a = 1;\n');
      fs.writeFileSync(
        path.join(root, 'packages/web/src/styles/ok.css'),
        '.card { color: red; }\n',
      );

      const okRes = await checkCodeQuality({
        repoRoot: root,
        baselinePath,
        eslintConfigPath: path.join(REAL_REPO_ROOT, 'eslint.config.mjs'),
        stylelintConfigPath: path.join(REAL_REPO_ROOT, '.stylelintrc.json'),
      });
      assert.equal(okRes.ok, true, formatCodeQualityReport(okRes));

      // Inject !important and a source-text readFileSync test
      fs.writeFileSync(
        path.join(root, 'packages/web/src/styles/bad.css'),
        '.card { z-index: 99 !important; }\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/web/src/bad.test.ts'),
        "import { readFileSync } from 'node:fs';\nexport const s = readFileSync('src/ok.ts', 'utf8');\n",
      );

      const failRes = await checkCodeQuality({
        repoRoot: root,
        baselinePath,
        eslintConfigPath: path.join(REAL_REPO_ROOT, 'eslint.config.mjs'),
        stylelintConfigPath: path.join(REAL_REPO_ROOT, '.stylelintrc.json'),
      });
      assert.equal(failRes.ok, false);
      const rules = new Set(failRes.violations.map((v) => v.rule));
      assert.ok(rules.has('stylelint:declaration-no-important'));
      assert.ok(rules.has('no-source-text-test'));
      assert.match(formatCodeQualityReport(failRes), /How to fix:/);

      // Verify CSS @layer and ClearType / no-gradient enforcement when layers.css is present
      fs.mkdirSync(path.join(root, 'packages/web/src/client/shared/styles'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/web/src/client/shared/styles/layers.css'),
        '@layer reset, tokens, base, ui, features, utilities;\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/web/src/styles/bad.css'),
        '.unlayered { -webkit-font-smoothing: antialiased; background: linear-gradient(#000, #fff); }\n',
      );
      const layerFail = await checkCodeQuality({
        repoRoot: root,
        baselinePath,
        eslintConfigPath: path.join(REAL_REPO_ROOT, 'eslint.config.mjs'),
        stylelintConfigPath: path.join(REAL_REPO_ROOT, '.stylelintrc.json'),
      });
      const layerRules = new Set(layerFail.violations.map((v) => v.rule));
      assert.ok(layerRules.has('css-missing-layer'));
      assert.ok(layerRules.has('css-no-font-smoothing'));
      assert.ok(layerRules.has('css-no-gradient'));

      fs.writeFileSync(
        path.join(root, 'packages/web/src/client/bad-inline.tsx'),
        'export const s = { fontSize: "11px", WebkitFontSmoothing: "antialiased" };\n',
      );
      const inlineFail = await checkCodeQuality({
        repoRoot: root,
        baselinePath,
        eslintConfigPath: path.join(REAL_REPO_ROOT, 'eslint.config.mjs'),
        stylelintConfigPath: path.join(REAL_REPO_ROOT, '.stylelintrc.json'),
      });
      const inlineRules = new Set(inlineFail.violations.map((v) => v.rule));
      assert.ok(inlineRules.has('web-min-font-size'));
      assert.ok(inlineRules.has('web-no-font-smoothing'));

      // Verify Prettier gate catches unformatted code and passes formatted code
      fs.writeFileSync(
        path.join(root, '.prettierrc.json'),
        JSON.stringify({ singleQuote: true, trailingComma: 'all', printWidth: 100, semi: true }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/web/src/unformatted.ts'),
        'export const x="bad"\n',
      );
      const prettierFail = await checkCodeQuality({
        repoRoot: root,
        baselinePath,
        eslintConfigPath: path.join(REAL_REPO_ROOT, 'eslint.config.mjs'),
        stylelintConfigPath: path.join(REAL_REPO_ROOT, '.stylelintrc.json'),
        prettierConfigPath: path.join(root, '.prettierrc.json'),
      });
      const prettierViolations = prettierFail.violations.filter((v) => v.rule === 'prettier');
      assert.ok(
        prettierViolations.some((v) => v.path === 'packages/web/src/unformatted.ts'),
        `Expected prettier violation on unformatted.ts: ${formatCodeQualityReport(prettierFail)}`,
      );
      assert.match(formatCodeQualityReport(prettierFail), /prettier --write/);

      fs.writeFileSync(
        path.join(root, 'packages/web/src/unformatted.ts'),
        "export const x = 'ok';\n",
      );
      const prettierPass = await checkCodeQuality({
        repoRoot: root,
        baselinePath,
        eslintConfigPath: path.join(REAL_REPO_ROOT, 'eslint.config.mjs'),
        stylelintConfigPath: path.join(REAL_REPO_ROOT, '.stylelintrc.json'),
        prettierConfigPath: path.join(root, '.prettierrc.json'),
      });
      assert.equal(
        prettierPass.violations.some(
          (v) => v.rule === 'prettier' && v.path === 'packages/web/src/unformatted.ts',
        ),
        false,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
