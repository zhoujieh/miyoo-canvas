// @ts-check

/**
 * @param {string} source
 * @param {number} start
 * @returns {number}
 */
function defaultScanQuoted(source, start) {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === '\\') index += 2;
    else if (source[index] === quote) return index + 1;
    else index += 1;
  }
  return source.length;
}

/**
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 * @param {number} [max]
 */
export function cacheSet(map, key, value, max = 64) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
}

/**
 * @param {number} r
 * @param {number} g
 * @param {number} b
 */
export function srgbLuminance(r, g, b) {
  /** @param {number} c */
  const lin = c => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/**
 * @param {Array<{ color: [number, number, number, number], pos: number }>} stops
 * @param {number} t
 * @returns {[number, number, number, number] | null}
 */
export function interpolateStops(stops, t) {
  if (!stops.length) return null;
  if (t <= stops[0].pos) return stops[0].color;
  const lastStop = stops[stops.length - 1];
  if (t >= lastStop.pos) return lastStop.color;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t >= a.pos && t <= b.pos) {
      const span = b.pos - a.pos || 1;
      const k = (t - a.pos) / span;
      return [
        a.color[0] + (b.color[0] - a.color[0]) * k,
        a.color[1] + (b.color[1] - a.color[1]) * k,
        a.color[2] + (b.color[2] - a.color[2]) * k,
        a.color[3] + (b.color[3] - a.color[3]) * k,
      ];
    }
  }
  return stops[0].color;
}

/** @param {number[] | null | undefined} color */
export function formatRgb(color) {
  if (!Array.isArray(color) || color.length < 3) return null;
  /** @param {number} v */
  const clamp = v => Math.max(0, Math.min(255, Math.round(v)));
  return `rgb(${clamp(color[0])}, ${clamp(color[1])}, ${clamp(color[2])})`;
}

/**
 * @param {[number, number, number] | null} a
 * @param {[number, number, number] | null} b
 * @param {number} [maxDiff]
 */
export function colorsClose(a, b, maxDiff = 32) {
  if (!a || !b) return false;
  return Math.abs(a[0] - b[0]) <= maxDiff && Math.abs(a[1] - b[1]) <= maxDiff && Math.abs(a[2] - b[2]) <= maxDiff;
}

/**
 * @param {{ explicit?: 'light' | 'dark', taintedHero?: boolean, luminance: number }} sample
 * @param {'light' | 'dark' | null} prevTone
 * @returns {'light' | 'dark'}
 */
export function chooseTone(sample, prevTone) {
  if (sample.explicit) return sample.explicit;
  if (sample.taintedHero) return 'light';
  const lum = sample.luminance;
  if (prevTone === 'dark') return lum < 0.18 ? 'light' : 'dark';
  if (prevTone === 'light') return lum > 0.24 ? 'dark' : 'light';
  return lum < 0.2094 ? 'light' : 'dark';
}

/**
 * @param {string} input
 * @param {string} [sep]
 * @param {(source: string, start: number) => number} [scanQuoted]
 */
export function splitTopLevel(input, sep = ',', scanQuoted = defaultScanQuoted) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === '"' || c === "'") {
      i = scanQuoted(input, i) - 1;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === sep && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts.filter(Boolean);
}

/**
 * @param {string[]} tokens
 * @param {number} spanPx
 * @param {(raw: string | null | undefined) => [number, number, number, number] | null} parseColor
 * @param {(source: string, start: number) => number} [scanQuoted]
 * @returns {Array<{ color: [number, number, number, number], pos: number }> | null}
 */
export function parseGradientStops(tokens, spanPx, parseColor, scanQuoted = defaultScanQuoted) {
  const rawParsed = tokens.map(token => {
    const parts = splitTopLevel(token, ' ', scanQuoted);
    const color = parseColor(parts[0]);
    if (!color) return null;
    const posToken = parts[1];
    /** @type {number | null} */
    let pos = null;
    if (posToken?.endsWith('%')) pos = parseFloat(posToken) / 100;
    else if (posToken?.endsWith('px') && spanPx > 0) pos = parseFloat(posToken) / spanPx;
    return { color, pos };
  }).filter((/** @type {any} */ item) => Boolean(item));
  const parsed = /** @type {Array<{ color: [number, number, number, number], pos: number | null }>} */ (rawParsed);
  if (!parsed.length) return null;
  if (parsed[0].pos === null) parsed[0].pos = 0;
  const lastItem = parsed[parsed.length - 1];
  if (lastItem.pos === null) lastItem.pos = 1;
  let lastIdx = 0;
  for (let i = 1; i < parsed.length; i++) {
    const curPos = parsed[i].pos;
    const prevPos = parsed[lastIdx].pos;
    if (curPos !== null && prevPos !== null) {
      const count = i - lastIdx;
      if (count > 1) {
        const step = (curPos - prevPos) / count;
        for (let j = lastIdx + 1; j < i; j++) parsed[j].pos = prevPos + step * (j - lastIdx);
      }
      lastIdx = i;
    }
  }
  return /** @type {Array<{ color: [number, number, number, number], pos: number }>} */ (parsed);
}

/**
 * @param {string} layer
 * @param {{ left: number, top: number, width: number, height: number }} rect
 * @param {{ x: number, y: number }} pt
 * @param {{
 *   parseColor: (raw: string | null | undefined) => [number, number, number, number] | null,
 *   scanQuoted?: (source: string, start: number) => number,
 * }} helpers
 */
export function sampleGradient(layer, rect, pt, { parseColor, scanQuoted = defaultScanQuoted }) {
  const open = layer.indexOf('(');
  if (open < 0) return null;
  const fn = layer.slice(0, open).trim().toLowerCase();
  const parts = splitTopLevel(layer.slice(open + 1, -1), ',', scanQuoted);
  if (parts.length < 2) return null;
  if (fn === 'linear-gradient' || fn === 'repeating-linear-gradient') {
    let angle = 180;
    let stopStart = 0;
    const first = parts[0].toLowerCase();
    if (first.startsWith('to ')) {
      stopStart = 1;
      const dirs = first.slice(3).trim().split(/\s+/);
      const dx = dirs.includes('right') ? 1 : (dirs.includes('left') ? -1 : 0);
      const dy = dirs.includes('bottom') ? 1 : (dirs.includes('top') ? -1 : 0);
      angle = Math.atan2(dx, -dy) * 180 / Math.PI;
    } else if (/^-?[\d.]+(?:deg|rad|turn|grad)$/.test(first)) {
      stopStart = 1;
      if (first.endsWith('deg')) angle = parseFloat(first);
      else if (first.endsWith('turn')) angle = parseFloat(first) * 360;
      else if (first.endsWith('rad')) angle = parseFloat(first) * 180 / Math.PI;
      else if (first.endsWith('grad')) angle = parseFloat(first) * 0.9;
    }
    const rad = angle * Math.PI / 180;
    const vx = Math.sin(rad);
    const vy = -Math.cos(rad);
    const halfSpan = (Math.abs(rect.width * vx) + Math.abs(rect.height * vy)) / 2 || 1;
    const stops = parseGradientStops(parts.slice(stopStart), halfSpan * 2, parseColor, scanQuoted);
    if (!stops) return null;
    const proj = (pt.x - (rect.left + rect.width / 2)) * vx + (pt.y - (rect.top + rect.height / 2)) * vy;
    let t = (proj + halfSpan) / (2 * halfSpan);
    const lastStop = stops[stops.length - 1];
    if (fn.startsWith('repeating-') && lastStop.pos > stops[0].pos) {
      const span = lastStop.pos - stops[0].pos;
      t = ((t - stops[0].pos) % span + span) % span + stops[0].pos;
    }
    return interpolateStops(stops, Math.max(0, Math.min(1, t)));
  }
  if (fn === 'radial-gradient') {
    const stopStart = !parseColor(splitTopLevel(parts[0], ' ', scanQuoted)[0]) ? 1 : 0;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const radius = Math.hypot(rect.width / 2, rect.height / 2) || 1;
    const stops = parseGradientStops(parts.slice(stopStart), radius, parseColor, scanQuoted);
    if (!stops) return null;
    return interpolateStops(stops, Math.max(0, Math.min(1, Math.hypot(pt.x - cx, pt.y - cy) / radius)));
  }
  return null;
}

/**
 * @param {any} grid
 * @param {{ left: number, top: number, width: number, height: number }} rect
 * @param {{ x: number, y: number }} pt
 * @param {string} [fit]
 */
export function sampleGridColor(grid, rect, pt, fit = 'fill') {
  const nw = grid.nw || rect.width;
  const nh = grid.nh || rect.height;
  let drawW = rect.width;
  let drawH = rect.height;
  let ox = rect.left;
  let oy = rect.top;
  if (fit === 'cover' || fit === 'contain') {
    const scale = fit === 'cover'
      ? Math.max(rect.width / nw, rect.height / nh)
      : Math.min(rect.width / nw, rect.height / nh);
    drawW = nw * scale;
    drawH = nh * scale;
    ox = rect.left + (rect.width - drawW) / 2;
    oy = rect.top + (rect.height - drawH) / 2;
  }
  const u = (pt.x - ox) / (drawW || 1);
  const v = (pt.y - oy) / (drawH || 1);
  if (u < 0 || u > 1 || v < 0 || v > 1) return null;
  const px = Math.min(grid.w - 1, Math.max(0, Math.floor(u * grid.w)));
  const py = Math.min(grid.h - 1, Math.max(0, Math.floor(v * grid.h)));
  const idx = (py * grid.w + px) * 4;
  return { status: 'ok', color: [grid.data[idx], grid.data[idx + 1], grid.data[idx + 2], grid.data[idx + 3] / 255] };
}
