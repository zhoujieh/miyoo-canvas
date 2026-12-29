// @ts-check
/** @public */
export {
  categoryForDevice,
  defaultDeviceForCategory,
  deviceCategoryLabels,
  deviceGeometry,
  devicePresets,
  deviceSelectorCategory,
  isCustomDevice,
  isCustomDeviceBoard,
  listedPresetsForCategory,
  resolveBoardDefaults,
  resolveBoardSceneGroup,
  resolveBoardSize,
  resolveEffectiveDefaults,
} from '@miyoo/schema/layout';

export function parseStatusBarColor(/** @type {any} */ value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const short = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (short) {
    const [r, g, b] = short[1].split('').map((/** @type {any} */ c) => parseInt(c + c, 16));
    return { hex: '#' + short[1].split('').map((/** @type {any} */ c) => c + c).join('').toLowerCase(), rgb: [r, g, b] };
  }
  const full = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (!full) return null;
  const hex = full[1].toLowerCase();
  return {
    hex: '#' + hex,
    rgb: [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)],
  };
}

export function contrastTone(/** @type {any} */ rgb) {
  const lin = (/** @type {any} */ c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  const darkContrast = (Math.max(lum, 0.01419) + 0.05) / (Math.min(lum, 0.01419) + 0.05);
  const lightContrast = 1.05 / (lum + 0.05);
  return lightContrast > darkContrast ? 'light' : 'dark';
}
