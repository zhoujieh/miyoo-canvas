// @ts-check
// 颜色解析、Alpha 合成与 WCAG 2.x 相对亮度计算（浏览器与纯 Node 通用）。

/** @type {Record<string, [number, number, number, number]>} */
const namedColors = {
  white: [255, 255, 255, 1],
  black: [0, 0, 0, 1],
  transparent: [0, 0, 0, 0],
};

/** @param {string | null | undefined} raw */
function parseAlpha(raw) {
  if (raw == null) return 1;
  const text = raw.trim();
  if (text.endsWith('%')) return Math.min(1, Math.max(0, parseFloat(text) / 100));
  return Math.min(1, Math.max(0, parseFloat(text)));
}

/**
 * 解析常见 CSS 颜色字面量（#RGB / #RGBA / #RRGGBB / #RRGGBBAA / rgb() / rgba() / 关键字）。
 * @param {string} value
 * @returns {[number, number, number, number] | null}
 */
export function parseCssColor(value) {
  if (!value || typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (namedColors[text]) return /** @type {[number, number, number, number]} */ ([...namedColors[text]]);
  const hex = /^#([\da-f]+)$/.exec(text);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 3 || digits.length === 4) {
      const [r, g, b, a = 255] = [...digits].map(ch => parseInt(ch + ch, 16));
      return [r, g, b, (digits.length === 4 ? a : 255) / 255];
    }
    if (digits.length === 6 || digits.length === 8) {
      const r = parseInt(digits.slice(0, 2), 16);
      const g = parseInt(digits.slice(2, 4), 16);
      const b = parseInt(digits.slice(4, 6), 16);
      const a = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, a];
    }
    return null;
  }
  const rgb = /^rgba?\((.+)\)$/.exec(text);
  if (!rgb) return null;
  const body = rgb[1].trim();
  const parts = body.includes(',')
    ? body.split(',').map(part => part.trim())
    : body.replace(/\s*\/\s*/, ' / ').split(/\s+/);
  if (parts.length < 3) return null;
  /** @param {string} part */
  const channel = part => part.endsWith('%') ? Math.round(parseFloat(part) * 2.55) : parseFloat(part);
  const r = channel(parts[0]);
  const g = channel(parts[1]);
  const b = channel(parts[2]);
  if (![r, g, b].every(Number.isFinite)) return null;
  const alphaToken = parts[3] === '/' ? parts[4] : parts[3];
  const a = parseAlpha(alphaToken);
  if (!Number.isFinite(a)) return null;
  return [Math.min(255, Math.max(0, r)), Math.min(255, Math.max(0, g)), Math.min(255, Math.max(0, b)), a];
}

/**
 * 将前景色按 alpha 合成到不透明背景色上。
 * @param {[number, number, number, number]} fg
 * @param {[number, number, number, number?]} bg
 * @returns {[number, number, number, number]}
 */
export function compositeOver(fg, bg) {
  const alpha = fg[3] ?? 1;
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
    1,
  ];
}

/** @param {[number, number, number, number?]} rgb */
export function relativeLuminance([r, g, b]) {
  const linear = [r, g, b].map(channel => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

/** @param {[number, number, number, number?]} colorA @param {[number, number, number, number?]} colorB */
export function contrastRatio(colorA, colorB) {
  const la = relativeLuminance(colorA);
  const lb = relativeLuminance(colorB);
  const bright = Math.max(la, lb);
  const dark = Math.min(la, lb);
  return (bright + 0.05) / (dark + 0.05);
}

const panelBaseByTheme = {
  light: compositeOver([250, 250, 251, 0.88], [242, 242, 244, 1]),
  dark: compositeOver([26, 26, 29, 0.88], [14, 14, 16, 1]),
};
const controlBaseByTheme = {
  light: compositeOver([120, 120, 128, 0.16], panelBaseByTheme.light),
  dark: compositeOver([120, 120, 128, 0.28], panelBaseByTheme.dark),
};

/**
 * 判断色块相对当前主题面板有效底色的亮度比是否低于阈值（默认 1.5:1）。
 * @param {string} color
 * @param {'light' | 'dark'} mode
 * @param {number} threshold
 * @param {{ backdrop?: 'panel' | 'control' }} options
 */
export function isLowContrastSwatch(color, mode = 'light', threshold = 1.5, { backdrop = 'panel' } = {}) {
  const parsed = parseCssColor(color);
  if (!parsed) return false;
  const bases = backdrop === 'control' ? controlBaseByTheme : panelBaseByTheme;
  const base = bases[mode] ?? bases.light;
  const composited = compositeOver(parsed, base);
  return contrastRatio(composited, base) < threshold;
}
