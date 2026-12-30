// @ts-check
import { useEffect, useRef, useState } from 'react';
import { useIsomorphicLayoutEffect } from './companion-composer-motion';

export const CAPSULE_SINGLE_LINE_HEIGHT = 20;
export const CAPSULE_MAX_HEIGHT = 140;
export const CAPSULE_COLLAPSE_HYSTERESIS_RATIO = 0.78;
export const CAPSULE_COLLAPSE_HYSTERESIS_PX = 44;

const COMPOSER_HEIGHT_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const COMPOSER_TEXTAREA_HEIGHT_DURATION_MS = 150;
let cachedMeasureCanvasCtx = /** @type {any} */ (null);

function isComposerReducedMotion(reduced = false) {
  return Boolean(
    reduced
    || (typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches),
  );
}

/**
 * 估算纯文本在给定字号下的单行渲染像素宽度（供首帧同步多行初始化与无 Canvas 的 SSR / 单测滞回判定使用）。
 */
export function estimateComposerTextWidthPx(/** @type {any} */ text, fontSizePx = 14) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return 0;
  const size = Number.isFinite(fontSizePx) && fontSizePx > 0 ? fontSizePx : 14;
  let width = 0;
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === ' ' || ch === '\t') {
      width += size * 0.3;
    } else if (code > 0x2e7f) {
      width += size * 1.0;
    } else if ('ilI1.,:;\'|!'.includes(ch)) {
      width += size * 0.34;
    } else if (/[A-ZWM@#%&]/.test(ch)) {
      width += size * 0.64;
    } else {
      width += size * 0.56;
    }
  }
  return Math.round(width * 10) / 10;
}

export const estimateCapsuleTextWidthPx = estimateComposerTextWidthPx;

export function measureTextareaTextWidthPx(/** @type {any} */ el, /** @type {any} */ text) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return 0;
  let fontSizePx = 14;
  try {
    if (typeof window !== 'undefined' && el && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      const parsed = parseFloat(style.fontSize);
      if (Number.isFinite(parsed) && parsed > 0) fontSizePx = parsed;
      if (typeof document !== 'undefined') {
        if (!cachedMeasureCanvasCtx) {
          cachedMeasureCanvasCtx = document.createElement('canvas')?.getContext?.('2d') ?? null;
        }
        if (cachedMeasureCanvasCtx) {
          cachedMeasureCanvasCtx.font = style.font || `${style.fontWeight || '400'} ${fontSizePx}px ${style.fontFamily || 'sans-serif'}`;
          const measured = cachedMeasureCanvasCtx.measureText(raw).width;
          if (Number.isFinite(measured) && measured > 0) return measured;
        }
      }
    }
  } catch {
    // 非浏览器/测试环境回退至字符宽度估算
  }
  return estimateComposerTextWidthPx(raw, fontSizePx);
}

/**
 * 首帧同步判定输入框是否应直接以多行布局（操作栏独占底行）挂载：
 * 不仅识别显式换行符 `\n`，同时对无 `\n` 但超出单行可用宽度的长文本首帧立即切入多行态，杜绝首帧挤压或 `+` 错位。
 */
export function shouldInitialComposerMultiline(/** @type {any} */ text, singleLineBudgetPx = 220) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return false;
  if (raw.includes('\n')) return true;
  const budget = Number.isFinite(singleLineBudgetPx) && singleLineBudgetPx > 40 ? singleLineBudgetPx : 220;
  return estimateComposerTextWidthPx(raw, 14) > budget;
}

/**
 * 读取输入框当前字阶下的真实单行像素高度（含行高、上下内边距与上下边框）。
 * 无样式或 SSR 测试环境下回退至 `fallback`（默认 `CAPSULE_SINGLE_LINE_HEIGHT = 20`）。
 */
export function resolveEffectiveSingleLineHeight(/** @type {any} */ el, fallback = CAPSULE_SINGLE_LINE_HEIGHT) {
  const safeFallback = Number.isFinite(fallback) && fallback > 0 ? fallback : CAPSULE_SINGLE_LINE_HEIGHT;
  try {
    const readStyle = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle
      : (typeof getComputedStyle === 'function' ? getComputedStyle : null);
    if (el && readStyle) {
      const style = readStyle(el);
      if (style) {
        const parsedFont = parseFloat(style.fontSize);
        const fontSize = Number.isFinite(parsedFont) && parsedFont > 0 ? parsedFont : 0;
        const rawLine = style.lineHeight;
        const parsedLine = rawLine && rawLine !== 'normal' ? parseFloat(rawLine) : NaN;
        const lineHeight = Number.isFinite(parsedLine) && parsedLine > 0
          ? parsedLine
          : (fontSize > 0 ? fontSize * 1.5 : 0);
        if (lineHeight > 0) {
          const padTop = parseFloat(style.paddingTop) || 0;
          const padBottom = parseFloat(style.paddingBottom) || 0;
          const borderTop = parseFloat(style.borderTopWidth) || 0;
          const borderBottom = parseFloat(style.borderBottomWidth) || 0;
          const total = Math.round(lineHeight + padTop + padBottom + borderTop + borderBottom);
          if (Number.isFinite(total) && total > 0) return total;
        }
      }
    }
  } catch {
    // 非浏览器/无样式测试环境回退至 fallback
  }
  return safeFallback;
}

/**
 * 统一测量输入框 textarea 高度：
 * - 先按真实计算行高解析 `effectiveSingle`，保证空文本与单行有字 0px 跳变；
 * - 空文本 `!text` 时直接锁定 `effectiveSingle`，绝不读取 `scrollHeight`（防止展开首帧误撑高）；
 * - 非空单行且 `scrollH <= effectiveSingle + 2`（吸收亚像素偏差）时严格锁定 `effectiveSingle`；
 * - 多行文本在 `[effectiveSingle, maxHeight]` 间自然撑高。
 */
export function measureComposerTextareaHeight(
  /** @type {any} */ el,
  /** @type {any} */ text,
  /** @type {any} */ { singleLineHeight = CAPSULE_SINGLE_LINE_HEIGHT, maxHeight = CAPSULE_MAX_HEIGHT } = {},
) {
  if (!el) return { height: singleLineHeight, multiline: false };
  const effectiveSingle = resolveEffectiveSingleLineHeight(el, singleLineHeight);
  const raw = typeof text === 'string' ? text : '';
  if (!raw) {
    const emptyStyleHeight = `${effectiveSingle}px`;
    if (el.style.height !== emptyStyleHeight) el.style.height = emptyStyleHeight;
    if (el.style.overflowY !== 'hidden') el.style.overflowY = 'hidden';
    return { height: effectiveSingle, multiline: false };
  }
  const prevScrollTop = el.scrollTop ?? 0;
  el.style.height = '0px';
  const scrollH = el.scrollHeight;
  const hasNewline = raw.includes('\n');
  const nextHeight = !hasNewline && scrollH <= effectiveSingle + 2
    ? effectiveSingle
    : Math.max(effectiveSingle, Math.min(maxHeight, scrollH));
  const nextStyleHeight = `${nextHeight}px`;
  if (el.style.height !== nextStyleHeight) el.style.height = nextStyleHeight;
  const nextOverflowY = scrollH > maxHeight ? 'auto' : 'hidden';
  if (el.style.overflowY !== nextOverflowY) el.style.overflowY = nextOverflowY;
  if (prevScrollTop !== el.scrollTop) el.scrollTop = prevScrollTop;
  const multiline = Boolean(hasNewline || scrollH > effectiveSingle + 6);
  return { height: nextHeight, multiline };
}

export function measureCapsuleTextareaHeight(/** @type {any} */ el, /** @type {any} */ text) {
  return measureComposerTextareaHeight(el, text, {
    singleLineHeight: CAPSULE_SINGLE_LINE_HEIGHT,
    maxHeight: CAPSULE_MAX_HEIGHT,
  });
}

/**
 * 单行 ⇄ 多行防震荡滞回求解器（纯函数）：
 * - 空文本立刻回到单行；含换行符或实测折行立即进入/保持多行；
 * - 已处于多行态且无换行、在全宽下仅占 1 行时，仅当文本宽度显著低于单行有效宽度阈值才回退单行，根治临界跳帧震荡。
 */
export function resolveComposerMultilineState(/** @type {any} */ {
  prevMultiline = false,
  text = '',
  measuredMulti = false,
  singleLineWidth = 0,
  textWidth = null,
} = {}) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return false;
  if (raw.includes('\n')) return true;
  if (measuredMulti) return true;
  if (!prevMultiline) return false;
  const baseWidth = Number.isFinite(singleLineWidth) && singleLineWidth > 40 ? singleLineWidth : 220;
  const collapseThreshold = Math.max(
    0,
    Math.min(baseWidth * CAPSULE_COLLAPSE_HYSTERESIS_RATIO, baseWidth - CAPSULE_COLLAPSE_HYSTERESIS_PX),
  );
  const effectiveTextWidth = Number.isFinite(textWidth) ? textWidth : estimateComposerTextWidthPx(raw, 14);
  return effectiveTextWidth > collapseThreshold;
}

export const resolveCapsuleMultilineState = resolveComposerMultilineState;

/** @param {any} params */
function applyComposerHeightTransition({ el, textareaAnimRef, appliedRef, animateHeight, isReduced, currentVisualH, nextHeight, effectiveMultiline }) {
  if (
    animateHeight
    && !isReduced
    && appliedRef.current.multi === effectiveMultiline
    && currentVisualH !== null
    && Math.abs(currentVisualH - nextHeight) >= 1
    && typeof el.animate === 'function'
  ) {
    const anim = el.animate(
      [{ height: `${currentVisualH}px` }, { height: `${nextHeight}px` }],
      { duration: COMPOSER_TEXTAREA_HEIGHT_DURATION_MS, easing: COMPOSER_HEIGHT_EASING },
    );
    textareaAnimRef.current = anim ?? null;
    if (anim) {
      const clear = () => {
        if (textareaAnimRef.current === anim) textareaAnimRef.current = null;
      };
      anim.onfinish = clear;
      anim.oncancel = clear;
    }
  }
  appliedRef.current.height = nextHeight;
  appliedRef.current.multi = effectiveMultiline;
}

/**
 * 共享多行测量 Hook（`CompanionCapsule` 与 `CompanionSessionCard` 统一复用同一套测量与滞回逻辑）。
 */
export function useComposerMultiline(/** @type {any} */ {
  inputRef,
  text = '',
  singleLineBudgetPx = 220,
  singleLineHeight = CAPSULE_SINGLE_LINE_HEIGHT,
  maxHeight = CAPSULE_MAX_HEIGHT,
  alwaysMultiline = false,
  resetKey = '',
  reduced = false,
  animateHeight = true,
  onMultilineChange = null,
} = {}) {
  const [multiline, setMultiline] = useState(() => alwaysMultiline || shouldInitialComposerMultiline(text, singleLineBudgetPx));
  const singleLineWidthRef = useRef(singleLineBudgetPx);
  const multilineRef = useRef(multiline);
  multilineRef.current = multiline;
  const resetKeysRef = useRef({ render: resetKey, effect: resetKey });
  const textareaAnimRef = useRef(/** @type {any} */ (null));
  const appliedRef = useRef(/** @type {{ height: number | null, multi: boolean | null }} */ ({ height: null, multi: null }));

  if (resetKeysRef.current.render !== resetKey) {
    resetKeysRef.current.render = resetKey;
    const initialMulti = alwaysMultiline || shouldInitialComposerMultiline(text, singleLineBudgetPx);
    if (initialMulti !== multiline) {
      multilineRef.current = initialMulti;
      setMultiline(initialMulti);
    }
  }

  useEffect(() => () => {
    textareaAnimRef.current?.cancel?.();
    textareaAnimRef.current = null;
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (resetKeysRef.current.effect !== resetKey) {
      resetKeysRef.current.effect = resetKey;
      textareaAnimRef.current?.cancel?.();
      textareaAnimRef.current = null;
      appliedRef.current = { height: null, multi: null };
    }

    const el = inputRef?.current;
    if (!el) {
      if (alwaysMultiline) {
        if (!multilineRef.current) {
          multilineRef.current = true;
          setMultiline(true);
        }
        return undefined;
      }
      const fallbackMulti = shouldInitialComposerMultiline(text, singleLineWidthRef.current);
      if (fallbackMulti !== multilineRef.current) {
        multilineRef.current = fallbackMulti;
        setMultiline(fallbackMulti);
        onMultilineChange?.(fallbackMulti);
      }
      return undefined;
    }

    const syncHeight = () => {
      const effectiveSingle = resolveEffectiveSingleLineHeight(el, singleLineHeight);
      const activeAnim = textareaAnimRef.current;
      const rectH = activeAnim ? el.getBoundingClientRect?.().height : NaN;
      const currentVisualH = Number.isFinite(rectH) && rectH > 0 ? rectH : appliedRef.current.height;
      if (activeAnim) {
        activeAnim.cancel?.();
        textareaAnimRef.current = null;
      }
      const isReduced = isComposerReducedMotion(reduced);
      if (alwaysMultiline) {
        const { height: nextHeight } = measureComposerTextareaHeight(el, text, { singleLineHeight: effectiveSingle, maxHeight });
        applyComposerHeightTransition({ el, textareaAnimRef, appliedRef, animateHeight, isReduced, currentVisualH, nextHeight, effectiveMultiline: true });
        return;
      }
      const prevMulti = multilineRef.current;
      if (!prevMulti && el.clientWidth > 60) singleLineWidthRef.current = Math.max(60, el.clientWidth - 4);
      const { height: measuredHeight, multiline: measuredMulti } = measureComposerTextareaHeight(el, text, { singleLineHeight: effectiveSingle, maxHeight });
      const hasNewline = typeof text === 'string' && text.includes('\n');
      const textWidth = text && !hasNewline ? measureTextareaTextWidthPx(el, text) : null;
      const estimatedWrap = Boolean(text && !hasNewline && !prevMulti && !(el.clientWidth > 60) && shouldInitialComposerMultiline(text, singleLineBudgetPx));
      const nextMulti = resolveComposerMultilineState({ prevMultiline: prevMulti, text, measuredMulti: measuredMulti || estimatedWrap, singleLineWidth: singleLineWidthRef.current, textWidth });
      if (nextMulti !== prevMulti) {
        if (!prevMulti && nextMulti) {
          el.style.height = `${effectiveSingle}px`;
          el.style.overflowY = 'hidden';
          appliedRef.current.height = effectiveSingle;
        } else {
          appliedRef.current.height = measuredHeight;
        }
        appliedRef.current.multi = prevMulti;
        multilineRef.current = nextMulti;
        setMultiline(nextMulti);
        onMultilineChange?.(nextMulti);
        return;
      }
      applyComposerHeightTransition({ el, textareaAnimRef, appliedRef, animateHeight, isReduced, currentVisualH, nextHeight: measuredHeight, effectiveMultiline: prevMulti });
    };

    syncHeight();
    if (!text || typeof ResizeObserver !== 'function') return undefined;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== lastWidth) {
        lastWidth = el.clientWidth;
        syncHeight();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [inputRef, text, multiline, singleLineBudgetPx, singleLineHeight, maxHeight, alwaysMultiline, resetKey, reduced, animateHeight, onMultilineChange]);

  return alwaysMultiline ? true : multiline;
}
