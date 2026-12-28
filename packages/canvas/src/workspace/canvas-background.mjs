// @ts-check
/** 画布背景预设色板（浅色与深色统一 6 套预设，对应 tokens.css 三面色阶变量；旧 charcoal 自动回退 default）。 */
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

export const CANVAS_BG_PRESETS = LIGHT_CANVAS_BG_PRESETS;

export const lightCanvasBgIds = LIGHT_CANVAS_BG_PRESETS.map(preset => preset.id);
export const darkCanvasBgIds = DARK_CANVAS_BG_PRESETS.map(preset => preset.id);
export const canvasBgIds = CANVAS_BG_PRESETS.map(preset => preset.id);

export function getCanvasBgPresetsForMode(mode = 'light') {
  return mode === 'dark' ? DARK_CANVAS_BG_PRESETS : LIGHT_CANVAS_BG_PRESETS;
}

/** @param {string} [canvasBg] @param {string} [mode] */
export function resolveCanvasBgForMode(canvasBg = 'default', mode = 'light') {
  /** @type {readonly string[]} */
  const allowed = mode === 'dark' ? darkCanvasBgIds : lightCanvasBgIds;
  return allowed.includes(canvasBg) ? canvasBg : 'default';
}
