import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild-wasm';

const webRoot = path.resolve(import.meta.dirname, '..');
const entryPoint = path.join(webRoot, 'src', 'client', 'main.tsx');
const clientOutDir = path.join(webRoot, 'dist', 'client');
const assetsOutDir = path.join(clientOutDir, 'assets');

function escapeHtmlAttr(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

const BRAND_FAVICON_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">',
  '<rect x="2" y="2" width="28" height="28" rx="7" fill="#1B2029"/>',
  '<rect x="2.5" y="2.5" width="27" height="27" rx="6.5" fill="none" stroke="#68717F" stroke-width="1"/>',
  '<path fill="#F9FAFB" transform="translate(2 2) scale(.875)" d="M5 23 14 8h4L9 23zm7 0 7.5-12.5L27 23h-5l-2.5-4.5L17 23z"/>',
  '</svg>',
].join('');
const BRAND_FAVICON_HREF = `data:image/svg+xml,${encodeURIComponent(BRAND_FAVICON_SVG)}`;

const PRE_PAINT_THEME_SCRIPT = [
  '(function(){try{',
  'var s=localStorage.getItem("color-scheme");',
  'var m=document.querySelector(\'meta[name="color-scheme"]\');',
  'var t=(s==="light"||s==="dark")?s:(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light");',
  'if(m){m.content=(s==="light"||s==="dark")?s:"light dark";}',
  'document.documentElement.setAttribute("data-theme",t);',
  '}catch(e){try{document.documentElement.setAttribute("data-theme","light")}catch(_){}}})();',
].join('');

async function buildClient() {
  const stagingDir = path.join(webRoot, 'dist', '.client-staging');
  const stagingAssetsDir = path.join(stagingDir, 'assets');
  rmSync(stagingDir, { recursive: true, force: true });
  rmSync(path.join(webRoot, 'dist', 'tsconfig.test.tsbuildinfo'), { force: true });
  mkdirSync(stagingAssetsDir, { recursive: true });

  const enableSourcemap = process.env['AD_CLIENT_SOURCEMAP'] === '1';

  const result = await esbuild.build({
    entryPoints: { app: entryPoint },
    bundle: true,
    format: 'esm',
    splitting: false,
    minify: true,
    sourcemap: enableSourcemap,
    jsx: 'automatic',
    outdir: stagingAssetsDir,
    entryNames: '[name]-[hash]',
    assetNames: '[name]-[hash]',
    metafile: true,
    logLevel: 'silent',
    target: ['es2022', 'chrome115', 'firefox115', 'safari16'],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });

  const outputs = result.metafile?.outputs ?? {};
  const jsEntries = [];
  const cssEntries = [];

  for (const [rawOutputKey, meta] of Object.entries(outputs)) {
    const absOutput = path.resolve(process.cwd(), rawOutputKey);
    const relFromStaging = path.relative(stagingDir, absOutput).split(path.sep).join('/');
    if (absOutput.endsWith('.js') && meta.entryPoint !== undefined) {
      jsEntries.push(`/${relFromStaging}`);
      if (typeof meta.cssBundle === 'string' && meta.cssBundle.length > 0) {
        const absCss = path.resolve(process.cwd(), meta.cssBundle);
        const href = `/${path.relative(stagingDir, absCss).split(path.sep).join('/')}`;
        if (!cssEntries.includes(href)) {
          cssEntries.push(href);
        }
      }
    } else if (absOutput.endsWith('.css')) {
      const href = `/${relFromStaging}`;
      if (!cssEntries.includes(href)) {
        cssEntries.push(href);
      }
    }
  }

  if (jsEntries.length === 0) {
    throw new Error('Client build produced no JS entry bundle.');
  }

  const cssLinks = cssEntries
    .map((href) => `    <link rel="stylesheet" href="${escapeHtmlAttr(href)}" />`)
    .join('\n');
  const jsScripts = jsEntries
    .map((href) => `    <script type="module" src="${escapeHtmlAttr(href)}"></script>`)
    .join('\n');

  const headLines = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '  <head>',
    '    <meta charset="UTF-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '    <meta name="color-scheme" content="light dark" />',
    `    <script>${PRE_PAINT_THEME_SCRIPT}</script>`,
    `    <link rel="icon" type="image/svg+xml" href="${escapeHtmlAttr(BRAND_FAVICON_HREF)}" />`,
    '    <title>Agent Delegate · 本地多智能体协同工作台</title>',
  ];
  if (cssLinks.length > 0) {
    headLines.push(cssLinks);
  }
  const html = [
    ...headLines,
    '  </head>',
    '  <body>',
    '    <div id="root"></div>',
    jsScripts,
    '  </body>',
    '</html>',
    '',
  ].join('\n');

  writeFileSync(path.join(stagingDir, 'index.html'), html, 'utf8');
  mkdirSync(clientOutDir, { recursive: true });
  // Copy built assets + index.html in place so concurrent manifest checks and static servers
  // never observe a missing index.html during rebuilds.
  if (existsSync(assetsOutDir)) {
    rmSync(assetsOutDir, { recursive: true, force: true });
  }
  cpSync(stagingDir, clientOutDir, { recursive: true, force: true });
  rmSync(stagingDir, { recursive: true, force: true });
}

try {
  await buildClient();
} finally {
  await esbuild.stop();
}
