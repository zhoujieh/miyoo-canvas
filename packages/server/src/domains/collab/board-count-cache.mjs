// @ts-check
import { lstat } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_MAX_BOARD_COUNT_CACHE = 256;

/**
 * 创建受控项目画板数缓存（按 `mtimeMs / size / ino` 命中，支持按项目卸载精准驱逐）
 * @param {number} [maxEntries]
 */
export function createBoardCountCache(maxEntries = DEFAULT_MAX_BOARD_COUNT_CACHE) {
  const cap = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_BOARD_COUNT_CACHE;
  /** @type {Map<string, { mtimeMs: number, size: number, ino: number, boardCount: number }>} */
  const entries = new Map();

  /**
   * @param {string} filePath
   * @param {{ mtimeMs: number, size: number, ino: number, boardCount: number }} entry
   */
  function put(filePath, entry) {
    if (entries.has(filePath)) entries.delete(filePath);
    entries.set(filePath, entry);
    while (entries.size > cap) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  /**
   * @param {string} projectDir
   * @param {(filePath: string) => Promise<any>} readJsonFile
   * @returns {Promise<number>}
   */
  async function readBoardCount(projectDir, readJsonFile) {
    const canvasFile = path.join(projectDir, 'canvas', 'canvas.json');
    let st = null;
    try {
      st = await lstat(canvasFile);
    } catch {
      entries.delete(canvasFile);
      return 0;
    }
    if (!st.isFile() || st.isSymbolicLink()) {
      entries.delete(canvasFile);
      return 0;
    }
    const hit = entries.get(canvasFile);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.ino === st.ino) {
      return hit.boardCount;
    }
    const canvasJson = await readJsonFile(canvasFile);
    const boardCount = Array.isArray(canvasJson?.scenes) ? canvasJson.scenes.length : 0;
    put(canvasFile, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      ino: st.ino,
      boardCount,
    });
    return boardCount;
  }

  /** @param {string | null | undefined} projectDir */
  function evictProject(projectDir) {
    if (typeof projectDir !== 'string' || !projectDir) return;
    entries.delete(path.join(projectDir, 'canvas', 'canvas.json'));
  }

  function clear() {
    entries.clear();
  }

  return { readBoardCount, evictProject, clear, size: () => entries.size };
}

export const sharedFallbackBoardCountCache = createBoardCountCache();
