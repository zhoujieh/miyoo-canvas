import { build, stop } from 'esbuild';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const distDir = path.join(root, 'dist');

async function buildAndStop(options) {
  try {
    return await build(options);
  } finally {
    await stop();
  }
}

/**
 * Bundle Orca plugin worker entrypoints so the slim release branch
 * runs without workspace source directories or node_modules.
 */
export async function buildPlugin() {
  await mkdir(distDir, { recursive: true });

  await buildAndStop({
    absWorkingDir: root,
    entryPoints: ['src/main.mjs'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    minify: false,
    outfile: 'dist/main.mjs',
  });

  await buildAndStop({
    absWorkingDir: root,
    entryPoints: ['src/update-runner.mjs'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    minify: false,
    outfile: 'dist/update-runner.mjs',
  });

  for (const rel of ['main.mjs', 'update-runner.mjs']) {
    const info = await stat(path.join(distDir, rel)).catch(() => null);
    if (!info?.isFile() || info.size === 0) {
      throw new Error(`plugin 构建产物缺失或为空: ${rel}`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await buildPlugin();
}
