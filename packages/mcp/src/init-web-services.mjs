// @ts-check
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ignoreExpectedError } from '@miyoo/schema/errors';

export const MISSING_PATH_CODES = /** @type {const} */ (['ENOENT', 'ENOTDIR']);

export const SURFACE_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'canvas',
  'Pods',
  'DerivedData',
  'target',
  'coverage',
]);

const MAX_WEB_SCAN_DIRS = 24;

const frameworkPorts = [
  [/\bvite\b/i, 5173, 'vite'],
  [/\bnext\b/i, 3000, 'next'],
  [/\bnuxt\b/i, 3000, 'nuxt'],
  [/\bastro\b/i, 4321, 'astro'],
  [/\b(?:webpack\s+serve|webpack-dev-server)\b/i, 8080, 'webpack'],
  [/\breact-scripts\s+start\b/i, 3000, 'react-scripts'],
  [/\b(?:ng\s+serve|angular)\b/i, 4200, 'angular'],
  [/\bsvelte-?kit\b/i, 5173, 'sveltekit'],
];

/** @param {string} target */
export async function pathStatIfSafe(target) {
  const entry = await ignoreExpectedError(() => lstat(target), MISSING_PATH_CODES, null);
  if (!entry || entry.isSymbolicLink()) return null;
  return entry;
}

/** @param {string} projectRoot */
export async function inferServiceFromPackageJson(projectRoot) {
  const pkgPath = path.join(projectRoot, 'package.json');
  const entry = await ignoreExpectedError(() => lstat(pkgPath), MISSING_PATH_CODES, null);
  if (!entry || !entry.isFile() || entry.isSymbolicLink()) return null;
  let pkg;
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  } catch {
    return null;
  }
  const scripts = pkg?.scripts;
  if (!scripts || typeof scripts !== 'object') return null;

  for (const scriptName of ['dev', 'start', 'serve', 'preview']) {
    const cmd = scripts[scriptName];
    if (typeof cmd !== 'string' || !cmd.trim()) continue;
    const explicit =
      /(?:--port|-p)[=\s]+(\d{2,5})\b/.exec(cmd) ??
      /\bPORT=(\d{2,5})\b/.exec(cmd) ??
      /https?:\/\/(?:localhost|127\.0\.0\.1):(\d{2,5})\b/i.exec(cmd);
    if (explicit) {
      const port = Number(explicit[1]);
      if (port > 0 && port <= 65535) {
        return {
          id: 'web',
          origin: `http://127.0.0.1:${port}`,
          command: `npm run ${scriptName}`,
          detectedFrom: `package.json scripts.${scriptName}`,
        };
      }
    }
    for (const [pattern, port, framework] of /** @type {Array<[RegExp, number, string]>} */ (frameworkPorts)) {
      if (pattern.test(cmd)) {
        return {
          id: 'web',
          origin: `http://127.0.0.1:${port}`,
          command: `npm run ${scriptName}`,
          detectedFrom: `package.json scripts.${scriptName} (${framework})`,
        };
      }
    }
  }
  return null;
}

/**
 * 扫描项目根目录及一层非隐藏子目录（兼容 packages/<pkg>/），严禁跟随符号链接，封顶扫描目录数。
 * 根目录命中或仅唯一 1 个子目录命中时自动选为默认 Web 服务；多子目录命中时返回 candidates 不盲猜。
 * @param {string} projectRoot
 * @returns {Promise<{ selected: (Awaited<ReturnType<typeof inferServiceFromPackageJson>> & { dir: string }) | null, candidates: Array<NonNullable<Awaited<ReturnType<typeof inferServiceFromPackageJson>>> & { dir: string }> }>}
 */
export async function inferWebServicesFromProject(projectRoot) {
  const rootHit = await inferServiceFromPackageJson(projectRoot);
  if (rootHit) {
    const entry = { ...rootHit, dir: '.' };
    return { selected: entry, candidates: [entry] };
  }

  /** @type {Array<NonNullable<Awaited<ReturnType<typeof inferServiceFromPackageJson>>> & { dir: string }>} */
  const candidates = [];
  let scannedDirs = 0;

  const rootEntries = await ignoreExpectedError(
    () => readdir(projectRoot, { withFileTypes: true }),
    MISSING_PATH_CODES,
    /** @type {import('node:fs').Dirent[]} */ ([]),
  );
  for (const item of rootEntries) {
    if (scannedDirs >= MAX_WEB_SCAN_DIRS) break;
    if (!item.isDirectory() || item.isSymbolicLink() || item.name.startsWith('.') || SURFACE_SKIP_DIRS.has(item.name)) {
      continue;
    }
    const childDir = path.join(projectRoot, item.name);
    const childStat = await pathStatIfSafe(childDir);
    if (!childStat || !childStat.isDirectory()) continue;

    scannedDirs += 1;
    const hit = await inferServiceFromPackageJson(childDir);
    if (hit) {
      candidates.push({
        ...hit,
        dir: item.name,
        detectedFrom: `${item.name}/${hit.detectedFrom}`,
      });
    }

    if (item.name === 'packages' && scannedDirs < MAX_WEB_SCAN_DIRS) {
      const pkgEntries = await ignoreExpectedError(
        () => readdir(childDir, { withFileTypes: true }),
        MISSING_PATH_CODES,
        /** @type {import('node:fs').Dirent[]} */ ([]),
      );
      for (const pkgItem of pkgEntries) {
        if (scannedDirs >= MAX_WEB_SCAN_DIRS) break;
        if (!pkgItem.isDirectory() || pkgItem.isSymbolicLink() || pkgItem.name.startsWith('.') || SURFACE_SKIP_DIRS.has(pkgItem.name)) {
          continue;
        }
        const pkgDir = path.join(childDir, pkgItem.name);
        const pkgStat = await pathStatIfSafe(pkgDir);
        if (!pkgStat || !pkgStat.isDirectory()) continue;

        scannedDirs += 1;
        const pkgHit = await inferServiceFromPackageJson(pkgDir);
        if (pkgHit) {
          const relDir = `packages/${pkgItem.name}`;
          candidates.push({
            ...pkgHit,
            dir: relDir,
            detectedFrom: `${relDir}/${pkgHit.detectedFrom}`,
          });
        }
      }
    }
  }

  if (candidates.length === 1) {
    return { selected: candidates[0], candidates };
  }
  return { selected: null, candidates };
}
