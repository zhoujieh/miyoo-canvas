import { build } from 'esbuild';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUNTIME_VERSION } from '@miyoo/server/version';

const root = fileURLToPath(new URL('.', import.meta.url));
const distDir = path.join(root, 'dist');
const schemaSrc = path.resolve(root, '../schema/schema');
const schemaDst = path.join(distDir, 'schema');
const serverDist = path.resolve(root, '../server/dist');
const canvasDist = path.resolve(root, '../canvas/dist');

await mkdir(schemaDst, { recursive: true });

await build({
  absWorkingDir: root,
  entryPoints: ['src/server.mjs'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  minify: true,
  banner: {
    js: "import { createRequire as __miyooCreateRequire } from 'node:module'; const require = __miyooCreateRequire(import.meta.url);",
  },
  outfile: 'dist/mcp-stdio.mjs',
});

await copyFile(path.join(root, 'guide.md'), path.join(distDir, 'guide.md'));
const stageKitSrc = path.join(root, 'stage-kit');
const stageKitDst = path.join(distDir, 'stage-kit');
await mkdir(stageKitDst, { recursive: true });
for (const file of ['miyoo-stage-kit.js', 'miyoo-stage-kit.css']) {
  await copyFile(path.join(stageKitSrc, file), path.join(stageKitDst, file));
}
const schemaFiles = (await readdir(schemaSrc)).filter(file => file.endsWith('.json'));
for (const file of schemaFiles) {
  await copyFile(path.join(schemaSrc, file), path.join(schemaDst, file));
}

async function assertNonEmptyFile(filePath, label) {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile() || info.size === 0) {
    throw new Error(`运行时构建产物缺失或为空: ${label} (${filePath})`);
  }
}

async function collectFiles(dir, prefix = '', exclude = new Set()) {
  const entries = await readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (exclude.has(rel)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await collectFiles(full, rel, exclude));
    } else if (entry.isFile()) {
      await assertNonEmptyFile(full, rel);
      results.push(rel);
    }
  }
  return results;
}

const coreChecks = [
  [path.join(distDir, 'mcp-stdio.mjs'), 'mcp-stdio.mjs'],
  [path.join(distDir, 'guide.md'), 'guide.md'],
  [path.join(distDir, 'stage-kit', 'miyoo-stage-kit.js'), 'stage-kit/miyoo-stage-kit.js'],
  [path.join(distDir, 'stage-kit', 'miyoo-stage-kit.css'), 'stage-kit/miyoo-stage-kit.css'],
  [path.join(serverDist, 'server.mjs'), 'server/server.mjs'],
  [path.join(serverDist, 'bridge.js'), 'server/bridge.js'],
  [path.join(canvasDist, 'index.html'), 'canvas-dist/index.html'],
  [path.join(canvasDist, 'workspace.js'), 'canvas-dist/workspace.js'],
  [path.join(canvasDist, 'workspace.css'), 'canvas-dist/workspace.css'],
  ...schemaFiles.map(file => [path.join(distDir, 'schema', file), `schema/${file}`]),
  ...schemaFiles.map(file => [path.join(serverDist, 'schema', file), `server/schema/${file}`]),
];
for (const [filePath, label] of coreChecks) {
  await assertNonEmptyFile(filePath, label);
}

// 自动对照 canvas-dist 内全部 HTML/JS/CSS 引用的 /ui/ 静态资源与相对 ./chunk-*.js 分块，防止打包漏项。
const canvasAssetRefs = new Set();
const canvasEntries = await readdir(canvasDist, { withFileTypes: true });
for (const entry of canvasEntries) {
  if (!entry.isFile() || !/\.(?:html|js|css)$/.test(entry.name)) continue;
  const text = await readFile(path.join(canvasDist, entry.name), 'utf8');
  for (const match of text.matchAll(/\/ui\/([A-Za-z0-9_.-]+\.(?:js|css|svg|png|woff2?|ttf))/g)) {
    canvasAssetRefs.add(match[1]);
  }
  if (entry.name.endsWith('.js')) {
    for (const match of text.matchAll(/\.\/(chunk-[A-Za-z0-9_.-]+\.js)/g)) {
      canvasAssetRefs.add(match[1]);
    }
  }
}
for (const asset of canvasAssetRefs) {
  await assertNonEmptyFile(path.join(canvasDist, asset), `canvas-dist/${asset}`);
}

const requiredFiles = Array.from(new Set([
  ...(await collectFiles(distDir, '', new Set(['runtime-manifest.json']))),
  ...(await collectFiles(serverDist, 'server')),
  ...(await collectFiles(canvasDist, 'canvas-dist')),
])).sort();

await writeFile(
  path.join(distDir, 'runtime-manifest.json'),
  JSON.stringify({ version: RUNTIME_VERSION, requiredFiles }, null, 2) + '\n',
  'utf8',
);
