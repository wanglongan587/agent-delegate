// 独立变异敏感性检查：不修改任何产品文件。
// 从编译后的回归测试提取级联解析器，喂入 (a) 当前 CSS (b) 复现 C-01 的变异 CSS。
import { readFileSync } from 'node:fs';
const src = readFileSync('packages/web/dist/step1-tokens-responsive.test.js', 'utf8');
const start = src.indexOf('function parseRootRules');
const end = src.indexOf('describe(');
const segment = src.slice(start, end);
const factory = new Function(segment + '\nreturn { parseRootRules, resolveCascadeVar };');
const { parseRootRules, resolveCascadeVar } = factory();

const stylesDir = 'packages/web/src/client/styles/';
const workbenchRaw = readFileSync(stylesDir + 'workbench.css', 'utf8');
const bundled = workbenchRaw.replace(/^@import\s+['"]\.\/([^'"]+)['"]\s*;\s*$/gm, (_m, rel) => readFileSync(stylesDir + rel, 'utf8'));

// (a) 当前产物结构
const rulesNow = parseRootRules(bundled);
const nowDark1024 = resolveCascadeVar(rulesNow, '--sidebar-w', 'dark', 1024);
const nowLight1024 = resolveCascadeVar(rulesNow, '--sidebar-w', 'light', 1024);
const nowDark1320 = resolveCascadeVar(rulesNow, '--sidebar-w', 'dark', 1320);
console.log('current CSS: dark-1024 =', nowDark1024, '| light-1024 =', nowLight1024, '| dark-1320 =', nowDark1320);

// (b) 变异：把布局变量移回 :root, :root[data-theme='dark']（C-01 原缺陷结构）
const tokens = readFileSync(stylesDir + 'tokens.css', 'utf8');
const bareBlock = /:root \{\n  interpolate-size: allow-keywords;\n  --stream-max-w: 880px;\n  --topbar-h: 44px;\n  --sidebar-w: 260px;\n  --diffpane-w: 460px;\n\}/;
if (!bareBlock.test(tokens)) throw new Error('bare block pattern not found — inspect manually');
const mutatedTokens = tokens
  .replace(bareBlock, ':root {\n  interpolate-size: allow-keywords;\n  --stream-max-w: 880px;\n  --topbar-h: 44px;\n}')
  .replace(":root,\n:root[data-theme='dark'] {\n  color-scheme: dark;", ":root,\n:root[data-theme='dark'] {\n  color-scheme: dark;\n  --sidebar-w: 260px;\n  --diffpane-w: 460px;");
const mutatedBundled = workbenchRaw.replace(/^@import\s+['"]\.\/([^'"]+)['"]\s*;\s*$/gm, (_m, rel) => rel === 'tokens.css' ? mutatedTokens : readFileSync(stylesDir + rel, 'utf8'));
const rulesMut = parseRootRules(mutatedBundled);
const mutDark1024 = resolveCascadeVar(rulesMut, '--sidebar-w', 'dark', 1024);
const mutLight1024 = resolveCascadeVar(rulesMut, '--sidebar-w', 'light', 1024);
console.log('mutated CSS (C-01 structure): dark-1024 =', mutDark1024, '| light-1024 =', mutLight1024);

// 静态守卫同样应命中变异
const stripped = mutatedTokens.replace(/\/\*[\s\S]*?\*\//g, '');
const themeBlocks = [...stripped.matchAll(/([^{}]*\[data-theme[^\]]*\][^{}]*)\{([\s\S]*?)\n\}/g)];
const leak = themeBlocks.some(m => /--sidebar-w\s*:/.test(m[2]));
console.log('static guard would flag mutation:', leak);

const ok = nowDark1024 === '232px' && nowLight1024 === '232px' && nowDark1320 === '260px'
  && mutDark1024 === '260px' && mutLight1024 === '232px' && leak;
console.log(ok ? 'MUTATION CHECK PASSED: test discriminates C-01 (green now, red on mutation)' : 'MUTATION CHECK FAILED');
process.exit(ok ? 0 : 1);
