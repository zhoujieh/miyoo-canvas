const sceneKey = scene => JSON.stringify([scene.id, scene.title]);

export function restoreSceneOrder(items, saved) {
  if (!Array.isArray(saved)) return items;
  const byKey = new Map(items.map(item => [sceneKey(item), item]));
  const ordered = [];
  for (const key of saved) {
    if (!byKey.has(key)) continue;
    ordered.push(byKey.get(key));
    byKey.delete(key);
  }
  return [...ordered, ...byKey.values()];
}

export function moveScene(items, sourceId, targetId, edge) {
  if (sourceId === targetId) return items;
  const sourceIndex = items.findIndex(item => item.id === sourceId);
  const targetIndex = items.findIndex(item => item.id === targetId);
  if (sourceIndex < 0 || targetIndex < 0) return items;
  const insertion = targetIndex + (edge === 'after' ? 1 : 0) - (sourceIndex < targetIndex ? 1 : 0);
  if (sourceIndex === insertion) return items;
  const next = [...items];
  const [source] = next.splice(sourceIndex, 1);
  next.splice(insertion, 0, source);
  return next;
}

export function createSceneOrder(scope, storage) {
  const key = scope ? 'miyoo-scene-order:' + scope : null;
  let initial = {};
  try {
    const saved = key && JSON.parse(storage.getItem(key));
    if (saved && typeof saved === 'object') initial = saved;
  } catch { /* The scene list remains usable if storage is unavailable. */ }
  const persist = value => {
    if (key) {
      try { storage.setItem(key, JSON.stringify(value)); } catch { /* Best effort only. */ }
    }
  };
  return {
    initial,
    update(previous, group, items) {
      const next = { ...previous, [group]: items.map(sceneKey) };
      persist(next);
      return next;
    },
  };
}
