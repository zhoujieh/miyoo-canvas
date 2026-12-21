export const defaultInspectorGroups = ['布局', '排版'];

export function createPanelState(storage, key, defaults = []) {
  let saved;
  try { saved = JSON.parse(storage?.getItem(key)); } catch { /* 浏览器可能禁用本机存储。 */ }
  const initial = Array.isArray(saved) && saved.every(value => typeof value === 'string') ? saved : defaults;
  return {
    initial,
    save(value) {
      try { storage?.setItem(key, JSON.stringify(value)); } catch { /* 保留当次会话状态。 */ }
      return value;
    },
  };
}

export function changedFields(changes, properties) {
  return new Set(changes.map(change => change.prop).filter(property => Object.hasOwn(properties, property)));
}

export const canvasDensity = zoom => zoom < 0.6 ? 'overview' : zoom > 1.5 ? 'detail' : 'working';

export const BOARD_TITLE_HIDE_ZOOM = 0.25;
export const shouldHideBoardTitles = zoom => Number.isFinite(zoom) && zoom < BOARD_TITLE_HIDE_ZOOM;
