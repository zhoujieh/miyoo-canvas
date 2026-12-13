export function createSnapshotCache({ limit = 96, revoke = url => URL.revokeObjectURL(url) } = {}) {
  const entries = new Map();
  const refs = new Map();
  const entryCounts = new Map();

  function maybeRevoke(url) {
    if (!url) return;
    if ((entryCounts.get(url) ?? 0) === 0 && (refs.get(url) ?? 0) === 0) {
      revoke(url);
    }
  }

  function addEntry(key, url) {
    entries.set(key, url);
    entryCounts.set(url, (entryCounts.get(url) ?? 0) + 1);
  }

  function removeEntry(key) {
    const url = entries.get(key);
    if (!url) return null;
    entries.delete(key);
    const next = (entryCounts.get(url) ?? 1) - 1;
    if (next <= 0) entryCounts.delete(url);
    else entryCounts.set(url, next);
    maybeRevoke(url);
    return url;
  }

  function prune(protectKey = null) {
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
    get(key) {
      const url = entries.get(key);
      if (!url) return null;
      entries.delete(key);
      entries.set(key, url);
      return url;
    },
    set(key, url) {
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
    delete(key) {
      return removeEntry(key) !== null;
    },
    deleteByPrefix(prefix) {
      let deleted = false;
      for (const key of [...entries.keys()]) {
        if (key.startsWith(prefix)) {
          removeEntry(key);
          deleted = true;
        }
      }
      return deleted;
    },
    retain(url) {
      if (!url) return;
      refs.set(url, (refs.get(url) ?? 0) + 1);
    },
    release(url) {
      if (!url) return;
      const count = refs.get(url) ?? 0;
      if (count <= 1) refs.delete(url);
      else refs.set(url, count - 1);
      maybeRevoke(url);
      prune();
    },
    clear() {
      const urls = new Set([...entries.values(), ...refs.keys()]);
      entries.clear();
      entryCounts.clear();
      refs.clear();
      for (const url of urls) revoke(url);
    },
  };
}
