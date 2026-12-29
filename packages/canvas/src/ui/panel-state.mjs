// @ts-check
export const defaultInspectorGroups = ['布局', '排版'];

export function createPanelState(/** @type {any} */ storage, /** @type {any} */ key, /** @type {any} */ defaults = []) {
  let saved;
  try { saved = JSON.parse(storage?.getItem(key)); } catch { /* 浏览器可能禁用本机存储。 */ }
  const initial = Array.isArray(saved) && saved.every(value => typeof value === 'string') ? saved : defaults;
  return {
    initial,
    save(/** @type {any} */ value) {
      try { storage?.setItem(key, JSON.stringify(value)); } catch { /* 保留当次会话状态。 */ }
      return value;
    },
  };
}

export function changedFields(/** @type {any} */ changes, /** @type {any} */ properties) {
  return new Set(changes.map((/** @type {any} */ change) => change.prop).filter((/** @type {any} */ property) => Object.hasOwn(properties, property)));
}

export const canvasDensity = (/** @type {any} */ zoom) => zoom < 0.6 ? 'overview' : zoom > 1.5 ? 'detail' : 'working';

export const BOARD_TITLE_HIDE_ZOOM = 0.25;
export const shouldHideBoardTitles = (/** @type {any} */ zoom) => Number.isFinite(zoom) && zoom < BOARD_TITLE_HIDE_ZOOM;
