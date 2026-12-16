import { build, stop } from 'esbuild';
import { copyFile, mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const distDir = path.join(root, 'dist');
const schemaSrc = path.resolve(root, '../schema/schema');
const schemaDst = path.join(distDir, 'schema');

async function buildAndStop(options) {
  try {
    return await build(options);
  } finally {
    await stop();
  }
}

export async function buildBridge() {
  await mkdir(distDir, { recursive: true });
  await buildAndStop({
    absWorkingDir: root,
    entryPoints: ['src/bridge/index.js'],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    minify: true,
    outfile: 'dist/bridge.js',
  });
}

export async function buildServer() {
  await mkdir(schemaDst, { recursive: true });

  await buildAndStop({
    absWorkingDir: root,
    entryPoints: ['src/server.mjs'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    minify: true,
    banner: {
      js: "import { createRequire as __miyooCreateRequire } from 'node:module'; const require = __miyooCreateRequire(import.meta.url);",
    },
    outfile: 'dist/server.mjs',
  });

  await buildBridge();
  const schemaFiles = (await readdir(schemaSrc)).filter(file => file.endsWith('.json'));
  for (const file of schemaFiles) {
    await copyFile(path.join(schemaSrc, file), path.join(schemaDst, file));
  }

  for (const rel of ['server.mjs', 'bridge.js', ...schemaFiles.map(file => path.join('schema', file))]) {
    const info = await stat(path.join(distDir, rel)).catch(() => null);
    if (!info?.isFile() || info.size === 0) {
      throw new Error(`server 构建产物缺失或为空: ${rel}`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await buildServer();
}
