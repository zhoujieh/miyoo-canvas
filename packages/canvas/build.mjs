import { build } from 'esbuild';
import { realpathSync } from 'node:fs';
import { copyFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = path.join(rootDir, 'dist');
const FLAT_DIST_FILE_RE = /^[\w.-]+\.(?:html|js|css|svg|png|woff2?|ttf)$/;
const IGNORED_SYSTEM_FILES = new Set(['.DS_Store', 'Thumbs.db']);

// 全量样式表统一打包至单一 dist/workspace.css，彻底杜绝 esbuild splitting 生成异步孤立 chunk-*.css。
export const WORKSPACE_CSS_IMPORTS = Object.freeze([
  '@astryxdesign/core/reset.css',
  '@astryxdesign/core/astryx.css',
  '@zhoujieh/miyoo-design/themes/canvas.css',
  '@zhoujieh/miyoo-design/workbench.css',
  '@xyflow/react/dist/style.css',
  './src/tokens.css',
  './src/workspace.css',
  './src/workspace/project-kanban.css',
  './src/ui/shell.css',
  './src/ui/agent-presence.css',
  './src/ui/branched-menu.css',
  './src/ui/companion-entry.css',
  './src/ui/companion-session-card.css',
  './src/ui/data-charts.css',
  './src/ui/icons.css',
  './src/ui/loading-overlay.css',
  './src/ui/miyoo-status-ring.css',
  './src/ui/motion/motion.css',
  './src/ui/primitives/core.css',
  './src/ui/primitives/toolbar.css',
  './src/ui/primitives/settings.css',
  './src/ui/primitives/agent-companion.css',
  './src/ui/primitives/shell-appearance.css',
  './src/ui/side-pane.css',
  './src/ui/requirement-board.css',
  './src/ui/service-login.css',
  './src/ui/slash-command-menu.css',
  './src/ui/spotlight-guide.css',
  './src/ui/state-view.css',
  './src/ui/voice-pill.css',
  './src/agents/pane-companion-dock.css',
  './src/board/surface-chrome.css',
  './src/component-library/component-library.css',
  './src/flow/flow-links.css',
  './src/frame/frame-draw.css',
  './src/figma/figma.css',
  './src/inspector/unified-change-sheet.css',
  './src/review/review-inline.css',
  './src/runner/runner.css',
]);

function canonicalPath(targetPath) {
  try { return realpathSync(targetPath); } catch { return path.resolve(targetPath); }
}

/**
 * 校验 JS/JSX 源码导入的 `.css` 是否已登记在 `WORKSPACE_CSS_IMPORTS`，未登记则构建直接 fail-fast 报错，
 * 杜绝样式表被静默替换为空模块导致运行态无样式。
 */
export function createValidatedNoopCssPlugin({ baseDir = rootDir, registeredImports = WORKSPACE_CSS_IMPORTS } = {}) {
  const canonicalBase = canonicalPath(baseDir);
  const registeredLocalAbs = new Set();
  const registeredPackages = new Set();
  for (const spec of registeredImports) {
    if (spec.startsWith('.')) registeredLocalAbs.add(canonicalPath(path.resolve(canonicalBase, spec)));
    else registeredPackages.add(spec);
  }
  return {
    name: 'miyoo-ignore-css-in-js-split',
    setup(buildApi) {
      buildApi.onResolve({ filter: /\.css$/ }, args => {
        const importerLabel = args.importer ? path.relative(canonicalBase, canonicalPath(args.importer)) : '<entry>';
        if (args.path.startsWith('.')) {
          const resolvedAbs = canonicalPath(path.resolve(args.resolveDir, args.path));
          if (!registeredLocalAbs.has(resolvedAbs)) {
            const relCss = path.relative(canonicalBase, resolvedAbs).replaceAll('\\', '/');
            return {
              errors: [{
                text: `未登记的本地样式表 "${relCss}"（来自 ${importerLabel}），请加入 packages/canvas/build.mjs 的 WORKSPACE_CSS_IMPORTS`,
              }],
            };
          }
        } else if (!registeredPackages.has(args.path)) {
          return {
            errors: [{
              text: `未登记的依赖样式表 "${args.path}"（来自 ${importerLabel}），请加入 packages/canvas/build.mjs 的 WORKSPACE_CSS_IMPORTS`,
            }],
          };
        }
        return { path: args.path, namespace: 'miyoo-noop-css' };
      });
      buildApi.onLoad({ filter: /.*/, namespace: 'miyoo-noop-css' }, () => ({
        contents: '',
        loader: 'js',
      }));
    },
  };
}

const ignoreCssInJsSplitPlugin = createValidatedNoopCssPlugin();

async function runCanvasBuild() {
  // 清理历史哈希 chunk，防止发布清单中堆积陈旧分块文件。
  const existingDist = await readdir(distDir).catch(() => []);
  await Promise.all(
    existingDist
      .filter(name => /^chunk-.*\.(?:js|css)$/.test(name))
      .map(name => unlink(path.join(distDir, name))),
  );

  // 1) 单一 CSS 打包产物（dist/workspace.css），确保所有懒加载分块样式在首屏就绪。
  await build({
    absWorkingDir: rootDir,
    stdin: {
      contents: WORKSPACE_CSS_IMPORTS.map(spec => `@import '${spec}';`).join('\n'),
      resolveDir: rootDir,
      sourcefile: 'workspace-styles-entry.css',
      loader: 'css',
    },
    bundle: true,
    minify: true,
    publicPath: '/ui',
    loader: { '.svg': 'file', '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
    outfile: 'dist/workspace.css',
  });

  // 2) ESM 分块 JS 打包产物（单层扁平文件名，零异步 CSS 分块）。
  await build({
    absWorkingDir: rootDir,
    entryPoints: { workspace: 'src/app-entry.jsx' },
    bundle: true,
    minify: true,
    splitting: true,
    format: 'esm',
    publicPath: '/ui',
    loader: { '.svg': 'file', '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
    outdir: 'dist',
    entryNames: '[name]',
    chunkNames: 'chunk-[hash]',
    assetNames: '[name]-[hash]',
    plugins: [ignoreCssInJsSplitPlugin],
  });

  // 全量 Lucide 图标数据独立打包为懒加载 chunk（零 React 依赖），避免首屏主包膨胀。
  await build({
    absWorkingDir: rootDir,
    stdin: {
      contents: "export { icons } from 'lucide';\n",
      resolveDir: rootDir,
      sourcefile: 'lucide-icons-entry.mjs',
    },
    bundle: true,
    minify: true,
    format: 'esm',
    outfile: 'dist/lucide-icons-chunk.js',
  });

  // 浏览器离线高清语音转写独立 Web Worker（零首屏主包体积影响）。
  await build({
    absWorkingDir: rootDir,
    entryPoints: ['src/review/voice-browser-stt-worker.mjs'],
    bundle: true,
    minify: true,
    format: 'esm',
    outfile: 'dist/voice-stt-worker.js',
  });

  const STATIC_DIST_ASSETS = [
    'favicon.svg',
    'icon-192.png',
    'icon-512.png',
    'apple-touch-icon.png',
    'portrait-miyoo-1.png',
    'portrait-miyoo-2.png',
    'portrait-miyoo-3.png',
    'portrait-miyoo-4.png',
    'portrait-miyoo-5.png',
    'portrait-miyoo-6.png',
  ];
  await copyFile(new URL('index.html', import.meta.url), new URL('dist/index.html', import.meta.url));
  for (const asset of STATIC_DIST_ASSETS) {
    await copyFile(new URL(`assets/${asset}`, import.meta.url), new URL(`dist/${asset}`, import.meta.url));
  }

  // 构建后硬断言：严格保持扁平单层产物，且禁止除 workspace.css 外的孤立异步 CSS 分块。
  const distEntries = await readdir(distDir, { withFileTypes: true });
  for (const entry of distEntries) {
    if (IGNORED_SYSTEM_FILES.has(entry.name)) continue;
    if (entry.isDirectory()) {
      throw new Error(`canvas dist 不允许出现子目录（须保持单层扁平结构以匹配 /ui 静态路由锁）：${entry.name}`);
    }
    if (!FLAT_DIST_FILE_RE.test(entry.name)) {
      throw new Error(`canvas dist 出现不合规文件名（须匹配 ${FLAT_DIST_FILE_RE}）：${entry.name}`);
    }
    if (entry.name.endsWith('.css') && entry.name !== 'workspace.css') {
      throw new Error(`canvas dist 禁止生成除 workspace.css 外的孤立 CSS 分块：${entry.name}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await runCanvasBuild();
}
