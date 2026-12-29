// @ts-check
import { measureViewport } from '../workspace/viewport-insets.mjs';

const validCamera = (/** @type {any} */ value) => value && [value.x, value.y, value.zoom].every(Number.isFinite)
  && Math.abs(value.x) < 1e7 && Math.abs(value.y) < 1e7 && value.zoom >= 0.09 && value.zoom <= 2;

const defaultClampZoom = (/** @type {any} */ zoom) => Math.min(5, Math.max(0.02, zoom));

export const defaultCamera = { x: 0, y: 0, s: 0.6 };
export const SCENE_FIT_CEILING = 0.9;
export const SCENE_ENTRY_SCALE = 0.96;

export function titleGeometry(/** @type {any} */ zoom) {
  const scale = Math.max(0.8, Math.min(1.15, Math.sqrt(zoom)));
  return { scale, height: Math.ceil(36 * scale) };
}

export function fitSceneCamera(/** @type {any} */ view, /** @type {any} */ entries, /** @type {any} */ ceiling, /** @type {any} */ clamp = defaultClampZoom) {
  if (!entries.length) return defaultCamera;
  const box = (/** @type {any} */ entry) => (entry.type === 'group' && entry.frame ? entry.frame : entry.type === 'board' ? entry : { x: entry.x, y: entry.y, w: 1, h: 1 });
  const minLeft = Math.min(...entries.map((/** @type {any} */ e) => box(e).x));
  const minTop = Math.min(...entries.map((/** @type {any} */ e) => box(e).y));
  const width = Math.max(1, ...entries.map((/** @type {any} */ e) => box(e).x + box(e).w - minLeft));
  const height = Math.max(1, ...entries.map((/** @type {any} */ e) => box(e).y + box(e).h - minTop));
  const { local } = measureViewport(view);
  const availableWidth = Math.max(44, local.right - local.left);
  const top = local.top + 36;
  const usable = local.bottom - 22 - top;
  const initial = clamp(Math.min(ceiling, (availableWidth - 44) / width, usable / height));
  const zoom = clamp(Math.min(initial, (usable - titleGeometry(initial).height) / height));
  const x = local.left + (availableWidth - width * zoom) / 2 - minLeft * zoom;
  const y = Math.max(top, (usable - height * zoom + titleGeometry(zoom).height) / 2 + top) - minTop * zoom;
  return { x: -x / zoom, y: -y / zoom, s: zoom };
}

/**
 * 计算场景切换「原地微缩放入场」的起始相机：
 * 直接对准新场景目标视角中心（保持可视视口中心对应的世界坐标恒定不动），
 * 仅围绕该中心从 96% 目标缩放单向推进至 100%，无回弹、不继承旧场景坐标。
 */
export function sceneEntryCamera(/** @type {any} */ target, /** @type {any} */ local, /** @type {any} */ clamp = defaultClampZoom) {
  if (!target || !local) return target;
  const centerX = (local.left + local.right) / 2;
  const centerY = (local.top + local.bottom) / 2;
  const s = clamp(target.s * SCENE_ENTRY_SCALE);
  if (!Number.isFinite(s) || s <= 0 || !Number.isFinite(target.s) || target.s <= 0) return target;
  return {
    x: target.x + centerX / target.s - centerX / s,
    y: target.y + centerY / target.s - centerY / s,
    s,
  };
}

export function resolveSceneMountCamera(/** @type {any} */ { enteringScene, destination, scene, boardFocus, reduced, clamp = defaultClampZoom }) {
  if (!enteringScene) return destination;
  const slot = typeof document !== 'undefined' ? document.getElementById('workspace-panel-canvas') : null;
  if (!slot) return destination;
  const focusTargetBoard = boardFocus && scene.boards.find((/** @type {any} */ board) => board.id === boardFocus.id);
  if (focusTargetBoard) {
    const focusTarget = fitSceneCamera(slot, [focusTargetBoard], 1, clamp);
    return boardFocus.animate === false || reduced
      ? focusTarget
      : sceneEntryCamera(focusTarget, measureViewport(slot).local, clamp);
  }
  const fitTarget = fitSceneCamera(slot, [...scene.boards, ...scene.captions], SCENE_FIT_CEILING, clamp);
  return reduced
    ? fitTarget
    : sceneEntryCamera(fitTarget, measureViewport(slot).local, clamp);
}

export function runSceneEntryTransition(/** @type {any} */ {
  plane, scene, boardFocus, reduced, clamp = defaultClampZoom,
  adapter, animateCamera, frameRef, behaviorRef, fitCeilingRef, sceneEnteringRef, cameraSession,
}) {
  if (!plane) return;
  const focusTargetBoard = boardFocus && scene.boards.find((/** @type {any} */ board) => board.id === boardFocus.id);
  if (focusTargetBoard) {
    const focusTarget = fitSceneCamera(plane, [focusTargetBoard], 1, clamp);
    if (boardFocus.animate === false) {
      sceneEnteringRef.current = false;
      behaviorRef.current = 'focus';
      adapter.setCamera(focusTarget, { immediate: true });
      return;
    }
    const entry = reduced ? focusTarget : sceneEntryCamera(focusTarget, measureViewport(plane).local, clamp);
    sceneEnteringRef.current = !reduced;
    adapter.setCamera(entry, { immediate: true });
    return;
  }
  // 切换场景默认对齐 Command+0（zoom-fit，ceiling 0.9）全局适配视角，从 96% 单向推进至 100%，无回弹
  fitCeilingRef.current = SCENE_FIT_CEILING;
  const target = fitSceneCamera(plane, [...scene.boards, ...scene.captions], SCENE_FIT_CEILING, clamp);
  if (reduced) {
    behaviorRef.current = 'fit';
    adapter.setCamera(target, { immediate: true });
    return;
  }
  const entry = sceneEntryCamera(target, measureViewport(plane).local, clamp);
  behaviorRef.current = 'free';
  sceneEnteringRef.current = true;
  adapter.setCamera(entry, { immediate: true });
  animateCamera(adapter, target, frameRef, plane, () => {
    sceneEnteringRef.current = false;
    behaviorRef.current = 'fit';
    cameraSession.update(scene.id, { x: -target.x * target.s, y: -target.y * target.s, zoom: target.s });
  }, { pace: 'base', ease: 'ease-out' });
}

export function applySceneSwitchCamera(/** @type {any} */ {
  plane, scene, enteringScene, boardFocus, reduced, clamp = defaultClampZoom,
  adapter, animateCamera, frameRef, behaviorRef, fitCeilingRef, sceneEnteringRef, cameraSession,
}) {
  if (!plane) return;
  if (enteringScene) {
    runSceneEntryTransition({
      plane, scene, boardFocus, reduced, clamp,
      adapter, animateCamera, frameRef, behaviorRef, fitCeilingRef, sceneEnteringRef, cameraSession,
    });
    return;
  }
  const restored = cameraSession.view(scene.id);
  const next = restored
    ? { x: -restored.x / restored.zoom, y: -restored.y / restored.zoom, s: restored.zoom }
    : fitSceneCamera(plane, [...scene.boards, ...scene.captions], fitCeilingRef.current, clamp);
  behaviorRef.current = restored ? 'free' : 'fit';
  adapter.setCamera(next, { immediate: true });
}

export function createCameraSession(/** @type {any} */ scope, /** @type {any} */ scenes, /** @type {any} */ storage) {
  const key = typeof scope === 'string' && scope ? 'miyoo-canvas-view:' + scope : null;
  const validIds = new Set(scenes.map((/** @type {any} */ scene) => scene.id));
  const saved = Object.create(null);
  /** @type {any} */
  let active;
  /** @type {any} */
  let timer;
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
    view: (/** @type {any} */ id) => saved[id],
    select(/** @type {any} */ id) { if (validIds.has(id)) { active = id; schedule(); } },
    update(/** @type {any} */ id, /** @type {any} */ view) {
      if (active !== id || !validCamera(view)) return;
      saved[id] = { x: view.x, y: view.y, zoom: view.zoom }; schedule();
    },
    flush,
  };
}
