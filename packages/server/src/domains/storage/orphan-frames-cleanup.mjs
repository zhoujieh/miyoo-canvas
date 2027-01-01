// @ts-check
import { lstat, readdir, readFile, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';

const FIGMA_ASSET_REF_RE = /(?:^|["'(=\s/])(?:\.\.\/)?assets\/figma\/([a-zA-Z0-9._-]+)/g;

/** @param {unknown} raw @param {string} prefix */
function normalizeSingleSegment(raw, prefix) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^\.\//, '');
  if (!cleaned.startsWith(prefix)) return null;
  const name = cleaned.slice(prefix.length);
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) return null;
  return name;
}

/** @param {string} dirPath */
async function safeExistingSubdir(dirPath) {
  let st;
  try {
    st = await lstat(dirPath);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return null;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isDirectory() || await realpath(dirPath) !== dirPath) return null;
  return dirPath;
}

/**
 * 清理无画板引用的孤儿 `canvas/frames/*.html` 与 `canvas/assets/figma/*` 文件。
 * 先回收孤儿 Frame，再扫描所有存活 Frame HTML 与画布引用的 Figma 切图，最后回收孤儿 `assets/figma/*`。
 * @param {{
 *   expectedDesc: string,
 *   scenes?: Array<Record<string, unknown>>,
 *   elements?: Array<Record<string, unknown>>,
 *   protectedSrcs?: string[],
 *   targetSrcs?: string[] | null,
 *   minAgeMs?: number,
 * }} opts
 * @returns {Promise<string[]>}
 */
export async function cleanupOrphanFramesAndFigmaAssets({
  expectedDesc,
  scenes = [],
  elements = [],
  protectedSrcs = [],
  targetSrcs = null,
  minAgeMs = 5000,
}) {
  const targeted = Array.isArray(targetSrcs);
  /** @type {Set<string>} */
  const referencedFrames = new Set();
  /** @type {Set<string>} */
  const referencedFigma = new Set();

  for (const scene of scenes ?? []) {
    const source = /** @type {Record<string, unknown> | null} */ (scene?.source ?? null);
    if (!source || typeof source !== 'object') continue;
    const frameName = normalizeSingleSegment(source.path, 'frames/');
    if (frameName) referencedFrames.add(frameName);
    for (const candidate of [source.src, source.snapshotSrc]) {
      const figmaName = normalizeSingleSegment(candidate, 'assets/figma/');
      if (figmaName) referencedFigma.add(figmaName);
    }
  }
  for (const el of elements ?? []) {
    const figmaName = normalizeSingleSegment(el?.src, 'assets/figma/');
    if (figmaName) referencedFigma.add(figmaName);
  }

  /** @type {Set<string>} */
  const protectedFrames = new Set();
  /** @type {Set<string>} */
  const protectedFigma = new Set();
  for (const src of protectedSrcs ?? []) {
    const f = normalizeSingleSegment(src, 'frames/');
    if (f) protectedFrames.add(f);
    const a = normalizeSingleSegment(src, 'assets/figma/');
    if (a) protectedFigma.add(a);
  }

  const now = Date.now();
  /** @type {string[]} */
  const removed = [];

  // 1) 清理无画板引用的孤儿 frames/*.html
  const framesDir = await safeExistingSubdir(path.join(expectedDesc, 'frames'));
  if (framesDir) {
    const targetFrames = targeted
      ? [...new Set(targetSrcs.map(s => normalizeSingleSegment(s, 'frames/')).filter(/** @type {(v: string | null) => v is string} */ (v => v !== null && v.endsWith('.html'))))]
      : (await readdir(framesDir, { withFileTypes: true }))
        .filter(e => e.isFile() && e.name.endsWith('.html'))
        .map(e => e.name);

    for (const name of targetFrames) {
      if (referencedFrames.has(name) || protectedFrames.has(name)) continue;
      const full = path.join(framesDir, name);
      let st;
      try { st = await lstat(full); } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') continue;
        throw err;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (!targeted && minAgeMs > 0 && now - st.mtimeMs < minAgeMs) continue;
      await unlink(full);
      removed.push(`frames/${name}`);
    }

    // 扫描剩余存活 Frame HTML 对 assets/figma/* 的引用，防止误删仍在使用的 Figma 切图
    const survivingEntries = await readdir(framesDir, { withFileTypes: true });
    for (const entry of survivingEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
      const full = path.join(framesDir, entry.name);
      try {
        const st = await lstat(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const html = await readFile(full, 'utf8');
        for (const match of html.matchAll(FIGMA_ASSET_REF_RE)) {
          if (match[1]) referencedFigma.add(match[1]);
        }
      } catch { /* 跳过不可读文件 */ }
    }
  }

  // 2) 清理无任何存活画板/Frame引用的孤儿 assets/figma/*
  const figmaDir = await safeExistingSubdir(path.join(expectedDesc, 'assets', 'figma'));
  if (figmaDir) {
    const targetFigma = targeted
      ? [...new Set(targetSrcs.map(s => normalizeSingleSegment(s, 'assets/figma/')).filter(/** @type {(v: string | null) => v is string} */ (v => v !== null)))]
      : (await readdir(figmaDir, { withFileTypes: true }))
        .filter(e => e.isFile())
        .map(e => e.name);

    for (const name of targetFigma) {
      if (referencedFigma.has(name) || protectedFigma.has(name)) continue;
      const full = path.join(figmaDir, name);
      let st;
      try { st = await lstat(full); } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') continue;
        throw err;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (!targeted && minAgeMs > 0 && now - st.mtimeMs < minAgeMs) continue;
      await unlink(full);
      removed.push(`assets/figma/${name}`);
    }
  }

  return removed;
}
