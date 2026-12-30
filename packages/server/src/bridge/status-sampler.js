// @ts-check
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import {
  cacheSet,
  chooseTone,
  colorsClose,
  formatRgb,
  sampleGradient,
  sampleGridColor,
  splitTopLevel,
  srgbLuminance,
} from './status-color-math.js';

const SCROLL_IDLE_SAMPLE_MS = 140;

/** @param {any} node */
export const isElementNode = node => (typeof Element !== 'undefined' ? node instanceof Element : Boolean(node && node.nodeType === 1));

/** @param {any} el @returns {el is HTMLImageElement} */
const isImageEl = el => typeof HTMLImageElement !== 'undefined' && el instanceof HTMLImageElement;
/** @param {any} el */
const isMediaOrCanvasEl = el => isImageEl(el)
  || (typeof HTMLVideoElement !== 'undefined' && el instanceof HTMLVideoElement)
  || (typeof HTMLCanvasElement !== 'undefined' && el instanceof HTMLCanvasElement);

/**
 * @param {Element[]} elements
 * @param {string} miyooOverlaySelector
 * @returns {'light' | 'dark' | null}
 */
function explicitToneFor(elements, miyooOverlaySelector) {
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
 * @param {{
 *   onAsyncReady: () => void,
 * }} deps
 */
function createDomColorSampler({ onAsyncReady }) {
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

  /**
   * @param {string | null | undefined} raw
   * @returns {[number, number, number, number] | null}
   */
  function parseCssColor(raw) {
    if (!raw || raw === 'transparent' || raw === 'none') return [0, 0, 0, 0];
    const cached = colorCache.get(raw);
    if (cached) return cached;
    if (sampleCtx === undefined) {
      sampleCanvas = document.createElement('canvas');
      sampleCanvas.width = 1;
      sampleCanvas.height = 1;
      sampleCtx = sampleCanvas.getContext?.('2d', { willReadFrequently: true }) ?? null;
    }
    if (!sampleCtx) return null;
    sampleCtx.clearRect(0, 0, 1, 1);
    sampleCtx.fillStyle = '#000000';
    sampleCtx.fillStyle = raw;
    const before = sampleCtx.fillStyle;
    sampleCtx.fillStyle = '#ffffff';
    sampleCtx.fillStyle = raw;
    if (sampleCtx.fillStyle !== before && raw.toLowerCase() !== '#ffffff' && raw.toLowerCase() !== 'white') return null;
    sampleCtx.fillRect(0, 0, 1, 1);
    const data = sampleCtx.getImageData(0, 0, 1, 1).data;
    /** @type {[number, number, number, number]} */
    const parsed = [data[0], data[1], data[2], data[3] / 255];
    cacheSet(colorCache, raw, parsed, 128);
    return parsed;
  }

  /**
   * @param {any} source
   * @param {any} key
   */
  function getImageGrid(source, key) {
    const cached = imageCache.get(key);
    if (cached) { cacheSet(imageCache, key, cached); return cached; }
    if (imageSampleCtx === undefined) {
      imageSampleCanvas = document.createElement('canvas');
      imageSampleCanvas.width = 48;
      imageSampleCanvas.height = 48;
      imageSampleCtx = imageSampleCanvas.getContext?.('2d', { willReadFrequently: true }) ?? null;
    }
    try {
      if (!imageSampleCtx) return { status: 'tainted' };
      imageSampleCtx.clearRect(0, 0, 48, 48);
      imageSampleCtx.drawImage(source, 0, 0, 48, 48);
      const data = imageSampleCtx.getImageData(0, 0, 48, 48).data;
      const entry = {
        status: 'ok',
        w: 48,
        h: 48,
        data,
        nw: source.naturalWidth || source.videoWidth || source.width,
        nh: source.naturalHeight || source.videoHeight || source.height,
      };
      cacheSet(imageCache, key, entry);
      return entry;
    } catch {
      const entry = { status: 'tainted' };
      cacheSet(imageCache, key, entry);
      return entry;
    }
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
        el.addEventListener('load', () => onAsyncReady(), { once: true });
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
      try { if (new URL(abs).origin !== location.origin) img.crossOrigin = 'anonymous'; } catch { /* 忽略跨源构造 */ }
      img.onload = () => { getImageGrid(img, abs); onAsyncReady(); };
      img.onerror = () => { cacheSet(imageCache, abs, { status: 'tainted' }); onAsyncReady(); };
      img.src = abs;
      bgProbes.set(abs, img);
    }
    return { status: 'pending' };
  }

  return { parseCssColor, sampleImageElement, sampleUrlBackground };
}

/**
 * @param {{
 *   ctx: { boardTheme?: 'light' | 'dark', miyooOverlaySelector: string },
 *   sampler: ReturnType<typeof createDomColorSampler>,
 *   scanQuoted: (source: string, start: number) => number,
 * }} deps
 * @param {number} x
 * @param {number} y
 */
function sampleViewportPoint({ ctx, sampler, scanQuoted }, x, y) {
  const cx = Math.min(Math.max(1, x), Math.max(1, window.innerWidth - 1));
  const cy = Math.min(Math.max(1, y), Math.max(1, window.innerHeight - 1));
  const hit = document.elementsFromPoint(cx, cy).filter(el => isElementNode(el) && !el.closest?.(ctx.miyooOverlaySelector));
  const explicit = explicitToneFor(hit, ctx.miyooOverlaySelector);
  if (explicit) return { explicit, confidence: 'high' };
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  let taintedHero = false;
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
  /** @param {DOMRect} rect */
  const isTaintedHeroRect = rect => rect.width >= window.innerWidth * 0.8 && rect.height >= 64 && rect.top <= 4;

  for (const el of hit) {
    const cs = getComputedStyle(el);
    const elOpacity = Math.max(0, Math.min(1, parseFloat(cs.opacity) || 0));
    if (cs.visibility === 'hidden' || elOpacity === 0) continue;
    const rect = el.getBoundingClientRect();
    if (isMediaOrCanvasEl(el)) {
      const sampled = sampler.sampleImageElement(el, rect, pt, cs.objectFit || 'fill');
      if (sampled?.status === 'tainted' && isTaintedHeroRect(rect)) taintedHero = true;
      else if (sampled?.status === 'ok') blendBehind([sampled.color[0], sampled.color[1], sampled.color[2], sampled.color[3] * elOpacity]);
    }
    if (a < 0.98 && cs.backgroundImage && cs.backgroundImage !== 'none') {
      for (const layer of splitTopLevel(cs.backgroundImage, ',', scanQuoted)) {
        if (a >= 0.98) break;
        if (/^url\(/i.test(layer)) {
          const match = /^url\(\s*("([^"]*)"|'([^']*)'|([^)]*))\s*\)/i.exec(layer);
          const url = match?.[2] ?? match?.[3] ?? match?.[4];
          if (url) {
            const sampled = sampler.sampleUrlBackground(url, rect, pt, cs.backgroundSize);
            if (sampled?.status === 'tainted' && isTaintedHeroRect(rect)) taintedHero = true;
            else if (sampled?.status === 'ok') blendBehind([sampled.color[0], sampled.color[1], sampled.color[2], sampled.color[3] * elOpacity]);
          }
        } else if (/gradient\(/i.test(layer)) {
          const gc = sampleGradient(layer, rect, pt, { parseColor: sampler.parseCssColor, scanQuoted });
          if (gc) blendBehind([gc[0], gc[1], gc[2], gc[3] * elOpacity]);
        }
      }
    }
    if (a < 0.98) {
      const bg = sampler.parseCssColor(cs.backgroundColor);
      if (bg && bg[3] > 0) blendBehind([bg[0], bg[1], bg[2], bg[3] * elOpacity]);
    }
    if (a >= 0.98) break;
  }
  if (a < 0.98) blendBehind(ctx.boardTheme === 'dark' ? [28, 32, 38, 1] : [255, 255, 255, 1]);
  return {
    color: /** @type {[number, number, number]} */ ([Math.round(r), Math.round(g), Math.round(b)]),
    luminance: srgbLuminance(r, g, b),
    taintedHero,
    confidence: taintedHero ? 'low' : 'high',
  };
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
  const sampler = createDomColorSampler({ onAsyncReady: () => scheduleStatusSample() });
  /** @type {'light' | 'dark' | null} */ let prevLeftTone = null;
  /** @type {'light' | 'dark' | null} */ let prevRightTone = null;
  /** @type {'light' | 'dark' | null} */ let prevBottomTone = null;
  let lastSampleTime = 0;
  /** @type {any} */ let sampleTimer = 0;
  /** @type {any} */ let scrollIdleTimer = 0;
  let sampleRaf = 0;
  let publishedAppearance = '';

  /**
   * @param {number[]} xs
   * @param {number} y
   * @param {'light' | 'dark' | null} prevTone
   */
  function sampleSlot(xs, y, prevTone) {
    /** @type {'light' | 'dark' | null} */ let explicit = null;
    let taintedHero = false;
    let sumLum = 0;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let count = 0;
    for (const x of xs) {
      const s = sampleViewportPoint({ ctx, sampler, scanQuoted }, x, y);
      if (s.explicit) { explicit = s.explicit; break; }
      if (s.taintedHero) taintedHero = true;
      if (s.color && typeof s.luminance === 'number') {
        sumR += s.color[0];
        sumG += s.color[1];
        sumB += s.color[2];
        sumLum += s.luminance;
        count += 1;
      }
    }
    if (explicit) return { explicit, tone: explicit, confidence: 'high', color: null };
    /** @type {{ luminance: number, color: [number, number, number] | null, taintedHero: boolean }} */
    const avg = count
      ? {
          luminance: sumLum / count,
          color: [Math.round(sumR / count), Math.round(sumG / count), Math.round(sumB / count)],
          taintedHero,
        }
      : { luminance: ctx.boardTheme === 'dark' ? 0.014 : 1, color: null, taintedHero };
    return { tone: chooseTone(avg, prevTone), color: avg.color, confidence: taintedHero ? 'low' : 'high' };
  }

  function runStatusSample() {
    sampleTimer = 0;
    sampleRaf = 0;
    if (!ctx.binding || document.hidden || ctx.isPc || scrollIdleTimer || typeof document.elementsFromPoint !== 'function') return;
    lastSampleTime = now();
    const w = window.innerWidth;
    const h = window.innerHeight;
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
    if (sampleRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(sampleRaf); sampleRaf = 0; }
    if (sampleTimer && typeof clearTimeout === 'function') { clearTimeout(sampleTimer); sampleTimer = 0; }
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
