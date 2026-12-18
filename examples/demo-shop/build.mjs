import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(root, 'src');
const fixturesDir = path.join(root, 'fixtures');
const tmpOut = path.join(root, '.build-tmp-render.mjs');
const require = createRequire(import.meta.url);

await mkdir(fixturesDir, { recursive: true });

try {
  await build({
    entryPoints: [path.join(srcDir, 'render.jsx')],
    outfile: tmpOut,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    packages: 'external',
  });

  const { PAGES, renderPageDocument } = await import(pathToFileURL(tmpOut).href + '?t=' + Date.now());

  // 1. 预构建 Astryx stone 主题 CSS 与核心组件 CSS 到 fixtures/，确保运行时零 node_modules 依赖。
  const stoneThemeCssPath = require.resolve('@astryxdesign/theme-stone/theme.css');
  const coreResetCssPath = require.resolve('@astryxdesign/core/reset.css');
  const coreAstryxCssPath = require.resolve('@astryxdesign/core/astryx.css');

  const [stoneThemeCss, coreResetCss, coreAstryxCss] = await Promise.all([
    readFile(stoneThemeCssPath, 'utf8'),
    readFile(coreResetCssPath, 'utf8'),
    readFile(coreAstryxCssPath, 'utf8'),
  ]);

  await Promise.all([
    writeFile(path.join(fixturesDir, 'theme.css'), stoneThemeCss, 'utf8'),
    writeFile(path.join(fixturesDir, 'astryx.css'), `${coreResetCss}\n${coreAstryxCss}`, 'utf8'),
    copyFile(path.join(srcDir, 'shop.css'), path.join(fixturesDir, 'shop.css')),
    copyFile(path.join(srcDir, 'shop.js'), path.join(fixturesDir, 'shop.js')),
  ]);

  // 2. 渲染全部 18 个商城页面 HTML 到 fixtures/。
  await Promise.all(
    PAGES.map(page =>
      writeFile(path.join(fixturesDir, `${page.id}.html`), renderPageDocument(page), 'utf8'),
    ),
  );

  console.log(`已构建 ${PAGES.length} 个演示商城页面与样式产物至 fixtures/`);
} finally {
  await rm(tmpOut, { force: true });
}
