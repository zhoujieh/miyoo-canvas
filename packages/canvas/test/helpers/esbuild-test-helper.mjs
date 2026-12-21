import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, stop } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
export const canvasRoot = path.resolve(here, '../..');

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
    return await build(options);
  } finally {
    await stop();
  }
}

const bundledModuleCache = new Map();

/**
 * Bundle a canvas JSX/ESM entry for Node tests and import it as an ESM data URL.
 * Caches by (entry, shimReactDom, jsx) so repeated calls in a test file reuse one build.
 */
export function loadBundledModule(entry, { shimReactDom = false, jsx } = {}) {
  const key = `${entry}\0${shimReactDom ? 1 : 0}\0${jsx ?? ''}`;
  const cached = bundledModuleCache.get(key);
  if (cached) return cached;
  const promise = (async () => {
    const result = await buildAndStop({
      absWorkingDir: canvasRoot,
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      ...(jsx ? { jsx } : {}),
      plugins: [createNodeBundlePlugin({ shimReactDom })],
      loader: { '.jsx': 'jsx', '.css': 'empty', '.svg': 'dataurl' },
    });
    const code = result.outputFiles[0].text;
    return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
  })().catch(error => {
    bundledModuleCache.delete(key);
    throw error;
  });
  bundledModuleCache.set(key, promise);
  return promise;
}
