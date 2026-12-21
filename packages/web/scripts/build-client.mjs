import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild-wasm';

const webRoot = path.resolve(import.meta.dirname, '..');
const entryPoint = path.join(webRoot, 'src', 'client', 'main.tsx');
const clientOutDir = path.join(webRoot, 'dist', 'client');
const assetsOutDir = path.join(clientOutDir, 'assets');

function toPublicAssetHref(filePath) {
  const rel = path.relative(clientOutDir, filePath).split(path.sep).join('/');
  return `/${rel}`;
}

function escapeHtmlAttr(value) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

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
  rmSync(clientOutDir, { recursive: true, force: true });
  rmSync(path.join(webRoot, 'dist', 'tsconfig.test.tsbuildinfo'), { force: true });
  mkdirSync(assetsOutDir, { recursive: true });

  const enableSourcemap = process.env['AD_CLIENT_SOURCEMAP'] === '1';

  const result = await esbuild.build({
    entryPoints: { app: entryPoint },
    bundle: true,
    format: 'esm',
    splitting: false,
    minify: true,
    sourcemap: enableSourcemap,
    jsx: 'automatic',
    outdir: assetsOutDir,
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
    if (absOutput.endsWith('.js') && meta.entryPoint !== undefined) {
      jsEntries.push(toPublicAssetHref(absOutput));
      if (typeof meta.cssBundle === 'string' && meta.cssBundle.length > 0) {
        const absCss = path.resolve(process.cwd(), meta.cssBundle);
        const href = toPublicAssetHref(absCss);
        if (!cssEntries.includes(href)) {
          cssEntries.push(href);
        }
      }
    } else if (absOutput.endsWith('.css')) {
      const href = toPublicAssetHref(absOutput);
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
    '    <link rel="icon" href="data:," />',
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

  writeFileSync(path.join(clientOutDir, 'index.html'), html, 'utf8');
}

try {
  await buildClient();
} finally {
  await esbuild.stop();
}
