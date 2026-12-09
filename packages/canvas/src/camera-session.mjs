const validCamera = value => value && [value.x, value.y, value.zoom].every(Number.isFinite)
  && Math.abs(value.x) < 1e7 && Math.abs(value.y) < 1e7 && value.zoom >= 0.09 && value.zoom <= 2;

export function createCameraSession(scope, scenes, storage) {
  const key = typeof scope === 'string' && scope ? 'miyoo-canvas-view:' + scope : null;
  const validIds = new Set(scenes.map(scene => scene.id));
  const saved = Object.create(null);
  let active, timer;
  try {
    const input = key && JSON.parse(storage.getItem(key));
    if (input && typeof input === 'object' && input.views && typeof input.views === 'object') {
      for (const [id, view] of Object.entries(input.views)) if (validIds.has(id) && validCamera(view)) saved[id] = { x: view.x, y: view.y, zoom: view.zoom };
      if (validIds.has(input.sceneId)) active = input.sceneId;
    }
  } catch { /* Storage can be disabled or contain old data. */ }
  const flush = () => {
    clearTimeout(timer); timer = undefined;
    if (!key || !active) return;
    try { storage.setItem(key, JSON.stringify({ sceneId: active, views: saved })); } catch { /* Best effort only. */ }
  };
  const schedule = () => { clearTimeout(timer); timer = setTimeout(flush, 200); };
  return {
    initialScene: active,
    view: id => saved[id],
    select(id) { if (validIds.has(id)) { active = id; schedule(); } },
    update(id, view) {
      if (active !== id || !validCamera(view)) return;
      saved[id] = { x: view.x, y: view.y, zoom: view.zoom }; schedule();
    },
    flush,
  };
}
