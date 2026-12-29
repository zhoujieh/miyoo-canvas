// @ts-check
const globalBoardSnapshots = new Map();

export function boardIdFromSnapshotKey(/** @type {any} */ key) {
  if (typeof key !== 'string') return null;
  const sep = key.indexOf('\0');
  return sep > 0 ? key.slice(0, sep) : null;
}

export function hasCachedBoardSnapshot(/** @type {any} */ boardId) {
  return (globalBoardSnapshots.get(boardId) ?? 0) > 0;
}

export function createSnapshotCache(/** @type {any} */ { limit = 96, revoke = (/** @type {any} */ url) => URL.revokeObjectURL(url), trackGlobal = false } = {}) {
  const entries = new Map();
  const refs = new Map();
  const entryCounts = new Map();
  const boardCounts = new Map();

  function trackBoard(/** @type {any} */ key, /** @type {any} */ delta) {
    const boardId = boardIdFromSnapshotKey(key);
    if (!boardId) return;
    const localNext = (boardCounts.get(boardId) ?? 0) + delta;
    if (localNext <= 0) boardCounts.delete(boardId);
    else boardCounts.set(boardId, localNext);
    if (!trackGlobal) return;
    const next = (globalBoardSnapshots.get(boardId) ?? 0) + delta;
    if (next <= 0) globalBoardSnapshots.delete(boardId);
    else globalBoardSnapshots.set(boardId, next);
  }

  function maybeRevoke(/** @type {any} */ url) {
    if (!url) return;
    if ((entryCounts.get(url) ?? 0) === 0 && (refs.get(url) ?? 0) === 0) {
      revoke(url);
    }
  }

  function addEntry(/** @type {any} */ key, /** @type {any} */ url) {
    entries.set(key, url);
    entryCounts.set(url, (entryCounts.get(url) ?? 0) + 1);
    trackBoard(key, 1);
  }

  function removeEntry(/** @type {any} */ key) {
    const url = entries.get(key);
    if (!url) return null;
    entries.delete(key);
    trackBoard(key, -1);
    const next = (entryCounts.get(url) ?? 1) - 1;
    if (next <= 0) entryCounts.delete(url);
    else entryCounts.set(url, next);
    maybeRevoke(url);
    return url;
  }

  function prune(/** @type {any} */ protectKey = null) {
    if (entries.size <= limit) return;
    for (const [key, url] of [...entries]) {
      if (entries.size <= limit) break;
      if (key === protectKey) continue;
      // 仍在显示的 blob URL 不得在淘汰时被撤掉。
      if ((refs.get(url) ?? 0) > 0) continue;
      removeEntry(key);
    }
  }

  return {
    get size() {
      return entries.size;
    },
    hasBoard(/** @type {any} */ boardId) {
      return (boardCounts.get(boardId) ?? 0) > 0;
    },
    peek(/** @type {any} */ key) {
      return entries.get(key) ?? null;
    },
    get(/** @type {any} */ key) {
      const url = entries.get(key);
      if (!url) return null;
      entries.delete(key);
      entries.set(key, url);
      return url;
    },
    set(/** @type {any} */ key, /** @type {any} */ url) {
      const previous = entries.get(key);
      if (previous === url) {
        entries.delete(key);
        entries.set(key, url);
        return;
      }
      if (previous) removeEntry(key);
      addEntry(key, url);
      prune(key);
    },
    delete(/** @type {any} */ key) {
      return removeEntry(key) !== null;
    },
    deleteByPrefix(/** @type {any} */ prefix) {
      let deleted = false;
      for (const key of [...entries.keys()]) {
        if (key.startsWith(prefix)) {
          removeEntry(key);
          deleted = true;
        }
      }
      return deleted;
    },
    retain(/** @type {any} */ url) {
      if (!url) return;
      refs.set(url, (refs.get(url) ?? 0) + 1);
    },
    release(/** @type {any} */ url) {
      if (!url) return;
      const count = refs.get(url) ?? 0;
      if (count <= 1) refs.delete(url);
      else refs.set(url, count - 1);
      maybeRevoke(url);
      prune();
    },
    clear() {
      const urls = new Set([...entries.values(), ...refs.keys()]);
      for (const key of entries.keys()) trackBoard(key, -1);
      entries.clear();
      entryCounts.clear();
      boardCounts.clear();
      refs.clear();
      for (const url of urls) revoke(url);
    },
  };
}
