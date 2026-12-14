import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: ['src/workspace.jsx'],
  bundle: true,
  minify: true,
  publicPath: '/ui',
  loader: { '.svg': 'file', '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
  outfile: 'dist/workspace.js',
});

await copyFile(new URL('index.html', import.meta.url), new URL('dist/index.html', import.meta.url));
for (const asset of ['favicon.svg', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) {
  await copyFile(new URL(`assets/${asset}`, import.meta.url), new URL(`dist/${asset}`, import.meta.url));
}
