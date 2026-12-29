import { build } from 'esbuild';
import { copyFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('.', import.meta.url));
const distDir = path.join(rootDir, 'dist');
const FLAT_DIST_FILE_RE = /^[\w.-]+\.(?:html|js|css|svg|png|woff2?|ttf)$/;
const IGNORED_SYSTEM_FILES = new Set(['.DS_Store', 'Thumbs.db']);

// 清理历史哈希 chunk，防止发布清单中堆积陈旧分块文件。
const existingDist = await readdir(distDir).catch(() => []);
await Promise.all(
  existingDist
    .filter(name => /^chunk-.*\.js$/.test(name))
    .map(name => unlink(path.join(distDir, name))),
);

await build({
  absWorkingDir: rootDir,
  entryPoints: ['src/workspace.jsx'],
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

await copyFile(new URL('index.html', import.meta.url), new URL('dist/index.html', import.meta.url));
for (const asset of ['favicon.svg', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) {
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
