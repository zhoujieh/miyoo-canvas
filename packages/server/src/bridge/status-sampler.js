// @ts-check
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';

const SCROLL_IDLE_SAMPLE_MS = 140;

/** @param {any} node */
export const isElementNode = node => (typeof Element !== 'undefined' ? node instanceof Element : Boolean(node && node.nodeType === 1));

/**
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 * @param {number} [max]
 */
function cacheSet(map, key, value, max = 64) {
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
function srgbLuminance(r, g, b) {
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
function interpolateStops(stops, t) {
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
function formatRgb(color) {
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
function colorsClose(a, b, maxDiff = 32) {
  if (!a || !b) return false;
  return Math.abs(a[0] - b[0]) <= maxDiff && Math.abs(a[1] - b[1]) <= maxDiff && Math.abs(a[2] - b[2]) <= maxDiff;
}

/**
 * @param {{ explicit?: 'light' | 'dark', taintedHero?: boolean, luminance: number }} sample
 * @param {'light' | 'dark' | null} prevTone
 * @returns {'light' | 'dark'}
 */
function chooseTone(sample, prevTone) {
  if (sample.explicit) return sample.explicit;
  if (sample.taintedHero) return 'light';
  const lum = sample.luminance;
  if (prevTone === 'dark') return lum < 0.18 ? 'light' : 'dark';
  if (prevTone === 'light') return lum > 0.24 ? 'dark' : 'light';
  return lum < 0.2094 ? 'light' : 'dark';
}

/**
 * 采样页面顶部状态栏左右区及底部安全区背景亮度，上报反色 tone（light / dark）
 * 连续滚动期间延后至滚动停顿采样，避免滚动过程中高频触发 getImageData
 * @param {{
 *   binding?: { frameId: string, token: string },
 *   boardTheme?: 'light' | 'dark',
 *   currentSafeArea: { top: number, right: number, bottom: number, left: number },
 *   isPc: boolean,
 *   miyooOverlaySelector: string,
 *   signal: (type: string, detail?: Record<string, unknown>) => void,
 * }} ctx
 * @param {{ scanQuoted: (source: string, start: number) => number, now: () => number }} helpers
 */
export function createStatusSampler(ctx, { scanQuoted, now }) {
  const { miyooOverlaySelector } = ctx;
  /** @type {Map<string, [number, number, number, number]>} */
  const colorCache = new Map();
  /** @type {Map<any, any>} */
  const imageCache = new Map();
  const bgProbes = new Map();
  /** @type {HTMLCanvasElement | undefined} */
  let sampleCanvas;
  /** @type {CanvasRenderingContext2D | null | undefined} */
  let sampleCtx;
  /** @type {HTMLCanvasElement | undefined} */
  let imageSampleCanvas;
  /** @type {CanvasRenderingContext2D | null | undefined} */
  let imageSampleCtx;

  function ensureSampleCtx() {
    if (!sampleCtx) {
      sampleCanvas = document.createElement('canvas');
      sampleCanvas.width = 1;
      sampleCanvas.height = 1;
      sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
    }
    return sampleCtx;
  }

  /**
   * @param {string | null | undefined} raw
   * @returns {[number, number, number, number] | null}
   */
  function parseCssColor(raw) {
    if (!raw || raw === 'transparent' || raw === 'none') return [0, 0, 0, 0];
    const cached = colorCache.get(raw);
    if (cached) return cached;
    const context2d = ensureSampleCtx();
    if (!context2d) return null;
    context2d.clearRect(0, 0, 1, 1);
    context2d.fillStyle = '#000000';
    context2d.fillStyle = raw;
    const before = context2d.fillStyle;
    context2d.fillStyle = '#ffffff';
    context2d.fillStyle = raw;
    if (context2d.fillStyle !== before && raw.toLowerCase() !== '#ffffff' && raw.toLowerCase() !== 'white') return null;
    context2d.fillRect(0, 0, 1, 1);
    const data = context2d.getImageData(0, 0, 1, 1).data;
    /** @type {[number, number, number, number]} */
    const parsed = [data[0], data[1], data[2], data[3] / 255];
    cacheSet(colorCache, raw, parsed, 128);
    return parsed;
  }

  /**
   * @param {string} input
   * @param {string} [sep]
   */
  function splitTopLevel(input, sep = ',') {
    const parts = [];
    let depth = 0, start = 0;
    for (let i = 0; i < input.length; i++) {
      const c = input[i];
      if (c === '"' || c === "'") { i = scanQuoted(input, i) - 1; continue; }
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
   * @returns {Array<{ color: [number, number, number, number], pos: number }> | null}
   */
  function parseGradientStops(tokens, spanPx) {
    const rawParsed = tokens.map(token => {
      const parts = splitTopLevel(token, ' ');
      const color = parseCssColor(parts[0]);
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
      const curPos = parsed[i].pos, prevPos = parsed[lastIdx].pos;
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
   * @param {DOMRect} rect
   * @param {number} x
   * @param {number} y
   */
  function sampleGradient(layer, rect, x, y) {
    const open = layer.indexOf('(');
    const fn = layer.slice(0, open).trim().toLowerCase();
    const parts = splitTopLevel(layer.slice(open + 1, -1), ',');
    if (parts.length < 2) return null;
    if (fn === 'linear-gradient' || fn === 'repeating-linear-gradient') {
      let angle = 180, stopStart = 0;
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
      const vx = Math.sin(rad), vy = -Math.cos(rad);
      const halfSpan = (Math.abs(rect.width * vx) + Math.abs(rect.height * vy)) / 2 || 1;
      const stops = parseGradientStops(parts.slice(stopStart), halfSpan * 2);
      if (!stops) return null;
      const proj = (x - (rect.left + rect.width / 2)) * vx + (y - (rect.top + rect.height / 2)) * vy;
      let t = (proj + halfSpan) / (2 * halfSpan);
      const lastStop = stops[stops.length - 1];
      if (fn.startsWith('repeating-') && lastStop.pos > stops[0].pos) {
        const span = lastStop.pos - stops[0].pos;
        t = ((t - stops[0].pos) % span + span) % span + stops[0].pos;
      }
      return interpolateStops(stops, Math.max(0, Math.min(1, t)));
    }
    if (fn === 'radial-gradient') {
      const stopStart = !parseCssColor(splitTopLevel(parts[0], ' ')[0]) ? 1 : 0;
      const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
      const radius = Math.hypot(rect.width / 2, rect.height / 2) || 1;
      const stops = parseGradientStops(parts.slice(stopStart), radius);
      if (!stops) return null;
      return interpolateStops(stops, Math.max(0, Math.min(1, Math.hypot(x - cx, y - cy) / radius)));
    }
    return null;
  }

  /**
   * @param {any} source
   * @param {any} key
   */
  function getImageGrid(source, key) {
    const cached = imageCache.get(key);
    if (cached) { cacheSet(imageCache, key, cached); return cached; }
    if (!imageSampleCtx) {
      imageSampleCanvas = document.createElement('canvas');
      imageSampleCanvas.width = 48;
      imageSampleCanvas.height = 48;
      imageSampleCtx = imageSampleCanvas.getContext('2d', { willReadFrequently: true });
    }
    try {
      if (!imageSampleCtx) return { status: 'tainted' };
      imageSampleCtx.clearRect(0, 0, 48, 48);
      imageSampleCtx.drawImage(source, 0, 0, 48, 48);
      const data = imageSampleCtx.getImageData(0, 0, 48, 48).data;
      const entry = { status: 'ok', w: 48, h: 48, data, nw: source.naturalWidth || source.videoWidth || source.width, nh: source.naturalHeight || source.videoHeight || source.height };
      cacheSet(imageCache, key, entry);
      return entry;
    } catch {
      const entry = { status: 'tainted' };
      cacheSet(imageCache, key, entry);
      return entry;
    }
  }

  /** @param {any} el @returns {el is HTMLImageElement} */
  const isImageEl = el => typeof HTMLImageElement !== 'undefined' && el instanceof HTMLImageElement;
  /** @param {any} el */
  const isMediaOrCanvasEl = el => isImageEl(el)
    || (typeof HTMLVideoElement !== 'undefined' && el instanceof HTMLVideoElement)
    || (typeof HTMLCanvasElement !== 'undefined' && el instanceof HTMLCanvasElement);

  /**
   * @param {any} grid
   * @param {DOMRect} rect
   * @param {{ x: number, y: number }} pt
   * @param {string} [fit]
   */
  function sampleGridColor(grid, rect, pt, fit = 'fill') {
    const nw = grid.nw || rect.width, nh = grid.nh || rect.height;
    let drawW = rect.width, drawH = rect.height, ox = rect.left, oy = rect.top;
    if (fit === 'cover' || fit === 'contain') {
      const scale = fit === 'cover' ? Math.max(rect.width / nw, rect.height / nh) : Math.min(rect.width / nw, rect.height / nh);
      drawW = nw * scale;
      drawH = nh * scale;
      ox = rect.left + (rect.width - drawW) / 2;
      oy = rect.top + (rect.height - drawH) / 2;
    }
    const u = (pt.x - ox) / (drawW || 1), v = (pt.y - oy) / (drawH || 1);
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    const px = Math.min(grid.w - 1, Math.max(0, Math.floor(u * grid.w)));
    const py = Math.min(grid.h - 1, Math.max(0, Math.floor(v * grid.h)));
    const idx = (py * grid.w + px) * 4;
    return { status: 'ok', color: [grid.data[idx], grid.data[idx + 1], grid.data[idx + 2], grid.data[idx + 3] / 255] };
  }

  /**
   * @param {any} el
   * @param {DOMRect} rect
   * @param {{ x: number, y: number }} pt
   * @param {string} [fit]
   */
  function sampleImageElement(el, rect, pt, fit = 'fill') {
    if (isImageEl(el) && (!el.complete || !el.naturalWidth)) {
      if (!el.dataset.miyooWatchLoad) {
        el.dataset.miyooWatchLoad = '1';
        el.addEventListener('load', () => scheduleStatusSample(), { once: true });
      }
      return { status: 'pending' };
    }
    const grid = getImageGrid(el, isImageEl(el) ? el.currentSrc || el.src : el);
    return grid.status === 'ok' ? sampleGridColor(grid, rect, pt, fit) : grid;
  }

  /**
   * @param {string} rawUrl
   * @param {DOMRect} rect
   * @param {{ x: number, y: number }} pt
   * @param {string} bgSize
   */
  function sampleUrlBackground(rawUrl, rect, pt, bgSize) {
    let abs = '';
    try { abs = new URL(rawUrl, location.href).href; } catch { return null; }
    if (!abs) return null;
    const cached = imageCache.get(abs);
    if (cached?.status === 'tainted') return cached;
    if (cached?.status === 'ok') return sampleGridColor(cached, rect, pt, bgSize);
    if (!bgProbes.has(abs)) {
      const img = new Image();
      try { if (new URL(abs).origin !== location.origin) img.crossOrigin = 'anonymous'; } catch { /* ignore */ }
      img.onload = () => { getImageGrid(img, abs); scheduleStatusSample(); };
      img.onerror = () => { cacheSet(imageCache, abs, { status: 'tainted' }); scheduleStatusSample(); };
      img.src = abs;
      bgProbes.set(abs, img);
    }
    return { status: 'pending' };
  }

  /**
   * @param {Element[]} elements
   * @returns {'light' | 'dark' | null}
   */
  function explicitToneFor(elements) {
    for (const el of elements) {
      if (el.closest?.(miyooOverlaySelector)) continue;
      for (let /** @type {Element | null} */ node = el; node; node = node.parentElement) {
        const attr = node.getAttribute?.('data-miyoo-status-bar-tone');
        if (attr === 'light' || attr === 'dark') return attr;
        const cssTone = getComputedStyle(node).getPropertyValue('--miyoo-status-bar-tone').trim().replace(/^["']|["']$/g, '');
        if (cssTone === 'light' || cssTone === 'dark') return cssTone;
      }
    }
    return null;
  }

  /**
   * @param {number} x
   * @param {number} y
   */
  function samplePoint(x, y) {
    const cx = Math.min(Math.max(1, x), Math.max(1, window.innerWidth - 1));
    const cy = Math.min(Math.max(1, y), Math.max(1, window.innerHeight - 1));
    const hit = document.elementsFromPoint(cx, cy).filter(el => isElementNode(el) && !el.closest?.(miyooOverlaySelector));
    const explicit = explicitToneFor(hit);
    if (explicit) return { explicit, confidence: 'high' };
    let r = 0, g = 0, b = 0, a = 0, taintedHero = false;
    const pt = { x: cx, y: cy };
    /** @param {[number, number, number, number] | null | undefined} color */
    const blendBehind = color => {
      if (!color || color[3] <= 0) return;
      const w = color[3] * (1 - a);
      r += color[0] * w;
      g += color[1] * w;
      b += color[2] * w;
      a += w;
    };
    for (const el of hit) {
      const cs = getComputedStyle(el);
      const elOpacity = Math.max(0, Math.min(1, parseFloat(cs.opacity) || 0));
      if (cs.visibility === 'hidden' || elOpacity === 0) continue;
      const rect = el.getBoundingClientRect();
      if (isMediaOrCanvasEl(el)) {
        const sampled = sampleImageElement(el, rect, pt, cs.objectFit || 'fill');
        if (sampled?.status === 'tainted' && rect.width >= window.innerWidth * 0.8 && rect.height >= 64 && rect.top <= 4) taintedHero = true;
        else if (sampled?.status === 'ok') blendBehind([sampled.color[0], sampled.color[1], sampled.color[2], sampled.color[3] * elOpacity]);
      }
      if (a < 0.98 && cs.backgroundImage && cs.backgroundImage !== 'none') {
        for (const layer of splitTopLevel(cs.backgroundImage, ',')) {
          if (a >= 0.98) break;
          if (/^url\(/i.test(layer)) {
            const match = /^url\(\s*("([^"]*)"|'([^']*)'|([^)]*))\s*\)/i.exec(layer);
            const url = match?.[2] ?? match?.[3] ?? match?.[4];
            if (url) {
              const sampled = sampleUrlBackground(url, rect, pt, cs.backgroundSize);
              if (sampled?.status === 'tainted' && rect.width >= window.innerWidth * 0.8 && rect.height >= 64 && rect.top <= 4) taintedHero = true;
              else if (sampled?.status === 'ok') blendBehind([sampled.color[0], sampled.color[1], sampled.color[2], sampled.color[3] * elOpacity]);
            }
          } else if (/gradient\(/i.test(layer)) {
            const gc = sampleGradient(layer, rect, cx, cy);
            if (gc) blendBehind([gc[0], gc[1], gc[2], gc[3] * elOpacity]);
          }
        }
      }
      if (a < 0.98) {
        const bg = parseCssColor(cs.backgroundColor);
        if (bg && bg[3] > 0) blendBehind([bg[0], bg[1], bg[2], bg[3] * elOpacity]);
      }
      if (a >= 0.98) break;
    }
    if (a < 0.98) blendBehind(ctx.boardTheme === 'dark' ? [28, 32, 38, 1] : [255, 255, 255, 1]);
    return {
      color: [Math.round(r), Math.round(g), Math.round(b)],
      luminance: srgbLuminance(r, g, b),
      taintedHero,
      confidence: taintedHero ? 'low' : 'high',
    };
  }

  /** @type {'light' | 'dark' | null} */
  let prevLeftTone = null;
  /** @type {'light' | 'dark' | null} */
  let prevRightTone = null;
  /** @type {'light' | 'dark' | null} */
  let prevBottomTone = null;

  /**
   * @param {number[]} xs
   * @param {number} y
   * @param {'light' | 'dark' | null} prevTone
   * @returns {{ tone: 'light' | 'dark', color: [number, number, number] | null, confidence: string, explicit?: 'light' | 'dark' }}
   */
  function sampleSlot(xs, y, prevTone) {
    /** @type {'light' | 'dark' | null} */
    let explicit = null;
    let taintedHero = false, sumLum = 0, sumR = 0, sumG = 0, sumB = 0, count = 0;
    for (const x of xs) {
      const s = samplePoint(x, y);
      if (s.explicit) { explicit = s.explicit; break; }
      if (s.taintedHero) taintedHero = true;
      if (s.color && typeof s.luminance === 'number') {
        sumR += s.color[0]; sumG += s.color[1]; sumB += s.color[2]; sumLum += s.luminance; count += 1;
      }
    }
    if (explicit) return { explicit, tone: explicit, confidence: 'high', color: null };
    /** @type {{ luminance: number, color: [number, number, number] | null, taintedHero: boolean }} */
    const avg = count ? {
      luminance: sumLum / count,
      color: [Math.round(sumR / count), Math.round(sumG / count), Math.round(sumB / count)],
      taintedHero,
    } : { luminance: ctx.boardTheme === 'dark' ? 0.014 : 1, color: null, taintedHero };
    return { tone: chooseTone(avg, prevTone), color: avg.color, confidence: taintedHero ? 'low' : 'high' };
  }

  let lastSampleTime = 0;
  /** @type {any} */
  let sampleTimer = 0;
  /** @type {any} */
  let scrollIdleTimer = 0;
  let sampleRaf = 0;
  let publishedAppearance = '';

  function runStatusSample() {
    sampleTimer = 0;
    sampleRaf = 0;
    if (!ctx.binding || document.hidden || ctx.isPc || scrollIdleTimer || typeof document.elementsFromPoint !== 'function') return;
    lastSampleTime = now();
    const w = window.innerWidth, h = window.innerHeight;
    if (!w || !h) return;
    const topY = ctx.currentSafeArea.top > 0
      ? Math.max(4, Math.min(ctx.currentSafeArea.top - 4, ctx.currentSafeArea.top * 0.5, h - 2))
      : 2;
    const leftRes = sampleSlot([w * 0.10, w * 0.16, w * 0.22], topY, prevLeftTone);
    const rightRes = sampleSlot([w * 0.78, w * 0.84, w * 0.90], topY, prevRightTone);
    const bottomY = ctx.currentSafeArea.bottom > 0
      ? Math.max(2, h - Math.max(4, ctx.currentSafeArea.bottom * 0.4))
      : Math.max(2, h - 2);
    const bottomRes = sampleSlot([w * 0.35, w * 0.50, w * 0.65], bottomY, prevBottomTone);
    prevLeftTone = leftRes.tone;
    prevRightTone = rightRes.tone;
    prevBottomTone = bottomRes.tone;
    const topBg = leftRes.confidence === 'high' && rightRes.confidence === 'high' && leftRes.color && rightRes.color && colorsClose(leftRes.color, rightRes.color)
      ? formatRgb([
        (leftRes.color[0] + rightRes.color[0]) / 2,
        (leftRes.color[1] + rightRes.color[1]) / 2,
        (leftRes.color[2] + rightRes.color[2]) / 2,
      ])
      : null;
    const bottomBg = bottomRes.confidence === 'high' && bottomRes.color ? formatRgb(bottomRes.color) : null;
    const appearance = {
      leftTone: leftRes.tone,
      rightTone: rightRes.tone,
      bottomTone: bottomRes.tone,
      confidence: leftRes.confidence === 'low' || rightRes.confidence === 'low' ? 'low' : 'high',
      ...(topBg && { topBg }),
      ...(bottomBg && { bottomBg }),
    };
    const sig = JSON.stringify(appearance);
    if (sig !== publishedAppearance) {
      publishedAppearance = sig;
      ctx.signal(BRIDGE_PAGE_TYPES.STATUS_BAR_APPEARANCE, { appearance });
    }
  }

  function scheduleStatusSample() {
    if (!ctx.binding || document.hidden || ctx.isPc || scrollIdleTimer || sampleRaf || sampleTimer) return;
    if (typeof document.elementsFromPoint !== 'function' || typeof requestAnimationFrame !== 'function') return;
    const waitMs = Math.max(0, 125 - (now() - lastSampleTime));
    if (waitMs > 0 && typeof setTimeout === 'function') {
      sampleTimer = setTimeout(() => {
        sampleTimer = 0;
        if (!document.hidden && !scrollIdleTimer && !sampleRaf) sampleRaf = requestAnimationFrame(runStatusSample);
      }, waitMs);
    } else {
      sampleRaf = requestAnimationFrame(runStatusSample);
    }
  }

  function notifyScrollActivity() {
    if (!ctx.binding || document?.hidden || ctx.isPc || typeof setTimeout !== 'function') return;
    if (sampleRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(sampleRaf);
      sampleRaf = 0;
    }
    if (sampleTimer && typeof clearTimeout === 'function') {
      clearTimeout(sampleTimer);
      sampleTimer = 0;
    }
    if (scrollIdleTimer && typeof clearTimeout === 'function') clearTimeout(scrollIdleTimer);
    scrollIdleTimer = setTimeout(() => {
      scrollIdleTimer = 0;
      scheduleStatusSample();
    }, SCROLL_IDLE_SAMPLE_MS);
  }

  if (typeof window !== 'undefined') {
    window?.addEventListener?.('scroll', notifyScrollActivity, { capture: true, passive: true });
  }
  if (typeof document !== 'undefined') {
    document?.addEventListener?.('visibilitychange', () => {
      if (!document.hidden) scheduleStatusSample();
    });
  }

  return { scheduleStatusSample, notifyScrollActivity };
}
