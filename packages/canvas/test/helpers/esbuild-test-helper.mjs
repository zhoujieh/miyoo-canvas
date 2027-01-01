import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, stop } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
export const canvasRoot = realpathSync(path.resolve(here, '../..'));

let processCacheDir = null;
let cleanupRegistered = false;

function getProcessCacheDir() {
  if (processCacheDir) return processCacheDir;
  const managedRoot = process.env.TEST_CANVAS_BUNDLE_DIR;
  if (managedRoot) {
    processCacheDir = mkdtempSync(path.join(realpathSync(managedRoot), `pid-${process.pid}-`));
    return processCacheDir;
  }
  processCacheDir = mkdtempSync(path.join(realpathSync(tmpdir()), `miyoo-canvas-bundle-${process.pid}-`));
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.once('exit', () => {
      if (!processCacheDir) return;
      try {
        rmSync(processCacheDir, { recursive: true, force: true });
      } catch {
        // 进程退出期临时目录清理失败不影响测试结果
      }
    });
  }
  return processCacheDir;
}

/**
 * Create an esbuild plugin that stubs CSS imports and externalizes React/icon packages for Node tests.
 */
export function createNodeBundlePlugin({ shimReactDom = false } = {}) {
  return {
    name: 'node-test-resolver',
    setup(plugin) {
      plugin.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'ignore-css' }));
      plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
      if (shimReactDom) {
        plugin.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'react-dom-shim', namespace: 'react-dom-shim' }));
        plugin.onLoad({ filter: /.*/, namespace: 'react-dom-shim' }, () => ({
          contents: 'export const createPortal = node => node; export const flushSync = fn => fn();',
          loader: 'js',
        }));
      }
      const externalFilter = shimReactDom
        ? /^(react|react-dom\/.*|lucide|lucide-react|morphicons)(\/|$)/
        : /^(react|react-dom|lucide|lucide-react|morphicons)(\/|$)/;
      plugin.onResolve({ filter: externalFilter }, args => ({
        path: import.meta.resolve(args.path),
        external: true,
      }));
    },
  };
}

/**
 * Run esbuild.build() and always stop the esbuild service in finally
 * so test processes never leave `esbuild --service` child processes behind.
 */
export async function buildAndStop(options) {
  try {
    return await build({ tsconfigRaw: '{}', ...options });
  } finally {
    await stop();
  }
}

const bundledModuleCache = new Map();

/**
 * Bundle a canvas JSX/ESM entry into a process-scoped temp file with inline sourcemap
 * so Node `--experimental-test-coverage` maps execution back to `packages/canvas/src/*`.
 * Caches by (entry, shimReactDom, jsx) so repeated calls in a test file reuse one build.
 */
export function loadBundledModule(entry, { shimReactDom = false, jsx } = {}) {
  const key = `${entry}\0${shimReactDom ? 1 : 0}\0${jsx ?? ''}`;
  const cached = bundledModuleCache.get(key);
  if (cached) return cached;
  const promise = (async () => {
    const cacheDir = getProcessCacheDir();
    const digest = createHash('sha1').update(key).digest('hex').slice(0, 16);
    const baseName = path.basename(entry).replace(/[^a-zA-Z0-9._-]/g, '_');
    const outFile = path.join(cacheDir, `${baseName}-${digest}.mjs`);
    await buildAndStop({
      absWorkingDir: canvasRoot,
      entryPoints: [entry],
      bundle: true,
      write: true,
      outfile: outFile,
      sourcemap: 'inline',
      sourcesContent: true,
      format: 'esm',
      platform: 'node',
      ...(jsx ? { jsx } : {}),
      plugins: [createNodeBundlePlugin({ shimReactDom })],
      loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
    });
    return import(pathToFileURL(outFile).href);
  })().catch(error => {
    bundledModuleCache.delete(key);
    throw error;
  });
  bundledModuleCache.set(key, promise);
  return promise;
}
