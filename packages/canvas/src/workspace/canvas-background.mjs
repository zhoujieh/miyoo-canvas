/** 画布背景预设色板（每个预设同时对应 tokens.css 中的浅色/深色主题变量）。 */
export const CANVAS_BG_PRESETS = [
  { id: 'default', label: '默认' },
  { id: 'pure', label: '极简' },
  { id: 'soft', label: '柔灰' },
  { id: 'warm', label: '暖灰' },
  { id: 'cool', label: '冷灰' },
  { id: 'charcoal', label: '深炭' },
];

export const canvasBgIds = CANVAS_BG_PRESETS.map(preset => preset.id);
