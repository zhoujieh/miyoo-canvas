// @ts-check
/** 全局界面配色预设色板（浅色与深色统一 6 套全局色调预设，由 @zhoujieh/miyoo-design 真源驱动；旧 charcoal 自动回退 default）。 */
export const LIGHT_CANVAS_BG_PRESETS = Object.freeze([
  Object.freeze({ id: 'default', label: '默认' }),
  Object.freeze({ id: 'pure', label: '极简' }),
  Object.freeze({ id: 'soft', label: '柔灰' }),
  Object.freeze({ id: 'warm', label: '暖灰' }),
  Object.freeze({ id: 'cool', label: '冷灰' }),
  Object.freeze({ id: 'sage', label: '青灰' }),
]);

export const DARK_CANVAS_BG_PRESETS = Object.freeze([
  Object.freeze({ id: 'default', label: '默认' }),
  Object.freeze({ id: 'pure', label: '极简' }),
  Object.freeze({ id: 'soft', label: '柔灰' }),
  Object.freeze({ id: 'warm', label: '暖灰' }),
  Object.freeze({ id: 'cool', label: '冷灰' }),
  Object.freeze({ id: 'sage', label: '青灰' }),
]);

export const lightCanvasBgIds = LIGHT_CANVAS_BG_PRESETS.map(preset => preset.id);
export const darkCanvasBgIds = DARK_CANVAS_BG_PRESETS.map(preset => preset.id);
export const canvasBgIds = LIGHT_CANVAS_BG_PRESETS.map(preset => preset.id);

export function getCanvasBgPresetsForMode(mode = 'light') {
  return mode === 'dark' ? DARK_CANVAS_BG_PRESETS : LIGHT_CANVAS_BG_PRESETS;
}

/** @param {string} [canvasBg] @param {string} [mode] */
export function resolveCanvasBgForMode(canvasBg = 'default', mode = 'light') {
  /** @type {readonly string[]} */
  const allowed = mode === 'dark' ? darkCanvasBgIds : lightCanvasBgIds;
  return allowed.includes(canvasBg) ? canvasBg : 'default';
}
