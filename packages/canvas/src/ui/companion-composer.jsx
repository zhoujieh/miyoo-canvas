// @ts-check
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Token } from './controls';
import { MOTION_DURATION, MOTION_EASE, motion } from './motion';

export const CAPSULE_SINGLE_LINE_HEIGHT = 20;
export const CAPSULE_MAX_HEIGHT = 140;
export const CAPSULE_COLLAPSE_HYSTERESIS_RATIO = 0.78;
export const CAPSULE_COLLAPSE_HYSTERESIS_PX = 44;
export const COMPANION_PANEL_RADIUS = 22;

/**
 * 读取根节点当前生效的 `--ui-font-scale` 数值（SSR/非浏览器环境回退至 1）。
 */
export function readUiFontScale() {
  if (typeof document === 'undefined' || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return 1;
  }
  const raw = window.getComputedStyle(document.documentElement).getPropertyValue('--ui-font-scale');
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/**
 * 订阅根节点 `data-font-size` 切换并返回当前 `--ui-font-scale`，
 * 保障大号/超大字号实时切换时胶囊圆角同步重算。
 */
export function useUiFontScale() {
  const [fontScale, setFontScale] = useState(readUiFontScale);
  useIsomorphicLayoutEffect(() => {
    setFontScale(readUiFontScale());
    if (typeof document === 'undefined' || typeof MutationObserver !== 'function') return undefined;
    const observer = new MutationObserver(() => {
      setFontScale(readUiFontScale());
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-font-size'] });
    return () => observer.disconnect();
  }, []);
  return fontScale;
}

/**
 * 计算单行极简输入胶囊在当前字号/实测高度下的精确半高全圆角；
 * 多行态、展开上下文抽屉/报错或会话卡态统一回退至面板圆角（22px）。
 * 避免向 Framer Motion 传入 9999px 造成形变过渡前 95% 无视觉变化再突跳。
 * @param {{ isComposer?: boolean, multiline?: boolean, hasContextBar?: boolean, measuredHeight?: number | null, fontScale?: number }} [options]
 */
export function resolveCompanionSurfaceRadius({
  isComposer = false,
  multiline = false,
  hasContextBar = false,
  measuredHeight = null,
  fontScale = 1,
} = {}) {
  if (!isComposer || multiline || hasContextBar) return COMPANION_PANEL_RADIUS;
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const height = typeof measuredHeight === 'number' && Number.isFinite(measuredHeight) && measuredHeight > 0
    ? measuredHeight
    : Math.round(48 * scale);
  return Math.max(COMPANION_PANEL_RADIUS, Math.ceil(height / 2));
}

export const PIN_EXPAND_SPRING = Object.freeze({
  type: 'spring',
  stiffness: 420,
  damping: 36,
  mass: 0.72,
});

export const PIN_STAGE_MORPH_SPRING = Object.freeze({
  duration: 0.22,
  ease: /** @type {[number, number, number, number]} */ ([0.22, 1, 0.36, 1]),
});

export const PIN_RETRACT_TRANSITION = Object.freeze({
  duration: 0.19,
  ease: /** @type {[number, number, number, number]} */ ([0.32, 0.72, 0, 1]),
});

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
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
  const prevResetKeyRef = useRef(resetKey);
  const prevEffectResetKeyRef = useRef(resetKey);
  const textareaAnimRef = useRef(/** @type {any} */ (null));
  const prevAppliedHeightRef = useRef(/** @type {number | null} */ (null));
  const prevAppliedMultiRef = useRef(/** @type {boolean | null} */ (null));

  if (prevResetKeyRef.current !== resetKey) {
    prevResetKeyRef.current = resetKey;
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
    if (prevEffectResetKeyRef.current !== resetKey) {
      prevEffectResetKeyRef.current = resetKey;
      textareaAnimRef.current?.cancel?.();
      textareaAnimRef.current = null;
      prevAppliedHeightRef.current = null;
      prevAppliedMultiRef.current = null;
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
      const currentVisualH = Number.isFinite(rectH) && rectH > 0 ? rectH : prevAppliedHeightRef.current;
      if (activeAnim) {
        activeAnim.cancel?.();
        textareaAnimRef.current = null;
      }
      const isReduced = isComposerReducedMotion(reduced);
      const applyHeightTransition = (/** @type {number} */ nextHeight, /** @type {boolean} */ effectiveMultiline) => {
        if (
          animateHeight
          && !isReduced
          && prevAppliedMultiRef.current === effectiveMultiline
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
        prevAppliedHeightRef.current = nextHeight;
        prevAppliedMultiRef.current = effectiveMultiline;
      };

      if (alwaysMultiline) {
        const { height: nextHeight } = measureComposerTextareaHeight(el, text, {
          singleLineHeight: effectiveSingle,
          maxHeight,
        });
        applyHeightTransition(nextHeight, true);
        return;
      }
      const prevMulti = multilineRef.current;
      if (!prevMulti && el.clientWidth > 60) {
        singleLineWidthRef.current = Math.max(60, el.clientWidth - 4);
      }
      const { height: measuredHeight, multiline: measuredMulti } = measureComposerTextareaHeight(el, text, {
        singleLineHeight: effectiveSingle,
        maxHeight,
      });
      const hasNewline = typeof text === 'string' && text.includes('\n');
      const textWidth = text && !hasNewline ? measureTextareaTextWidthPx(el, text) : null;
      const estimatedWrap = Boolean(
        text
        && !hasNewline
        && !prevMulti
        && !(el.clientWidth > 60)
        && shouldInitialComposerMultiline(text, singleLineBudgetPx),
      );
      const nextMulti = resolveComposerMultilineState({
        prevMultiline: prevMulti,
        text,
        measuredMulti: measuredMulti || estimatedWrap,
        singleLineWidth: singleLineWidthRef.current,
        textWidth,
      });
      if (nextMulti !== prevMulti) {
        // 单行窄宽切入多行全宽前，先保持单行高度避免窄宽 2 行中间帧触发外层 ResizeObserver 抖动
        if (!prevMulti && nextMulti) {
          el.style.height = `${effectiveSingle}px`;
          el.style.overflowY = 'hidden';
          prevAppliedHeightRef.current = effectiveSingle;
        } else {
          prevAppliedHeightRef.current = measuredHeight;
        }
        // 保留旧布局标记，确保紧随其后的切换帧由外层 frame 接管过渡而 textarea 不重复播动画
        prevAppliedMultiRef.current = prevMulti;
        multilineRef.current = nextMulti;
        setMultiline(nextMulti);
        onMultilineChange?.(nextMulti);
        return;
      }
      applyHeightTransition(measuredHeight, prevMulti);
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

/**
 * 全站统一双态 Composer 栅格原语：
 * - 单行态（`data-layout="single"`）：`[ 左侧触发/加号 ] [ 单行输入框 ] [ 右侧操作组 ]` 水平一行垂直居中；
 * - 多行态（`data-layout="multiline"`）：第一行输入框占满整行宽度，第二行操作栏独占一行（左 `+` 严格落左下角，右语音+发送严格落右下角）。
 */
export function renderCompanionComposerBody(/** @type {any} */ {
  className = '',
  testId,
  leadingTestId,
  fieldTestId,
  actionsTestId,
  multiline = false,
  layoutMode,
  layoutSpring,
  isMorphEntry = false,
  morphRevealTransition,
  leading = null,
  actions = null,
  children,
}) {
  return (
    <div
      className={['companion-composer-grid', className].filter(Boolean).join(' ')}
      data-testid={testId}
      data-layout={multiline ? 'multiline' : 'single'}
      data-multiline={multiline ? 'true' : undefined}
    >
      {leading ? (
        <motion.div
          layout={layoutMode}
          transition={layoutSpring}
          className="companion-capsule-leading"
          data-testid={leadingTestId}
        >
          {leading}
        </motion.div>
      ) : null}

      <motion.div
        className="companion-capsule-field"
        data-testid={fieldTestId}
        initial={isMorphEntry ? { opacity: 0, x: -4 } : false}
        animate={{ opacity: 1, x: 0 }}
        transition={isMorphEntry ? morphRevealTransition : { duration: 0 }}
      >
        {children}
      </motion.div>

      {actions ? (
        <motion.div
          layout={layoutMode}
          initial={isMorphEntry ? { opacity: 0, x: 4 } : false}
          animate={{ opacity: 1, x: 0 }}
          transition={isMorphEntry ? { ...layoutSpring, opacity: morphRevealTransition, x: morphRevealTransition } : layoutSpring}
          className="companion-capsule-actions"
          data-testid={actionsTestId}
        >
          {actions}
        </motion.div>
      ) : null}
    </div>
  );
}

/**
 * 随行 AI 胶囊与完整会话卡共用的上下文抽屉（原生简洁语义折叠结构 + @astryxdesign/core `Token`）。
 * 统一承载待发送样式改动明细/一键撤销与已选 Skill / MCP 标签，默认收起，避免 `ChatComposerDrawer`
 * 内置 StyleX 间距与粗大顶部横条破坏紧凑输入体验。
 */
export function CompanionContextDrawer(/** @type {any} */ {
  testId = 'companion-context-drawer',
  className = 'csc-composer-drawer',
  styleDiffs = [],
  styleSummary = null,
  selectedSkills = [],
  selectedMcps = [],
  expandContext = null,
  disabled = false,
  isCollapsed: controlledCollapsed,
  defaultIsCollapsed = true,
  onCollapsedChange = null,
  onUndoPendingStyles = null,
  onRemoveSkill = null,
  onRemoveMcp = null,
  activeChipsTestId = 'companion-active-chips',
}) {
  const [internalCollapsed, setInternalCollapsed] = useState(defaultIsCollapsed);
  const contentId = useId();
  const isControlled = controlledCollapsed !== undefined;
  const isCollapsed = isControlled ? controlledCollapsed : internalCollapsed;

  const normalizedStyleDiffs = Array.isArray(styleDiffs) ? styleDiffs.filter(Boolean) : [];
  const hasStyleDiffs = normalizedStyleDiffs.length > 0;
  const hasStyleSummaryOnly = !hasStyleDiffs && Boolean(styleSummary);
  const hasStyleContext = hasStyleDiffs || hasStyleSummaryOnly;
  const hasSelectedCaps = selectedSkills.length > 0 || selectedMcps.length > 0;
  const hasExpandContext = Boolean(expandContext?.label);
  const contextItemCount = (hasExpandContext ? 1 : 0) + (hasStyleDiffs ? normalizedStyleDiffs.length : (hasStyleSummaryOnly ? 1 : 0)) + selectedSkills.length + selectedMcps.length;
  if (contextItemCount === 0) return null;

  const categories = [
    hasExpandContext ? '项展开来源' : null,
    hasStyleContext ? '项样式改动' : null,
    hasSelectedCaps ? '项已选能力' : null,
  ].filter(Boolean);
  const drawerLabel = categories.length === 1 ? categories[0] : '项上下文';

  const toggle = () => {
    const next = !isCollapsed;
    if (!isControlled) setInternalCollapsed(next);
    onCollapsedChange?.(next);
  };

  const handleToggleKeyDown = (/** @type {any} */ event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggle();
    }
  };

  const rootClassName = ['companion-context-drawer', className].filter(Boolean).join(' ');

  return (
    <div
      className={rootClassName}
      data-testid={testId}
      data-collapsed={isCollapsed ? 'true' : undefined}
    >
      <button
        type="button"
        className="companion-context-drawer-toggle"
        aria-expanded={!isCollapsed}
        aria-controls={contentId}
        aria-label={isCollapsed ? `展开 ${contextItemCount} ${drawerLabel}` : `收起 ${contextItemCount} ${drawerLabel}`}
        onClick={toggle}
        onKeyDown={handleToggleKeyDown}
      >
        <span className="companion-context-drawer-summary" aria-hidden="true">
          <span className="companion-context-drawer-count">{contextItemCount}</span>
          <span className="companion-context-drawer-label">{drawerLabel}</span>
        </span>
        <span className="companion-context-drawer-handle" aria-hidden="true" />
      </button>

      <div
        id={contentId}
        className="companion-context-drawer-grid"
        inert={isCollapsed ? true : undefined}
      >
        <div className="companion-context-drawer-content">
          {hasExpandContext && (
            <span className="csc-drawer-group" data-testid="companion-expand-context-group">
              <Token size="sm" label={expandContext.label} data-testid="companion-expand-context" isDisabled={disabled} onRemove={expandContext.onCancel} />
            </span>
          )}
          {hasStyleDiffs && (
            <span className="csc-drawer-group" data-testid="companion-style-diffs">
              {normalizedStyleDiffs.map((diff, idx) => {
                const diffLabel = diff.before
                  ? `${diff.label}: ${diff.before} → ${diff.after}`
                  : `${diff.label}: ${diff.after}`;
                const singleRemovable = normalizedStyleDiffs.length === 1 && Boolean(onUndoPendingStyles);
                return (
                  <Token
                    key={`${diff.label}-${idx}`}
                    size="sm"
                    label={diffLabel}
                    data-testid={singleRemovable ? 'companion-style-undo' : 'companion-style-diff-item'}
                    isDisabled={disabled}
                    onRemove={singleRemovable ? () => { void onUndoPendingStyles(); } : undefined}
                  />
                );
              })}
              {normalizedStyleDiffs.length > 1 && onUndoPendingStyles && (
                <Token
                  size="sm"
                  label="撤销"
                  data-testid="companion-style-undo"
                  isDisabled={disabled}
                  onClick={() => { void onUndoPendingStyles(); }}
                />
              )}
            </span>
          )}
          {hasStyleSummaryOnly && (
            <Token
              size="sm"
              label={styleSummary}
              data-testid={onUndoPendingStyles ? 'companion-style-undo' : undefined}
              isDisabled={disabled}
              onRemove={onUndoPendingStyles ? () => { void onUndoPendingStyles(); } : undefined}
            />
          )}
          {hasSelectedCaps && (
            <span className="csc-drawer-group" data-testid={activeChipsTestId}>
              {selectedSkills.map((/** @type {any} */ id) => (
                <Token
                  key={`skill:${id}`}
                  size="sm"
                  label={`/${id}`}
                  onRemove={onRemoveSkill ? () => onRemoveSkill(id) : undefined}
                />
              ))}
              {selectedMcps.map((/** @type {any} */ id) => (
                <Token
                  key={`mcp:${id}`}
                  size="sm"
                  label={`MCP: ${id}`}
                  onRemove={onRemoveMcp ? () => onRemoveMcp(id) : undefined}
                />
              ))}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * 实时测量形变表面内部自然高度（避免 Motion 在 `height: 'auto'` ⇄ `'auto'` 切换时丢失高度动画）。
 * - 仅在启用且非 `reduced` 模式下观测 `ResizeObserver`，SSR 或未挂载时返回 `null` 回退 `'auto'`。
 */
export function useMeasuredMorphHeight(/** @type {any} */ ref, /** @type {any} */ { enabled = true, depsKey = '' } = {}) {
  const [measured, setMeasured] = useState(/** @type {{ depsKey: string, height: number | null }} */ ({ depsKey: '', height: null }));
  const lastHeightRef = useRef(/** @type {{ depsKey: string, height: number | null }} */ ({ depsKey: '', height: null }));

  useIsomorphicLayoutEffect(() => {
    const el = ref?.current;
    if (!enabled || !el) {
      lastHeightRef.current = { depsKey, height: null };
      setMeasured({ depsKey, height: null });
      return undefined;
    }
    const syncHeight = () => {
      const next = Math.ceil(el.offsetHeight || el.getBoundingClientRect?.().height || 0);
      if (next > 0 && (lastHeightRef.current.depsKey !== depsKey || next !== lastHeightRef.current.height)) {
        lastHeightRef.current = { depsKey, height: next };
        setMeasured({ depsKey, height: next });
      }
    };
    syncHeight();
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(syncHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled, depsKey]);

  return enabled && measured.depsKey === depsKey ? measured.height : null;
}

/**
 * 头像钉圆形容器本体双向形变表面（作为 `AnimatePresence` 直接子节点）：
 * - Enter：从头像圆形精确屏幕矩形（`PIN_SIZE × PIN_SIZE`、`border-radius: 50%`）弹簧展开为 368px 胶囊或 420px 会话卡；
 * - Exit / Retract：平滑反向回缩至原始头像圆形尺寸、坐标与 `50%` 圆角后再卸载，无缝交还底层头像钉显示。
 */
export function renderPinMorphSurface(/** @type {any} */ {
  surfaceKey,
  portalRef,
  innerRef = null,
  phase,
  stageName,
  pinMorph,
  targetRadius,
  targetHeight = null,
  reduced = false,
  hasAsk = false,
  multiline = false,
  morphing = true,
  ringNode = null,
  avatarNode = null,
  onMorphStart,
  onMorphComplete,
  onPointerEnter,
  onPointerLeave,
  onPointerDown,
  onPointerDownCapture,
  children,
}) {
  const resolvedExpandedHeight = Number.isFinite(targetHeight) && targetHeight > 0 ? targetHeight : 'auto';
  const stableRadius = Math.max(
    pinMorph.pinRadius,
    Number.isFinite(targetRadius) && targetRadius > 0 ? targetRadius : COMPANION_PANEL_RADIUS,
  );
  const anchorRight = pinMorph.expandDir === 'left' && Number.isFinite(pinMorph.right);
  const collapsedDeltaX = anchorRight
    ? (pinMorph.right - (Number.isFinite(pinMorph.collapsedRight) ? pinMorph.collapsedRight : pinMorph.right))
    : (pinMorph.pinLeft - pinMorph.left);
  const collapsedDeltaY = pinMorph.anchorEdge === 'bottom'
    ? (pinMorph.bottom - pinMorph.collapsedBottom)
    : (pinMorph.collapsedTop - pinMorph.top);

  const shellVariants = reduced
    ? {
        enterStart: {
          opacity: 0,
          x: 0,
          y: 0,
          width: pinMorph.width,
          borderRadius: stableRadius,
          overflow: 'hidden',
        },
        collapsed: {
          opacity: 0,
          x: 0,
          y: 0,
          width: pinMorph.width,
          borderRadius: stableRadius,
          overflow: 'hidden',
          transition: { duration: MOTION_DURATION.reduced },
        },
        expanded: {
          opacity: 1,
          x: 0,
          y: 0,
          width: pinMorph.width,
          height: resolvedExpandedHeight,
          borderRadius: stableRadius,
          overflow: 'hidden',
          transition: { duration: MOTION_DURATION.reduced },
        },
      }
    : {
        enterStart: {
          opacity: 1,
          x: collapsedDeltaX,
          y: collapsedDeltaY,
          width: pinMorph.pinSize,
          height: pinMorph.pinSize,
          borderRadius: stableRadius,
          overflow: 'hidden',
        },
        collapsed: {
          opacity: 1,
          x: collapsedDeltaX,
          y: collapsedDeltaY,
          width: pinMorph.pinSize,
          height: pinMorph.pinSize,
          borderRadius: stableRadius,
          overflow: 'hidden',
          transition: PIN_RETRACT_TRANSITION,
        },
        expanded: {
          opacity: 1,
          x: 0,
          y: 0,
          width: pinMorph.width,
          height: resolvedExpandedHeight,
          borderRadius: stableRadius,
          overflow: 'hidden',
          transition: stageName === 'session-card' ? PIN_STAGE_MORPH_SPRING : PIN_EXPAND_SPRING,
        },
      };

  const contentVariants = reduced
    ? {
        enterStart: { opacity: 0 },
        collapsed: { opacity: 0, transition: { duration: MOTION_DURATION.reduced } },
        expanded: { opacity: 1, transition: { duration: MOTION_DURATION.reduced } },
      }
    : {
        enterStart: { opacity: 0 },
        collapsed: { opacity: 0, transition: { duration: 0.06, ease: MOTION_EASE.in } },
        expanded: { opacity: 1, transition: { duration: 0.12, ease: MOTION_EASE.out } },
      };

  const avatarVariants = reduced
    ? {
        enterStart: { opacity: 0 },
        collapsed: { opacity: 0 },
        expanded: { opacity: 0 },
      }
    : {
        enterStart: { opacity: 1, scale: 1 },
        collapsed: { opacity: 1, scale: 1, transition: { duration: 0.06, ease: MOTION_EASE.out } },
        expanded: { opacity: 0, scale: 0.88, transition: { duration: 0.08, ease: MOTION_EASE.out } },
      };

  const surfaceStyle = {
    left: anchorRight ? 'auto' : `${pinMorph.left}px`,
    right: anchorRight ? `${pinMorph.right}px` : 'auto',
    top: pinMorph.anchorEdge === 'top' && pinMorph.top !== null ? `${pinMorph.top}px` : 'auto',
    bottom: pinMorph.anchorEdge === 'bottom' && pinMorph.bottom !== null ? `${pinMorph.bottom}px` : 'auto',
    transformOrigin: pinMorph.transformOrigin,
    '--companion-max-h': `${pinMorph.maxHeight}px`,
  };

  return (
    <motion.div
      key={surfaceKey}
      ref={portalRef}
      className="companion-entry-portal companion-entry-portal--pin-morph companion-morph-surface companion-morph-surface--pin ui-glass"
      data-testid="companion-entry-portal"
      data-companion-phase={phase}
      data-companion-stage={stageName}
      data-companion-side={pinMorph.side}
      data-expand-dir={pinMorph.expandDir}
      data-anchor-edge={pinMorph.anchorEdge}
      data-stage={stageName}
      data-morphing={morphing ? 'true' : undefined}
      data-multiline={multiline ? 'true' : undefined}
      data-has-ask={hasAsk || undefined}
      initial="enterStart"
      animate="expanded"
      exit="collapsed"
      variants={shellVariants}
      onAnimationStart={onMorphStart}
      onAnimationComplete={onMorphComplete}
      style={surfaceStyle}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDown={onPointerDown}
      onPointerDownCapture={onPointerDownCapture}
    >
      {ringNode}
      {avatarNode ? (
        <motion.span
          className="companion-pin-morph-avatar"
          data-testid="companion-pin-morph-avatar"
          aria-hidden="true"
          variants={avatarVariants}
        >
          {avatarNode}
        </motion.span>
      ) : null}
      <motion.div
        ref={innerRef}
        className="companion-pin-morph-inner"
        data-testid="companion-morph-surface"
        data-stage={stageName}
        data-anchor-edge={pinMorph.anchorEdge}
        variants={contentVariants}
        style={{ width: `${pinMorph.width}px` }}
      >
        {children}
      </motion.div>
    </motion.div>
  );
}

/** @public */
export const PinMorphSurface = renderPinMorphSurface;
